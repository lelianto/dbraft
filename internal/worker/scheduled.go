package worker

import (
	"errors"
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

// scheduledReservation treats any existing entry, including a symlink, as an occupied slot.
func (w *Worker) scheduledReservation(id string) (path string, occupied bool, err error) {
	if !scheduledIDPattern.MatchString(id) {
		return "", false, errors.New("invalid scheduled backup ID")
	}
	path = filepath.Join(w.dir, id+".json")
	// #nosec G703 -- scheduledIDPattern allows only a fixed ASCII timestamp filename under w.dir.
	_, err = os.Lstat(path)
	if os.IsNotExist(err) {
		return path, false, nil
	}
	return path, err == nil, err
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
	path, occupied, err := w.scheduledReservation(id)
	if err != nil {
		slog.Error("Could not inspect scheduled backup reservation", "execution", id, "error", err)
		return
	}
	if occupied {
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
