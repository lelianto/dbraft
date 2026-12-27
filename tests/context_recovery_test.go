package tests

import (
	"compress/gzip"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const fixtureSecret = "synthetic-" + "secret-123"

func TestContextRecovery(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(dir, "dbraft.exe")
	command(t, "..", nil, "go", "build", "-o", binary, "./cmd/dbraft")
	repo := filepath.Join(dir, "repo")
	other := filepath.Join(dir, "other")
	command(t, dir, nil, "git", "init", repo)
	write(t, filepath.Join(repo, "work.txt"), "initial\n")
	command(t, repo, nil, "git", "add", "work.txt")
	command(t, repo, nil, "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial")
	command(t, repo, nil, "git", "worktree", "add", "--detach", other)
	head := strings.TrimSpace(command(t, repo, nil, "git", "rev-parse", "HEAD"))
	state := filepath.Join(dir, "state")
	cli := func(worktree string, args ...string) map[string]any {
		stdout := command(t, worktree, []string{"DBRAFT_CONTEXT_DIR=" + state}, binary, append([]string{"context"}, args...)...)
		return object(t, stdout)
	}
	project := cli(repo, "init")["project_id"].(string)
	claude := filepath.Join(dir, "claude.jsonl")
	codex := filepath.Join(dir, "codex.jsonl")
	foreign := filepath.Join(dir, "other.jsonl")
	claudeEvent := record(t, map[string]any{"type": "user", "sessionId": "claude-a", "cwd": repo, "message": map[string]any{"content": "Repair the restore path. CANARY_CLAUDE; " + "api_" + "key=" + fixtureSecret}})
	write(t, claude, claudeEvent+`{"type":"assistant"`)
	write(t, foreign, record(t, map[string]any{"type": "user", "sessionId": "claude-b", "cwd": other, "message": map[string]any{"content": "FOREIGN_WORKTREE"}}))
	cli(other, "checkpoint", "-project", project, "-task", "DBR-42", "-source", "claude-code", "-session", foreign)
	failure(t, repo, []string{"DBRAFT_CONTEXT_DIR=" + state}, "different worktree", binary, "context", "checkpoint", "-project", project, "-task", "DBR-42", "-source", "claude-code", "-session", foreign)
	a := cli(repo, "checkpoint", "-project", project, "-task", "DBR-42", "-source", "claude-code", "-session", claude, "-goal", "Recover a backup", "-next", "Check the restore exit code")
	if a["head"] != head || a["event_count"] != float64(1) {
		t.Fatalf("unexpected checkpoint: %v", a)
	}
	aID := a["checkpoint_id"].(string)
	compressed, err := os.Open(filepath.Join(state, project, aID+".checkpoint.json.gz"))
	if err != nil {
		t.Fatal(err)
	}
	reader, err := gzip.NewReader(compressed)
	if err != nil {
		_ = compressed.Close()
		t.Fatal(err)
	}
	data, err := io.ReadAll(reader)
	_ = reader.Close()
	_ = compressed.Close()
	if err != nil {
		t.Fatal(err)
	}
	assertText(t, string(data), []string{"CANARY_CLAUDE"}, []string{fixtureSecret})
	firstPath := filepath.Join(dir, "first.md")
	first := cli(repo, "handoff", "-project", project, "-checkpoint", aID, "-target", "codex", "-out", firstPath)
	assertText(t, read(t, firstPath), []string{"CANARY_CLAUDE", head, "Check the restore exit code"}, []string{fixtureSecret, "FOREIGN_WORKTREE"})
	write(t, filepath.Join(repo, "work.txt"), "edited after the first handoff\n")
	write(t, codex, record(t, map[string]any{"type": "session_meta", "payload": map[string]any{"id": "codex-a", "cwd": repo}})+
		record(t, map[string]any{"type": "response_item", "payload": map[string]any{"type": "function_call_output", "call_id": "test-1", "output": "CANARY_CODEX: go test exited 1"}}))
	b := cli(repo, "checkpoint", "-project", project, "-task", "DBR-42", "-source", "codex", "-session", codex, "-from-handoff", first["handoff_id"].(string))
	bID := b["checkpoint_id"].(string)
	secondPath := filepath.Join(dir, "second.md")
	cli(repo, "handoff", "-project", project, "-checkpoint", bID, "-target", "claude-code", "-out", secondPath)
	shown := cli(repo, "show", "-project", project, "-checkpoint", bID)
	if events, ok := shown["events"].([]any); !ok || len(events) != 1 || !strings.Contains(events[0].(map[string]any)["text"].(string), "CANARY_CODEX") {
		t.Fatalf("historical evidence not available: %v", shown)
	}
	found := cli(repo, "search", "-project", project, "-task", "DBR-42", "-worktree", a["worktree_id"].(string), "-query", "canary")
	if hits, ok := found["hits"].([]any); !ok || len(hits) != 2 || hits[0].(map[string]any)["checkpoint_id"] != bID {
		t.Fatalf("search did not return scoped, newest-first evidence: %v", found)
	}
	assertText(t, read(t, secondPath), []string{"CANARY_CLAUDE", "CANARY_CODEX", "reported by agent"}, []string{"FOREIGN_WORKTREE", fixtureSecret})
	historical := filepath.Join(dir, "historical.md")
	cli(repo, "handoff", "-project", project, "-checkpoint", aID, "-target", "codex", "-out", historical)
	assertText(t, read(t, historical), []string{"CANARY_CLAUDE", "Workspace changed"}, []string{"CANARY_CODEX"})
	failure(t, repo, []string{"DBRAFT_CONTEXT_DIR=" + state}, "exists", binary, "context", "handoff", "-project", project, "-checkpoint", aID, "-target", "codex", "-out", historical)
	t.Run("portable handoff", func(t *testing.T) {
		// Preview is portable Markdown. Native capture remains limited to formats
		// with an adapter and a verified checkout association.
		preview := func(target string) string {
			return cli(repo, "preview", "-project", project, "-checkpoint", bID, "-target", target)["markdown"].(string)
		}
		brief := preview("codex")
		if brief != preview("claude-code") {
			t.Fatal("portable preview must not depend on the target adapter")
		}
		assertText(t, brief, []string{"Recover a backup", head, "go test exited 1", "Check the restore exit code"},
			[]string{fixtureSecret, "FOREIGN_WORKTREE", claude, codex})
		if len(brief) > 8192 {
			t.Fatal("portable preview exceeded its size limit")
		}
		for _, source := range []string{"antigravity", "commandcode", "freebuff", "chatgpt", "claude"} {
			t.Run("no native capture for "+source, func(t *testing.T) {
				failure(t, repo, []string{"DBRAFT_CONTEXT_DIR=" + state}, "supported source", binary, "context", "checkpoint",
					"-project", project, "-task", "DBR-42", "-source", source, "-session", claude)
			})
		}
		if out := os.Getenv("DBRAFT_CONTEXT_PILOT_OUT"); out != "" {
			if !filepath.IsAbs(out) {
				t.Fatal("DBRAFT_CONTEXT_PILOT_OUT must be an absolute path to a new file")
			}
			file, err := os.OpenFile(out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if err != nil {
				t.Fatal(err)
			}
			_, writeErr := file.WriteString(brief)
			closeErr := file.Close()
			if writeErr != nil || closeErr != nil {
				t.Fatalf("save synthetic pilot brief: write=%v close=%v", writeErr, closeErr)
			}
		}
	})
	t.Run("precompact hook stays silent", func(t *testing.T) {
		hookProject := cli(repo, "init")["project_id"].(string)
		cmd := exec.Command(binary, "context", "checkpoint", "-project", hookProject, "-task", "DBR-HOOK", "-precompact")
		cmd.Dir = repo
		cmd.Env = append(os.Environ(), "DBRAFT_CONTEXT_DIR="+state)
		cmd.Stdin = strings.NewReader(record(t, map[string]any{"hook_event_name": "PreCompact", "session_id": "claude-a", "cwd": repo, "transcript_path": claude}))
		if output, err := cmd.CombinedOutput(); err != nil || len(output) != 0 {
			t.Fatalf("hook must capture without writing to compaction input: %v %s", err, output)
		}
		timeline := cli(repo, "timeline", "-project", hookProject)
		checkpoints, ok := timeline["checkpoints"].([]any)
		if !ok || len(checkpoints) != 1 || checkpoints[0].(map[string]any)["label"] != "before-compaction" {
			t.Fatalf("missing compaction checkpoint: %v", timeline)
		}
	})

	t.Run("encrypted cold recovery", func(t *testing.T) {
		for _, tool := range []string{"age", "age-keygen", "rclone"} {
			if _, err := exec.LookPath(tool); err != nil {
				if os.Getenv("DBRAFT_REQUIRE_CONTEXT_REMOTE") == "1" || os.Getenv("DBRAFT_CONTEXT_TEST_DRIVE") != "" {
					t.Fatal(err)
				}
				t.Skip(err)
			}
		}
		remoteDrill(t, dir, repo, state, project, binary, claude, claudeEvent, bID)
	})
}

func remoteDrill(t *testing.T, dir, repo, state, project, binary, claude, claudeEvent, checkpoint string) {
	t.Helper()
	driveRoot := os.Getenv("DBRAFT_CONTEXT_TEST_DRIVE")
	storage := filepath.Join(dir, "remote")
	var env []string
	if driveRoot == "" {
		if err := os.Mkdir(storage, 0700); err != nil {
			t.Fatal(err)
		}
		rcloneConfig := filepath.Join(dir, "rclone.conf")
		write(t, rcloneConfig, "[contextdrill]\ntype = alias\nremote = "+filepath.ToSlash(storage)+"\n")
		env = []string{"RCLONE_CONFIG=" + rcloneConfig, "DBRAFT_REMOTE=contextdrill:fixture"}
	} else {
		var nonce [16]byte
		if _, err := rand.Read(nonce[:]); err != nil {
			t.Fatal(err)
		}
		root := strings.TrimRight(driveRoot, "/") + "/context-drill-" + hex.EncodeToString(nonce[:])
		t.Logf("disposable test remote: %s", root)
		env = []string{"DBRAFT_REMOTE=" + root}
	}
	identity := filepath.Join(dir, "identity")
	command(t, dir, nil, "age-keygen", "-o", identity)
	recipient := strings.TrimSpace(command(t, dir, nil, "age-keygen", "-y", identity))
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "manifest.key")
	write(t, keyPath, string(key))
	env = append(env, "DBRAFT_AGE_RECIPIENT="+recipient, "DBRAFT_MANIFEST_KEY_FILE="+keyPath, "DBRAFT_MANIFEST_KEYRING_FILE=")
	cli := func(worktree, localState string, args ...string) map[string]any {
		settings := append(append([]string{}, env...), "DBRAFT_CONTEXT_DIR="+localState)
		return object(t, command(t, worktree, settings, binary, append([]string{"context"}, args...)...))
	}
	first := cli(repo, state, "backup", "-project", project)
	if first["segments_uploaded"] != float64(3) || first["checkpoints_uploaded"] != float64(3) {
		t.Fatalf("unexpected first upload: %v", first)
	}
	receipts, err := filepath.Glob(filepath.Join(state, project, "*.uploaded.json"))
	if err != nil || len(receipts) != 6 {
		t.Fatalf("expected six durable receipts: %v (%v)", receipts, err)
	}
	if err := os.Remove(receipts[0]); err != nil {
		t.Fatal(err)
	}
	retry := cli(repo, state, "backup", "-project", project)
	if retry["segments_uploaded"] != float64(0) || retry["checkpoints_uploaded"] != float64(0) {
		t.Fatalf("reconciliation re-uploaded a committed object: %v", retry)
	}
	write(t, claude, claudeEvent+record(t, map[string]any{"type": "assistant", "sessionId": "claude-a", "cwd": repo, "message": map[string]any{"content": "APPENDED_EVENT"}}))
	appended := cli(repo, state, "checkpoint", "-project", project, "-task", "DBR-42", "-source", "claude-code", "-session", claude, "-parent", checkpoint)
	if appended["event_count"] != float64(1) {
		t.Fatalf("capture duplicated events from the previous prefix: %v", appended)
	}
	second := cli(repo, state, "backup", "-project", project)
	if second["segments_uploaded"] != float64(1) || second["checkpoints_uploaded"] != float64(1) {
		t.Fatalf("unexpected incremental upload: %v", second)
	}
	run := cli(repo, state, "run", "-project", project, "-task", "DBR-42", "--", "git", "rev-parse", "--verify", "HEAD")
	runID := run["checkpoint_id"].(string)
	runUpload := cli(repo, state, "backup", "-project", project)
	if runUpload["segments_uploaded"] != float64(0) || runUpload["checkpoints_uploaded"] != float64(1) {
		t.Fatalf("expected one encrypted command checkpoint: %v", runUpload)
	}
	if third := cli(repo, state, "backup", "-project", project); third["segments_uploaded"] != float64(0) || third["checkpoints_uploaded"] != float64(0) {
		t.Fatalf("no-op upload wrote data: %v", third)
	}
	cleanClone := filepath.Join(dir, "new-machine-clone")
	command(t, dir, nil, "git", "clone", "--no-local", repo, cleanClone)
	for _, source := range []string{repo, state} {
		if err := os.Rename(source, source+"-offline"); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Remove(claude); err != nil {
		t.Fatal(err)
	}
	coldState := filepath.Join(dir, "cold")
	month := time.Now().UTC().Format("2006-01")
	cli(dir, coldState, "pull", "-project", project, "-month", month, "-identity", identity)
	restoredRun := cli(cleanClone, coldState, "preview", "-project", project, "-checkpoint", runID, "-target", "codex")
	assertText(t, restoredRun["markdown"].(string), []string{"Local command", "exit 0", "current files not checked"}, nil)
	cold := filepath.Join(dir, "cold.md")
	result := cli(cleanClone, coldState, "handoff", "-project", project, "-checkpoint", checkpoint, "-target", "claude-code", "-out", cold)
	if result["git_status"] != "workspace_changed" {
		t.Fatalf("cold clone did not recognize the base and the missing worktree edit: %v", result)
	}
	assertText(t, read(t, cold), []string{"CANARY_CLAUDE", "CANARY_CODEX"}, []string{"FOREIGN_WORKTREE", "APPENDED_EVENT", fixtureSecret})
	badIdentity := filepath.Join(dir, "wrong-identity")
	command(t, dir, nil, "age-keygen", "-o", badIdentity)
	failure(t, dir, append(env, "DBRAFT_CONTEXT_DIR="+filepath.Join(dir, "cold-wrong")), "history_gap", binary,
		"context", "pull", "-project", project, "-month", month, "-identity", badIdentity)
	if driveRoot != "" {
		return
	}
	segmentDir := filepath.Join(storage, "fixture", "context-v1", project, "segments", month)
	segments, err := filepath.Glob(filepath.Join(segmentDir, "*.age"))
	if err != nil || len(segments) != 4 {
		t.Fatalf("expected four encrypted segment objects: %v (%v)", segments, err)
	}
	for _, path := range segments {
		data := read(t, path)
		if !strings.HasPrefix(data, "age-encryption.org/v1\n") {
			t.Fatal("remote segment was not age ciphertext")
		}
		assertText(t, data, nil, []string{"CANARY_CLAUDE", "CANARY_CODEX", fixtureSecret})
	}
	write(t, segments[0], "corrupt")
	failure(t, dir, append(env, "DBRAFT_CONTEXT_DIR="+filepath.Join(dir, "cold-corrupt")), "history_gap", binary,
		"context", "pull", "-project", project, "-month", month, "-identity", identity)
}

func failure(t *testing.T, dir string, env []string, expected, name string, args ...string) {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), env...)
	if output, err := cmd.CombinedOutput(); err == nil || !strings.Contains(strings.ToLower(string(output)), expected) {
		t.Fatalf("expected command to fail with %q: %v\n%s", expected, err, output)
	}
}

func command(t *testing.T, dir string, env []string, name string, args ...string) string {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), env...)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%s %v: %v\n%s", filepath.Base(name), args, err, stderr.String())
	}
	return string(out)
}

func write(t *testing.T, path, value string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(value), 0600); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func record(t *testing.T, value any) string {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(data) + "\n"
}

func object(t *testing.T, value string) map[string]any {
	t.Helper()
	var decoded map[string]any
	if err := json.Unmarshal([]byte(value), &decoded); err != nil {
		t.Fatalf("invalid JSON output: %v", err)
	}
	return decoded
}

func assertText(t *testing.T, value string, present, absent []string) {
	t.Helper()
	for _, text := range present {
		if !strings.Contains(value, text) {
			t.Errorf("missing %q in %s", text, value)
		}
	}
	for _, text := range absent {
		if strings.Contains(value, text) {
			t.Errorf("unexpected %q in %s", text, value)
		}
	}
}
