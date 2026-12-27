package contexttimeline

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/remote"
	"github.com/lelianto/dbraft/internal/storage"
)

type RemoteOptions struct{ Destination, Recipient, Identity string }

type BackupReport struct {
	Segments    int   `json:"segments_uploaded"`
	Checkpoints int   `json:"checkpoints_uploaded"`
	PlainBytes  int64 `json:"plaintext_bytes"`
	CipherBytes int64 `json:"ciphertext_bytes"`
}

type archiveAttempt struct {
	ID, Hash string
}

type remoteCheckpoint struct {
	Checkpoint
	Object        string `json:"object_id"`
	SegmentObject string `json:"segment_object_id,omitempty"`
}

type remoteSegment struct {
	Schema     string  `json:"schema"`
	Object     string  `json:"object_id"`
	Project    string  `json:"project_id"`
	Checkpoint string  `json:"checkpoint_id"`
	Events     []Event `json:"events"`
}

func (r RemoteOptions) destination(project, kind, month string) string {
	return strings.TrimRight(r.Destination, "/") + "/context-v1/" + project + "/" + kind + "/" + month
}

func (r RemoteOptions) validate() error {
	_, folder, ok := strings.Cut(r.Destination, ":")
	if !ok || strings.Trim(folder, "/") == "" {
		return errors.New("DBRAFT_REMOTE must identify a dedicated named remote folder")
	}
	_, err := storage.NewRcloneBackend(r.Destination)
	return err
}

// A durable attempt binds the object name and ciphertext before remote writes.
// Its separate completion marker avoids re-upload or remote reads on a no-op.
func upload(ctx context.Context, dir, destination, logical, recipient string, value func(string) any) (archiveAttempt, bool, int64, int64, error) {
	key := digest([]byte(destination + "\x00" + logical))[:32]
	complete := filepath.Join(dir, key+".uploaded.json")
	var attempt archiveAttempt
	if err := load(complete, &attempt); err == nil {
		if !identifier.MatchString(attempt.ID) || len(attempt.Hash) != 64 {
			return attempt, false, 0, 0, errors.New("invalid upload receipt")
		}
		return attempt, false, 0, 0, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return attempt, false, 0, 0, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return attempt, false, 0, 0, err
	}
	catalog := remote.Catalog{Destination: destination}
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), key+"-") || !strings.HasSuffix(entry.Name(), ".attempt.json") {
			continue
		}
		if load(filepath.Join(dir, entry.Name()), &attempt) != nil || !identifier.MatchString(attempt.ID) {
			return attempt, false, 0, 0, errors.New("invalid upload attempt")
		}
		m, err := catalog.Verify(ctx, attempt.ID)
		if err == nil && m.SHA256 == attempt.Hash {
			return attempt, false, 0, 0, publish(ctx, complete, attempt)
		}
		if ctx.Err() != nil {
			return attempt, false, 0, 0, ctx.Err()
		}
	}
	id, err := randomID()
	if err != nil {
		return attempt, false, 0, 0, err
	}
	data, err := json.Marshal(value(id))
	if err != nil || len(data) > maxObject {
		return attempt, false, 0, 0, errors.New("invalid or excessive context archive")
	}
	compression := &backup.Compression{Method: "gzip", Level: 6}
	result, err := remote.RunWithOptions(ctx, backup.GzipSource{Source: jsonSource(data), Level: compression.Level}, recipient, destination, id+".age", remote.RunOptions{
		Compression: compression,
		BeforeUploadResult: func(r backup.Result) error {
			attempt = archiveAttempt{ID: id, Hash: r.SHA256}
			return publish(ctx, filepath.Join(dir, key+"-"+id+".attempt.json"), attempt)
		},
	})
	if err != nil {
		return attempt, false, 0, 0, err
	}
	return attempt, true, int64(len(data)), result.Bytes, publish(ctx, complete, attempt)
}

func (s Store) Backup(ctx context.Context, project string, opts RemoteOptions) (BackupReport, error) {
	var report BackupReport
	if err := opts.validate(); err != nil {
		return report, err
	}
	dir, err := s.prepare(project)
	if err != nil {
		return report, err
	}
	unlock, err := lock(dir, "backup")
	if err != nil {
		return report, err
	}
	defer unlock()
	all, err := batches(ctx, dir, project)
	if err != nil {
		return report, err
	}
	for _, b := range all {
		// Cold-imported checkpoints already exist in the selected recovery store.
		if b.Cursor == nil && !b.Local {
			continue
		}
		month := b.CapturedAt.UTC().Format("2006-01")
		var segmentID string
		if b.EventCount != 0 {
			b, err := readBatch(dir, project, b.ID)
			if err != nil {
				return report, err
			}
			attempt, fresh, plain, cipher, err := upload(ctx, dir, opts.destination(project, "segments", month), b.ID, opts.Recipient, func(id string) any {
				return remoteSegment{Schema: schema, Object: id, Project: project, Checkpoint: b.ID, Events: b.Events}
			})
			if err != nil {
				return report, fmt.Errorf("segment upload for %s: %w", b.ID, err)
			}
			segmentID = attempt.ID
			if fresh {
				report.Segments++
				report.PlainBytes += plain
				report.CipherBytes += cipher
			}
		}
		_, fresh, plain, cipher, err := upload(ctx, dir, opts.destination(project, "checkpoints", month), b.ID, opts.Recipient, func(id string) any {
			return remoteCheckpoint{Checkpoint: b.Checkpoint, Object: id, SegmentObject: segmentID}
		})
		if err != nil {
			return report, fmt.Errorf("checkpoint upload for %s: %w", b.ID, err)
		}
		if fresh {
			report.Checkpoints++
			report.PlainBytes += plain
			report.CipherBytes += cipher
		}
	}
	return report, nil
}

