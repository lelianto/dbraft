package worker

import (
	"cmp"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // Tier boundaries need zones on hosts without a zone database.

	"github.com/lelianto/dbraft/internal/remote"
	"github.com/lelianto/dbraft/internal/retention"
)

type Catalog interface {
	List(context.Context) ([]string, error)
	Verify(context.Context, string) (remote.Manifest, error)
	Quota(context.Context) (any, error)
}

type retentionCatalog interface {
	Catalog
	Delete(context.Context, string) error
}

// Variables so tests can shorten them.
var (
	managementTimeout    = 5 * time.Minute
	integrityScanTimeout = 30 * time.Minute
)

// Management serves private control-plane requests with an independent credential.
func (w *Worker) Management(token string, catalog Catalog) http.Handler {
	expensive := make(chan struct{}, 1)
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Cache-Control", "no-store")
		rw.Header().Set("Content-Type", "application/json")
		if len(token) < 32 || token == w.token || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			managementJSON(rw, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			return
		}

		query := r.URL.Query()
		ctx, cancel := context.WithTimeout(r.Context(), managementTimeout)
		defer cancel()
		var data any
		var err error
		switch {
		case r.Method == "POST" && r.URL.Path == "/manage/drain":
			if !w.mu.TryLock() {
				managementJSON(rw, http.StatusConflict, map[string]string{"error": "Backup is running"})
				return
			}
			w.drained.Store(true)
			w.mu.Unlock()
			data = map[string]bool{"drained": true}
		case r.Method == "GET" && r.URL.Path == "/manage/history":
			data, err = w.records(ctx)
		case r.Method == "GET" && r.URL.Path == "/manage/calendar":
			w.serveCalendar(ctx, rw, query)
			return
		case r.Method == "GET" && r.URL.Path == "/manage/restore-drills":
			data, err = w.RestoreDrills()
		case r.Method == "GET" && r.URL.Path == "/manage/alerts":
			var records []Record
			records, err = w.records(ctx)
			if err == nil {
				items := backupAlerts(records, time.Now())
				if report, reportErr := w.LastIntegrityReport(); reportErr == nil && report != nil {
					items = mergeAlerts(items, integrityAlerts(report))
				}
				if history, historyErr := w.RestoreDrills(); historyErr == nil {
					items = mergeAlerts(items, restoreDrillAlerts(history.Runs))
				}
				data = map[string]any{"items": items}
			}
		case r.Method == "GET" && r.URL.Path == "/manage/integrity":
			var report *remote.ScanReport
			report, err = w.LastIntegrityReport()
			if err == nil {
				data = map[string]any{"available": report != nil, "report": report}
			}
		case r.Method == "POST" && r.URL.Path == "/manage/integrity/scan":
			limit := remote.DefaultScanLimit
			if raw := query.Get("limit"); raw != "" {
				var parsed int
				parsed, err = strconv.Atoi(raw)
				if err != nil || parsed < 1 || parsed > remote.MaxScanLimit {
					managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid scan limit"})
					return
				}
				limit = parsed
			}
			select {
			case expensive <- struct{}{}:
				defer func() { <-expensive }()
			default:
				managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Verification already running"})
				return
			}
			// A full scan can outlast the default management deadline.
			var stop context.CancelFunc
			ctx, stop = context.WithTimeout(r.Context(), integrityScanTimeout)
			defer stop()
			var report remote.ScanReport
			report, err = w.RunIntegrityScan(ctx, catalog, limit)
			if errors.Is(err, ErrWorkerBusy) {
				managementJSON(rw, http.StatusConflict, map[string]string{"error": "Backup is running"})
				return
			}
			if err != nil {
				managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Integrity scan unavailable"})
				return
			}
			data = report
		case r.Method == "GET" && r.URL.Path == "/manage/backup-freshness":
			w.serveBackupFreshness(ctx, rw, query.Get("maxAgeSeconds"))
			return
		case r.Method == "GET" && r.URL.Path == "/manage/storage":
			quotaCtx, stop := context.WithTimeout(ctx, 15*time.Second)
			defer stop()
			if describer, ok := catalog.(interface {
				StorageDestination(context.Context) (any, error)
			}); ok && query.Get("view") == "destination" {
				data, err = describer.StorageDestination(quotaCtx)
			} else {
				data, err = catalog.Quota(quotaCtx)
			}
		case r.Method == "GET" && r.URL.Path == "/manage/recovery":
			var ids []string
			ids, err = catalog.List(ctx)
			slices.Sort(ids)
			data = map[string]any{"items": ids}
		case r.Method == "POST" && (r.URL.Path == "/manage/recovery" || r.URL.Path == "/manage/retention" || r.URL.Path == "/manage/retention/delete"):
			select {
			case expensive <- struct{}{}:
				defer func() { <-expensive }()
			default:
				managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Verification already running"})
				return
			}
			if r.URL.Path == "/manage/recovery" {
				id := query.Get("id")
				if !idPattern.MatchString(id) {
					managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid backup ID"})
					return
				}
				var manifest remote.Manifest
				manifest, err = catalog.Verify(ctx, id)
				if errors.Is(err, remote.ErrUnverified) && ctx.Err() == nil {
					managementJSON(rw, http.StatusUnprocessableEntity, map[string]string{"error": "Backup could not be verified"})
					return
				}
				data = map[string]any{"verified": true, "manifest": manifest}
			} else {
				policy, ok := retentionPolicy(query)
				if !ok {
					managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid policy"})
					return
				}
				if r.URL.Path == "/manage/retention/delete" {
					w.applyRetention(ctx, rw, r, catalog, policy)
					return
				}
				data, err = w.dryRun(ctx, catalog, policy)
			}
		default:
			managementJSON(rw, http.StatusNotFound, map[string]string{"error": "Unknown management operation"})
			return
		}
		if err != nil || ctx.Err() != nil {
			managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Management data unavailable"})
			return
		}
		managementJSON(rw, http.StatusOK, data)
	})
}

