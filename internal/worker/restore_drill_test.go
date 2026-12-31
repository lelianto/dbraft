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
	if err := w.RunRestoreDrill(start, RestoreDrillObjectives{}, run); err != nil {
		t.Fatal(err)
	}
	w = newWorker()
	if err := w.RunRestoreDrill(start, RestoreDrillObjectives{}, run); err != nil || calls != 1 {
		t.Fatalf("duplicate slot executed: calls=%d err=%v", calls, err)
	}
	if err := w.RunRestoreDrill(start.Add(time.Second), RestoreDrillObjectives{}, run); err != nil {
		t.Fatal(err)
	}
	previousWait := restoreDrillSlotWait
	restoreDrillSlotWait = 10 * time.Millisecond
	defer func() { restoreDrillSlotWait = previousWait }()
	w.mu.Lock()
	err := w.RunRestoreDrill(now, RestoreDrillObjectives{}, run)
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

func drillWorker(t *testing.T, started time.Time) *Worker {
	t.Helper()
	w, err := New(strings.Repeat("w", 32), t.TempDir(), func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	rec := Record{ID: "backup", Status: "succeeded", Started: started, Finished: started.Add(time.Second)}
	if err := saveRecord(w.dir, filepath.Join(w.dir, rec.ID+".json"), rec, true); err != nil {
		t.Fatal(err)
	}
	return w
}

func latestDrill(t *testing.T, w *Worker) RestoreDrillRun {
	t.Helper()
	history, err := w.RestoreDrills()
	if err != nil || len(history.Runs) == 0 {
		t.Fatalf("no drill history: %+v %v", history, err)
	}
	return history.Runs[0]
}

func TestRestoreDrillFailureReasons(t *testing.T) {
	previous := restoreDrillTimeout
	restoreDrillTimeout = 50 * time.Millisecond
	defer func() { restoreDrillTimeout = previous }()
	for name, test := range map[string]struct {
		restore func(context.Context, string) error
		reason  string
	}{
		"classified": {func(context.Context, string) error {
			return RestoreDrillFailure(ReasonValidationFailed, errors.New("secret detail"))
		}, ReasonValidationFailed},
		"joined cleanup": {func(context.Context, string) error {
			return errors.Join(RestoreDrillFailure(ReasonRestoreFailed, nil), RestoreDrillFailure(ReasonCleanupFailed, nil))
		}, ReasonRestoreFailed},
		"unknown reason": {func(context.Context, string) error {
			return RestoreDrillFailure("password=hunter2", nil)
		}, "restore-or-validation-failed"},
		"unclassified": {func(context.Context, string) error { return errors.New("raw error") }, "restore-or-validation-failed"},
		"timeout": {func(ctx context.Context, _ string) error {
			<-ctx.Done()
			return RestoreDrillFailure(ReasonRestoreFailed, ctx.Err())
		}, ReasonTimeout},
	} {
		t.Run(name, func(t *testing.T) {
			w := drillWorker(t, time.Now().Add(-time.Minute))
			if err := w.RunRestoreDrill(time.Now(), RestoreDrillObjectives{}, test.restore); err != nil {
				t.Fatal(err)
			}
			if run := latestDrill(t, w); run.Status != "failed" || run.Reason != test.reason || run.BackupID != "backup" {
				t.Fatalf("want failed %q, got %+v", test.reason, run)
			}
		})
	}
}

func TestRestoreDrillObjectives(t *testing.T) {
	token := strings.Repeat("m", 32)
	alerts := func(w *Worker) string {
		req := httptest.NewRequest(http.MethodGet, "/manage/alerts", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		out := httptest.NewRecorder()
		w.Management(token, nil).ServeHTTP(out, req)
		if out.Code != http.StatusOK {
			t.Fatalf("alerts: %d %s", out.Code, out.Body)
		}
		return out.Body.String()
	}
	slow := func(context.Context, string) error { time.Sleep(20 * time.Millisecond); return nil }

	w := drillWorker(t, time.Now().Add(-30*time.Minute))
	objectives := RestoreDrillObjectives{RecoveryPoint: time.Minute, Duration: time.Millisecond}
	if err := w.RunRestoreDrill(time.Now(), objectives, slow); err != nil {
		t.Fatal(err)
	}
	run := latestDrill(t, w)
	if run.Status != "succeeded" || strings.Join(run.Exceeded, ",") != "rpo,rto" ||
		run.RecoveryPointObjectiveSeconds != 60 || run.RecoveryTimeObjectiveMillis != 1 {
		t.Fatalf("objectives not recorded: %+v", run)
	}
	if body := alerts(w); !strings.Contains(body, "restore-drill-rpo-exceeded") || !strings.Contains(body, "restore-drill-rto-exceeded") {
		t.Fatalf("missing objective alerts: %s", body)
	}

	w = drillWorker(t, time.Now().Add(-30*time.Second))
	objectives = RestoreDrillObjectives{RecoveryPoint: time.Hour, Duration: time.Hour}
	if err := w.RunRestoreDrill(time.Now(), objectives, slow); err != nil {
		t.Fatal(err)
	}
	if run := latestDrill(t, w); run.Status != "succeeded" || len(run.Exceeded) != 0 {
		t.Fatalf("objectives met but flagged: %+v", run)
	}
	if body := alerts(w); strings.Contains(body, "restore-drill") {
		t.Fatalf("unexpected drill alert: %s", body)
	}
}

func TestRestoreDrillWaitsForRunningBackup(t *testing.T) {
	w := drillWorker(t, time.Now().Add(-time.Minute))
	w.mu.Lock()
	time.AfterFunc(50*time.Millisecond, w.mu.Unlock)
	if err := w.RunRestoreDrill(time.Now(), RestoreDrillObjectives{}, func(context.Context, string) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if run := latestDrill(t, w); run.Status != "succeeded" {
		t.Fatalf("drill did not wait for the worker slot: %+v", run)
	}
}

func TestRestoreDrillAlertPersistsDuringNextRun(t *testing.T) {
	w := drillWorker(t, time.Now().Add(-time.Minute))
	alerts := func() string {
		req := httptest.NewRequest(http.MethodGet, "/manage/alerts", nil)
		req.Header.Set("Authorization", "Bearer "+strings.Repeat("m", 32))
		out := httptest.NewRecorder()
		w.Management(strings.Repeat("m", 32), nil).ServeHTTP(out, req)
		return out.Body.String()
	}
	slot := time.Now()
	if err := w.RunRestoreDrill(slot, RestoreDrillObjectives{}, func(context.Context, string) error { return errors.New("failed") }); err != nil {
		t.Fatal(err)
	}
	if err := w.RunRestoreDrill(slot.Add(time.Second), RestoreDrillObjectives{}, func(context.Context, string) error {
		if body := alerts(); !strings.Contains(body, "restore-drill-failed") {
			t.Errorf("alert cleared by a running drill: %s", body)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if body := alerts(); strings.Contains(body, "restore-drill") {
		t.Fatalf("alert remained after a successful drill: %s", body)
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
	if err := w.RunRestoreDrill(now, RestoreDrillObjectives{}, func(context.Context, string) error { return nil }); err != nil {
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
