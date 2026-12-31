# DBRaft Agent Recovery v0.1 implementation

The target of the first release is to recover one support agent to a new environment, continue one ticket from a stored checkpoint, and prove that its draft uses the recovered document. The drill runs in CI with PostgreSQL, `age`, the `rclone` local backend, and a deterministic Go fixture. All test data is created while the test runs.

The v0.1 scope is a Linux CLI, one agent per dedicated PostgreSQL database, and immutable local UTF-8 documents. The restore target uses the same PostgreSQL major version. Hosted models, vector stores, recovery across runtimes, production activation, and automatic retention belong to the next phase. The repository owns the fixture runtime so that checkpoint behavior and the test contract can be controlled.

## 1. Runtime contract

Store the schema and example fixture data in `examples/support-agent/`. Place the Go adapter used by the CLI in `internal/agentrecovery/supportfixture/`, with the Go standard library and `psql` through `postgres.Connection`. Store tables in the `support_agent` schema and use explicit IDs so that the fixture does not depend on sequence state. The runner receives its configuration from the operator. Prompts and document contents are treated as data, and the fixture determines the next step through explicit transitions.

| Data | v0.1 contract |
| --- | --- |
| `agent_definition` | One row with `agent_id`, `runtime_version`, `prompt`, `model_ref`, `policy_version`, and `fixture_version`. Only `support-fixture/v1` and the `draft-only/v1` policy are served. |
| `documents` | `doc_id`, `sha256`, and `bytes`. Documents are referenced from tickets through a foreign key, stored as `blobs/<sha256>.txt`, and limited to 1 MiB each. |
| `tickets` | Ticket input and document references. All tickets in the fixture DB are restored. |
| `checkpoints` | `ticket_id`, `step`, and `revision`. The `step` values used by the drill are `ready_to_draft`, `drafted`, and `needs_review`. |
| `tool_journal` | A unique `action_id`, `ticket_id`, `tool`, and a status of `prepared`, `succeeded`, or `unknown`. A unique constraint protects the same action per ticket and revision. |
| `drafts` | `ticket_id`, `input_revision`, `citation_doc_id`, `citation_sha256`, and the draft text. A unique constraint on the pair of ticket and input revision. |

Publish a document by creating the complete file and verifying its digest before a DB transaction references it. Only a trusted publisher can write to the corpus directory. The publisher creates immutable files without overwriting. Deleting blobs from disk happens only outside v0.1, so that references still visible to an old snapshot stay valid.

When the drill continues a ticket, the runner takes the requested checkpoint and locks its row in a transaction. For `ready_to_draft`, the runner reads the text from the restored blob, computes the digest, creates a deterministic draft, and stores the draft and checkpoint change in one transaction. A retry for a completed revision reads the existing draft. A ticket with an external action intent of `prepared` or a result of `unknown` goes to `needs_review` in restore mode. The fixture runtime contains no implementation for sending email, payments, or webhooks. Actions already recorded as `succeeded` stay stored and are not run again.

The apply order used by the implementation and race tests:

1. Start a transaction and `SELECT ... FOR UPDATE` the ticket checkpoint. All writers of the fixture journal take the lock on the same checkpoint row before changing the journal.
2. Look up the result for the requested `input_revision`. If the draft already exists, return the stored result. If the checkpoint is already `needs_review` for that revision, return that status. Another revision produces `checkpoint_conflict`.
3. For `ready_to_draft`, check the journal and change to `needs_review` if there is an ambiguous action. Keep the revision in that status so that a retry produces the same decision.
4. On the draft path, insert `drafts(ticket_id, input_revision, ...)` and advance the checkpoint from revision `n` to `n+1` with `UPDATE ... WHERE ticket_id = ... AND revision = ... AND step = 'ready_to_draft'`. Set `step = 'drafted'` and make sure that exactly one row changed. Commit before emitting the result.

Use `psql` parameters quoted as literals, or validated input, for IDs and revisions. Use separate queries run through the same session during the transaction. If the CLI loses the commit result, a retry with the same `ticket_id` and `input_revision` reads the committed result or completes a transaction that never committed.

## 2. CLI commands and configuration

The following proposed commands use single arguments that the test harness can use directly.