func (w *Worker) serveBackupFreshness(ctx context.Context, rw http.ResponseWriter, maxAgeSeconds string) {
	seconds, err := strconv.Atoi(maxAgeSeconds)
	if err != nil || seconds < 1 || seconds > 365*24*60*60 {
		managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid maxAgeSeconds"})
		return
	}
	records, err := w.records(ctx)
	if err != nil || ctx.Err() != nil {
		managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Management data unavailable"})
		return
	}
	now := time.Now()
	var latest Record
	for _, record := range records {
		if record.Status == "succeeded" && recoverableExecution(record) &&
			!record.Finished.Before(record.Started) && !record.Finished.After(now) &&
			record.Started.After(latest.Started) {
			latest = record
		}
	}
	if latest.ID == "" {
		managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"status": "missing"})
		return
	}
	status, code := "fresh", http.StatusOK
	if now.Sub(latest.Started) > time.Duration(seconds)*time.Second {
		status, code = "stale", http.StatusServiceUnavailable
	}
	managementJSON(rw, code, map[string]any{"status": status, "id": latest.ID, "started": latest.Started, "finished": latest.Finished})
}

func managementJSON(w http.ResponseWriter, status int, value any) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (w *Worker) records(ctx context.Context) ([]Record, error) {
	records := make([]Record, 0)
	err := w.visitRecords(ctx, func(rec Record) { records = append(records, rec) })
	slices.SortFunc(records, func(a, b Record) int { return cmp.Compare(a.ID, b.ID) })
	return records, err
}

func (w *Worker) visitRecords(ctx context.Context, visit func(Record)) error {
	dir, err := os.Open(w.dir)
	if err != nil {
		return err
	}
	defer dir.Close()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := dir.ReadDir(100)
		if len(entries) == 0 && (err == nil || errors.Is(err, io.EOF)) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			id, ok := strings.CutSuffix(entry.Name(), ".json")
			if !ok || !idPattern.MatchString(id) || !entry.Type().IsRegular() {
				continue
			}
			data, err := os.ReadFile(filepath.Join(w.dir, entry.Name()))
			if err != nil {
				return err
			}
			var rec Record
			if json.Unmarshal(data, &rec) == nil && rec.ID == id && !rec.Started.IsZero() &&
				(rec.Status == "running" || rec.Status == "failed" || rec.Status == "succeeded") {
				visit(rec)
			}
		}
	}
}

type retentionPreview struct {
	Candidates    []string `json:"candidates"`
	Unverified    []string `json:"unverified"`
	VerifiedCount int      `json:"verifiedCount"`
	DryRun        bool     `json:"dryRun"`
	// GFS confirms that this worker applied the tiers it was sent.
	GFS  bool         `json:"gfs"`
	Kept []keptBackup `json:"kept"`
}

