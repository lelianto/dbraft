package tests

import (
	"crypto/rand"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestContextMultiwriterRecovery(t *testing.T) {
	for _, tool := range []string{"age", "age-keygen", "rclone"} {
		if _, err := exec.LookPath(tool); err != nil {
			if os.Getenv("DBRAFT_REQUIRE_CONTEXT_REMOTE") == "1" {
				t.Fatal(err)
			}
			t.Skip(err)
		}
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(dir, "dbraft.exe")
	command(t, "..", nil, "go", "build", "-o", binary, "./cmd/dbraft")
	identity := filepath.Join(dir, "fixture-identity")
	command(t, dir, nil, "age-keygen", "-o", identity)
	recipient := strings.TrimSpace(command(t, dir, nil, "age-keygen", "-y", identity))
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "manifest.key")
	write(t, keyPath, string(key))
	remote := filepath.Join(dir, "remote")
	if err := os.Mkdir(remote, 0700); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(dir, "rclone.conf")
	write(t, config, "[forkdrill]\ntype = alias\nremote = "+filepath.ToSlash(remote)+"\n")
	settings := []string{"RCLONE_CONFIG=" + config, "DBRAFT_REMOTE=forkdrill:fixture", "DBRAFT_AGE_RECIPIENT=" + recipient, "DBRAFT_MANIFEST_KEY_FILE=" + keyPath, "DBRAFT_MANIFEST_KEYRING_FILE="}
	makeEnv := func(state string) []string {
		return append(append([]string{}, settings...), "DBRAFT_CONTEXT_DIR="+state)
	}
	cli := func(worktree, state string, args ...string) map[string]any {
		t.Helper()
		return object(t, command(t, worktree, makeEnv(state), binary, append([]string{"context"}, args...)...))
	}
	origin := filepath.Join(dir, "origin")
	command(t, dir, nil, "git", "init", origin)
	command(t, origin, nil, "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "base")
	initialState := filepath.Join(dir, "initial-state")
	project := cli(origin, initialState, "init")["project_id"].(string)
	const task = "shared-task"
	checkpoint := func(worktree, state, agent, marker, parent string) map[string]any {
		t.Helper()
		transcript := filepath.Join(dir, marker+".jsonl")
		var data string
		if agent == "codex" {
			data = record(t, map[string]any{"type": "session_meta", "payload": map[string]any{"id": marker, "cwd": worktree}}) +
				record(t, map[string]any{"type": "response_item", "payload": map[string]any{"type": "message", "role": "user", "content": marker}})
		} else {
			data = record(t, map[string]any{"type": "user", "sessionId": marker, "cwd": worktree, "message": map[string]any{"content": marker}})
		}
		write(t, transcript, data)
		args := []string{"checkpoint", "-project", project, "-task", task, "-source", agent, "-session", transcript}
		if parent != "" {
			args = append(args, "-parent", parent)
		}
		return cli(worktree, state, args...)
	}
	seed := checkpoint(origin, initialState, "claude-code", "BASE_DECISION", "")
	seedID := seed["checkpoint_id"].(string)
	seedMonth := seed["captured_at"].(string)[:7]
	cli(origin, initialState, "backup", "-project", project)
	type writer struct {
		worktree, state, agent, evidence, id, worktreeID string
	}
	writers := []writer{
		{worktree: filepath.Join(dir, "writer-a"), state: filepath.Join(dir, "state-a"), agent: "claude-code", evidence: "CLAUDE_BRANCH_EVIDENCE"},
		{worktree: filepath.Join(dir, "writer-b"), state: filepath.Join(dir, "state-b"), agent: "codex", evidence: "CODEX_BRANCH_EVIDENCE"},
	}
	months := map[string]bool{seedMonth: true}
	results := make(chan error, len(writers))
	for i := range writers {
		machine := &writers[i]
		command(t, dir, nil, "git", "clone", "--no-local", origin, machine.worktree)
		cli(machine.worktree, machine.state, "pull", "-project", project, "-month", seedMonth, "-identity", identity)
		row := checkpoint(machine.worktree, machine.state, machine.agent, machine.evidence, seedID)
		machine.id = row["checkpoint_id"].(string)
		machine.worktreeID = row["worktree_id"].(string)
		months[row["captured_at"].(string)[:7]] = true
	}
	for _, machine := range writers {
		go func(worktree, state string) {
			cmd := exec.Command(binary, "context", "backup", "-project", project)
			cmd.Dir = worktree
			cmd.Env = append(os.Environ(), makeEnv(state)...)
			output, err := cmd.CombinedOutput()
			if err != nil {
				results <- fmt.Errorf("writer backup: %w: %s", err, output)
				return
			}
			results <- nil
		}(machine.worktree, machine.state)
	}
	for range writers {
		if err := <-results; err != nil {
			t.Error(err)
		}
	}
	if t.Failed() {
		return
	}
	for _, state := range []string{initialState, writers[0].state, writers[1].state} {
		if err := os.Rename(state, state+"-offline"); err != nil {
			t.Fatal(err)
		}
	}
	cold := filepath.Join(dir, "recovered-state")
	for month := range months {
		cli(dir, cold, "pull", "-project", project, "-month", month, "-identity", identity)
	}
	rows := cli(dir, cold, "timeline", "-project", project, "-task", task)["checkpoints"].([]any)
	if len(rows) != 3 {
		t.Fatalf("expected shared checkpoint and two branches, got %d", len(rows))
	}
	parents := make(map[string]any)
	for _, row := range rows {
		checkpoint := row.(map[string]any)
		parents[checkpoint["checkpoint_id"].(string)] = checkpoint["parent"]
	}
	for i, machine := range writers {
		if parents[machine.id] != seedID {
			t.Fatalf("checkpoint %s lost its shared parent", machine.id)
		}
		brief := cli(dir, cold, "preview", "-project", project, "-checkpoint", machine.id, "-target", "codex")["markdown"].(string)
		assertText(t, brief, []string{"BASE_DECISION", machine.evidence}, []string{writers[1-i].evidence})
	}

	// A worktree-restricted MCP server may list its own checkpoint even when
	// the parent came from another machine, but cannot render that ancestry.
	cmd := exec.Command(binary, "mcp", "-project", project, "-worktree", writers[0].worktreeID)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), makeEnv(cold)...)
	rpc := func(id int, method string, params map[string]any) string {
		request := map[string]any{"jsonrpc": "2.0", "method": method}
		if id != 0 {
			request["id"] = id
		}
		if params != nil {
			request["params"] = params
		}
		return record(t, request)
	}
	cmd.Stdin = strings.NewReader(rpc(1, "initialize", map[string]any{"protocolVersion": "2025-11-25"}) +
		rpc(0, "notifications/initialized", nil) +
		rpc(2, "tools/call", map[string]any{"name": "context_timeline"}) +
		rpc(3, "tools/call", map[string]any{"name": "context_handoff", "arguments": map[string]any{
			"checkpoint_id": writers[0].id, "target": "codex",
		}}))
	output, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	responses := strings.Split(strings.TrimSpace(string(output)), "\n")
	if len(responses) != 3 {
		t.Fatalf("expected three MCP responses, got %d", len(responses))
	}
	assertText(t, responses[1], []string{writers[0].id}, []string{writers[1].id, writers[1].evidence})
	denied := object(t, responses[2])["result"].(map[string]any)
	if denied["isError"] != true || strings.Contains(responses[2], "BASE_DECISION") {
		t.Fatalf("worktree-restricted MCP exposed parent evidence: %s", responses[2])
	}
}
