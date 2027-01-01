# Management API

Dashboard management routes require the dashboard administrator's Basic authentication. Write and verification requests also require the exact configured `Origin` and `X-Backup-Action: manage`. Manual backup requests use `X-Backup-Action: run`.

Set `?database=<id>` on every database-scoped request. A single configured database is selected automatically when the parameter is absent. See the [database isolation configuration](isolation.md).

| Method and route | Operation |
| --- | --- |
| `GET /api/manage?view=inventory` | List database IDs, display names and source types |
| `GET /api/manage?view=history&page=1` | Import execution records into the database's SQLite history and return 20 records per page |
| `GET /api/manage?view=alerts` | List up to 50 recent failures and stalled executions for the selected worker |
| `GET /api/manage?view=storage` | Read the configured remote account's live quota |
| `GET /api/storage-history?database=<id>&days=30&timezone=UTC` | Read sampled storage trends for one connection, grouped by destination |
| `GET /api/manage?view=policy` | Read the policy, defaulting to 30 days and two verified copies |
| `GET /api/manage?view=integrity` | Read the last persisted destination integrity scan summary for the selected connection |
| `POST /api/manage` with `{"action":"integrity-scan","limit":1000}` | Run a full destination integrity scan (1–20000 backup IDs) and return the report |
| `GET/POST /api/connections` | List managed connections or test, create, duplicate, or rotate a connection |
| `GET/POST /api/connections/storage?database=<id>` | List configured remotes, generate an age identity, or save a storage destination |
| `POST /api/connections/google?database=<id>` | Start Google Drive OAuth for a managed connection |
| `POST /api/connections/storage/s3?database=<id>` | Validate and save S3-compatible storage credentials |
| `GET/POST /api/connections/scheduling?database=<id>` | View the managed delivery URL and test and save a SendMQ key |
| `GET/POST /api/connections/notifications?database=<id>` | View external alert settings or save, test, or disable the destination |
| `POST /api/connections/operations?database=<id>` | Check backup configuration, export a dump, verify a manifest, recover an archive, or restore into a separate empty connection |
| `POST /api/manage` with `{"action":"retention-policy","days":30,"minKeep":2}` | Save the database's retention policy. Add `gfs` for [tiered retention](#tiered-retention) |
| `POST /api/manage` with `{"action":"retention-dry-run"}` | Reverify the remote inventory and report candidate, kept, and unverified backups using the saved policy |
| `POST /api/manage` with `{"action":"retention-delete","ids":["backup-id"],"confirm":"DELETE"}` | Recompute eligibility using the saved policy and remove the selected verified archives |
| `GET /api/recovery` | List backup IDs from the database's configured remote |
| `POST /api/recovery` with `{"action":"verify","id":"backup-id"}` | Reverify a backup and return the signed manifest for offline recovery |
| `GET /api/schedules` | List schedules for the database's exact public target |
| `GET /api/schedules?runsFor=<schedule-id>` | List up to 50 recent manual trials using the saved target |
| `POST /api/schedules` | Create, update, pause, resume, delete or test a schedule |
| `GET/POST /api/backup?id=<execution-id>` | Read or start a worker execution |

Send `action: "create"` with an EventBridge-style `expression` and IANA `timezone`. The API supplies the worker URL and delivery credential, and creates the schedule paused. For all other schedule actions supply the schedule `id`. Use `update` with `expression` and `timezone`, `pause`, `delete`, or `run-once` with an `idempotencyKey`. A test runs a backup against the configured target. Retry an uncertain test submission with the same key. Use `resume` with `successfulRunId` after SendMQ reports a successful trial delivery and the associated worker execution has succeeded. SendMQ also verifies the trial belongs to the current paused schedule revision. Refresh and inspect schedules before retrying a create with an uncertain outcome.

Storage quota describes the rclone account. Retention and recovery scan only the configured database's folder. Verification can take up to five minutes per request. Manual backup requests also accept `timeoutSeconds` from 1 to 7200. See [recovery operations](recovery.md) for retention safeguards and recovery options.

## Retention templates