type keptBackup struct {
	ID      string    `json:"id"`
	Created time.Time `json:"created"`
	Reasons []string  `json:"reasons"`
}

// Upper bounds for the daily, weekly, monthly and yearly keep counts.
var maxTierKeep = map[string]int{"daily": 366, "weekly": 260, "monthly": 120, "yearly": 50}

// retentionPolicy reads the policy from the query. Tier parameters are all or
// nothing, so a truncated policy cannot fall back to the weaker age rule.
func retentionPolicy(query url.Values) (retention.Policy, bool) {
	days, _ := strconv.Atoi(query.Get("days"))
	minKeep, _ := strconv.Atoi(query.Get("minKeep"))
	policy := retention.Policy{MaxAge: time.Duration(days) * 24 * time.Hour, MinKeep: minKeep}
	if days < 1 || days > 3650 || minKeep < 2 || minKeep > 1000 {
		return policy, false
	}
	tiered := query.Has("timezone")
	for name := range maxTierKeep {
		tiered = tiered || query.Has(name)
	}
	if !tiered {
		return policy, true
	}
	total := 0
	for name, target := range map[string]*int{"daily": &policy.Tiers.Daily, "weekly": &policy.Tiers.Weekly,
		"monthly": &policy.Tiers.Monthly, "yearly": &policy.Tiers.Yearly} {
		count, err := strconv.Atoi(query.Get(name))
		if err != nil || count < 0 || count > maxTierKeep[name] {
			return policy, false
		}
		*target = count
		total += count
	}
	name := query.Get("timezone")
	zone, err := time.LoadLocation(name)
	if err != nil || name == "" || name == "Local" || total == 0 {
		return policy, false
	}
	policy.Tiers.Zone = zone
	return policy, true
}

func (w *Worker) dryRun(ctx context.Context, catalog Catalog, policy retention.Policy) (retentionPreview, error) {
	history, err := w.restoreDrillSnapshot()
	if err != nil {
		return retentionPreview{}, err
	}
	if history.LastSuccess != nil {
		policy.LastRestored = history.LastSuccess.BackupID
	}
	ids, err := catalog.List(ctx)
	if err != nil {
		return retentionPreview{}, err
	}
	slices.Sort(ids)
	entries := make([]retention.Entry, 0, len(ids))
	unverified := make([]string, 0)
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return retentionPreview{}, err
		}
		manifest, err := catalog.Verify(ctx, id)
		if errors.Is(err, remote.ErrUnverified) {
			unverified = append(unverified, id)
			continue
		}
		if err != nil {
			return retentionPreview{}, err
		}
		entries = append(entries, retention.Entry{Path: id, Created: manifest.VerifiedAt, Verified: true})
	}
	decision := retention.Evaluate(entries, time.Now(), policy)
	candidates := decision.Candidates
	if candidates == nil {
		candidates = []string{}
	}
	kept := make([]keptBackup, 0, len(decision.Kept))
	for _, item := range decision.Kept {
		kept = append(kept, keptBackup{item.Path, item.Created, item.Reasons})
	}
	return retentionPreview{Candidates: candidates, Unverified: unverified, VerifiedCount: len(entries), DryRun: true,
		GFS: policy.Tiers.Zone != nil, Kept: kept}, ctx.Err()
}

