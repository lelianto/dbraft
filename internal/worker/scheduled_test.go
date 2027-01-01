package worker

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestScheduledExecutionRecovery(t *testing.T) {
	dir := t.TempDir()
	token := strings.Repeat("x", 32)
	slot := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	const id = "sched-20260102T030405Z"
	path := filepath.Join(dir, id+".json")
	read := func() Record {
		t.Helper()
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var record Record
		if err := json.Unmarshal(b, &record); err != nil {
			t.Fatal(err)
		}
		return record
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w, err := NewWithContext(ctx, token, dir, func(_ context.Context, execution string, beforeUpload func() error) error {
		if rec := read(); execution != id || rec.UploadState != uploadPending || rec.Trigger != scheduledTrigger {
			t.Fatalf("invalid reservation: %s %+v", execution, rec)
		}
		if err := beforeUpload(); err != nil {
			return err
		}
		cancel()
		return ctx.Err()
	})
	if err != nil {
		t.Fatal(err)
	}
	w.mu.Lock()
	w.RunScheduled(slot)
	w.mu.Unlock()
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("busy worker should skip the slot: %v", err)
	}
	w.RunScheduled(slot)
	if rec := read(); rec.Status != "running" || rec.UploadState != uploadStarted {
		t.Fatalf("interrupted upload was not left for reconciliation: %+v", rec)
	}
	runs := 0
	restarted, err := New(token, dir, func(context.Context, string, func() error) error {
		runs++
		return errors.New("unexpected second export")
	})
	if err != nil {
		t.Fatal(err)
	}
	done, err := restarted.StartRecovery(context.Background(), func(_ context.Context, record Record) (bool, error) {
		execution := record.ID
		return execution == id, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	<-done
	restarted.RunScheduled(slot)
	if rec := read(); rec.Status != "succeeded" || rec.Trigger != scheduledTrigger || runs != 0 {
		t.Fatalf("execution was not reconciled without reupload: %+v, runs=%d", rec, runs)
	}
}
