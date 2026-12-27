package contexttimeline

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const maxTranscript = 32 << 20
const maxRecord = 1 << 20
const maxDelta = 1 << 20

type cursor struct {
	Key        string `json:"key"`
	Generation string `json:"generation"`
	Previous   string `json:"previous,omitempty"`
	Offset     int    `json:"offset"`
	Prefix     string `json:"prefix"`
}

type CaptureOptions struct {
	Project, Task, Agent, Session, Parent, FromHandoff, Label, Goal, Next, CWD string
	ExpectedSession                                                            string
}

func validAgent(value string) bool { return value == "claude-code" || value == "codex" }

func samePath(a, b string) bool {
	a, b = filepath.Clean(a), filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func boundedText(value string, max int) string {
	if len(value) <= max {
		return value
	}
	for max > 0 && !utf8.RuneStart(value[max]) {
		max--
	}
	return value[:max]
}

var secrets = regexp.MustCompile(`(?i)(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)|(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|[A-Za-z0-9_]*_token|password|client[-_ ]?secret)\s*["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)|\bbearer\s+[a-z0-9._~+/=-]+|\b(?:gh[pousr]_[a-z0-9_]+|github_pat_[a-z0-9_]+|sk-[a-z0-9_-]+|xox[baprs]-[a-z0-9-]+|AKIA[A-Z0-9]{16})\b)`)
var terminalEscape = regexp.MustCompile(`\x1b(?:\][^\a\x1b]*(?:\a|\x1b\\)|\[[0-?]*[ -/]*[@-~])`)

func sanitize(value string, limit int) string {
	value = terminalEscape.ReplaceAllString(value, "")
	value = secrets.ReplaceAllString(value, "[redacted]")
	value = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' || (unicode.IsPrint(r) && !unicode.Is(unicode.Cf, r)) {
			return r
		}
		return -1
	}, value)
	return boundedText(strings.TrimSpace(value), limit)
}

