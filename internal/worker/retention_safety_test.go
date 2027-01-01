package worker

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/protection"
)

// The RT tests map to the retention safety scenarios in docs/validation.md.

const ageQuery = "/manage/retention?days=1&minKeep=2"
const ageDelete = "/manage/retention/delete?days=1&minKeep=2"

func ageCatalog() *datedCatalog {
	now := time.Now()
	return &datedCatalog{created: map[string]time.Time{
		"new": now.Add(-time.Hour), "second": now.Add(-2 * time.Hour),
		"old-1": now.AddDate(0, 0, -10), "old-2": now.AddDate(0, 0, -20), "old-3": now.AddDate(0, 0, -30),
	}}
}

func managementCall(t *testing.T, w *Worker, catalog Catalog) func(path, body string) *httptest.ResponseRecorder {
	t.Helper()
	token := strings.Repeat("m", 32)
	handler := w.Management(token, catalog)
	return func(path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		return out
	}
}

func idleWorker(t *testing.T) *Worker {
	t.Helper()
	w, err := New(strings.Repeat("w", 32), t.TempDir(), func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	return w
}

func previewCandidates(t *testing.T, call func(path, body string) *httptest.ResponseRecorder) []string {
	t.Helper()
	out := call(ageQuery, "")
	var preview retentionPreview
	if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &preview) != nil || !preview.DryRun {
		t.Fatalf("preview failed: %d %s", out.Code, out.Body)
	}
	slices.Sort(preview.Candidates)
	return preview.Candidates
}

func TestRT03DryRunNeverDeletes(t *testing.T) {
	catalog := ageCatalog()
	call := managementCall(t, idleWorker(t), catalog)
	for range 3 {
		if got := previewCandidates(t, call); !slices.Equal(got, []string{"old-1", "old-2", "old-3"}) {
			t.Fatalf("candidates %v", got)
		}
	}
	// A dry run with a deletion body is still only a preview.
	if out := call(ageQuery, `{"confirm":"DELETE","ids":["old-3"]}`); out.Code != 200 {
		t.Fatalf("preview with body: %d %s", out.Code, out.Body)
	}
	if len(catalog.deleted) != 0 || len(catalog.created) != 5 {
		t.Fatalf("dry run deleted %v", catalog.deleted)
	}
}

func TestRT04UnverifiedBackupCannotBeSelected(t *testing.T) {
	catalog := ageCatalog()
	call := managementCall(t, idleWorker(t), catalog)
	for _, body := range []string{
		`{"confirm":"DELETE","ids":["tampered"]}`,
		`{"confirm":"DELETE","ids":["old-3","tampered"]}`,
	} {
		if out := call(ageDelete, body); out.Code != http.StatusConflict {
			t.Errorf("%s: %d %s", body, out.Code, out.Body)
		}
	}
	if len(catalog.deleted) != 0 {
		t.Fatalf("deleted %v", catalog.deleted)
	}
}

func TestRT05BackupInUseBlocksDeletion(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	w, err := New(strings.Repeat("w", 32), t.TempDir(), func(context.Context, string, func() error) error {
		close(started)
		<-release
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan int, 1)
	go func() { done <- request(w, strings.Repeat("w", 32), "running").Code }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("backup did not start")
	}
	catalog := ageCatalog()
	call := managementCall(t, w, catalog)
	if out := call(ageDelete, `{"confirm":"DELETE","ids":["old-3"]}`); out.Code != http.StatusServiceUnavailable {
		t.Fatalf("deletion during a running job returned %d %s", out.Code, out.Body)
	}
	close(release)
	if code := <-done; code != http.StatusOK {
		t.Fatalf("backup returned %d", code)
	}
	if len(catalog.deleted) != 0 {
		t.Fatalf("deleted %v while the worker was busy", catalog.deleted)
	}
	if out := call(ageDelete, `{"confirm":"DELETE","ids":["old-3"]}`); out.Code != 200 {
		t.Fatalf("idle deletion returned %d %s", out.Code, out.Body)
	}
}