In the dashboard's Retention view, create a named template with days to keep, minimum verified copies, and optional retention tiers. Select a connection and apply a template version to copy those settings to its policy. Confirm replacement when the connection already has a policy. To switch back to manual settings, edit the policy and confirm replacing its applied template.

Edits create a new version. Connections keep the version they received, including after the workspace template is deleted. Select and apply the new version to update a connection. Connection policy history shows the stored settings and template version for recent changes. Applying a template saves policy settings only. Use **Preview retention** to see eligible backups and enter **DELETE** to confirm removal.

| Request | Purpose |
| --- | --- |
| `GET /api/manage?view=retention-templates` | List workspace templates |
| `POST /api/manage` with `action: "retention-template-create"` and `name`, `days`, `minKeep`, optional `gfs` | Create version 1 |
| `POST /api/manage` with `action: "retention-template-update"`, current `id` and `version`, and the complete new settings | Publish the next version |
| `POST /api/manage` with `action: "retention-template-delete"` and current `id` and `version` | Delete the template from the workspace |
| `POST /api/manage?database=<id>` with `action: "retention-template-apply"`, template `id` and `version` | Save the selected version for a connection. Use `replace: true` to replace an existing policy |
| `GET /api/manage?database=<id>&view=retention-policy-history` | Show the latest 25 recorded policy changes |

Use `replace: true` with `retention-policy` to replace a policy applied from a template. A stale template version returns HTTP 409. Template changes and explicit apply actions are audited by ID and version.

## Tiered retention

Grandfather-father-son tiers keep older recovery points in addition to the age limit and minimum copies:

```json
{"action": "retention-policy", "days": 7, "minKeep": 2,
 "gfs": {"daily": 7, "weekly": 4, "monthly": 12, "yearly": 3, "timezone": "Asia/Jakarta"}}
```

Each tier keeps the newest verified backup in that many of its most recent periods that contain a backup. Weeks follow ISO 8601 and start on Monday. The timezone sets the calendar boundaries. Set a count to `0` to skip a tier. The limits are 366 daily, 260 weekly, 120 monthly, and 50 yearly copies.

A backup becomes a deletion candidate only when it is older than `days`, outside the `minKeep` newest verified copies, and held by no tier. Tiers can only protect more backups. Unverified backups are never candidates. The dry run lists each kept backup under `kept` with its reasons.

Omit `gfs` to leave saved tiers unchanged. Send `"gfs": null` to remove them. Deletion always needs a preview selection and `DELETE`. A worker older than the dashboard refuses tiered previews and deletions, so update both together.

## Backup calendar

Open **Calendar** to review day, week, or month views across connections. The calendar initially uses the browser timezone. Enter an IANA timezone to change the date boundaries. Weeks start on Monday. Use the connection filter or pagination to review longer execution histories.

The calendar combines recorded runs with upcoming slots from active worker schedules. A slot in the current worker schedule that has no execution record after one minute appears as **Missed**. The calendar keeps recorded runs after a restart and does not infer previous schedules or SendMQ delivery slots. During a worker outage, its entries are marked unavailable and other connections remain visible.

Open **Details** for an execution record. **Recovery** opens a successful backup on its connection, where you can verify the encrypted archive and download the signed manifest.

`GET /api/calendar` accepts `date` (YYYY-MM-DD), `view` (`day`, `week`, or `month`), `timezone`, and `page` for connection pages. To page through runs for a single connection, pass `database` and the last event’s `at` and `id` as `after` and `afterId`. Response time ranges are inclusive at `from` and exclusive at `to`.

## Storage usage history

The Overview shows backup growth for the selected connection. Choose a 7, 30, or 90-day window and a destination when the connection has used several. The dashboard uses the browser timezone. API clients can select an IANA `timezone` for calendar-day boundaries and choose `days=7`, `days=30`, or `days=90`. Timestamps are UTC.

