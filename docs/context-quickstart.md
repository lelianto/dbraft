# Coding agent context backup and handoff

DBRaft can capture checkpoints from local Claude Code and Codex JSONL transcripts, link them to a task and Git worktree, and create a Markdown handoff for a new session in another agent. Remote backups use encrypted gzip segments and DBRaft manifests. [Requirements analysis and design](coding-agent-context-timeline.md)

## Preparation

Run the CLI on Linux or WSL. Use a Git repository that already has a commit, and a private directory outside the checkout for state and handoff files. The default state is `dbraft-context` in the user configuration directory. To choose another location, set `DBRAFT_CONTEXT_DIR` to an absolute path whose parent directory already exists. Use permission `0700` for the output directory. On WSL, keep state and handoffs on the Linux filesystem so that these permissions apply.

```bash
export DBRAFT_CONTEXT_DIR="$HOME/.dbraft-context"
mkdir -m 700 "$HOME/dbraft-handoffs"
dbraft context init
```

Copy `project_id` from the output. Use the same ID when you restore an archive or connect another clone of the repository. DBRaft tells worktrees apart by checkout location and rejects transcripts that point to another worktree. To capture through WSL, run the coding agent on a worktree in the same WSL environment. Select the `.jsonl` file of the relevant session, without including the agent's auth or configuration folders.

## Context Timeline in the dashboard

Open **Agents → Context Timeline** in the dashboard. Select a project, filter checkpoints by agent and UTC month, search evidence text, or open a checkpoint and copy the Markdown preview for the target agent. The menu works without a registered database. The preview reads the stored archive and does not create a new handoff ID. Use `dbraft context handoff` if the next session will be linked with `-from-handoff`.

On a self-hosted dashboard, set `DBRAFT_CONTEXT_DIR` to the same private directory as the CLI. The dashboard runs the `DBRAFT_LOCAL_BINARY` binary or `dbraft` from PATH. In Google Workspaces mode, the dashboard reads the `context` subdirectory of the authenticated workspace. An operator can restore an archive for the right workspace through the CLI, with `DBRAFT_CONTEXT_DIR` pointing to that directory. New checkpoints, encrypted backups, and archive pulls remain available from the CLI.

## Claude Code to Codex and back

Run these commands from the worktree where the task is in progress.

```bash
dbraft context checkpoint -project "$project" -task DBR-42 \
  -source claude-code -session "$claude_jsonl" \
  -goal 'Fix restore on Windows' -next 'Check the test result for paths that contain spaces'
dbraft context handoff -project "$project" -checkpoint "$claude_checkpoint" \
  -target codex -out "$HOME/dbraft-handoffs/dbr-42-codex.md"
```

Open a new Codex session in the same worktree and provide the Markdown content as a user message. After Codex has worked on the task, select the Codex session file. Use the `handoff_id` from the previous command to keep the two sessions linked.

```bash
dbraft context checkpoint -project "$project" -task DBR-42 \
  -source codex -session "$codex_jsonl" -from-handoff "$handoff_id"
dbraft context handoff -project "$project" -checkpoint "$codex_checkpoint" \
  -target claude-code -out "$HOME/dbraft-handoffs/dbr-42-claude.md"
```

The package lists the base commit, goal, recorded steps, and evidence from the linked sessions. If the checkout has changed since the capture, the package says so. `-mode review` adds the list of Git changes that still fits. `-max-bytes` controls the Markdown size, with a default of 8 KiB. Recognized transcript content is filtered for several secret patterns. Still review the package before sending it to another provider.

```bash
dbraft context timeline -project "$project" -task DBR-42 -month 2026-12
dbraft context search -project "$project" -task DBR-42 -worktree "$worktree" -query 'exit code'
dbraft context show -project "$project" -checkpoint "$checkpoint" -event "$event"
```

A historical handoff always uses the history up to the selected checkpoint. `show` can open evidence from a checkpoint ID and event ID pair in the Markdown.

## Save local test results before switching agents

Use the same project and task as the session checkpoint. DBRaft runs the command after `--` directly from the current directory.

```bash
dbraft context run -project "$project" -task DBR-42 -- go test ./...
dbraft context timeline -project "$project" -task DBR-42 -source local-run
dbraft context handoff -project "$project" -checkpoint "$run_checkpoint" \
  -target codex -out "$HOME/dbraft-handoffs/dbr-42-tests.md"
```

Copy `checkpoint_id` from the JSON output of `run`, including when the test fails. Process output appears on stderr. Stdout contains the checkpoint JSON, and DBRaft's exit status follows the command after the checkpoint is saved. Displayed arguments are filtered and limited to 512 bytes. Avoid putting credentials in arguments. Test output and file contents are used only during execution or to compute fingerprints. The archive stores metadata and fingerprints in a compressed checkpoint.

