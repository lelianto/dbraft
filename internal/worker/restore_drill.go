package worker

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/lelianto/dbraft/internal/audit"
)

const restoreDrillFile = "restore-drills.json"

type RestoreDrillRun struct {
	Slot                    time.Time  `json:"slot"`
	Finished                time.Time  `json:"finished"`
	Status                  string     `json:"status"`
	Reason                  string     `json:"reason,omitempty"`
	BackupID                string     `json:"backupId,omitempty"`
	RecoveryPoint           *time.Time `json:"recoveryPoint,omitempty"`
	RecoveryPointAgeSeconds int64      `json:"recoveryPointAgeSeconds"`
	DurationMillis          int64      `json:"durationMillis"`
}

type RestoreDrillHistory struct {
	Runs        []RestoreDrillRun `json:"runs"`
	LastSuccess *RestoreDrillRun  `json:"lastSuccess"`
}

func (w *Worker) RestoreDrills() (RestoreDrillHistory, error) {
	idle := w.drillMu.TryLock()
	if idle {
		defer w.drillMu.Unlock()
	}
	history, err := w.restoreDrillSnapshot()
	// A running entry belongs to a previous process when there is no local run.
	if idle && err == nil && len(history.Runs) > 0 && history.Runs[0].Status == "running" {
		history.Runs[0].Status = "failed"
		history.Runs[0].Reason = "interrupted"
	}
	return history, err
}

// RunRestoreDrill exercises the most recent completed backup owned by this
// worker. The backup ID is fixed for the run, including verification failures.
func (w *Worker) RunRestoreDrill(slot time.Time, restore func(context.Context, string) error) error {
	w.drillMu.Lock()
	defer w.drillMu.Unlock()
	history, err := w.restoreDrillSnapshot()
	if err != nil {
		return err
	}
	if len(history.Runs) > 0 && !slot.After(history.Runs[0].Slot) {
		return nil
	}
	if len(history.Runs) > 0 && history.Runs[0].Status == "running" {
		history.Runs[0].Status = "failed"
		history.Runs[0].Reason = "interrupted"
	}
	started := time.Now()
	run := RestoreDrillRun{Slot: slot.UTC(), Finished: started.UTC(), Status: "running"}
	history.Runs = append([]RestoreDrillRun{run}, history.Runs...)
	history.Runs = history.Runs[:min(20, len(history.Runs))]
	path := filepath.Join(w.dir, restoreDrillFile)
	save := func() error {
		history.Runs[0] = run
		return saveState(w.dir, path, history, false)
	}
	if err := save(); err != nil {
		return err
	}
	if w.mu.TryLock() {
		defer w.mu.Unlock()
		w.executeRestoreDrill(started, restore, &run)
	} else {
		run.Status, run.Reason = "missed", "worker-busy"
	}
	run.Finished = time.Now().UTC()
	run.DurationMillis = time.Since(started).Milliseconds()
	outcome := audit.OutcomeError
	if run.Status == "succeeded" {
		history.LastSuccess = &run
		outcome = audit.OutcomeSuccess
	} else {
		slog.Warn("Scheduled restore drill did not succeed", "event", "restore_drill_"+run.Status,
			"slot", run.Slot, "backup", run.BackupID, "reason", run.Reason)
	}
	audit.Record("worker", "worker.restore_drill", run.BackupID, outcome, run.Status+" "+run.Reason)
	return save()
}

func (w *Worker) restoreDrillSnapshot() (RestoreDrillHistory, error) {
	history := RestoreDrillHistory{Runs: []RestoreDrillRun{}}
	raw, err := os.ReadFile(filepath.Join(w.dir, restoreDrillFile))
	if errors.Is(err, os.ErrNotExist) {
		return history, nil
	}
	if err != nil {
		return history, err
	}
	err = json.Unmarshal(raw, &history)
	return history, err
}

func (w *Worker) executeRestoreDrill(started time.Time, restore func(context.Context, string) error, run *RestoreDrillRun) {
	if w.drained.Load() || w.context.Err() != nil {
		run.Status, run.Reason = "missed", "worker-stopping"
		return
	}
	ctx, cancel := context.WithTimeout(w.context, executionTimeout)
	defer cancel()
	var latest Record
	if err := w.visitRecords(ctx, func(rec Record) {
		if rec.Status == "succeeded" && rec.Started.After(latest.Started) &&
			!rec.Finished.Before(rec.Started) && !rec.Finished.After(started) {
			latest = rec
		}
	}); err != nil {
		run.Status, run.Reason = "failed", "backup-history-unavailable"
		return
	}
	if latest.ID == "" {
		run.Status, run.Reason = "failed", "no-completed-backup"
		return
	}
	run.BackupID, run.RecoveryPoint = latest.ID, &latest.Started
	run.RecoveryPointAgeSeconds = int64(started.Sub(latest.Started) / time.Second)
	if err := restore(ctx, latest.ID); err != nil || ctx.Err() != nil {
		run.Status, run.Reason = "failed", "restore-or-validation-failed"
		return
	}
	run.Status = "succeeded"
}