The dashboard checks for a sample on startup and every 15 minutes. It reads managed storage directly through rclone and uses the storage endpoint for externally managed workers. It saves the first available sample per UTC day and destination in the connection's SQLite state, up to 90 days and 180 samples per connection. Each sample estimates the size and count of archive and manifest objects in the configured backup folder. Quota fields come from the provider and may describe the whole remote account. A `null` field means the measurement was unavailable. The dashboard retries on the next check if no measurements were available. Older external workers can supply combined backup bytes and quota. Archive bytes, manifest bytes, and object count require an updated external worker.

## Alert channels

Save a destination with `{"action":"save","channel":"<channel>"}` and the fields below. Every host must be listed in `DBRAFT_ALERT_HOSTS`. Personal Google workspaces offer Discord, Slack, Telegram, and Pushover when their respective hosts are approved.

| `channel` | Fields | Host to approve |
| --- | --- | --- |
| `webhook` (default) | `webhook`, optional `bearer` | The webhook's own host |
| `discord` | `webhook` from **Server settings > Integrations** | `discord.com` |
| `slack` | `webhook` for an incoming webhook | `hooks.slack.com` |
| `telegram` | `botToken` from BotFather, `chatId` as a number or public `@channel` | `api.telegram.org` |
| `gotify` (self-hosted mode) | `serverURL` for the HTTPS server or base path, `appToken` from Gotify's Apps tab | The Gotify server hostname |
| `pushover` | `appToken` from a registered application, `userKey` for a user or group | `api.pushover.net` |
| `ntfy` (self-hosted mode) | `serverURL` for the HTTPS origin, `topic`, optional `bearer` or `username` and `password` | The ntfy server hostname |
| `email` (self-hosted mode) | `host`, `port` (number), `security` as `starttls` or `tls`, `from`, `to` as up to 10 comma-separated addresses, optional `username` with `password` | The SMTP server hostname |

`maxAgeSeconds`, `quotaWarningPercent`, and `quotaCriticalPercent` apply to every channel. Credentials are encrypted with the managed key and never returned. The generic webhook receives JSON with `database`, `name`, `kind`, and event details.

For Gotify, enter the base URL such as `https://gotify.example.com` or `https://gotify.example.com/gotify`. DBRaft appends `/message` and sends the application token in a header. Gotify uses priorities 8 for critical alerts, 5 for warnings, and 2 for informational or resolved alerts. [Gotify push message documentation](https://gotify.net/docs/pushmsg)

Pushover uses priorities 1 for critical alerts, 0 for warnings, and -1 for informational or resolved alerts. Save the credentials and select **Send test notification** to confirm they work. Pushover quota responses with a future reset beyond the retry window end the current attempt. [Pushover Message API](https://pushover.net/api)

For ntfy, enter the server origin such as `https://ntfy.example.com` and use a separate topic name. DBRaft sends the topic in the JSON request and credentials in the HTTPS authorization header. The topic is stored with the encrypted connection settings. Use an access-controlled topic for private alerts. ntfy priorities are 5 for critical alerts, 4 for warnings, 3 for informational alerts, and 2 for resolved alerts. [ntfy publishing documentation](https://docs.ntfy.sh/publish/)

For email, DBRaft always uses TLS: `starttls` (usually port 587) upgrades the connection and refuses a server that does not offer STARTTLS, and `tls` (usually port 465) starts encrypted. The server certificate must be valid for the host name. To trust a private CA, start the dashboard with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. The username and password are sent with `AUTH PLAIN` only after TLS is established, and are stored in the encrypted connection settings. Alerts are plain text with the same fields as the other channels, and the `Message-ID` is derived from the incident, so a mail system can drop a repeat. A connection failure or a temporary `4xx` reply before the message is accepted is retried up to three times, waiting 0.5 and then 1 second. A certificate problem, a `5xx` reply, or a rejected login is not retried, and a message is never resent after the server may have accepted it. The dashboard never shows the server's reply text, which can echo addresses or credentials.

A delivery is tried up to three times for rate limits and server errors, waiting at most five seconds between tries. If it still fails, the next monitoring pass sends the incident again. An accepted incident is sent once per destination. `lastDelivery` in the `GET` response shows the latest attempt. Saving, testing, and disabling a destination are recorded in the audit log.
