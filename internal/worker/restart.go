package worker

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"syscall"
)

// LockStateDirectory holds an exclusive process lock until the caller closes it.
func LockStateDirectory(dir string) (*os.File, error) {
	if dir == "" {
		return nil, errors.New("state directory required")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(filepath.Join(dir, ".worker.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

// StartRecovery claims the worker slot before HTTP starts accepting new backups.
func (w *Worker) StartRecovery(ctx context.Context, reconcile func(context.Context, Record) (bool, error)) (<-chan struct{}, error) {
	if reconcile == nil || !w.mu.TryLock() {
		return nil, errors.New("cannot start recovery")
	}
	records, err := w.records(ctx)
	if err != nil {
		w.mu.Unlock()
		return nil, err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer w.mu.Unlock()
		for _, record := range records {
			if ctx.Err() != nil {
				return
			}
			if record.Status != "running" || !recoverableExecution(record) {
				continue
			}
			w.delivery.Store(&record)
			path := filepath.Join(w.dir, record.ID+".json")
			_, err := w.finish(ctx, record, path, func(ctx context.Context, id string, beforeUpload func() error) error {
				complete, err := reconcile(ctx, record)
				if err != nil || complete {
					return err
				}
				if record.UploadState != uploadPending {
					return errors.New("remote upload may have started before interruption")
				}
				return w.run(ctx, id, beforeUpload)
			})
			w.delivery.Store(nil)
			if err != nil {
				slog.Error("Could not persist backup result", "execution", record.ID)
			}
		}
	}()
	return done, nil
}