func archiveNames(ctx context.Context, destination string) ([]string, error) {
	backend, err := storage.NewRcloneBackend(destination)
	if err != nil {
		return nil, err
	}
	names, err := backend.List(ctx, "")
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool)
	var ids []string
	for _, name := range names {
		if seen[name] {
			return nil, errors.New("archive_unverified: duplicate remote object name")
		}
		seen[name] = true
		if id, ok := strings.CutSuffix(name, ".age.json"); ok && identifier.MatchString(id) {
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func restoreObject(ctx context.Context, dir, destination, id, identity string, value any) error {
	if !identifier.MatchString(id) {
		return errors.New("invalid context object ID")
	}
	stage, err := os.MkdirTemp(dir, ".restore-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	path := filepath.Join(stage, "payload")
	if _, err := (remote.Catalog{Destination: destination}).RestoreBounded(ctx, id, identity, path, maxObject); err != nil {
		return fmt.Errorf("archive_unverified: %w", err)
	}
	return load(path, value)
}

type PullReport struct {
	Imported int      `json:"checkpoints_imported"`
	Gaps     []string `json:"unavailable_objects"`
}

func (s Store) Pull(ctx context.Context, project, month string, opts RemoteOptions) (PullReport, error) {
	report := PullReport{Gaps: []string{}}
	if !monthName.MatchString(month) || opts.Identity == "" {
		return report, errors.New("pull requires a month (YYYY-MM) and identity file")
	}
	if err := opts.validate(); err != nil {
		return report, err
	}
	dir, err := s.prepare(project)
	if err != nil {
		return report, err
	}
	unlock, err := lock(dir, "capture")
	if err != nil {
		return report, err
	}
	defer unlock()
	checkpoints := opts.destination(project, "checkpoints", month)
	segments := opts.destination(project, "segments", month)
	ids, err := archiveNames(ctx, checkpoints)
	if err != nil {
		return report, err
	}
	segmentIDs, err := archiveNames(ctx, segments)
	if err != nil {
		return report, err
	}
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		var c remoteCheckpoint
		err := restoreObject(ctx, dir, checkpoints, id, opts.Identity, &c)
		if err != nil || c.Object != id || validateCheckpoint(c.Checkpoint, project, c.ID) != nil ||
			c.CapturedAt.UTC().Format("2006-01") != month || (c.EventCount > 0) != (c.SegmentObject != "") ||
			(c.EventCount > 0 && c.Segment != c.ID) {
			report.Gaps = append(report.Gaps, id)
			continue
		}
		var segment remoteSegment
		if c.SegmentObject != "" {
			if !slices.Contains(segmentIDs, c.SegmentObject) ||
				restoreObject(ctx, dir, segments, c.SegmentObject, opts.Identity, &segment) != nil ||
				segment.Schema != schema || segment.Object != c.SegmentObject || segment.Project != project ||
				segment.Checkpoint != c.ID || len(segment.Events) != c.EventCount || !validEvents(segment.Events) {
				report.Gaps = append(report.Gaps, id)
				continue
			}
		}
		if existing, err := readBatch(dir, project, c.ID); err == nil {
			a, _ := json.Marshal(existing.Checkpoint)
			b, _ := json.Marshal(c.Checkpoint)
			if string(a) != string(b) || !slices.Equal(existing.Events, segment.Events) {
				report.Gaps = append(report.Gaps, id)
			}
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return report, err
		}
		if err := publishBatch(ctx, dir, batch{Checkpoint: c.Checkpoint, Events: segment.Events}); err != nil {
			return report, err
		}
		report.Imported++
	}
	if err := ctx.Err(); err != nil {
		return report, err
	}
	if len(report.Gaps) > 0 {
		return report, errors.New("history_gap: one or more remote checkpoint objects are unavailable or unverified")
	}
	return report, nil
}

func validEvents(events []Event) bool {
	seen := make(map[string]bool)
	for _, event := range events {
		if seen[event.ID] || !identifier.MatchString(event.ID) || event.Text == "" || len(event.Text) > 3000 {
			return false
		}
		switch event.Kind {
		case "user", "assistant", "compaction", "tool call (reported by agent)", "tool result (reported by agent)":
		default:
			return false
		}
		seen[event.ID] = true
	}
	return true
}
