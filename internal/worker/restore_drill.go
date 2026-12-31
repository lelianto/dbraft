package worker

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/lelianto/dbraft/internal/audit"
)

const restoreDrillFile = "restore-drills.json"

// Failure reasons recorded for a drill. They are fixed strings so history,
// alerts and audit records never carry database or tool output.
const (
	ReasonArchiveUnverified  = "archive-unverified"
	ReasonArchiveTooLarge    = "archive-too-large"
	ReasonArchiveUnavailable = "archive-unavailable"
	ReasonDecryptionFailed   = "decryption-failed"
	ReasonTargetUnavailable  = "target-unavailable"
	ReasonRestoreFailed      = "restore-failed"
	ReasonValidationFailed   = "validation-failed"
	ReasonCleanupFailed      = "cleanup-failed"
	ReasonTimeout            = "timeout"
	reasonUnclassified       = "restore-or-validation-failed"
)

var drillReasons = map[string]bool{
	ReasonArchiveUnverified: true, ReasonArchiveTooLarge: true, ReasonArchiveUnavailable: true,
	ReasonDecryptionFailed: true, ReasonTargetUnavailable: true, ReasonRestoreFailed: true,
	ReasonValidationFailed: true, ReasonCleanupFailed: true, ReasonTimeout: true,
}

// The recovery deadline for one drill. A variable so tests can shorten it.
var restoreDrillTimeout = executionTimeout

// How long a drill waits for a backup or scan to release the worker.
var restoreDrillSlotWait = executionTimeout

type restoreDrillError struct {
	reason string
	err    error
}

func (e *restoreDrillError) Error() string { return "restore drill " + e.reason }
func (e *restoreDrillError) Unwrap() error { return e.err }

// RestoreDrillFailure attaches a fixed failure reason to err.
func RestoreDrillFailure(reason string, err error) error {
	return &restoreDrillError{reason, err}
}

// RestoreDrillReason returns the first known reason attached to err.
func RestoreDrillReason(err error) string {
	var failure *restoreDrillError
	if errors.As(err, &failure) && drillReasons[failure.reason] {
		return failure.reason
	}
	return reasonUnclassified
}

// RestoreDrillObjectives are optional limits for a successful drill. Zero
// disables a limit.
type RestoreDrillObjectives struct {
	RecoveryPoint time.Duration
	Duration      time.Duration
}

type RestoreDrillRun struct {
	Slot                          time.Time  `json:"slot"`
	Finished                      time.Time  `json:"finished"`
	Status                        string     `json:"status"`
	Reason                        string     `json:"reason,omitempty"`
	BackupID                      string     `json:"backupId,omitempty"`
	RecoveryPoint                 *time.Time `json:"recoveryPoint,omitempty"`
	RecoveryPointAgeSeconds       int64      `json:"recoveryPointAgeSeconds"`
	DurationMillis                int64      `json:"durationMillis"`
	RecoveryPointObjectiveSeconds int64      `json:"recoveryPointObjectiveSeconds,omitempty"`
	RecoveryTimeObjectiveMillis   int64      `json:"recoveryTimeObjectiveMillis,omitempty"`
	// Exceeded lists "rpo" and "rto" when a successful drill missed an objective.
	Exceeded []string `json:"exceeded,omitempty"`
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
func (w *Worker) RunRestoreDrill(slot time.Time, objectives RestoreDrillObjectives, restore func(context.Context, string) error) error {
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
	run := RestoreDrillRun{Slot: slot.UTC(), Finished: started.UTC(), Status: "running",
		RecoveryPointObjectiveSeconds: int64(objectives.RecoveryPoint / time.Second),
		RecoveryTimeObjectiveMillis:   objectives.Duration.Milliseconds()}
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
	if w.waitForSlot(restoreDrillSlotWait) {
		defer w.mu.Unlock()
		// Waiting for the worker is not recovery time.
		started = time.Now()
		w.executeRestoreDrill(started, restore, &run)
	} else {
		run.Status, run.Reason = "missed", "worker-busy"
		if w.context.Err() != nil {
			run.Reason = "worker-stopping"
		}
	}
	run.Finished = time.Now().UTC()
	run.DurationMillis = time.Since(started).Milliseconds()
	outcome := audit.OutcomeError
	if run.Status == "succeeded" {
		if objectives.RecoveryPoint > 0 && time.Duration(run.RecoveryPointAgeSeconds)*time.Second > objectives.RecoveryPoint {
			run.Exceeded = append(run.Exceeded, "rpo")
		}
		if objectives.Duration > 0 && time.Duration(run.DurationMillis)*time.Millisecond > objectives.Duration {
			run.Exceeded = append(run.Exceeded, "rto")
		}
		history.LastSuccess = &run
		outcome = audit.OutcomeSuccess
		if len(run.Exceeded) > 0 {
			slog.Warn("Scheduled restore drill missed a recovery objective", "event", "restore_drill_objective_exceeded",
				"slot", run.Slot, "backup", run.BackupID, "exceeded", strings.Join(run.Exceeded, ","))
		}
	} else {
		slog.Warn("Scheduled restore drill did not succeed", "event", "restore_drill_"+run.Status,
			"slot", run.Slot, "backup", run.BackupID, "reason", run.Reason)
	}
	audit.Record("worker", "worker.restore_drill", run.BackupID, outcome, run.Status+" "+run.Reason)
	return save()
}

// waitForSlot takes the worker execution slot, waiting up to limit while another
// job holds it. It returns early when the worker stops.
func (w *Worker) waitForSlot(limit time.Duration) bool {
	deadline := time.Now().Add(limit)
	for !w.mu.TryLock() {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return false
		}
		select {
		case <-w.context.Done():
			return false
		case <-time.After(min(remaining, 100*time.Millisecond)):
		}
	}
	return true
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
	ctx, cancel := context.WithTimeout(w.context, restoreDrillTimeout)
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
	err := restore(ctx, latest.ID)
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		run.Status, run.Reason = "failed", ReasonTimeout
		return
	case ctx.Err() != nil:
		run.Status, run.Reason = "failed", "worker-stopping"
		return
	case err != nil:
		run.Status, run.Reason = "failed", RestoreDrillReason(err)
		return
	}
	run.Status = "succeeded"
}