```bash
dbraft agent backup -source-db support_src -corpus /srv/support/corpus
dbraft agent verify -id "$id" -identity /secure/recovery.agekey
dbraft agent restore -id "$id" -identity /secure/recovery.agekey \
  -target-db support_drill -out /srv/drills/run-001
dbraft agent drill -target-db support_drill -dir /srv/drills/run-001 \
  -ticket-id T-100 -revision 7
```

`backup`, `verify`, and `restore` use a `DBRAFT_REMOTE` allocated only to agent bundles. The CLI requires the dedicated `agents-v1` remote prefix as the last path segment and rejects a remote root. Use `DBRAFT_AGE_RECIPIENT` and the manifest key file or keyring that is already supported. The ID `agent-<32 random hex characters>` is created with `crypto/rand` and used as the name `<id>.age`. The by-ID path fetches objects from the remote configured by the operator.

The source uses the existing libpq `PG*` configuration. The target uses `postgres.Connection{Prefix: "DBRAFT_TARGET_", Database: ...}` with environment variables such as `DBRAFT_TARGET_PGHOST`, `DBRAFT_TARGET_PGPORT`, `DBRAFT_TARGET_PGUSER`, `DBRAFT_TARGET_PGPASSFILE`, and `DBRAFT_TARGET_PGSSLROOTCERT`. Connections use `verify-full`. Provision the target as a new database on an isolated drill server. Run the restore with a limited role that is not a superuser and has no source credentials. The parent directory of `-out` must already exist, be private, and be under operator control. The `-out` path itself must be new.

Every command writes one JSON object to stdout on success. The common fields are `schema`, `status`, and `duration_ms`. `backup` returns `backup_id`, `captured_at`, and `ciphertext_bytes`. `verify` returns `backup_id` and `document_count`. `restore` returns `backup_id`, `ready_file`, and `document_count`. `drill` returns `backup_id`, `ticket_id`, `input_revision`, `checkpoint`, `citation_id`, `citation_sha256`, and `external_tool_calls`.

A failure gives exit code `1` and one fixed error code on stderr, for example `archive_unverified`, `bundle_invalid`, `target_not_empty`, or `restore_commit_unknown`. Invalid arguments use exit code `2`. `needs_review` is a successful drill result for scenarios that expect a review. The harness must test the `checkpoint` field for each scenario. Error messages and CI reports do not carry prompt contents, documents, passwords, or private key paths.

## 3. Archive format

One recovery point uses one TAR as the logical plaintext. `remote.Run` wraps it into an `.age` object and publishes the `.age.json` manifest that DBRaft already uses. All application metadata is inside the ciphertext. The outer manifest keeps the existing format and keyring.

| TAR entry | Contents |
| --- | --- |
| `bundle.json` | `schema: dbraft.agent/v1`, `backup_id`, `captured_at`, `postgres_major`, `runtime_version`, `policy_version`, dump digest and size, and a list of `doc_id`, `sha256`, and `bytes`. |
| `db.dump` | PostgreSQL custom format dump of the dedicated agent database. |
| `blobs/<sha256>.txt` | One file per unique digest named in `bundle.json`. |

Write `bundle.json` first, `db.dump` second, then the blobs in digest order. The parser uses an entry allowlist and creates its own file names from validated digests. Accept regular files whose size exactly matches the metadata. Reject symlinks, hardlinks, absolute paths, path traversal, duplicate entries, extra or missing blobs, unknown schema versions, and data left after the end of the TAR other than valid TAR padding. JSON validation rejects unknown fields, duplicate keys, and a second JSON value. Digests are validated as 64 lowercase hex characters. Match the bundle ID with `-id`.

The proposed initial limits are 1 MiB for the JSON, at most 256 logical documents, 1 MiB per document, 256 MiB for the dump and all blobs combined, and 258 MiB for the plaintext TAR including headers and padding. Apply the plaintext limit during download/decryption before publishing the staging data, in addition to the size limits per entry. All digests are verified while streaming. Fixtures test input exactly at the limit and one byte larger.

## 4. Backup consistency and publication

