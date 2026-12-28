package worker

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRestoreDrillHistoryAndAlerts(t *testing.T) {
	dir := t.TempDir()
	newWorker := func() *Worker {
		t.Helper()
		w, err := New(strings.Repeat("w", 32), dir, func(context.Context, string, func() error) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		return w
	}
	w := newWorker()
	now := time.Now().UTC().Truncate(time.Second)
	for _, record := range []Record{
		{ID: "previous", Status: "succeeded", Started: now.Add(-2 * time.Hour), Finished: now.Add(-time.Hour)},
		{ID: "current", Status: "succeeded", Started: now.Add(-30 * time.Minute), Finished: now.Add(-time.Minute)},
		{ID: "incomplete", Status: "running", Started: now},
	} {
		if err := saveRecord(dir, filepath.Join(dir, record.ID+".json"), record, true); err != nil {
			t.Fatal(err)
		}
	}
	calls := 0
	run := func(ctx context.Context, id string) error {
		calls++
		if id != "current" || ctx.Err() != nil {
			t.Fatalf("wrong recovery point: %q", id)
		}
		if calls > 1 {
			return errors.New("sensitive database error")
		}
		return nil
	}
	start := now.Add(-10 * time.Second)
	if err := w.RunRestoreDrill(start, run); err != nil {
		t.Fatal(err)
	}
	w = newWorker()
	if err := w.RunRestoreDrill(start, run); err != nil || calls != 1 {
		t.Fatalf("duplicate slot executed: calls=%d err=%v", calls, err)
	}
	if err := w.RunRestoreDrill(start.Add(time.Second), run); err != nil {
		t.Fatal(err)
	}
	w.mu.Lock()
	err := w.RunRestoreDrill(now, run)
	w.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	history, err := newWorker().RestoreDrills()
	if err != nil || len(history.Runs) != 3 || history.Runs[0].Status != "missed" ||
		history.Runs[1].Status != "failed" || history.LastSuccess == nil ||
		history.LastSuccess.BackupID != "current" || history.LastSuccess.RecoveryPointAgeSeconds < 0 {
		t.Fatalf("unexpected history: %+v, %v", history, err)
	}
	handler := w.Management(strings.Repeat("m", 32), nil)
	for path, want := range map[string]string{"/manage/restore-drills": "\"backupId\":\"current\"", "/manage/alerts": "restore-drill-missed"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+strings.Repeat("m", 32))
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		if out.Code != http.StatusOK || !strings.Contains(out.Body.String(), want) || strings.Contains(out.Body.String(), "sensitive") {
			t.Fatalf("%s: %d %s", path, out.Code, out.Body.String())
		}
	}
}

func TestRetentionKeepsLastSuccessfulRestore(t *testing.T) {
	w, err := New(strings.Repeat("w", 32), t.TempDir(), func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	previous := Record{ID: "restore-proven", Status: "succeeded", Started: now.Add(-10 * 24 * time.Hour), Finished: now.Add(-9 * 24 * time.Hour)}
	if err := saveRecord(w.dir, filepath.Join(w.dir, previous.ID+".json"), previous, true); err != nil {
		t.Fatal(err)
	}
	if err := w.RunRestoreDrill(now, func(context.Context, string) error { return nil }); err != nil {
		t.Fatal(err)
	}
	catalog := &datedCatalog{created: map[string]time.Time{
		"newest": now.Add(-time.Hour), "newer": now.Add(-2 * time.Hour),
		"expired": now.Add(-8 * 24 * time.Hour), previous.ID: previous.Finished,
	}}
	token := strings.Repeat("m", 32)
	handler := w.Management(token, catalog)
	call := func(path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path+"?days=1&minKeep=2", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		return out
	}
	out := call("/manage/retention", "")
	var preview retentionPreview
	if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &preview) != nil ||
		len(preview.Candidates) != 1 || preview.Candidates[0] != "expired" ||
		len(preview.Kept) != 3 || preview.Kept[2].ID != previous.ID ||
		strings.Join(preview.Kept[2].Reasons, ",") != "restore-tested" {
		t.Fatalf("unexpected retention preview: %d %s", out.Code, out.Body)
	}
	out = call("/manage/retention/delete", `{"confirm":"DELETE","ids":["expired","restore-proven"]}`)
	if out.Code != http.StatusConflict || len(catalog.deleted) != 0 {
		t.Fatalf("retention attempted deletion: %d %s %v", out.Code, out.Body, catalog.deleted)
	}
}
