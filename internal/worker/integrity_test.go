package worker

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/remote"
)

type scanCatalog struct {
	report remote.ScanReport
	err    error
	calls  int
	delay  time.Duration
}

func (c *scanCatalog) List(context.Context) ([]string, error) { return nil, nil }
func (c *scanCatalog) Verify(context.Context, string) (remote.Manifest, error) {
	return remote.Manifest{}, remote.ErrUnverified
}
func (c *scanCatalog) Quota(context.Context) (any, error) { return nil, nil }
func (c *scanCatalog) Scan(_ context.Context, _ remote.ScanOptions) (remote.ScanReport, error) {
	c.calls++
	time.Sleep(c.delay)
	return c.report, c.err
}

func TestIntegrityScanEndpointAndPersistence(t *testing.T) {
	workerToken, managementToken := strings.Repeat("w", 32), strings.Repeat("m", 32)
	dir := t.TempDir()
	w, err := New(workerToken, dir, func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	scannedAt := time.Now().UTC().Truncate(time.Second)
	catalog := &scanCatalog{report: remote.ScanReport{
		Destination: "fixture:backups/db",
		ScannedAt:   scannedAt,
		Scanned:     1,
		Healthy:     []string{},
		Issues: []remote.ScanIssue{{
			BackupID: "bad", Object: "bad.age", Kind: "checksum-mismatch",
			Detail: "archive size or SHA-256 differs from the signed manifest",
		}},
	}}
	handler := w.Management(managementToken, catalog)
	call := func(method, url string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, url, nil)
		req.Header.Set("Authorization", "Bearer "+managementToken)
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		return out
	}

	out := call(http.MethodGet, "/manage/integrity")
	if out.Code != 200 {
		t.Fatalf("initial integrity status returned %d: %s", out.Code, out.Body)
	}
	var initial struct {
		Available bool
		Report    *remote.ScanReport
	}
	if err := json.Unmarshal(out.Body.Bytes(), &initial); err != nil || initial.Available || initial.Report != nil {
		t.Fatalf("unexpected initial state: %s (%v)", out.Body, err)
	}

	if out = call(http.MethodPost, "/manage/integrity/scan?limit=0"); out.Code != 400 || catalog.calls != 0 {
		t.Fatalf("invalid limit accepted: %d %s", out.Code, out.Body)
	}
	out = call(http.MethodPost, "/manage/integrity/scan?limit=5")
	if out.Code != 200 || catalog.calls != 1 {
		t.Fatalf("scan failed: %d %s", out.Code, out.Body)
	}
	var report remote.ScanReport
	if err := json.Unmarshal(out.Body.Bytes(), &report); err != nil || len(report.Issues) != 1 ||
		report.Issues[0].Kind != "checksum-mismatch" || report.Issues[0].BackupID != "bad" {
		t.Fatalf("unexpected scan response: %s (%v)", out.Body, err)
	}

	out = call(http.MethodGet, "/manage/integrity")
	if out.Code != 200 {
		t.Fatalf("stored integrity status returned %d: %s", out.Code, out.Body)
	}
	var stored struct {
		Available bool
		Report    *remote.ScanReport
	}
	if err := json.Unmarshal(out.Body.Bytes(), &stored); err != nil || !stored.Available || stored.Report == nil ||
		stored.Report.Scanned != 1 || len(stored.Report.Issues) != 1 {
		t.Fatalf("stored report mismatch: %s (%v)", out.Body, err)
	}

	out = call(http.MethodGet, "/manage/alerts")
	if out.Code != 200 || !strings.Contains(out.Body.String(), `"integrity-checksum-mismatch"`) ||
		!strings.Contains(out.Body.String(), `"bad"`) {
		t.Fatalf("integrity alert missing: %d %s", out.Code, out.Body)
	}

	w.mu.Lock()
	out = call(http.MethodPost, "/manage/integrity/scan")
	w.mu.Unlock()
	if out.Code != http.StatusConflict || catalog.calls != 1 {
		t.Fatalf("busy worker accepted a scan: %d %s", out.Code, out.Body)
	}

	reloaded, err := New(workerToken, dir, func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	persisted, err := reloaded.LastIntegrityReport()
	if err != nil || persisted == nil || persisted.Scanned != 1 || persisted.Issues[0].BackupID != "bad" {
		t.Fatalf("report did not survive worker restart: %+v, %v", persisted, err)
	}
}

func TestIntegrityScanOutlastsDefaultManagementDeadline(t *testing.T) {
	previous := managementTimeout
	managementTimeout = 20 * time.Millisecond
	defer func() { managementTimeout = previous }()
	w, err := New(strings.Repeat("w", 32), t.TempDir(), func(context.Context, string, func() error) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("m", 32)
	req := httptest.NewRequest(http.MethodPost, "/manage/integrity/scan", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	out := httptest.NewRecorder()
	w.Management(token, &scanCatalog{delay: 80 * time.Millisecond}).ServeHTTP(out, req)
	if out.Code != http.StatusOK {
		t.Fatalf("completed scan returned %d: %s", out.Code, out.Body)
	}
}
