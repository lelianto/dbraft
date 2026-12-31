# Coding agent timeline backup: analysis and design

Public research was checked on December 26, 2026. This document proposes a DBRaft feature for developers who need to move from Claude Code to Codex, return a few days later, or continue a task on a new machine. The [Agent Recovery design](agent-recovery-implementation.md) covers recovery of an application runtime. This document covers recovery of a developer's work context from Git, available transcripts, and test evidence.

The available commands and the limits of the initial implementation are described in the [usage guide](context-quickstart.md). The architecture section below also contains later options that must be assessed through a pilot.

**Recommendation.** Build one vertical Claude Code ↔ Codex path with a portable handoff package, a timeline per task and worktree, and encrypted incremental backups. Make recovery on a clean machine a release requirement. Export the handoff as a user message for a new session so that the same contract applies in both directions. Use native import as a comparison, and as an optional integration if testing shows a benefit.

## 1. Problems found in public

| Public evidence | Visible need | Limits of the evidence |
| --- | --- | --- |
| Developers who switch between Claude Code and Codex for different kinds of tasks, or to split usage, report having to explain the work again. Community solutions include notes per task, issue trackers, and Markdown handoffs. [r/claude discussion](https://www.reddit.com/r/claude/comments/1uzv9ow/how_do_you_share_codding_session_between_claude/) · [r/codex discussion](https://www.reddit.com/r/codex/comments/1uzv7pt/how_do_you_share_codding_session_between_claude/) | A handoff needs to carry the goal, changes, failed attempts, and next step when the user switches tools in the middle of a task. | User reports. How often the problem occurs across developers has not been measured. |
| T3 Code users ask for handoffs across providers and propose a new session that receives formatted history, after attempts at native continuation ran into incompatibilities. [T3 Code #3797](https://github.com/pingdotgg/t3code/issues/3797) | History that the receiving agent can read has value even if a provider's session state cannot be moved intact. | A feature request on one harness. |
| Codex users report that importing a Claude Code session that has grown can be detected without updating the imported thread. [Codex #53403](https://github.com/openai/codex/issues/53403) | Repeated handoffs need to record which revision was carried over. Claude → Codex → Claude must keep contributions from both sides and avoid repeating context. | A behavior report on a specific version. Reproduce it again when considering a native adapter. |
| Users ask for Codex sessions across devices. Claude Code users report that a changed working path can break session discovery. [Codex discussion #14067](https://github.com/openai/codex/discussions/14067) · [Claude Code #41630](https://github.com/anthropics/claude-code/issues/41630) | Project and checkpoint identity must survive a moved clone, and must tell apart two tasks that use the same repository. | Public requests and reports. Native capabilities keep changing. |
| There is a report of deleted Claude Code transcripts even though the retention setting had been extended. The issue author describes backing up to an `rclone` remote as a solution. [Claude Code #41458](https://github.com/anthropics/claude-code/issues/41458) | A backup must stay recoverable when local logs and the original catalog are unavailable. | A data loss report and solution from a user. Cause and prevalence are not concluded from that report. |

### Most important cases to test

1. **The limit is reached right after debugging.** Claude Code has proved that two approaches fail. Codex needs to know the test results, the constraint that caused the failures, and the next step, including when Claude cannot be asked to write a final summary.
2. **Switching tools for a second opinion.** The user selects a `review` package with the goal, relevant diff, and test results. Old decisions are available by reference. A `continue` package for ongoing work includes the decisions still in force and the approaches already rejected.
3. **Switching back after the second agent edits code.** The history records the relationship between checkpoints and the source of every fact. A Codex test that fails after a new change appears next to Claude's passing result on the old state.
4. **Continuing after several weeks or losing a machine.** The developer pulls the catalog from Drive, finds the checkpoint by task and time, then links it to a new clone. If the base commit only ever existed on the old machine, the context is still readable with the status `base_missing`.
5. **Two parallel tasks in the same repository.** Each worktree has its own timeline. A handoff for task A does not carry test output, patches, or conversations from task B.

The initial target is developers who already use both CLIs on the same repository. Public signals support a product experiment. Market size, handoff frequency, and willingness to pay need direct testing.

## 2. Existing solutions

| Solution | Capabilities usable as a baseline | Design consequence |
| --- | --- | --- |
| Codex native import | `/import` supports Claude Code and Cursor. The CLI documentation mentions up to 50 chats within 30 days. App Server documents the `SESSIONS` migration item along with other configuration types. [Codex import guide](https://learn.chatgpt.com/docs/import) · [Codex App Server](https://learn.chatgpt.com/docs/app-server#detect-and-import-external-agent-config) | One-way import from a new session already exists. Test DBRaft on repeated switches, the opposite direction, old checkpoints, and recovery from an archive. |
| txcript | Native conversion and continuation through a common transcript model. The coverage that survives depends on the source data and target representation. The `continue` path writes a session to a location owned by the target harness. [txcript README](https://github.com/skillsynchq/txcript/blob/main/README.md) · [txcript guide](https://github.com/skillsynchq/txcript/blob/main/docs/usage.md) | Format conversion can improve chat fidelity. It adds a compatibility matrix, writes to target state, and the need to test migration per version. |
| tagteam-ai and codex-claude-handoff | There are Git-aware handoffs, handoff completeness checks, and launching of the next agent. There are also local briefings at session start. [tagteam-ai](https://github.com/MHRabea/tagteam-ai) · [codex-claude-handoff](https://github.com/enskose/codex-claude-handoff) | These are direct competitors for the daily workflow. A Git state preview and use through the native CLI should be the baseline standard. |
| Entire and Kurrent Capacitor | Entire links sessions to commits. Capacitor documents transcript capture and demonstrates Claude Code → Codex. [Entire CLI](https://github.com/entireio/cli) · [Capacitor architecture](https://www.kurrent.io/docs/capacitor/getting-started/system-architecture/) · [Capacitor handoff demo](https://www.youtube.com/watch?v=6NCx7LGJbGs) | Other products already work on timelines and handoffs. Test DBRaft's value on checkpoints before a commit and on recovery from user-managed storage. |
| CASS and Claude Session Backup | CASS extracts evidence from history into a bounded package. Claude Session Backup records a timeline and documents session recovery from a Git archive. [CASS Pack contract](https://github.com/Dicklesworthstone/coding_agent_session_search/blob/main/docs/planning/ANSWER_PACKS_CONTRACT.md) · [Claude Session Backup](https://github.com/DazzleML/Claude-Session-Backup) | Search, compact packages, and restore have precedents. The combined value needs to be proved through a complete recovery workflow. |

The v0.1 choice is **the timeline as the source of evidence and the handoff package as the interface between tools**. Keep a manual `HANDOFF.md`, native import, and full transcripts as comparisons. Native resume is worth adding once the need for chat fidelity is proved and the supported versions can be tested. Moving active processes, tool approvals, internal model state, browser state, and credentials is outside the handoff contract.

## 3. Usage flow and CLI contract

The examples below are a proposed interface. The project contains two worktrees already linked to the same project ID. The source session is selected explicitly after the user checks the list of candidates that match the worktree.

```bash
dbraft context checkpoint -task DBR-42 -source claude-code -session "$claude_session" -label before-switch
dbraft context handoff -checkpoint "$a" -target codex -mode continue -out /private/dbr-42-codex.md
dbraft context checkpoint -task DBR-42 -source codex -session "$codex_session" -from-handoff "$handoff_a" -label after-test
dbraft context backup -project "$project_id"
```

Between the two checkpoints, the user opens a new Codex session in the selected worktree and provides the Markdown as a user message. `-from-handoff` links the Codex work to the previous task and checkpoint. Create a package from the Codex checkpoint to return to Claude Code. The artifact can be inspected before it is passed on. In v0.1, DBRaft does not launch agents or edit code as a side effect of capture and restore.

```bash
dbraft context pull -project "$project_id" -month 2026-12 -identity /secure/recovery.agekey
dbraft context timeline -project "$project_id" -task DBR-42 -json
dbraft context handoff -checkpoint "$b" -target claude-code -mode continue -out /private/dbr-42-claude.md
```

`checkpoint` returns a `checkpoint_id` and the capture and Git status. `backup` returns the number of published checkpoints, the number of new segments, bytes before compression, ciphertext bytes, and the number of attempts still pending. `pull` needs the correct remote root with its access configuration, recovery keys, and project ID. It rebuilds the catalog cache for the selected month. `timeline` returns the catalog completeness status and filters for task, worktree, agent, and time range. JSON mode uses a versioned schema. The handoff destination file must be new and private. Actionable errors include `session_ambiguous`, `source_unsupported`, `base_missing`, `history_gap`, and `archive_unverified`.

## 4. Capture and data model

### Identity, order, and evidence

| Entity | Contract |
| --- | --- |
| `project_id` | A random project ID stored in the DBRaft configuration that can be linked to another clone explicitly. The repository name, Git remote URL, and path only help with matching. |
| `worktree_id`, `task_id` | The local worktree ID and the task selected by the user. Two worktrees are not merged based on a branch or task name. When moving to another machine, the `from_checkpoint_id` relation and project selection link the new copy to the old task. |
| `stream_id`, `generation`, `seq` | A stream binds an installation, worktree, adapter, and native session. Order is determined by the event number per stream and generation. UTC time is used for display. A change of machine or writer creates a new stream. |
| `event` | `event_id`, adapter source and version, sequence, source time if available, type, permitted payload, and source record reference. MVP types cover public messages, filtered tool calls and results, tests, explicit decisions, and observed compaction markers. |
| `checkpoint` | A random ID, `captured_at`, parent or handoff reference, the sequence bound seen per stream, segment list/digests, `HEAD`, branch or detached state, Git status, and the list of missing data categories. |
| `handoff` | An ID, source checkpoint, mode, renderer version, evidence used, package size, and the Git status compared at render time. `from_handoff_id` in the next session preserves the origin of the context. |

Link evidence through `stream_id/generation/seq`. Store the event range in each segment. The second handoff selects evidence by original ID, so that an old handoff that reappears as a user message is not counted as a new observation. Mark test results with a provable commit and workspace fingerprint. For tests seen only in a transcript, store the exit code and recorded output with the label `reported_by_agent`. Show `superseded`, `stale`, or `unknown` when the code state changes and the result has not been verified again.

### Read-only adapters

- **Claude Code.** Start with JSONL transcripts that are selected and mapped to a worktree. Integrate `PreCompact` once manual capture is stable. The hook uses the session ID and `transcript_path` from the payload, writes a local checkpoint with a short deadline, then leaves the upload to a separate command or scheduler. Keep the hook's stdout empty because the service can use it as compaction input. [Claude Code storage](https://code.claude.com/docs/en/how-claude-code-works) · [Claude Code hook contract](https://code.claude.com/docs/en/hooks#precompact)
- **Codex.** The v0.1 adapter reads the selected session file on versions covered by fixtures. Treat the local rollout format as a versioned implementation. For sessions launched through a future DBRaft integration, evaluate App Server `thread`/`turn`/`item` events as structured input. Capture must work for old sessions without changing `.codex`, the SQLite index, or the agent configuration. [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Codex CLI reference](https://learn.chatgpt.com/docs/developer-commands)

One read uses the same file handle and the size limit at the time the file is opened. Consume up to the last complete record. A partial tail waits for the next capture. Store the complete-line offset and prefix digest durably. Verify the prefix before using the offset again. If the file is replaced or truncated, or the prefix changes, start a new generation and report a possible gap. For v0.1, the cost of checking the whole prefix is accepted within the supported file size limit. This avoids the case of a same-size rewrite that escapes a check of size and mtime. Limit the record length and capture size. A damaged or oversized record produces a gap annotation or an explicit error, depending on whether the record boundary can still be trusted.

Store the checkpoint, normalized events, and next cursor as one local batch that is published atomically. The capture cursor advances only after the batch is durable. The upload watermark is recorded separately. After a crash, rebuild the cursor from durable batches, then continue sending batches that have not been published. Serialize capture per stream with an OS lock or a mechanism tested on Windows and Linux. History that was lost before the capture can only be marked through signals such as a changed generation or a known gap.

### Relationship with Git

Use `git rev-parse` for checkout identity, `git status --porcelain=v2 -z` for status, and `git diff` with a controlled format and input. Take metadata before and after the snapshot. If the state changes during capture, repeat once. If the check is still not stable, publish a context checkpoint with the status `workspace_unstable`, without claiming that the patch represents one atomic point. Do not take equal metadata as a guarantee of an atomic filesystem snapshot. [git status format](https://git-scm.com/docs/git-status)

File metadata and `HEAD` are enough for a **handoff** when both agents use the same checkout. Provide an opt-in for storing selected text patches, with staged and unstaged kept separate. Store untracked files only from an explicit allowlist. A reconstruction dry run uses a disposable worktree from the base commit, applies the staged patch first, then the unstaged patch, and rejects a base mismatch. Binary changes, submodules, ignored files, and unavailable local commits appear as checkpoint limitations. Exporting a Git bundle for local commits can be a separate extension. The context backup stays readable if the Git remote is gone or a commit is unavailable.

## 5. A traceable handoff package

The v0.1 renderer is deterministic. It assembles the goal and acceptance criteria from the task input, the latest explicit decisions, paths that failed, touched files, relevant test results, current Git differences, and one next step. If the next step has not been recorded, show `unknown` with the available evidence. Use simple keyword search over selected events, with filters for task, worktree, and the checkpoint time limit. Embeddings, an LLM summarizer, and MCP are extensions for after the basic benefit is proved.

Set an initial limit of 8 KiB of UTF-8 for the Markdown. Report the byte count, and a token estimate if an estimator is configured. A precise token budget needs the target's tokenizer. Reserve room for the goal, Git state, gaps, and next step before taking optional quotes. The renderer cuts at a UTF-8 boundary, keeps evidence references, and marks trimmed parts. `review` mode prioritizes acceptance criteria, the diff, and test results. `continue` mode prioritizes decisions, dead ends, and the next step. A package created from a historical checkpoint uses only evidence up to that checkpoint. The current checkout condition is shown as the latest observation with a separate timestamp.

Store historical commands, tool output, and file contents as safely encoded data quotes. The fixed template instructs the agent to check the checkout, report conflicts, and ask for clarification if the next step is unclear. The renderer does not run quoted commands and does not move them into the system prompt. Treating them as data reduces the chance of misinterpretation, while the sandbox and approvals stay under the target agent's control.

## 6. Incremental archive and Drive recovery

### Objects and publication

- Store JSONL segments per stream and generation. Freeze a segment after 256 events or 4 MiB of plaintext, or at a checkpoint requested by the user. One segment stores each captured event once. A checkpoint stores a small catalog summary and a list of segment references. A new checkpoint without additional events may carry a new Git status and use the previous segment references.
- Use two namespaces on the configured remote, `context-v1/<project_id>/segments/<YYYY-MM>/` and `context-v1/<project_id>/checkpoints/<YYYY-MM>/`. Object IDs are random, and month names come from the UTC capture time. Folder names, approximate times, sizes, and object counts can be visible in Drive. Task titles, branches, paths, content, and plaintext digests are inside the encrypted archive. Validate every path component and derive URIs from the operator configuration. References in a checkpoint must not define a new remote.
- Wrap segments and checkpoints with `backup.GzipSource`, pass the same gzip metadata to `remote.RunWithOptions`, then reuse `age`, read-back verification, and DBRaft manifests. Limit ciphertext bytes and decompressed output on the context path before decoding. Create a bounded API in remote that the Agent Recovery design can also use, with compatibility tests for the existing database restore. [gzip implementation](../internal/backup/compression.go) · [Remote pipeline](../internal/remote/remote.go) · [Archive recovery](../internal/remote/recovery.go)
- Publish a checkpoint only after all of its referenced segments are verified. Record the attempt ID and ciphertext digest in a durable journal before the first remote effect. If the existing `BeforeUpload` callback needs to carry the digest, add a hook that receives artifact metadata without changing old callers. If the process dies after an upload, recover the success only if the by-ID manifest passes verification and the digest equals the journal. An object without a manifest is left as an orphan candidate. A retry uses a new attempt ID, while the logical identity of the segment stays the same. Reuse segment references from the durable batch so that a retry does not create duplicate events in the timeline.
- Writers do not change a shared `latest.json`. Discovery takes immutable checkpoints per month. Order per stream is based on the sequence and parent relation. If two machines produce two continuations of the same checkpoint, the UI/CLI shows a fork. The user selects the branch of work. For v0.1, avoid automatic deletion of context artifacts. Later retention must compute segment reachability from the checkpoints still kept, with a dry run and protection against active writers.

### Restore and index cost

1. `pull` fetches only the checkpoint namespace for the requested month. Verify the signature and ciphertext, decrypt the checkpoint metadata, then build a local catalog. The initial mode reads every small checkpoint object. Cache by verified ID and digest. A monthly index aggregate can be considered after measuring the number of requests. List per prefix and show listing failures or limits as a partial catalog. [DBRaft catalog](../internal/remote/catalog.go)
2. When creating a handoff, fetch only the segments referenced by the needed evidence. Store the core package and minimal references in the checkpoint so that the timeline stays light. If the package includes a test result or decision whose reference cannot be verified, mark that evidence as missing, and return `history_gap` when required evidence is incomplete. The timeline can still show a partial checkpoint.
3. For a clean restore, set up access to the Drive folder again with the matching OAuth client/scope, the `age` identity, and the manifest key/keyring. Keep OAuth and keys separate from the archive. Use an application with the `drive.file` scope that can access the files it created, and run the drill from a new recovery profile. Random names reduce collisions. On Drive, names can be duplicated, and rclone's `--immutable` does not guarantee provider retention. Treat ambiguous name results as an error on the recovery path, and test the behavior before stating Drive support. [DBRaft storage guide](remote.md) · [Google Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)

Capture is enabled per project. Allowlist the fields and event types. Exclude auth/config/key stores, the full environment, and payloads in formats that are not understood. Redact known secret patterns in messages, diffs, and tool output, and record the removal of content without copying its value to logs. Pattern redaction has limits, so a permitted raw transcript remains sensitive data. The local spool and cache live outside the checkout, protected by Unix permissions or Windows ACLs. Use an encrypted remote for data that leaves the host. Transferring a handoff to another provider is a user action in which the user can view the package contents first.

## 7. End-to-end tests and product validation

### Technical gate without provider accounts

Add `tests/context-recovery-drill.sh` to Go CI, using the temporary process pattern, `age`, and the `rclone` local backend from the existing drills. Add a PowerShell smoke test for Windows paths, private directory ACLs, and similar worktrees with different names/paths. Use synthetic fixtures for both adapters. Run the main test through a CLI built from the checkout, with artifact checks that are independent of the renderer code. [Go CI](../.github/workflows/ci.yml) · [Current restore drill](../tests/restore-drill.sh) · [Windows CI](../.github/workflows/windows-recovery.yml)

| Step | Required assertion |
| --- | --- |
| Seed one repository with two worktrees, A and B. Claude A proves that an old approach fails. Add a partial JSONL tail. | Checkpoint A points to the correct commit and error, does not include canary B, and the cursor position stops at a complete line. |
| Create a Claude → Codex package. Add a Codex session fixture with a new edit and test. Create a Codex → Claude package. | The second package contains one piece of evidence for every old decision that is still relevant, and the correct new test. The old test does not appear as verified current. Parse the references and resolve them to the right events. |
| Create the first package again from the historical checkpoint. | Evidence after the checkpoint limit is not included. The current Git condition appears separately. The byte count is within the limit and the UTF-8 stays valid. |
| Run an initial backup, append to the transcript, run the backup again, then run it without changes. | The second backup writes a segment with the new events. A backup without changes writes no new objects. The gzip ratio is measured on a defined fixture, and the handoff size is tested separately from the archive size. |
| Turn off access to the source and cache. Restore from the remote in a new directory with a different repository path. | The catalog is restored with the same IDs and relations. The package of an old point can be built. Nothing is written to the source checkout or native agent state. A missing commit is detected. |
| Interrupt the process before the upload and after manifest publication. Simulate a replaced source file and a clock difference between two writers. | The cursor continues from the durable batch. A retry does not duplicate events. Both branches stay visible. The capture gap is reported. |
| Damage the ciphertext, remove a segment, introduce an ambiguous Drive name, or use a wrong identity. | Invalid content is not used. Missing required evidence gives `history_gap`. The restore path does not publish a false success artifact. |
| Insert a synthetic token, a terminal escape, and instructions in tool output that ask for execution. | The secret canary does not appear after decrypting the exported artifact. Output appears as filtered data. Repository changes and command execution from the payload stay at zero. |

Run `go test ./...`, `go vet ./...`, and the new drill before merging. Before claiming support across agents, run a smoke test with the real Codex and Claude Code CLIs on recorded versions. Use a synthetic repository, make one switch in each direction, and check that the target agent recognizes the failed test and continues from the right revision. Repeat the backup and cold restore path through a disposable Google Drive folder, from a clean recovery profile with an OAuth client that has access. Cloud tests store a sanitized report, sizes, duration, and tool versions. Do not store API keys, OAuth tokens, dumps, or original transcripts in the repository.

### Experiment to separate useful features from merely complete ones

Use several two-stage tasks with measurable answers, such as a cross-platform bug, a migration with a rejected attempt, and an unfinished refactor. Run both Claude Code ↔ Codex directions. For each task, use a comparable target model, initial checkout, and instructions. Randomize the order of conditions and start a new target session for each trial. Store the rubric before running the evaluation.

Compare four conditions: repository and issue only, a manual Markdown handoff, a DBRaft package, and native import if the direction and version support it. Add full transcripts on a subset of tasks to measure context cost and missing detail. Measure the time to the first correct action, repeated failed approaches, developer corrections, answers backed by evidence, input size, and task test pass rate. Assess the backup value separately, through a restore from a clean machine when the source logs are unavailable. The proposed pilot target is that DBRaft packages reduce time or the number of corrections compared with manual notes in both directions, while keeping the test pass rate. Report results per task and model. A small sample gives a directional signal.

## 8. Work order

| Milestone | Deliverable | Gate |
| --- | --- | --- |
| 1. Local handoff | Read-only adapters for Claude Code and Codex, explicit worktree mapping, manual checkpoints, Markdown packages, and two-way fixtures. | One task moves A → B → A with source evidence that can be resolved. The manual baseline is tried on the same task. |
| 2. Timeline backup | Incremental segments, gzip + `age`, existing manifests, monthly catalog, and cold restore in CI. | Recover from the remote when the source and cache are gone. Crash, replay, gap, and worktree isolation tests pass. |
| 3. Integration into regular use | Claude pre-compaction hook, periodic capture, Google Drive drill, Windows smoke test, and developer pilot. | The second backup does not rewrite old content. Handoff and recovery are used on real tasks with comparable metrics. |
| 4. Extension based on results | Selected native import, search across months, read-only MCP, patch recovery, and retention that understands references. | Each has a compatibility contract and improves a measured pilot result. |

The product decision after the pilot depends on two outcomes. First, developers can switch agents without explaining important decisions again and without repeating work already proved to fail. Second, they can get the same handoff back after the old machine is gone. The first outcome tests the daily benefit. The second tests the reason for building this feature in DBRaft.