`handoff` compares the fingerprints with the source worktree. The scope covers Git HEAD, staged and unstaged changes visible to Git, and the contents of untracked files that are not ignored. Untracked content is limited to 128 MiB. The comparison uses the state before and after the process and can miss changes that were made and then reverted. Ignored files, the environment, external services, and submodule checkout contents are out of scope. Old results keep their original exit code. The dashboard and MCP previews state that the current condition has not been checked.

## Read-only MCP

Run `dbraft mcp -project "$project" -task DBR-42` as a stdio server from an MCP client. Use the absolute path to the binary or to the installed npm launcher. If the agent runs in WSL, add the server to a client that runs in the same WSL environment. A project must be selected when the server starts. The `-task` and `-worktree` flags can narrow the access.

Example client configuration with the launcher from an npm project:

```json
{
  "mcpServers": {
    "dbraft-context": {
      "command": "/path/to/project/node_modules/.bin/dbraft",
      "args": ["mcp", "-project", "PROJECT_ID", "-task", "DBR-42"],
      "env": { "DBRAFT_CONTEXT_DIR": "/home/dev/.dbraft-context" }
    }
  }
}
```

- `context_timeline` shows the latest checkpoints in scope, with an optional month filter.
- `context_search` finds evidence and returns the checkpoint ID and event ID.
- `context_show` opens one event from those two IDs.
- `context_handoff` shows a Markdown preview from stored evidence. To link the next session with `-from-handoff`, create the handoff through the CLI so that DBRaft stores its ID.

MCP reads local state that has already been recorded or restored. Captures, uploads, and pulls still run through the CLI. Use `-task` or `-worktree` when the client may read only part of the project. [MCP stdio standard](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [DBRaft discovery](npm-cli-plan.md#discovery-for-coding-agents)

### Checkpoint before compaction

In a Claude Code configuration that applies only to permitted worktrees, use the following `PreCompact` command hook and replace the project ID and task. Make sure that the first manual capture has already linked the session to the correct task. If `dbraft` is not on PATH, use the matching binary path.

```json
{
  "hooks": {
    "PreCompact": [{
      "hooks": [{
        "type": "command",
        "command": "dbraft context checkpoint -project PROJECT_ID -task DBR-42 -precompact"
      }]
    }]
  }
}
```

The hook saves a local checkpoint within 10 seconds and writes nothing to stdout. Run the upload separately, for example from cron or Windows Task Scheduler with `dbraft context backup -project …`. [Claude Code PreCompact contract](https://code.claude.com/docs/en/hooks#precompact)

## Backup and recovery

Use an `rclone` remote with a folder dedicated to context, for example `gdrive:dbraft-context`. Set `DBRAFT_REMOTE`, `DBRAFT_AGE_RECIPIENT`, and the manifest key or keyring as described in the remote guide. Store the age identity and manifest key separately for recovery. On a new machine, `pull` also needs matching OAuth access to the Drive folder. [DBRaft remote configuration and recovery](remote.md)

```bash
dbraft context backup -project "$project"
dbraft context pull -project "$project" -month 2026-12 -identity /private/recovery.agekey
dbraft context timeline -project "$project" -task DBR-42
```

Local checkpoints are compressed with gzip. `backup` reuses segments that are already published. `pull` verifies and downloads the checkpoints and segments of that month, then builds a local catalog. Also pull earlier months if the selected checkpoint has a parent there. If an object is missing or damaged, `pull` restores the other checkpoints that can be verified, reports the failed IDs, and exits with a nonzero status. A handoff that needs a missing parent fails with `history_gap`. The CLI does not delete remote archives automatically.

Capture supports the local Claude Code and Codex transcript formats covered by fixtures. Capture is limited to 32 MiB per file, and a partial checkpoint can be continued by running the capture again on the same session. DBRaft carries the Git status and the list of changed paths. To bring code changes to another machine, push a commit to Git or transfer a patch through your team's Git workflow. A handoff does not transfer approvals, secrets, or native agent sessions.

## Test recovery with synthetic data

```bash
DBRAFT_REQUIRE_CONTEXT_REMOTE=1 go test ./tests -run '^TestContextRecovery$' -count=1 -v
go test ./internal/contexttimeline -count=1
```

These tests use Git, `age`, `age-keygen`, and the `rclone` local backend. They run the built CLI, two worktrees, two-way context exchange, old checkpoints, recovery without an initial cache, incremental backups, upload retries, and rejection of damaged objects. Before stating support for the Drive profile or agent version your team will use, repeat the smoke test with a disposable repository and Drive folder.

For Antigravity, Command Code, Freebuff, ChatGPT, and Claude, use the [pilot matrix and synthetic brief](context-agent-pilot.md) to separate handoff acceptance tests from native transcript capture tests.

For a Drive drill, set `DBRAFT_CONTEXT_TEST_DRIVE` to a test folder that is already accessible through `rclone`, for example `gdrive:dbraft-drills`, then run the same Go command. The harness creates a random subfolder, uploads encrypted synthetic fixtures, restores from the remote, and rejects a wrong identity. The test subfolder remains available for inspection, and the operator can delete it after the drill.
