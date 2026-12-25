package worker

import (
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

var scheduledIDPattern = regexp.MustCompile(`^sched-[0-9]{8}T[0-9]{6}Z$`)

const scheduledTrigger = "local_schedule"

func recoverableExecution(rec Record) bool {
	return deliveryIDPattern.MatchString(rec.ID) || (rec.Trigger == scheduledTrigger && scheduledIDPattern.MatchString(rec.ID))
}

// RunScheduled reserves the worker's normal execution slot and persists the
// same upload boundary used for recoverable external deliveries.
func (w *Worker) RunScheduled(at time.Time) {
	id := "sched-" + at.UTC().Format(slotLayout)
	if !w.mu.TryLock() {
		slog.Warn("Skipped scheduled backup while worker was busy", "execution", id)
		return
	}
	defer w.mu.Unlock()
	if w.drained.Load() || w.context.Err() != nil {
		return
	}
	path := filepath.Join(w.dir, id+".json")
	if _, err := os.Lstat(path); err == nil {
		return // Any existing record owns the slot, even after a failed run.
	} else if !os.IsNotExist(err) {
		slog.Error("Could not inspect scheduled backup reservation", "execution", id)
		return
	}
	rec := Record{ID: id, Status: "running", Started: time.Now().UTC(), UploadState: uploadPending, Trigger: scheduledTrigger}
	if err := saveRecord(w.dir, path, rec, true); err != nil {
		slog.Error("Could not persist scheduled backup reservation", "execution", id)
		return
	}
	if _, err := w.finish(w.context, rec, path, w.run); err != nil && w.context.Err() == nil {
		slog.Error("Could not persist scheduled backup result", "execution", id)
	}
}
