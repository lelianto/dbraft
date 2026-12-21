package worker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/lelianto/dbraft/internal/audit"
	"github.com/lelianto/dbraft/internal/remote"
)

const integrityScanFileName = "integrity-scan.json"

var ErrWorkerBusy = errors.New("worker busy")

type integrityScanner interface {
	Scan(context.Context, remote.ScanOptions) (remote.ScanReport, error)
}

// RunIntegrityScan verifies every stored backup in the catalog and persists
// the latest summary. It shares the worker execution slot so backups and
// retention deletions cannot race the scan.
func (w *Worker) RunIntegrityScan(ctx context.Context, catalog Catalog, limit int) (remote.ScanReport, error) {
	scanner, ok := catalog.(integrityScanner)
	if !ok {
		return remote.ScanReport{}, errors.New("integrity scan unavailable")
	}
	if !w.mu.TryLock() {
		return remote.ScanReport{}, ErrWorkerBusy
	}
	defer w.mu.Unlock()
	if w.drained.Load() || w.context.Err() != nil {
		return remote.ScanReport{}, errors.New("worker configuration changing")
	}
	report, err := scanner.Scan(ctx, remote.ScanOptions{Limit: limit})
	if err != nil {
		audit.Record("worker", "worker.integrity_scan", "remote", audit.OutcomeError, "integrity scan failed")
		return remote.ScanReport{}, err
	}
	if err := w.saveIntegrityReport(report); err != nil {
		return remote.ScanReport{}, err
	}
	outcome := audit.OutcomeSuccess
	if !report.OK() {
		outcome = audit.OutcomeError
	}
	audit.Record("worker", "worker.integrity_scan", "remote", outcome,
		fmt.Sprintf("verified=%d issues=%d", len(report.Healthy), len(report.Issues)))
	return report, nil
}

// RunScheduledIntegrityScan runs one scheduled scan and logs failures without
// interrupting the worker or other schedules.
func (w *Worker) RunScheduledIntegrityScan(at time.Time, catalog Catalog, limit int) {
	ctx, cancel := context.WithTimeout(w.context, executionTimeout)
	defer cancel()
	if _, err := w.RunIntegrityScan(ctx, catalog, limit); err != nil {
		slog.Warn("Scheduled integrity scan skipped or failed", "slot", at.UTC(), "error", err)
	}
}

func (w *Worker) saveIntegrityReport(report remote.ScanReport) error {
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(w.dir, ".integrity-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	path := filepath.Join(w.dir, integrityScanFileName)
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	return syncStateDir(w.dir)
}

// LastIntegrityReport returns the most recent persisted scan report, or nil
// when no scan has been recorded yet.
func (w *Worker) LastIntegrityReport() (*remote.ScanReport, error) {
	raw, err := os.ReadFile(filepath.Join(w.dir, integrityScanFileName))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var report remote.ScanReport
	if err := json.Unmarshal(raw, &report); err != nil {
		return nil, err
	}
	return &report, nil
}
