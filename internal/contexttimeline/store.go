package contexttimeline

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/lelianto/dbraft/internal/backup"
)

const schema = "dbraft.context/v1"
const maxObject = 8 << 20
const checkpointSuffix = ".checkpoint.json.gz"

var identifier = regexp.MustCompile(`^[a-f0-9]{32}$`)
var gitObject = regexp.MustCompile(`^(?:[a-f0-9]{40}|[a-f0-9]{64})$`)
var taskName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$`)
var monthName = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)

type Store struct{ Root string }

type Event struct {
	ID   string `json:"event_id"`
	Kind string `json:"kind"`
	Text string `json:"text"`
}

type GitState struct {
	Head        string   `json:"head"`
	Branch      string   `json:"branch"`
	Paths       []string `json:"paths,omitempty"`
	Fingerprint string   `json:"fingerprint"`
	Unstable    bool     `json:"workspace_unstable,omitempty"`
}

type Checkpoint struct {
	Schema     string    `json:"schema"`
	ID         string    `json:"checkpoint_id"`
	Project    string    `json:"project_id"`
	Worktree   string    `json:"worktree_id"`
	Task       string    `json:"task"`
	Source     string    `json:"source"`
	Parent     string    `json:"parent,omitempty"`
	CapturedAt time.Time `json:"captured_at"`
	GitState
	Label      string    `json:"label,omitempty"`
	Goal       string    `json:"goal,omitempty"`
	Next       string    `json:"next,omitempty"`
	EventCount int       `json:"event_count"`
	Partial    bool      `json:"partial_tail,omitempty"`
	Gap        bool      `json:"history_gap,omitempty"`
	Segment    string    `json:"segment_id,omitempty"`
	Run        *LocalRun `json:"run,omitempty"`
}

// Each local batch publishes the events and their read cursor together.
type batch struct {
	Checkpoint
	Events []Event `json:"events,omitempty"`
	Cursor *cursor `json:"cursor,omitempty"`
	Local  bool    `json:"local_run,omitempty"`
}

type jsonSource []byte

func (s jsonSource) Export(ctx context.Context, w io.Writer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	_, err := w.Write(s)
	return err
}

func randomID() (string, error) {
	var raw [16]byte
	_, err := rand.Read(raw[:])
	return hex.EncodeToString(raw[:]), err
}

func digest(raw []byte) string {
	hash := sha256.Sum256(raw)
	return hex.EncodeToString(hash[:])
}

func (s Store) project(id string) (string, error) {
	if !identifier.MatchString(id) || !filepath.IsAbs(s.Root) {
		return "", errors.New("expected a project ID and an absolute context state directory")
	}
	return filepath.Join(s.Root, id), nil
}

func (s Store) CheckScope(project, task, worktree string) error {
	if (task != "" && !taskName.MatchString(task)) || (worktree != "" && !identifier.MatchString(worktree)) {
		return errors.New("invalid context task or worktree scope")
	}
	dir, err := s.project(project)
	if err != nil {
		return err
	}
	return checkPrivateDir(dir)
}

func (s Store) Init() (string, error) {
	id, err := randomID()
	if err != nil {
		return "", err
	}
	_, err = s.prepare(id)
	return id, err
}

// Projects lists IDs for private projects in this store without opening evidence.
func (s Store) Projects(ctx context.Context) ([]string, error) {
	ids := []string{}
	if !filepath.IsAbs(s.Root) {
		return nil, errors.New("expected an absolute context state directory")
	}
	if err := checkPrivateDir(s.Root); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ids, nil
		}
		return nil, err
	}
	entries, err := os.ReadDir(s.Root)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if entry.IsDir() && identifier.MatchString(entry.Name()) && checkPrivateDir(filepath.Join(s.Root, entry.Name())) == nil {
			ids = append(ids, entry.Name())
		}
	}
	return ids, nil
}

func (s Store) prepare(project string) (string, error) {
	dir, err := s.project(project)
	if err != nil {
		return "", err
	}
	if err := privateDir(s.Root); err != nil {
		return "", err
	}
	if err := privateDir(dir); err != nil {
		return "", err
	}
	return dir, nil
}

func publish(ctx context.Context, path string, value any) error {
	return publishObject(ctx, path, value, false)
}

func publishBatch(ctx context.Context, dir string, b batch) error {
	return publishObject(ctx, filepath.Join(dir, b.ID+checkpointSuffix), b, true)
}

func publishObject(ctx context.Context, path string, value any, compress bool) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if len(data) > maxObject {
		return errors.New("context object exceeds size limit")
	}
	var source backup.Source = jsonSource(data)
	if compress {
		source = backup.GzipSource{Source: source, Level: 6}
	}
	_, err = backup.Run(ctx, source, path)
	return err
}

func load(path string, dst any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return decodeObject(f, dst)
}

func decodeObject(reader io.Reader, dst any) error {
	data, err := io.ReadAll(io.LimitReader(reader, maxObject+1))
	if err != nil || len(data) > maxObject {
		return errors.New("could not read bounded context object")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if decoder.Decode(dst) != nil || decoder.Decode(new(any)) != io.EOF {
		return errors.New("invalid context object")
	}
	return nil
}

func validateCheckpoint(c Checkpoint, project, id string) error {
	if c.Schema != schema || c.Project != project || c.ID != id || !identifier.MatchString(c.ID) ||
		!identifier.MatchString(c.Worktree) || !taskName.MatchString(c.Task) || !gitObject.MatchString(c.Head) ||
		!validRunCheckpoint(c) ||
		(c.Parent != "" && (!identifier.MatchString(c.Parent) || c.Parent == c.ID)) ||
		c.CapturedAt.IsZero() || c.EventCount < 0 || (c.EventCount > 0) != (c.Segment != "") ||
		(c.Segment != "" && !identifier.MatchString(c.Segment)) {
		return errors.New("invalid checkpoint")
	}
	return nil
}

func readBatch(dir, project, id string) (batch, error) {
	var b batch
	if !identifier.MatchString(id) {
		return b, errors.New("invalid checkpoint ID")
	}
	f, err := os.Open(filepath.Join(dir, id+checkpointSuffix))
	if err != nil {
		return b, err
	}
	defer f.Close()
	reader, err := gzip.NewReader(f)
	if err != nil {
		return b, err
	}
	defer reader.Close()
	if err := decodeObject(reader, &b); err != nil {
		return b, err
	}
	if err := validateCheckpoint(b.Checkpoint, project, id); err != nil {
		return b, err
	}
	if len(b.Events) != b.EventCount {
		return b, errors.New("history_gap: events missing")
	}
	return b, nil
}

func batches(ctx context.Context, dir, project string) ([]batch, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var records []batch
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		id, ok := strings.CutSuffix(entry.Name(), checkpointSuffix)
		if !ok {
			continue
		}
		b, err := readBatch(dir, project, id)
		if err != nil {
			return nil, err
		}
		b.Events = nil
		records = append(records, b)
	}
	sort.Slice(records, func(i, j int) bool {
		if records[i].CapturedAt.Equal(records[j].CapturedAt) {
			return records[i].ID < records[j].ID
		}
		return records[i].CapturedAt.Before(records[j].CapturedAt)
	})
	return records, nil
}

type Hit struct {
	Checkpoint string `json:"checkpoint_id"`
	Task       string `json:"task"`
	Worktree   string `json:"worktree_id"`
	Source     string `json:"source"`
	Event
}

func (s Store) Search(ctx context.Context, project, task, worktree, query string, limit int) ([]Hit, error) {
	query = strings.ToLower(strings.TrimSpace(query))
	if query == "" || len(query) > 256 || limit < 1 || limit > 100 {
		return nil, errors.New("search requires a query of up to 256 bytes and a limit of 1–100")
	}
	dir, err := s.project(project)
	if err != nil {
		return nil, err
	}
	if err := checkPrivateDir(dir); err != nil {
		return nil, err
	}
	records, err := batches(ctx, dir, project)
	if err != nil {
		return nil, err
	}
	hits := make([]Hit, 0, limit)
	for i := len(records) - 1; i >= 0 && len(hits) < limit; i-- {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		c := records[i].Checkpoint
		if (task != "" && c.Task != task) || (worktree != "" && c.Worktree != worktree) || c.EventCount == 0 {
			continue
		}
		b, err := readBatch(dir, project, c.ID)
		if err != nil {
			return nil, err
		}
		for j := len(b.Events) - 1; j >= 0 && len(hits) < limit; j-- {
			event := b.Events[j]
			if strings.Contains(strings.ToLower(event.Text), query) {
				hits = append(hits, Hit{Checkpoint: c.ID, Task: c.Task, Worktree: c.Worktree, Source: c.Source, Event: event})
			}
		}
	}
	return hits, nil
}

func (s Store) Timeline(ctx context.Context, project, task, worktree, source, month string) ([]Checkpoint, error) {
	if month != "" && !monthName.MatchString(month) {
		return nil, errors.New("expected a month in YYYY-MM format")
	}
	dir, err := s.project(project)
	if err != nil {
		return nil, err
	}
	if err := checkPrivateDir(dir); err != nil {
		return nil, err
	}
	records, err := batches(ctx, dir, project)
	if err != nil {
		return nil, err
	}
	out := make([]Checkpoint, 0, len(records))
	for _, b := range records {
		if (task == "" || b.Task == task) && (worktree == "" || b.Worktree == worktree) && (source == "" || b.Source == source) &&
			(month == "" || b.CapturedAt.UTC().Format("2006-01") == month) {
			out = append(out, b.Checkpoint)
		}
	}
	return out, nil
}

type TimelinePage struct {
	Checkpoints []Checkpoint `json:"checkpoints"`
	Months      []string     `json:"months"`
	HasMore     bool         `json:"has_more"`
}

// PageTimeline includes all available months for the task and worktree, even
// when the current agent filter or page has no checkpoints in those months.
func (s Store) PageTimeline(ctx context.Context, project, task, worktree, source, month string, limit, offset int) (TimelinePage, error) {
	if limit < 1 || limit > 100 || offset < 0 {
		return TimelinePage{}, errors.New("invalid checkpoint page")
	}
	if month != "" && !monthName.MatchString(month) {
		return TimelinePage{}, errors.New("expected a month in YYYY-MM format")
	}
	rows, err := s.Timeline(ctx, project, task, worktree, "", "")
	if err != nil {
		return TimelinePage{}, err
	}
	page := TimelinePage{Checkpoints: []Checkpoint{}, Months: []string{}}
	seen := make(map[string]bool)
	for i := len(rows) - 1; i >= 0; i-- {
		row := rows[i]
		rowMonth := row.CapturedAt.UTC().Format("2006-01")
		if !seen[rowMonth] {
			seen[rowMonth] = true
			page.Months = append(page.Months, rowMonth)
		}
		if (source != "" && row.Source != source) || (month != "" && rowMonth != month) {
			continue
		}
		if offset > 0 {
			offset--
		} else if len(page.Checkpoints) < limit {
			page.Checkpoints = append(page.Checkpoints, row)
		} else {
			page.HasMore = true
		}
	}
	return page, nil
}

type Evidence struct {
	Checkpoint
	Events []Event `json:"events"`
}

func (s Store) Show(project, checkpoint, event string) (Evidence, error) {
	dir, err := s.project(project)
	if err != nil {
		return Evidence{}, err
	}
	if err := checkPrivateDir(dir); err != nil {
		return Evidence{}, err
	}
	b, err := readBatch(dir, project, checkpoint)
	if err != nil {
		return Evidence{}, err
	}
	result := Evidence{Checkpoint: b.Checkpoint, Events: b.Events}
	if event == "" {
		return result, nil
	}
	for _, row := range b.Events {
		if row.ID == event {
			result.Events = []Event{row}
			return result, nil
		}
	}
	return Evidence{}, errors.New("event not found in checkpoint")
}

func lock(dir, name string) (func(), error) {
	path := filepath.Join(dir, "."+name+".lock")
	handle, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, fmt.Errorf("context %s lock unavailable: %w", name, err)
	}
	if err := tryLock(handle); err != nil {
		_ = handle.Close()
		return nil, fmt.Errorf("context %s already running or lock unavailable: %w", name, err)
	}
	// Closing the handle releases the lock, including on process exit. Keep
	// the inode so another writer cannot lock a replacement file concurrently.
	return func() { _ = handle.Close() }, nil
}
