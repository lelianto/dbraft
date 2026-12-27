package tests

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestContextRunEvidence(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "dbraft.exe")
	command(t, "..", nil, "go", "build", "-o", binary, "./cmd/dbraft")
	repo := filepath.Join(dir, "repo")
	command(t, dir, nil, "git", "init", repo)
	write(t, filepath.Join(repo, "tracked.txt"), "initial\n")
	command(t, repo, nil, "git", "add", ".")
	command(t, repo, nil, "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial")
	write(t, filepath.Join(repo, "draft.txt"), "draft A\n")
	env := []string{"DBRAFT_CONTEXT_DIR=" + filepath.Join(dir, "state")}
	cli := func(args ...string) map[string]any {
		t.Helper()
		return object(t, command(t, repo, env, binary, append([]string{"context"}, args...)...))
	}
	project := cli("init")["project_id"].(string)
	session := filepath.Join(dir, "claude.jsonl")
	firstMessage := record(t, map[string]any{"type": "user", "sessionId": "fixture-run", "cwd": repo,
		"message": map[string]any{"content": "Check the recovery path."}})
	write(t, session, firstMessage)
	transcript := cli("checkpoint", "-project", project, "-task", "DBR-42", "-source", "claude-code", "-session", session)
	run := cli("run", "-project", project, "-task", "DBR-42", "--", "git", "diff", "--exit-code")
	id := run["checkpoint_id"].(string)
	if run["source"] != "local-run" || run["parent"] != transcript["checkpoint_id"] || run["run"].(map[string]any)["exit_code"] != float64(0) {
		t.Fatalf("unexpected run evidence: %v", run)
	}
	handoff := func(id, name string) string {
		t.Helper()
		out := filepath.Join(dir, "state", name+".md")
		cli("handoff", "-project", project, "-checkpoint", id, "-target", "codex", "-out", out)
		return read(t, out)
	}
	assertText(t, handoff(id, "fresh"), []string{"Local command", "exit 0", "matches tested files", "Check the recovery path."}, nil)
	write(t, filepath.Join(repo, "draft.txt"), "draft B\n")
	assertText(t, handoff(id, "stale"), []string{"exit 0", "files changed since the run"}, []string{"matches tested files"})
	preview := cli("preview", "-project", project, "-checkpoint", id, "-target", "codex")["markdown"].(string)
	assertText(t, preview, []string{"exit 0", "current files not checked"}, []string{"matches tested files"})

	write(t, filepath.Join(repo, "tracked.txt"), "a change containing "+fixtureSecret+"\n")
	cmd := exec.Command(binary, "context", "run", "-project", project, "-task", "DBR-42", "--", "git", "diff", "--exit-code")
	cmd.Dir = repo
	cmd.Env = append(os.Environ(), env...)
	out, err := cmd.Output()
	if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 1 {
		t.Fatalf("expected child exit 1: %s (%v)", out, err)
	} else {
		assertText(t, string(exit.Stderr), []string{fixtureSecret}, nil)
	}
	failed := object(t, string(out))
	if failed["run"].(map[string]any)["exit_code"] != float64(1) || failed["parent"] != id {
		t.Fatalf("failed child was not saved in the same task: %v", failed)
	}
	failedID := failed["checkpoint_id"].(string)
	assertText(t, handoff(failedID, "failed"), []string{"exit 1", "matches tested files"}, []string{fixtureSecret, "exit 0"})
	command(t, repo, nil, "git", "add", "tracked.txt")
	changedDuring := cli("run", "-project", project, "-task", "DBR-42", "--", "git", "reset", "--", "tracked.txt")
	assertText(t, handoff(changedDuring["checkpoint_id"].(string), "during"),
		[]string{"files changed during the run"}, []string{"matches tested files"})
	failure(t, repo, env, "start local command", binary, "context", "run", "-project", project, "-task", "DBR-42", "--", "dbraft-fixture-absent-command")
	exit128 := exec.Command(binary, "context", "run", "-project", project, "-task", "DBR-42", "--", "git", "rev-parse", "--verify", "refs/heads/dbraft-fixture-absent")
	exit128.Dir, exit128.Env = repo, append(os.Environ(), env...)
	out, err = exit128.Output()
	if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 128 || object(t, string(out))["run"].(map[string]any)["exit_code"] != float64(128) {
		t.Fatalf("expected child exit 128 and its checkpoint: %s (%v)", out, err)
	}
	timeout := exec.Command(binary, "context", "run", "-timeout", time.Nanosecond.String(), "-project", project, "-task", "DBR-42", "--", "git", "status")
	timeout.Dir, timeout.Env = repo, append(os.Environ(), env...)
	if err := timeout.Run(); err == nil {
		t.Fatal("expected deadline to fail closed")
	}
	rows := cli("timeline", "-project", project, "-task", "DBR-42", "-source", "local-run")["checkpoints"].([]any)
	if len(rows) != 4 {
		t.Fatalf("expected exactly four recorded commands: %v", rows)
	}
	write(t, session, firstMessage+record(t, map[string]any{"type": "assistant", "sessionId": "fixture-run", "cwd": repo,
		"message": map[string]any{"content": "Continuing after local checks."}}))
	resumed := cli("checkpoint", "-project", project, "-task", "DBR-42", "-source", "claude-code", "-session", session)
	assertText(t, handoff(resumed["checkpoint_id"].(string), "resumed"), []string{"Continuing after local checks.", "exit 128"}, nil)
	subdir := filepath.Join(repo, "test files")
	if err := os.Mkdir(subdir, 0700); err != nil {
		t.Fatal(err)
	}
	subRun := object(t, command(t, subdir, env, binary, "context", "run", "-project", project, "-task", "DBR-SUB", "--",
		"git", "rev-parse", "--show-prefix"))
	assertText(t, handoff(subRun["checkpoint_id"].(string), "subdir"),
		[]string{`Command directory relative to the worktree: "test files".`}, []string{"Continuing after local checks."})
}