func (w *Worker) applyRetention(ctx context.Context, rw http.ResponseWriter, r *http.Request, catalog Catalog, policy retention.Policy) {
	var input struct {
		Confirm string
		IDs     []string
		// A worker without tier support rejects this field instead of ignoring the tiers.
		GFS bool
	}
	dec := json.NewDecoder(http.MaxBytesReader(rw, r.Body, 16_384))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&input); err != nil || input.Confirm != "DELETE" || len(input.IDs) < 1 || len(input.IDs) > 100 {
		managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Explicit deletion confirmation and backup IDs required"})
		return
	}
	if input.GFS != (policy.Tiers.Zone != nil) {
		managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Retention tiers do not match the request"})
		return
	}
	seen := make(map[string]bool, len(input.IDs))
	for _, id := range input.IDs {
		if seen[id] || !idPattern.MatchString(id) {
			managementJSON(rw, http.StatusBadRequest, map[string]string{"error": "Invalid deletion selection"})
			return
		}
		seen[id] = true
	}
	deleter, ok := catalog.(retentionCatalog)
	if !ok || !w.mu.TryLock() {
		managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Retention deletion unavailable while the worker is busy"})
		return
	}
	defer w.mu.Unlock()
	if w.drained.Load() {
		managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Worker configuration changing"})
		return
	}
	preview, err := w.dryRun(ctx, catalog, policy)
	if err != nil {
		managementJSON(rw, http.StatusServiceUnavailable, map[string]string{"error": "Retention verification unavailable"})
		return
	}
	for _, id := range input.IDs {
		if !slices.Contains(preview.Candidates, id) {
			managementJSON(rw, http.StatusConflict, map[string]string{"error": "A selected backup is no longer eligible for deletion"})
			return
		}
	}
	deleted := make([]string, 0, len(input.IDs))
	for _, id := range input.IDs {
		if err := deleter.Delete(ctx, id); err != nil {
			managementJSON(rw, http.StatusServiceUnavailable, map[string]any{"error": "Remote deletion stopped. Refresh the inventory before retrying.", "deleted": deleted, "unresolved": id})
			return
		}
		deleted = append(deleted, id)
	}
	managementJSON(rw, http.StatusOK, map[string]any{"deleted": deleted})
}

type backupAlert struct {
	ID    string    `json:"id"`
	Kind  string    `json:"kind"`
	Since time.Time `json:"since"`
	// Destinations names the storage destinations that failed, when known.
	Destinations []string `json:"destinations,omitempty"`
}

func backupAlerts(records []Record, now time.Time) []backupAlert {
	items := make([]backupAlert, 0)
	for _, record := range records {
		deadline := record.Started.Add(executionTimeout)
		if record.Deadline != nil {
			deadline = *record.Deadline
		}
		switch {
		case record.Status == "failed" && record.Finished.After(now.Add(-24*time.Hour)):
			alert := backupAlert{ID: record.ID, Kind: "failed", Since: record.Finished}
			for _, destination := range record.Destinations {
				if destination.Status != "verified" {
					alert.Destinations = append(alert.Destinations, destination.Destination)
				}
			}
			items = append(items, alert)
		case record.Status == "running" && !deadline.After(now):
			items = append(items, backupAlert{ID: record.ID, Kind: "stalled", Since: record.Started})
		}
	}
	slices.SortFunc(items, func(a, b backupAlert) int {
		if order := b.Since.Compare(a.Since); order != 0 {
			return order
		}
		return cmp.Compare(a.ID, b.ID)
	})
	return items[:min(len(items), 50)]
}

func integrityAlerts(report *remote.ScanReport) []backupAlert {
	items := make([]backupAlert, 0, len(report.Issues))
	for _, issue := range report.Issues {
		id := issue.BackupID
		if id == "" {
			id = issue.Object
		}
		items = append(items, backupAlert{ID: id, Kind: "integrity-" + issue.Kind, Since: report.ScannedAt})
	}
	return items
}

// restoreDrillAlerts reports the latest finished drill when it failed, was
// missed, or succeeded outside a configured recovery objective. A drill in
// progress does not clear the previous result.
func restoreDrillAlerts(runs []RestoreDrillRun) []backupAlert {
	if len(runs) > 0 && runs[0].Status == "running" {
		runs = runs[1:]
	}
	if len(runs) == 0 {
		return nil
	}
	run := runs[0]
	id := "drill-" + run.Slot.Format(slotLayout)
	switch run.Status {
	case "failed", "missed":
		return []backupAlert{{ID: id, Kind: "restore-drill-" + run.Status, Since: run.Finished}}
	case "succeeded":
		items := make([]backupAlert, 0, len(run.Exceeded))
		for _, objective := range run.Exceeded {
			items = append(items, backupAlert{ID: id + "-" + objective, Kind: "restore-drill-" + objective + "-exceeded", Since: run.Finished})
		}
		return items
	}
	return nil
}

func mergeAlerts(primary, secondary []backupAlert) []backupAlert {
	items := append(append([]backupAlert{}, primary...), secondary...)
	slices.SortFunc(items, func(a, b backupAlert) int {
		if order := b.Since.Compare(a.Since); order != 0 {
			return order
		}
		return cmp.Compare(a.ID, b.ID)
	})
	return items[:min(len(items), 50)]
}
