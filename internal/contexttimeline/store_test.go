package contexttimeline

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestTimelinePagesAcrossWorktreesAndMonths(t *testing.T) {
	store := Store{Root: filepath.Join(t.TempDir(), "state")}
	project, err := store.Init()
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	dir := filepath.Join(store.Root, project)
	worktrees := []string{strings.Repeat("a", 32), strings.Repeat("b", 32)}
	sources := []string{"claude-code", "codex"}
	const count = 96
	for i := 0; i < count; i++ {
		id := fmt.Sprintf("%032x", i+1)
		b := batch{Checkpoint: Checkpoint{
			Schema: schema, ID: id, Project: project, Worktree: worktrees[i%2], Task: "recovery", Source: sources[i%2],
			CapturedAt: time.Date(2025, time.January, 1+i, 12, 0, 0, 0, time.UTC), GitState: GitState{Head: strings.Repeat("c", 40)},
			EventCount: 1, Segment: id,
		}, Events: []Event{{ID: id, Kind: "user", Text: "searchable restore proof"}}}
		if err := publishBatch(ctx, dir, b); err != nil {
			t.Fatal(err)
		}
	}
	seen := map[string]bool{}
	for _, offset := range []int{0, 24} {
		page, err := store.PageTimeline(ctx, project, "recovery", worktrees[0], "", "", 24, offset)
		if err != nil || len(page.Checkpoints) != 24 || page.HasMore != (offset == 0) {
			t.Fatalf("offset %d: rows=%d, hasMore=%v, error=%v", offset, len(page.Checkpoints), page.HasMore, err)
		}
		wantMonths := "2025-04,2025-03,2025-02,2025-01"
		if strings.Join(page.Months, ",") != wantMonths {
			t.Fatalf("offset %d: months=%v, want %s", offset, page.Months, wantMonths)
		}
		for i, row := range page.Checkpoints {
			if seen[row.ID] || row.Worktree != worktrees[0] || row.ID != fmt.Sprintf("%032x", count-1-2*(offset+i)) {
				t.Fatalf("wrong or duplicated checkpoint at position %d: %s", offset+i, row.ID)
			}
			seen[row.ID] = true
		}
	}
	filtered, err := store.PageTimeline(ctx, project, "recovery", worktrees[0], "codex", "2025-01", 24, 0)
	if err != nil || len(filtered.Checkpoints) != 0 || len(filtered.Months) != 4 || filtered.HasMore {
		t.Fatalf("agent filter should keep month choices without leaking a different worktree: %+v, %v", filtered, err)
	}
	hits, err := store.Search(ctx, project, "recovery", worktrees[1], "restore proof", 5)
	if err != nil || len(hits) != 5 || hits[0].Checkpoint != fmt.Sprintf("%032x", count) {
		t.Fatalf("wrong scoped search results: %v, %v", hits, err)
	}
	for _, hit := range hits {
		if hit.Worktree != worktrees[1] || hit.Source != "codex" {
			t.Fatalf("search leaked another worktree: %+v", hit)
		}
	}
}

func TestWriterLockCanBeReacquired(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, ".capture.lock")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	release, err := lock(dir, "capture")
	if err != nil {
		t.Fatal(err)
	}
	if release2, err := lock(dir, "capture"); err == nil {
		release2()
		release()
		t.Fatal("acquired concurrent writer lock")
	}
	release()
	release, err = lock(dir, "capture")
	if err != nil {
		t.Fatal(err)
	}
	release()
}

func TestCaptureReportsRewrittenPrefix(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "codex.jsonl")
	root := filepath.ToSlash(dir)
	first := `{"type":"session_meta","payload":{"id":"test-session","cwd":"` + root + `"}}` + "\n" +
		`{"type":"response_item","payload":{"type":"message","role":"user","content":"before"}}` + "\n"
	if err := os.WriteFile(path, []byte(first), 0600); err != nil {
		t.Fatal(err)
	}
	options := CaptureOptions{Task: "task", Agent: "codex", Session: path}
	cur, events, partial, gap, err := captureTranscript(context.Background(), dir, "test-worktree", "", options, nil)
	if err != nil || partial || gap || len(events) != 1 {
		t.Fatalf("first capture: %v %v %v %v", events, partial, gap, err)
	}
	if err := os.WriteFile(path, []byte(strings.ReplaceAll(first, "before", "edited")), 0600); err != nil {
		t.Fatal(err)
	}
	previous := batch{Checkpoint: Checkpoint{ID: "old", Task: options.Task}, Cursor: &cur}
	newCursor, events, _, gap, err := captureTranscript(context.Background(), dir, "test-worktree", "old", options, []batch{previous})
	if err != nil || !gap || len(events) != 1 || newCursor.Generation == cur.Generation || events[0].Text != "edited" {
		t.Fatalf("rewritten capture: %v %v %v", events, gap, err)
	}
}

func TestHandoffRendererBoundsUTF8(t *testing.T) {
	rows := []Event{{ID: "1", Kind: "assistant", Text: strings.Repeat("🎲", 3000)}}
	lineage := []batch{{Checkpoint: Checkpoint{ID: "test", Task: "task", Source: "claude-code", Goal: strings.Repeat("θ", 1000), Next: strings.Repeat("界", 1000)}, Events: rows}}
	got := render(lineage, HandoffOptions{Mode: "continue", Limit: 1024}, Handoff{})
	if len(got) > 1024 || !utf8.ValidString(got) || !strings.Contains(got, "Next recorded action") {
		t.Fatalf("invalid bounded handoff: %d bytes", len(got))
	}
}
