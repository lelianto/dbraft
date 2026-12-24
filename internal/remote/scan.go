package remote

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/lelianto/dbraft/internal/storage"
)

const (
	DefaultScanLimit = 1000
	MaxScanLimit     = 20000
)

type ScanOptions struct {
	Limit int
}

type ScanIssue struct {
	BackupID string `json:"backupId,omitempty"`
	Object   string `json:"object,omitempty"`
	Kind     string `json:"kind"`
	Detail   string `json:"detail,omitempty"`
}

type ScanReport struct {
	Destination     string      `json:"destination"`
	ScannedAt       time.Time   `json:"scannedAt"`
	Scanned         int         `json:"scanned"`
	Healthy         []string    `json:"healthy"`
	Issues          []ScanIssue `json:"issues"`
	OrphanArchives  []string    `json:"orphanArchives,omitempty"`
	OrphanManifests []string    `json:"orphanManifests,omitempty"`
	Truncated       bool        `json:"truncated,omitempty"`
}

// OK reports whether the scan found no integrity, orphan, or unexpected-object issues.
func (r ScanReport) OK() bool {
	return len(r.Issues) == 0
}

// Scan walks the configured destination and verifies every stored backup pair
// against its signed manifest. It never deletes or modifies remote objects.
func (c Catalog) Scan(ctx context.Context, opts ScanOptions) (ScanReport, error) {
	if err := ctx.Err(); err != nil {
		return ScanReport{}, err
	}
	if !remotePattern.MatchString(c.Destination) {
		return ScanReport{}, errors.New("invalid remote")
	}
	limit := opts.Limit
	if limit == 0 {
		limit = DefaultScanLimit
	}
	if limit < 1 || limit > MaxScanLimit {
		return ScanReport{}, fmt.Errorf("scan limit must be between 1 and %d", MaxScanLimit)
	}
	keys, err := loadManifestKeys()
	if err != nil {
		return ScanReport{}, err
	}
	backend, err := storage.NewRcloneBackend(c.Destination)
	if err != nil {
		return ScanReport{}, err
	}
	objects, err := backend.List(ctx, "")
	if err != nil {
		return ScanReport{}, err
	}

	report := ScanReport{
		Destination: c.Destination,
		ScannedAt:   time.Now().UTC(),
		Healthy:     []string{},
		Issues:      []ScanIssue{},
	}
	archives := make(map[string]string)
	manifests := make(map[string]string)
	for _, object := range objects {
		if err := ctx.Err(); err != nil {
			return ScanReport{}, err
		}
		if id, ok := strings.CutSuffix(object, ".age"); ok && backupID.MatchString(id) {
			archives[id] = object
			continue
		}
		if id, ok := strings.CutSuffix(object, ".age.json"); ok && backupID.MatchString(id) {
			manifests[id] = object
			continue
		}
		report.Issues = append(report.Issues, ScanIssue{
			Object: object,
			Kind:   "unexpected-object",
			Detail: "object is not a DBRaft archive or manifest",
		})
	}

	ids := make([]string, 0, len(archives)+len(manifests))
	seen := make(map[string]bool, len(archives)+len(manifests))
	for id := range archives {
		seen[id] = true
		ids = append(ids, id)
	}
	for id := range manifests {
		if !seen[id] {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	if len(ids) > limit {
		ids = ids[:limit]
		report.Truncated = true
	}

	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return ScanReport{}, err
		}
		report.Scanned++
		archive, hasArchive := archives[id]
		manifestObject, hasManifest := manifests[id]
		switch {
		case !hasManifest:
			report.OrphanArchives = append(report.OrphanArchives, id)
			report.Issues = append(report.Issues, ScanIssue{
				BackupID: id, Object: archive, Kind: "missing-manifest",
				Detail: "archive has no signed manifest",
			})
			continue
		case !hasArchive:
			report.OrphanManifests = append(report.OrphanManifests, id)
			report.Issues = append(report.Issues, ScanIssue{
				BackupID: id, Object: manifestObject, Kind: "missing-archive",
				Detail: "signed manifest has no archive",
			})
			continue
		}

		if issue := scanVerifyPair(ctx, backend, keys, id, archive, manifestObject); issue != nil {
			report.Issues = append(report.Issues, *issue)
			continue
		}
		report.Healthy = append(report.Healthy, id)
	}
	// An interrupted read looks like an unreadable object; do not report it as one.
	if err := ctx.Err(); err != nil {
		return ScanReport{}, err
	}
	return report, nil
}

func scanVerifyPair(ctx context.Context, backend *storage.RcloneBackend, keys manifestKeys, id, archiveKey, manifestKey string) *ScanIssue {
	reader, err := backend.Get(ctx, manifestKey)
	if err != nil {
		return &ScanIssue{BackupID: id, Object: manifestKey, Kind: "unreadable", Detail: "manifest could not be read"}
	}
	raw, readErr := io.ReadAll(io.LimitReader(reader, storage.MaxManifestBytes+1))
	_ = reader.Close()
	if readErr != nil || len(raw) > storage.MaxManifestBytes {
		return &ScanIssue{BackupID: id, Object: manifestKey, Kind: "unreadable", Detail: "manifest could not be read"}
	}
	var manifest Manifest
	if err := json.Unmarshal(raw, &manifest); err != nil || !validArchiveManifest(manifest) || manifest.VerifiedAt.IsZero() || manifest.VerifiedAt.After(time.Now().UTC()) {
		return &ScanIssue{BackupID: id, Object: manifestKey, Kind: "invalid-manifest", Detail: "manifest failed structural validation"}
	}
	target, err := backend.ObjectPath(archiveKey)
	if err != nil || manifest.Path != target {
		return &ScanIssue{BackupID: id, Object: manifestKey, Kind: "invalid-manifest", Detail: "manifest path does not match destination object"}
	}
	if err := keys.authenticate(manifest); err != nil {
		return &ScanIssue{BackupID: id, Object: manifestKey, Kind: "signature-invalid", Detail: "manifest signature is not valid for the configured key"}
	}

	archive, err := backend.Get(ctx, archiveKey)
	if err != nil {
		kind := "unreadable"
		if errors.Is(err, storage.ErrNotFound) {
			kind = "missing-archive"
		}
		return &ScanIssue{BackupID: id, Object: archiveKey, Kind: kind, Detail: "archive could not be read"}
	}
	hash := sha256.New()
	counted := &counter{w: hash}
	_, copyErr := io.Copy(counted, archive)
	_ = archive.Close()
	if copyErr != nil {
		return &ScanIssue{BackupID: id, Object: archiveKey, Kind: "unreadable", Detail: "archive could not be read"}
	}
	if counted.n != manifest.Bytes || hex.EncodeToString(hash.Sum(nil)) != manifest.SHA256 {
		return &ScanIssue{BackupID: id, Object: archiveKey, Kind: "checksum-mismatch", Detail: "archive size or SHA-256 differs from the signed manifest"}
	}
	return nil
}