func TestRT06FailureMidDeletionReportsExactState(t *testing.T) {
	catalog := ageCatalog()
	catalog.failOn = "old-2"
	call := managementCall(t, idleWorker(t), catalog)
	out := call(ageDelete, `{"confirm":"DELETE","ids":["old-1","old-2","old-3"]}`)
	var partial struct {
		Deleted    []string
		Unresolved string
	}
	if out.Code != http.StatusServiceUnavailable || json.Unmarshal(out.Body.Bytes(), &partial) != nil ||
		!slices.Equal(partial.Deleted, []string{"old-1"}) || partial.Unresolved != "old-2" {
		t.Fatalf("partial failure: %d %s", out.Code, out.Body)
	}
	if !slices.Equal(catalog.deleted, []string{"old-1"}) {
		t.Fatalf("deletion continued after a failure: %v", catalog.deleted)
	}
	// The next preview reflects what is really left.
	if got := previewCandidates(t, call); !slices.Equal(got, []string{"old-2", "old-3"}) {
		t.Fatalf("candidates after partial deletion %v", got)
	}
}

func TestRT09ObjectLockIsNotBypassed(t *testing.T) {
	catalog := &lockedCatalog{datedCatalog: ageCatalog(), locked: "old-2"}
	call := managementCall(t, idleWorker(t), catalog)
	out := call(ageDelete, `{"confirm":"DELETE","ids":["old-2","old-3"]}`)
	if out.Code != http.StatusServiceUnavailable || !strings.Contains(out.Body.String(), `"unresolved":"old-2"`) {
		t.Fatalf("locked deletion: %d %s", out.Code, out.Body)
	}
	if catalog.attempts["old-2"] != 1 || len(catalog.deleted) != 0 {
		t.Fatalf("lock was retried or later items deleted: attempts %v, deleted %v", catalog.attempts, catalog.deleted)
	}
	if got := previewCandidates(t, call); !slices.Contains(got, "old-2") {
		t.Fatalf("a locked backup disappeared from the inventory: %v", got)
	}
}

func TestRetentionSelectionCannotBeForged(t *testing.T) {
	catalog := ageCatalog()
	call := managementCall(t, idleWorker(t), catalog)
	for _, tc := range []struct {
		path, body string
		want       int
	}{
		{ageDelete, `{"confirm":"delete","ids":["old-3"]}`, 400},
		{ageDelete, `{"ids":["old-3"]}`, 400},
		{ageDelete, `{"confirm":"DELETE","ids":[]}`, 400},
		{ageDelete, `{"confirm":"DELETE","ids":["../old-3"]}`, 400},
		{ageDelete, `{"confirm":"DELETE","ids":["old-3"],"force":true}`, 400},
		{ageDelete, `{"confirm":"DELETE","ids":["new"]}`, 409},
		{ageDelete, `{"confirm":"DELETE","ids":["missing"]}`, 409},
		// A looser policy in the query cannot make the floor backups eligible.
		{"/manage/retention/delete?days=1&minKeep=1", `{"confirm":"DELETE","ids":["second"]}`, 400},
		{"/manage/retention/delete?days=0&minKeep=2", `{"confirm":"DELETE","ids":["second"]}`, 400},
	} {
		if out := call(tc.path, tc.body); out.Code != tc.want {
			t.Errorf("%s %s: got %d %s, want %d", tc.path, tc.body, out.Code, out.Body, tc.want)
		}
	}
	tooMany := make([]string, 101)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("%q", fmt.Sprint("id-", i))
	}
	if out := call(ageDelete, `{"confirm":"DELETE","ids":[`+strings.Join(tooMany, ",")+`]}`); out.Code != 400 {
		t.Errorf("oversized selection: %d", out.Code)
	}
	if len(catalog.deleted) != 0 {
		t.Fatalf("deleted %v", catalog.deleted)
	}
}

// lockedCatalog refuses to delete one backup the way an Object Lock provider does.
type lockedCatalog struct {
	*datedCatalog
	locked   string
	attempts map[string]int
}

func (c *lockedCatalog) Delete(ctx context.Context, id string) error {
	if c.attempts == nil {
		c.attempts = map[string]int{}
	}
	c.attempts[id]++
	if id == c.locked {
		return fmt.Errorf("provider refused deletion: %w", protection.ErrObjectLocked)
	}
	return c.datedCatalog.Delete(ctx, id)
}
