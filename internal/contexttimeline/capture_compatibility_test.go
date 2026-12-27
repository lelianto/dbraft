package contexttimeline

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCaptureTranscriptCompatibility(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			root := t.TempDir()
			file := filepath.Join(root, "session.jsonl")
			secret := "synthetic-" + "compatibility-secret"
			var records []map[string]any
			if agent == "claude-code" {
				message := func(role string, content []map[string]any) map[string]any {
					return map[string]any{"type": role, "sessionId": "fixture", "cwd": root, "message": map[string]any{"content": content}}
				}
				records = []map[string]any{
					message("user", []map[string]any{{"type": "text", "text": "Investigate the restore regression"}}),
					message("assistant", []map[string]any{{"type": "thinking", "thinking": "EXCLUDE_PRIVATE_REASONING"}}),
					message("user", []map[string]any{{"type": "tool_result", "content": []map[string]any{
						{"type": "text", "text": "RESTORE_CHECK_PASSED\n\x1b[31mPassword=" + secret + "\x1b[0m"},
						{"type": "image", "source": map[string]any{"data": "EXCLUDE_IMAGE_ATTACHMENT"}},
					}}}),
					{"type": "system", "subtype": "compact_boundary", "sessionId": "fixture", "cwd": root},
				}
			} else {
				records = []map[string]any{
					{"type": "session_meta", "payload": map[string]any{"id": "fixture", "cwd": root}},
					{"type": "response_item", "payload": map[string]any{"type": "message", "role": "user", "content": []map[string]any{
						{"type": "input_text", "text": "Investigate the restore regression"},
					}}},
					{"type": "response_item", "payload": map[string]any{"type": "reasoning", "summary": "EXCLUDE_PRIVATE_REASONING"}},
					{"type": "response_item", "payload": map[string]any{"type": "function_call_output", "output": "RESTORE_CHECK_PASSED\n\x1b[31mPassword=" + secret + "\x1b[0m"}},
					{"type": "compacted", "payload": map[string]any{}},
				}
			}
			var transcript strings.Builder
			for _, row := range records {
				data, err := json.Marshal(row)
				if err != nil {
					t.Fatal(err)
				}
				transcript.Write(data)
				transcript.WriteByte('\n')
			}
			write := func(data string) {
				t.Helper()
				if err := os.WriteFile(file, []byte(data), 0600); err != nil {
					t.Fatal(err)
				}
			}
			write(transcript.String() + `{"type":"incomplete`)
			opt := CaptureOptions{Task: "recovery", Agent: agent, Session: file}
			cur, events, partial, gap, err := captureTranscript(context.Background(), root, "fixture-worktree", "", opt, nil)
			if err != nil || !partial || gap || len(events) != 3 {
				t.Fatalf("capture: events=%v, partial=%v, gap=%v, err=%v", events, partial, gap, err)
			}
			if cur.Offset != transcript.Len() || events[0].Text != "Investigate the restore regression" || events[2].Kind != "compaction" {
				t.Fatalf("incorrect checkpoint content or cursor: %v, %v", events, cur.Offset)
			}
			result := events[1].Text
			if !strings.Contains(result, "RESTORE_CHECK_PASSED") || !strings.Contains(result, "[redacted]") ||
				strings.Contains(result, secret) || strings.Contains(result, "\x1b") || strings.Contains(result, "EXCLUDE_") {
				t.Fatalf("incorrectly captured tool evidence: %q", result)
			}
			// A copied handoff submitted into the receiving agent must not amplify itself.
			var copyRow map[string]any
			if agent == "claude-code" {
				copyRow = map[string]any{"type": "user", "message": map[string]any{"content": handoffMarker + "\nDo not duplicate this handoff"}}
			} else {
				copyRow = map[string]any{"type": "response_item", "payload": map[string]any{"type": "message", "role": "user", "content": handoffMarker + "\nDo not duplicate this handoff"}}
			}
			copied, err := json.Marshal(copyRow)
			if err != nil {
				t.Fatal(err)
			}
			write(transcript.String() + string(copied) + "\n")
			previous := batch{Checkpoint: Checkpoint{ID: "prior", Task: opt.Task}, Cursor: &cur}
			next, events, partial, gap, err := captureTranscript(context.Background(), root, "fixture-worktree", "prior", opt, []batch{previous})
			if err != nil || len(events) != 0 || partial || gap || next.Offset <= cur.Offset || next.Generation != cur.Generation {
				t.Fatalf("incremental replay: events=%v, partial=%v, gap=%v, err=%v", events, partial, gap, err)
			}
		})
	}
}
