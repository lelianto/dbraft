package worker

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestRestartRecoversAcceptedDeliveriesAndReportsUncertainState(t *testing.T) {
	token := strings.Repeat("w", 32)
	management := strings.Repeat("m", 32)
	dir := t.TempDir()
	ids := make(map[string]string)
	for _, name := range []string{"missing", "completed", "partial", "upload-uncertain", "legacy-delivery", "legacy-manual"} {
		id := name
		if name != "legacy-manual" {
			id = fmt.Sprintf("smq-%x", sha256.Sum256([]byte(name)))
		}
		ids[name] = id
		uploadState := map[string]string{"missing": "pending", "partial": "started", "upload-uncertain": "started"}[name]
		raw, err := json.Marshal(map[string]any{
			"ID": id, "Status": "running", "Started": time.Now().Add(-time.Hour), "UploadState": uploadState,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, id+".json"), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}

	var runs []string
	w, err := New(token, dir, func(_ context.Context, id string, beforeUpload func() error) error {
		runs = append(runs, id)
		return beforeUpload()
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	done, err := w.StartRecovery(ctx, func(_ context.Context, record Record) (bool, error) {
		switch record.ID {
		case ids["completed"]:
			return true, nil
		case ids["missing"], ids["upload-uncertain"], ids["legacy-delivery"]:
			return false, nil
		default:
			return false, errors.New("uncertain remote state")
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("restart recovery did not finish")
	}

	if !slices.Equal(runs, []string{ids["missing"]}) {
		t.Fatalf("unexpected writes after restart: %v", runs)
	}
	for name, want := range map[string]string{"missing": "succeeded", "completed": "succeeded", "partial": "failed", "upload-uncertain": "failed", "legacy-delivery": "failed", "legacy-manual": "running"} {
		req := httptest.NewRequest(http.MethodGet, "/backup", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Idempotency-Key", ids[name])
		out := httptest.NewRecorder()
		w.ServeHTTP(out, req)
		var record Record
		if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &record) != nil || record.Status != want {
			t.Errorf("%s: want %s, got %d %s", name, want, out.Code, out.Body.String())
		}
	}
	req := httptest.NewRequest(http.MethodGet, "/manage/alerts", nil)
	out := httptest.NewRecorder()
	req.Header.Set("Authorization", "Bearer "+management)
	w.Management(management, nil).ServeHTTP(out, req)
	var alerts struct {
		Items []struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
		} `json:"items"`
	}
	if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &alerts) != nil {
		t.Fatalf("alerts unavailable: %d %s", out.Code, out.Body.String())
	}
	got := make(map[string]string)
	for _, alert := range alerts.Items {
		got[alert.ID] = alert.Kind
	}
	if len(got) != 4 || got[ids["partial"]] != "failed" || got[ids["upload-uncertain"]] != "failed" ||
		got[ids["legacy-delivery"]] != "failed" || got[ids["legacy-manual"]] != "stalled" {
		t.Fatalf("unexpected alerts: %v", got)
	}
}

func TestStateDirectoryRejectsSecondProcess(t *testing.T) {
	dir := t.TempDir()
	lock, err := LockStateDirectory(dir)
	if err != nil {
		t.Fatal(err)
	}
	if other, err := LockStateDirectory(dir); err == nil {
		other.Close()
		t.Fatal("second worker acquired the same state directory")
	}
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := LockStateDirectory(dir)
	if err != nil {
		t.Fatal(err)
	}
	reopened.Close()
}

func TestUploadPlanIsSavedAtTheUploadBoundary(t *testing.T) {
	plan := UploadPlan{Destinations: []string{"primary:archive", "mirror:archive"}, SHA256: strings.Repeat("a", 64)}
	dir := t.TempDir()
	path := filepath.Join(dir, "accepted.json")
	run := func(ctx context.Context, _ string, beforeUpload func() error) error {
		PlanUpload(ctx, plan)
		if err := beforeUpload(); err != nil {
			return err
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var saved Record
		if err := json.Unmarshal(raw, &saved); err != nil {
			t.Fatal(err)
		}
		if saved.UploadState != uploadStarted || saved.UploadPlan == nil || saved.UploadPlan.SHA256 != plan.SHA256 ||
			!slices.Equal(saved.UploadPlan.Destinations, plan.Destinations) {
			t.Fatalf("upload began without its saved plan: %+v", saved)
		}
		return nil
	}
	w, err := New(strings.Repeat("w", 32), dir, run)
	if err != nil {
		t.Fatal(err)
	}
	record := Record{ID: "accepted", Status: "running", UploadState: uploadPending}
	if err := saveRecord(dir, path, record, true); err != nil {
		t.Fatal(err)
	}
	if finished, err := w.finish(context.Background(), record, path, run); err != nil || finished.Status != "succeeded" {
		t.Fatalf("finish: %+v, %v", finished, err)
	}
}