1. Open a PostgreSQL `REPEATABLE READ READ ONLY` session, call `pg_export_snapshot()` as the first snapshot operation, and record the server timestamp as `captured_at`. Read `server_version_num`, the agent definition, and the blob list in that session. Use a read-only backup account.
2. Add a snapshot export method in `internal/postgres` that uses the existing libpq connection and `runDump`. Run `pg_dump --snapshot=<id>`, with the snapshot from the session that stays open, to a private staging file with a size limit. Use the custom format, without owners, ACLs, publications, or subscriptions. Run backups while the schema is stable during v0.1. Finish the transaction after `pg_dump` completes. If the session or dump fails, cancel the capture.
3. Open blobs by digest from the snapshot list, verify size and hash while reading, then stream the TAR through a `backup.Source` implementation. Use a private working directory for the dump and open only regular files in the trusted corpus. The `captured_at` metadata describes the DB snapshot with the immutable documents that the snapshot references.
4. Call `remote.Run` with the name `<id>.age`. Reuse `age` encryption, upload through `rclone`, read-back verification, and publication of a signed manifest. A recovery point is considered ready if a matching manifest can be authenticated and the ciphertext passes verification. The raw `remote.Catalog.List` can also see ciphertext without a manifest, so that list must not be used as the list of ready recovery points.
5. On a timeout after a possible upload, report the attempt ID in a structured error without stating success. The operator can run `agent verify` for that ID. If it cannot be verified, retry the capture with a new ID. Leave partial objects for the operator to inspect. Clean up local staging on a normal return or cancel. Directories left behind after a forced stop are treated as sensitive data and cleaned up on the drill host by directory age.

Pass `context.Context` from the CLI to queries, the dump, file reads, encryption processes, and the remote. Use unit review to make sure that the snapshot session is closed, the child process is waited for, and the plaintext dump does not reach the remote on any failure path.

## 5. Verify, restore, and drill

### Verify

Use `remote.Catalog` by ID to authenticate the manifest and check the ciphertext during decryption. Add a `RestoreBounded` entry point to the catalog that uses the same decryption path and a writer with a byte limit. Keep the old `Restore` behavior for existing callers. Decrypt to private staging, and continue to TAR parsing only after the download, ciphertext digest, and decryption succeed. `agent verify` checks the bundle structure and all hashes without touching the target PostgreSQL.

### Restore

1. Reserve the directory with `os.Mkdir` so that two restores with the same `-out` cannot run together. Materialize and validate the bundle there before changing the target. Record the destination identity from the operator configuration, and use a dedicated target PostgreSQL that no runtime uses yet.
2. Use `postgres.Connection.Restore` to check that the target is empty and apply the dump in one transaction. In the `RestoreSession` callback, match the target major version, the single agent definition, the runtime/policy version, and the DB document list with the internal manifest. The reconciliation query uses fixed SQL and reads identity columns with restricted formats. A difference triggers a rollback before the commit.
3. After the commit is acknowledged, delete the dump and TAR from staging, then publish `READY.json` with `backup.Run` in the restore result directory. Keep `bundle.json` and the private blobs for the drill. The local marker contains the backup ID, `bundle.json` digest, version, and the DB name, DB OID, and configured host/port. `drill` checks the marker, target configuration, and invariants before running the fixture.
4. If the restore fails before a DB change, delete the staging data created by that attempt. If the commit status is ambiguous or marker publication fails after the commit, keep the reconciliation material in the private directory without a valid readiness marker. Retry with a new DB and directory. There is no automatic `DROP` of a target selected by the operator.

Provision a unique target per attempt and limit connections to the CI runner or operator running the drill. Reuse the advisory transaction lock from `postgres.Connection.Restore`, which is taken before the empty-target check. Two restores to the same target check the target serially. After the first restore commits, the second attempt sees a schema that is already filled. Limit the waiting time through the context deadline.

### Drill

`agent drill` runs the `support-fixture/v1` adapter compiled into the binary. The bundle and agent definition cannot select a shell command, program, or tool URL. The adapter accesses only the target PostgreSQL and the restored corpus files. Validation output needs only IDs, the checkpoint, the citation digest, and action counts. The full draft stays in the fixture DB so that tests can match the text through an independent query.

## 6. End-to-end tests as a release gate

Add `tests/agent-recovery-drill.sh` to [Go CI](../.github/workflows/ci.yml) after the existing PostgreSQL drill. Use the loopback TLS and temporary key pattern from [restore-drill.sh](../tests/restore-drill.sh). The harness creates two temporary clusters with different ports, data directories, and password files. Build the CLI from the checkout, use a separate `rclone` local remote, and delete the fixture sandbox when finished. The fixtures and scenarios need no API keys or cloud providers.

### Main path