func git(ctx context.Context, cwd string, out io.Writer, args ...string) error {
	cmd := exec.CommandContext(ctx, "git", append([]string{"--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd}, args...)...)
	cmd.Stdout = out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("git %s failed: %w", args[0], err)
	}
	return nil
}

func gitText(ctx context.Context, cwd string, args ...string) (string, error) {
	var out bytes.Buffer
	if err := git(ctx, cwd, &out, args...); err != nil {
		return "", err
	}
	return strings.TrimSpace(out.String()), nil
}

func gitState(ctx context.Context, root string) (GitState, error) {
	var g GitState
	var err error
	if g.Head, err = gitText(ctx, root, "rev-parse", "--verify", "HEAD"); err != nil {
		return g, err
	}
	if g.Branch, err = gitText(ctx, root, "rev-parse", "--abbrev-ref", "HEAD"); err != nil {
		return g, err
	}
	g.Branch = sanitize(g.Branch, 300)
	var status bytes.Buffer
	if err := git(ctx, root, &status, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"); err != nil {
		return g, err
	}
	for _, entry := range strings.Split(status.String(), "\x00") {
		if len(entry) >= 4 && len(g.Paths) < 100 {
			g.Paths = append(g.Paths, sanitize(entry, 400))
		}
	}
	hash := sha256.New()
	_, _ = io.WriteString(hash, g.Head+"\x00"+g.Branch+"\x00"+status.String())
	for _, flags := range [][]string{{}, {"--cached"}} {
		_, _ = io.WriteString(hash, "\x00")
		if err := git(ctx, root, hash, append([]string{"diff", "--no-ext-diff", "--no-textconv", "--binary"}, flags...)...); err != nil {
			return g, err
		}
	}
	g.Fingerprint = hex.EncodeToString(hash.Sum(nil))
	return g, nil
}

type sourceRecord struct {
	Type      string          `json:"type"`
	Subtype   string          `json:"subtype"`
	CWD       string          `json:"cwd"`
	SessionID string          `json:"sessionId"`
	Message   json.RawMessage `json:"message"`
	Payload   json.RawMessage `json:"payload"`
}

type sourcePayload struct {
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	CWD     string          `json:"cwd"`
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
	Output  json.RawMessage `json:"output"`
	Name    string          `json:"name"`
}

func messageText(raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) == nil {
		return value
	}
	var blocks []struct {
		Type    string          `json:"type"`
		Text    string          `json:"text"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var result strings.Builder
	for _, item := range blocks {
		switch item.Type {
		case "text", "input_text", "output_text":
			result.WriteString(item.Text + "\n")
		case "tool_result":
			if content := toolResultText(item.Content); content != "" {
				result.WriteString("Tool result (reported by agent): " + content + "\n")
			}
		}
	}
	return result.String()
}

func toolResultText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var result strings.Builder
	for _, block := range blocks {
		if block.Type == "text" && block.Text != "" {
			if result.Len() > 0 {
				result.WriteByte('\n')
			}
			result.WriteString(block.Text)
		}
	}
	return result.String()
}

func decodeRecord(agent string, raw []byte) (session, cwd, kind, content string, err error) {
	var event sourceRecord
	if err = json.Unmarshal(raw, &event); err != nil {
		return
	}
	var payload sourcePayload
	if agent == "claude-code" {
		session, cwd = event.SessionID, event.CWD
		switch event.Type {
		case "user", "assistant":
			err = json.Unmarshal(event.Message, &payload)
			kind, content = event.Type, messageText(payload.Content)
		case "compact_boundary":
			kind, content = "compaction", "Compaction boundary recorded by Claude Code."
		case "system":
			if event.Subtype == "compact_boundary" {
				kind, content = "compaction", "Compaction boundary recorded by Claude Code."
			}
		}
		return
	}
	if event.Type == "session_meta" || event.Type == "response_item" || event.Type == "compacted" {
		err = json.Unmarshal(event.Payload, &payload)
	}
	switch event.Type {
	case "session_meta":
		session, cwd = payload.ID, payload.CWD
	case "compacted":
		kind, content = "compaction", "Compaction boundary recorded by Codex."
	case "response_item":
		switch payload.Type {
		case "message":
			if payload.Role == "user" || payload.Role == "assistant" {
				kind, content = payload.Role, messageText(payload.Content)
			}
		case "function_call_output", "custom_tool_call_output":
			kind, content = "tool result (reported by agent)", messageText(payload.Output)
		case "function_call", "custom_tool_call":
			kind, content = "tool call (reported by agent)", payload.Name
		}
	}
	return
}

func (s Store) Capture(ctx context.Context, opt CaptureOptions) (Checkpoint, error) {
	if !taskName.MatchString(opt.Task) || !validAgent(opt.Agent) || (opt.Parent != "" && opt.FromHandoff != "") {
		return Checkpoint{}, errors.New("expected a task, a supported source, and at most one parent selector")
	}
	root, err := gitText(ctx, opt.CWD, "rev-parse", "--show-toplevel")
	if err != nil {
		return Checkpoint{}, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return Checkpoint{}, err
	}
	if rel, err := filepath.Rel(root, s.Root); err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return Checkpoint{}, errors.New("context state must be outside the checkout")
	}
	dir, err := s.prepare(opt.Project)
	if err != nil {
		return Checkpoint{}, err
	}
	unlock, err := lock(dir, "capture")
	if err != nil {
		return Checkpoint{}, err
	}
	defer unlock()
	worktree := digest([]byte(opt.Project + "\x00" + root))[:32]
	records, err := batches(ctx, dir, opt.Project)
	if err != nil {
		return Checkpoint{}, err
	}
	parent, err := selectParent(dir, opt, worktree, records)
	if err != nil {
		return Checkpoint{}, err
	}
	g, err := gitState(ctx, root)
	if err != nil {
		return Checkpoint{}, err
	}
	cur, events, partial, gap, err := captureTranscript(ctx, root, worktree, parent, opt, records)
	if err != nil {
		return Checkpoint{}, err
	}
	after, err := gitState(ctx, root)
	if err != nil {
		return Checkpoint{}, err
	}
	g.Unstable = g.Fingerprint != after.Fingerprint
	id, err := randomID()
	if err != nil {
		return Checkpoint{}, err
	}
	checkpoint := Checkpoint{
		Schema: schema, ID: id, Project: opt.Project, Worktree: worktree, Task: opt.Task, Source: opt.Agent,
		Parent: parent, CapturedAt: time.Now().UTC(), GitState: g, EventCount: len(events), Partial: partial, Gap: gap,
		Label: sanitize(opt.Label, 200), Goal: sanitize(opt.Goal, 1000), Next: sanitize(opt.Next, 1000),
	}
	if len(events) > 0 {
		checkpoint.Segment = id
	}
	err = publishBatch(ctx, dir, batch{Checkpoint: checkpoint, Cursor: &cur, Events: events})
	return checkpoint, err
}

func selectParent(dir string, opt CaptureOptions, worktree string, records []batch) (string, error) {
	if opt.FromHandoff != "" {
		var h Handoff
		if !identifier.MatchString(opt.FromHandoff) || load(filepath.Join(dir, opt.FromHandoff+".handoff.json"), &h) != nil || h.Target != opt.Agent {
			return "", errors.New("invalid handoff for target agent")
		}
		opt.Parent = h.Checkpoint
	}
	if opt.Parent != "" {
		b, err := readBatch(dir, opt.Project, opt.Parent)
		if err != nil || b.Task != opt.Task {
			return "", errors.New("parent must be a checkpoint of the same task")
		}
		return b.ID, nil
	}
	parents := make(map[string]bool)
	byID := make(map[string]batch)
	for _, b := range records {
		parents[b.Parent] = true
		byID[b.ID] = b
	}
	var current *batch
	for i := range records {
		b := &records[i]
		if b.Worktree == worktree && b.Task == opt.Task {
			if parents[b.ID] {
				continue
			}
			if current != nil {
				return "", errors.New("task has multiple heads; select -parent")
			}
			current = b
		}
	}
	if current != nil {
		if opt.Agent != localRunSource {
			prior := *current
			for steps := 0; prior.Source == localRunSource; steps++ {
				if steps >= len(records) || (prior.Parent != "" && byID[prior.Parent].ID == "") {
					return "", errors.New("run ancestry unavailable; select -parent")
				}
				prior = byID[prior.Parent]
			}
			if prior.Source != "" && prior.Source != opt.Agent {
				return "", errors.New("agent switch requires -from-handoff or -parent")
			}
		}
		return current.ID, nil
	}
	return "", nil
}

func captureTranscript(ctx context.Context, root, worktree, parent string, opt CaptureOptions, records []batch) (cursor, []Event, bool, bool, error) {
	var cur cursor
	f, err := os.Open(opt.Session)
	if err != nil {
		return cur, nil, false, false, errors.New("could not open selected transcript")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxTranscript {
		return cur, nil, false, false, errors.New("transcript must be a bounded regular file")
	}
	raw, err := io.ReadAll(io.LimitReader(f, info.Size()))
	if err != nil {
		return cur, nil, false, false, err
	}
	end := bytes.LastIndexByte(raw, '\n') + 1
	if end == 0 {
		return cur, nil, false, false, errors.New("transcript has no complete records")
	}
	session := ""
	matched := false
	firstLine := bytes.IndexByte(raw, '\n')
	if firstLine > maxRecord {
		return cur, nil, false, false, errors.New("invalid transcript header")
	}
	// Verify a native session and its directory before reading any event payload.
	for offset := 0; offset < end && (!matched || session == ""); {
		lineEnd := offset + bytes.IndexByte(raw[offset:end], '\n')
		if lineEnd-offset > maxRecord {
			return cur, nil, false, false, errors.New("transcript metadata exceeds record limit")
		}
		id, cwd, _, _, err := decodeRecord(opt.Agent, raw[offset:lineEnd])
		if err != nil {
			return cur, nil, false, false, errors.New("invalid transcript metadata")
		}
		if id != "" {
			session = id
		}
		if cwd != "" {
			matched = withinWorktree(ctx, root, cwd)
			if !matched {
				return cur, nil, false, false, errors.New("transcript belongs to a different worktree")
			}
		}
		offset = lineEnd + 1
	}
	if session == "" || !matched || (opt.ExpectedSession != "" && session != opt.ExpectedSession) {
		return cur, nil, false, false, errors.New("transcript does not identify its session and worktree")
	}
	cur.Key = digest([]byte(worktree + "\x00" + opt.Agent + "\x00" + session))
	var previous *cursor
	byID := make(map[string]batch)
	consumed := make(map[string]bool)
	for _, b := range records {
		byID[b.ID] = b
		if b.Cursor != nil && b.Cursor.Key == cur.Key {
			consumed[b.Cursor.Previous] = true
		}
	}
	for _, b := range records {
		if b.Cursor != nil && b.Cursor.Key == cur.Key {
			if b.Task != opt.Task {
				return cur, nil, false, false, errors.New("session already belongs to another task")
			}
			if consumed[b.ID] {
				continue
			}
			if previous != nil {
				return cur, nil, false, false, errors.New("session has multiple capture heads")
			}
			previous = b.Cursor
			cur.Previous = b.ID
		}
	}
	if previous != nil {
		ancestor := parent
		for steps := 0; steps <= len(records) && ancestor != "" && ancestor != cur.Previous; steps++ {
			ancestor = byID[ancestor].Parent
		}
		if ancestor != cur.Previous {
			return cur, nil, false, false, errors.New("selected parent omits the prior capture of this session; choose its descendant or start a new agent session")
		}
	}
	gap := false
	if previous != nil && previous.Offset >= 0 && previous.Offset <= end && digest(raw[:previous.Offset]) == previous.Prefix {
		cur.Offset, cur.Generation = previous.Offset, previous.Generation
	} else {
		cur.Generation, err = randomID()
		if err != nil {
			return cur, nil, false, false, err
		}
		gap = previous != nil
	}
	var events []Event
	bytesCaptured := 0
	offset := cur.Offset
	for offset < end {
		if err := ctx.Err(); err != nil {
			return cur, nil, false, false, err
		}
		lineEnd := offset + bytes.IndexByte(raw[offset:end], '\n')
		if lineEnd-offset > maxRecord {
			gap = true
			offset = lineEnd + 1
			continue
		}
		id, cwd, kind, content, err := decodeRecord(opt.Agent, raw[offset:lineEnd])
		if err != nil {
			gap = true
		} else if (id != "" && id != session) || (cwd != "" && !withinWorktree(ctx, root, cwd)) {
			return cur, nil, false, false, errors.New("transcript mixes sessions or worktrees")
		} else if content := sanitize(content, 3000); kind != "" && content != "" && !strings.HasPrefix(content, handoffMarker) {
			bytesCaptured += len(content)
			if bytesCaptured > maxDelta || len(events) >= 1024 {
				break
			}
			eventID := digest([]byte(fmt.Sprintf("%s/%s/%d", cur.Key, cur.Generation, offset)))[:32]
			events = append(events, Event{ID: eventID, Kind: kind, Text: content})
		}
		offset = lineEnd + 1
	}
	cur.Offset, cur.Prefix = offset, digest(raw[:offset])
	return cur, events, offset < len(raw), gap, nil
}

func withinWorktree(ctx context.Context, root, cwd string) bool {
	if !filepath.IsAbs(cwd) {
		return false
	}
	if samePath(root, cwd) {
		return true
	}
	resolved, err := gitText(ctx, cwd, "rev-parse", "--show-toplevel")
	return err == nil && samePath(root, resolved)
}
