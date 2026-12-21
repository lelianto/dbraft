# Management API

Dashboard management routes require the dashboard administrator's Basic authentication. Write and verification requests also require the exact configured `Origin` and `X-Backup-Action: manage`. Manual backup requests use `X-Backup-Action: run`.

Set `?database=<id>` on every database-scoped request. A single configured database is selected automatically when the parameter is absent. See the [database isolation configuration](isolation.md).

| Method and route | Operation |
| --- | --- |
| `GET /api/manage?view=inventory` | List database IDs, display names and source types |
| `GET /api/manage?view=history&page=1` | Import execution records into the database's SQLite history and return 20 records per page |
| `GET /api/manage?view=alerts` | List up to 50 recent failures and stalled executions for the selected worker |
| `GET /api/manage?view=storage` | Read the configured remote account's live quota |
| `GET /api/manage?view=policy` | Read the policy, defaulting to 30 days and two verified copies |
| `GET /api/manage?view=integrity` | Read the last persisted destination integrity scan summary for the selected connection |
| `POST /api/manage` with `{"action":"integrity-scan","limit":1000}` | Run a full destination integrity scan (1–20000 backup IDs) and return the report |
| `GET/POST /api/connections` | List managed connections or test, create, duplicate, or rotate a connection |
| `GET/POST /api/connections/storage?database=<id>` | List configured remotes, generate an age identity, or save a storage destination |
| `POST /api/connections/google?database=<id>` | Start Google Drive OAuth for a managed connection |
| `POST /api/connections/storage/s3?database=<id>` | Validate and save S3-compatible storage credentials |
| `GET/POST /api/connections/scheduling?database=<id>` | View the managed delivery URL and test and save a SendMQ key |
| `GET/POST /api/connections/notifications?database=<id>` | View external alert settings or save, test, or disable the webhook |
| `POST /api/connections/operations?database=<id>` | Check backup configuration, export a dump, verify a manifest, recover an archive, or restore into a separate empty connection |
| `POST /api/manage` with `{"action":"retention-policy","days":30,"minKeep":2}` | Save the database's retention policy |
| `POST /api/manage` with `{"action":"retention-dry-run"}` | Reverify the remote inventory and report candidate and unverified backup IDs using the saved policy |
| `POST /api/manage` with `{"action":"retention-delete","ids":["backup-id"],"confirm":"DELETE"}` | Recompute eligibility using the saved policy and remove the selected verified archives |
| `GET /api/recovery` | List backup IDs from the database's configured remote |
| `POST /api/recovery` with `{"action":"verify","id":"backup-id"}` | Reverify a backup and return the signed manifest for offline recovery |
| `GET /api/schedules` | List schedules for the database's exact public target |
| `GET /api/schedules?runsFor=<schedule-id>` | List up to 50 recent manual trials using the saved target |
| `POST /api/schedules` | Create, update, pause, resume, delete or test a schedule |
| `GET/POST /api/backup?id=<execution-id>` | Read or start a worker execution |

Send `action: "create"` with an EventBridge-style `expression` and IANA `timezone`. The API supplies the worker URL and delivery credential, and creates the schedule paused. For all other schedule actions supply the schedule `id`. Use `update` with `expression` and `timezone`, `pause`, `delete`, or `run-once` with an `idempotencyKey`. A test runs a backup against the configured target. Retry an uncertain test submission with the same key. Use `resume` with `successfulRunId` after SendMQ reports a successful trial delivery and the associated worker execution has succeeded. SendMQ also verifies the trial belongs to the current paused schedule revision. Refresh and inspect schedules before retrying a create with an uncertain outcome.

Storage quota describes the rclone account. Retention and recovery scan only the configured database's folder. Verification can take up to five minutes per request. Manual backup requests also accept `timeoutSeconds` from 1 to 7200. See [recovery operations](recovery.md) for retention safeguards and recovery options.