1. Seed `T-100` with a `ready_to_draft` checkpoint at revision `7`, document `DOC-1` with a unique synthetic phrase, and one old action with status `succeeded`. Add `T-200` with a send action in status `prepared` to test `needs_review`.
2. Run `agent backup`, read the ID from the JSON, and check that the remote contains an `.age` and `.age.json` pair. Assert the `age-encryption.org/v1` header, and search the remote to make sure that the plaintext canary phrase does not appear.
3. Stop the source cluster and move the source corpus from its original location. Run `verify`, `restore`, and `drill` in new processes that receive only the target configuration, remote, and recovery keys. Make sure that the source is truly unreachable.
4. Query the target directly with `psql`. Assert that `T-100` moved to `drafted`, there is exactly one draft for input revision `7`, the text contains the phrase found only in `DOC-1`, and the citation digest matches the hash that the harness computed from the fixture document. Assert that the old action stays `succeeded` and there is no new send record.
5. Run the `T-100` drill again with the same revision. Assert that the draft row and content hash are the same. Run the `T-200` drill, and assert a `needs_review` checkpoint, a draft count of zero for that ticket, and no additions to the send journal.
6. Store `backup_id`, capture time, restore duration, drill duration, the actual checkpoint, and assertion results as a sanitized JSON log. The CI success status depends on the harness queries and assertions, in addition to CLI exit codes.

### Failure matrix

| Scenario | Level | Evidence to check |
| --- | --- | --- |
| Changed ciphertext, forged manifest, missing manifest, or wrong identity | E2E | `verify` and `restore` fail, the target DB is empty, and there is no `READY.json`. Each variant uses its own copy of the remote and target. |
| The dump fails, or one source blob is missing, changed, or over the limit | E2E | The backup fails before a manifest is published, and the canary does not appear in the remote. |
| The upload is interrupted after ciphertext started sending | Remote integration | The CLI returns an error. An attempt ID that has only ciphertext is rejected by `agent verify`. A retry with a new ID can still be restored. |
| Extra blob, traversal, link, duplicate entry, JSON duplicate key, or oversized TAR | Unit | The parser rejects it before writing outside staging and before the DB restore. |
| A checkpoint update happens between reading the blob list and `pg_dump` | PostgreSQL integration | The inventory and dump still come from the same snapshot. Synchronize the writer with a test barrier, not a fixed sleep. |
| The internal manifest differs from the query result of a valid dump | E2E | Create a test bundle with valid TAR hashes but different DB references and document lists. Run the real upload pipeline, then assert that the target transaction rolls back and the marker is absent. |
| The target contains a sentinel table, the output already exists, or two restores compete for a target | E2E | The sentinel and old directory are intact. For a contested empty target, at most one restore passes and exactly one marker is ready. |
| Cancel before the commit, and a lost commit acknowledgement | Integration | A cancel before the commit leaves the target empty. After a lost acknowledgement, the CLI reports an ambiguous result and the readiness marker is absent. Use a fault injection test at the commit boundary. |
| External action `prepared` or `unknown` | E2E | A `needs_review` checkpoint, zero external actions, and a retry keeps the review status. |

Before merging, run `go test ./...`, `go vet ./...`, `bash tests/restore-drill.sh`, and `bash tests/agent-recovery-drill.sh`. Go CI still runs the race detector. Run the agent drill twice from a clean workspace to check that the fixture is self-contained and test keys do not leak. Store release evidence as sanitized test logs.

## 7. PR order

| PR | Changes | Merge gate |
| --- | --- | --- |
| 1 | Schema, support fixture runner, immutable corpus, checkpoint transitions, and unique constraints. | Verification with a real PostgreSQL for two workers that take a ticket and retry the same revision. |
| 2 | Snapshot export in `internal/postgres`, TAR format in `internal/agentrecovery`, and wiring of `agent backup` and `agent verify` in `internal/cli`. | Snapshot race test, negative parser tests, remote read-back, and verification of old backups still pass. |
| 3 | `agent restore` and `agent drill`, readiness marker, reconciliation transaction, and CI harness. | The stopped-source path, rollback, filled target, and ambiguous actions pass in CI. |
| 4 | Add a versioned object storage source and an adapter for one external runtime. | The adapter can recover the same fixture and states its checkpoint coverage, compatibility, and external action limits. |

PRs 1–3 produce a demo that can be tested without a cloud account. After that, use a manifest with multiple artifacts if size or partial restore needs require it. The next design requirements are publication of a parent manifest after all object references are ready, and retention that understands dependencies between archives.
