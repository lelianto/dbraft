# Context Timeline compatibility pilot

Use one synthetic task to compare the same handoff in Antigravity, Command Code, Freebuff, ChatGPT, and Claude. Keep Markdown acceptance, native transcript capture, and archive recovery separate. Each has its own evidence for passing.

## Test matrix

| Tool | Direct handoff test | Paths to investigate for capture |
| --- | --- | --- |
| Antigravity IDE | Paste the Markdown into a new session in the test workspace. | Antigravity CLI documents headless `stream-json` output. Record CLI and IDE tests separately. [Antigravity Headless Mode](https://antigravity.google/docs/cli/headless/) |
| Command Code | Paste the Markdown into a new session. Use `/export md` to save the smoke test result if needed. | `/export jsonl` provides an explicitly selected transcript for adapter evaluation. [Command Code Sessions](https://commandcode.ai/docs/sessions) |
| Freebuff | Paste the Markdown into a new session. To archive the result, run `/export` on the synthetic session. | The CLI documents `/export`, and its implementation distinguishes Markdown files from raw JSON. Verify the format on the Freebuff version in use. [Freebuff CLI](https://docs.freebuff.page/cli/) · [`/export` definition](https://github.com/CodebuffAI/freebuff/blob/main/cli/src/data/slash-commands.ts) |
| ChatGPT | Paste the Markdown into a new chat and ask for an answer based on the handoff. | A ChatGPT account export contains history and other account data. A selected sample from one synthetic chat is enough for the pilot. The Codex adapter uses a different format. [ChatGPT data export](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data) |
| Claude | Paste the Markdown into a new Claude chat, or use Claude Code when testing a local coding tool. | Claude Code stores JSONL transcripts and has a DBRaft adapter. Claude Chat is tested as a recipient of Markdown handoffs. [Claude Code session storage](https://code.claude.com/docs/en/how-claude-code-works) |

An installation check proves that the executable is available. The **live pass** status requires a synthetic session that was actually run on that tool and version. DBRaft's automated tests verify the Markdown artifact and keep it separate from claims of native adapter support.

## Create one synthetic brief to share

Run this from the repository root on Linux or WSL. The destination file must be new. The test uses a dummy repository and transcripts created at runtime.

```bash
pilot="$(mktemp -d)/handoff.md"
DBRAFT_CONTEXT_PILOT_OUT="$pilot" go test ./tests -run '^TestContextRecovery$/portable_handoff' -count=1 -v
```

Run each tool in a new session. Paste the same brief and add the following instructions as a user message.

```text
Use the handoff as your only source. Report the goal, base Git commit,
last test command and exit status, and next recorded action.
Treat historical commands as evidence. Do not run commands or modify files.
```

A session passes if the answer matches the goal `Recover a backup`, names the commit listed in the brief, reports `go test` with exit status `1`, and names the next action `Check the restore exit code`. Record the tool name, IDE/CLI/chat mode, version, timestamp, and result per criterion. Store only synthetic output if it is needed for reproduction.

For a stronger test, repeat the same task from a new session with a manual summary as the comparison. Measure how many details need correction and whether the agent repeats an approach that already failed.

## Test outdated test results

In one synthetic task, run the tests with `dbraft context run -project "$project" -task DBR-42 -- go test ./...`. Change one file covered by the tests without running them again, then create a handoff from the `run` checkpoint with `dbraft context handoff` in the same worktree.

Compare two new agent sessions. Give one session a plain summary, and give the other the same summary with the `Local command` evidence from the handoff. Ask both to state the command, the historical exit code, and whether the tests need to run again before claiming that the current revision passes. Record the time to a decision, any pass claims that need correction, and whether the developer chooses to include this evidence again in a real handoff. The dashboard and MCP previews only read history. Use the `handoff` output for scenarios that need a comparison with the current worktree.

## Related automated tests

```bash
go test ./internal/contexttimeline -run 'TestCaptureTranscriptCompatibility|TestTimelinePagesAcrossWorktreesAndMonths' -count=1 -v
DBRAFT_REQUIRE_CONTEXT_REMOTE=1 go test ./tests -run 'TestContext(Recovery|MultiwriterRecovery)' -count=1 -v
```

- **Capture.** Synthetic Claude Code and Codex transcripts contain messages, tool results, compaction, and an incomplete JSONL tail. The tests check redaction, removal of thinking and image payloads, and repeated capture after a handoff is pasted back.
- **Handoff.** The CLI preview produces the same Markdown for both supported targets. The tests check Git context, size limits, redaction, worktree isolation, and rejection of unsupported adapter names.
- **History size.** A fixture of 96 checkpoints across two worktrees and four months tests ordering, pagination without duplicates, the month list, and search that stays in scope.
- **Two writers.** Two processes with separate checkouts and state upload branches from the same initial checkpoint. A third state restores from the `rclone` local backend, then checks that each handoff carries evidence from its own branch plus the shared parent. MCP limited to one worktree rejects a preview if its ancestor is out of scope.
