# Dashboard

For a step-by-step walkthrough, see [Connect a database and Google Drive](dashboard-onboarding.md).

Use Node 22.13 or later. From `web`, run `npm ci` and `npm run dev`. Set `DBRAFT_DASHBOARD_PASSWORD` to a random ASCII secret of at least 32 characters and `DBRAFT_DASHBOARD_ORIGIN` to the exact HTTPS origin in deployment. Use HTTPS and restrict access to the dashboard. Sign in with the username `admin`.

Open **Agents → Context Timeline** to browse saved coding-agent checkpoints, search their evidence, and copy a handoff preview. This section uses a context project independently of the database selector. See [dashboard context storage and workspace setup](context-quickstart.md#context-timeline-in-the-dashboard).

Set `DBRAFT_PUBLIC_LANDING=1` to serve the open-source project landing page at `/`. The dashboard moves to `/dashboard` and keeps its authentication requirement. With a Google sign-in gateway, allow visitors to reach the landing page, `/changelog`, the files under `/brand/`, and Next.js static assets. Require a Google operator session on `/dashboard` and the dashboard APIs, then forward the application credential over the private upstream connection.

Shared links to the landing page and `/changelog` show a preview card. Crawlers must be able to read `robots.txt` rules that allow those pages. oauth2-proxy answers `/robots.txt` itself with `Disallow: /`, which stops crawlers that follow it from loading the preview and keeps the site out of search results. Answer that path before oauth2-proxy, for example in the Caddy site block:

```caddyfile
handle /robots.txt {
	respond "User-agent: *
Disallow: /api/
Disallow: /dashboard
Disallow: /oauth2/
"
}
```

The release history at `/changelog` is public in every mode, including when the landing page is off. It is rendered from `CHANGELOG.md` when the dashboard is built and contains no workspace data, so build the dashboard from a full checkout.

## Personal Google workspaces

Enable `DBRAFT_GOOGLE_WORKSPACES=1` and set `DBRAFT_GOOGLE_LOGIN_CLIENT_ID` to the OAuth client audience for dashboard login. A new Google identity gets a personal workspace on its first authenticated dashboard API request. The workspace is keyed by the verified Google subject and its data lives under `workspaces/` in the private management state directory. The existing self-hosted registry stays separate. A first login does not claim or import it.

Optionally set `DBRAFT_ACCOUNTS_DATABASE_URL` to a TLS-enabled PostgreSQL connection string (for example a pooled Neon branch with a least-privilege role) after applying `web/db/migrations/001_workspace_accounts.sql` over a direct owner connection. When configured, DBRaft records verified Google workspace accounts (`workspace_accounts`) with an in-memory sync cache to allow serverless compute scale-to-zero, stores per-workspace redacted audit events in `workspace_audit_events`, and fails closed (`503`) if TLS is disabled or the account database is unreachable. Connection credentials remain encrypted on the dashboard host with `DBRAFT_MANAGED_KEY_FILE`.

Keep the application behind a Google OIDC session gateway. Strip caller-supplied authorization and identity headers at ingress. Forward the signed Google **ID token** as the private upstream bearer credential, preserve the original HTTPS origin, and refresh the gateway session before the ID token expires. The app verifies Google's signature, issuer, expiry, audience, and verified-email claim. Keep the dashboard and API responses private and uncached. Publish the OAuth app with an external audience before opening self-registration.

Personal workspaces support public IPv4 PostgreSQL endpoints and MongoDB Atlas SRV URLs with public TLS certificates. MySQL, MariaDB, and SQLite are refused in this mode. Storage uses the connection's own AWS S3 or Google Drive credentials. The Google Drive OAuth client and scopes are separate from dashboard login. Host-configured rclone remotes, provider API keys, webhook destinations, SendMQ delivery, and custom S3 endpoints are unavailable in this mode. Apply outbound network rules that block private, link-local and cloud metadata addresses for database and storage tools before enabling public signups.

Use the database picker to select a worker. The dashboard shows execution history and storage quota, manages SendMQ schedules and retention policy, and verifies backup recovery points. Select a schedule to edit, test, pause, resume, or cancel it. The dashboard checks that the trial reached `succeeded` on the worker before resuming a known trial.

## Enable managed connections

Run the dashboard as a persistent, self-hosted Node process with `dbraft`, `age`, `age-keygen`, `rclone`, and the native tools for the databases you support on its `PATH`. PostgreSQL connectivity tests use `psql`. MongoDB tests use `mongosh`. A matching native restore tool is required for database restores. Point `DBRAFT_LOCAL_BINARY` at an absolute `dbraft` path when needed. Build the dashboard and worker from the same version.

Set `DBRAFT_MANAGEMENT_STATE_DIR` to a private persistent directory. Create a dedicated 32-byte key outside the checkout with mode `0600` and point `DBRAFT_MANAGED_KEY_FILE` at it. Keep a protected copy of this key for disaster recovery. The dashboard uses it to encrypt connection credentials at rest. Restrict database network access to this deployment, keep its work directory on encrypted storage, and give administrator access only to trusted operators. The dashboard starts one loopback-only worker per managed connection as needed. Existing configured workers continue to use the registry or legacy deployment settings. [Worker isolation](isolation.md)

| Capability | One-time deployment setting |
| --- | --- |
| Existing rclone remotes | Use the existing service configuration or set `DBRAFT_RCLONE_CONFIG`. The dashboard lists valid remote names without returning credentials. |
| Connect Google Drive | Set `DBRAFT_GOOGLE_CLIENT_ID` and `DBRAFT_GOOGLE_CLIENT_SECRET` through the secret manager. Register `<dashboard HTTPS origin>/api/connections/google/callback` on a Google OAuth web client. The dashboard connects with the `drive.file` scope. [OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server) |
| S3 or S3-compatible storage | Supply bucket credentials in the dashboard. For a custom S3 endpoint, add its exact HTTPS authority to `DBRAFT_S3_ENDPOINT_HOSTS`. Use a pre-created bucket with access limited to the backup prefix. |
| SendMQ scheduled backups | Set `DBRAFT_MANAGED_TRIGGER_ORIGIN` to the dedicated public HTTPS origin and use the [delivery-only proxy](../deploy/managed-trigger.caddy). Keep the dashboard sign-in, database, and management routes private. |
| Backup alerts | Set `DBRAFT_ALERT_HOSTS` to a comma-separated list of permitted HTTPS and SMTP hostnames. See the [supported channels and required hosts](management.md#alert-channels). Use independent monitoring to detect a dashboard host outage. |
| PostgreSQL trust store | Optionally set `DBRAFT_POSTGRES_CA_FILE` to the host CA bundle. Supply a provider-specific PEM CA in the connection form where required. |

## Work from the dashboard

1. Open **Connections**, select Neon, Supabase, PostgreSQL, or MongoDB, and enter a dedicated backup account’s connection URL. Use Neon’s direct endpoint, Supabase’s direct or session pooler endpoint on port 5432, or a TLS-enabled MongoDB endpoint with a database in the URI. **Test connection** checks connectivity from the dashboard host. **Save connection** reruns the test and encrypts the settings. [Neon direct connections](https://neon.com/docs/connect/connection-pooling) · [Supabase TLS instructions](https://supabase.com/docs/guides/database/psql)
2. Generate and download an age identity or enter an existing public recipient. Store the identity separately. Select an existing remote, link Google Drive, or connect an S3 bucket. The worker keeps each connection’s archives in its own prefix. Use **Add another destination** to keep existing recovery points accessible while creating a separate backup destination for the same database.
3. Save a scoped SendMQ key and use **Schedules** for recurring runs. **Run backup** accepts an execution ID, which is also the archive name prefix, and an optional timeout. In **Backup tools**, run the configuration check, download a local database dump, or copy an existing dump locally without sending the file to the server.
4. In **Restore and verify archives**, select a recovery point or a local signed manifest. Verify the manifest, download a decrypted dump, or restore using the age identity into a separate empty managed database. PostgreSQL uses a single restore transaction. MongoDB can leave partial data on a failed restore, so use a disposable target. A logical database restore does not restore the provider's non-database services. [Recovery](recovery.md)
5. In **Retention**, set the age limit and minimum copies, and optionally keep [daily, weekly, monthly, and yearly copies](management.md#tiered-retention). Preview the saved rule, select verified candidates, and type `DELETE`. The worker rechecks eligibility immediately before removal. A provider failure stops the batch and reports completed and unresolved backup IDs. In **External backup alerts**, choose an [approved channel](management.md#alert-channels), save it, and send a test. Age-based alerts use successful SendMQ deliveries and are enabled by setting a maximum backup age.

For a managed connection backed by Google Drive, **Open in Google Drive** appears in **Backup storage** and **Recovery** when the folder can be resolved. It opens the existing folder in a new tab and uses your Google account's existing access.

The [management API](management.md) describes existing worker integrations.

## Saved connections

Each provider card shows how many connections are saved for that provider. **Connect** adds a connection and increments that provider's count after the server saves it. In **Saved connections**, choose **Manage** to edit credentials or configure encrypted backup storage. Adding another destination creates a separate saved entry for that database. The count reflects saved connections, including entries that still need a backup destination.

For the Supabase Session pooler, use the project connection string on port 5432 and the project's database password. If the system trust store does not recognize the Supabase CA, download the certificate from **Database → Settings → SSL configuration** and paste its PEM contents into **CA certificate** before testing and saving.

## Backup and migration runs

Choose a source provider in **Backup** or **Migration** to filter the source picker and run history. Migration can still use a compatible PostgreSQL connection from another provider as its target or scratch.

**Backup** uses the selected saved connection and its existing encrypted destination. Select the dump scope for PostgreSQL, then monitor export, upload, and verification in Run status. A successful run shows the backup ID and links to Recovery. Open **Schedules** for native worker schedules and SendMQ delivery settings.

**Migration** uses separate saved PostgreSQL connections for the source, an existing empty target, and an isolated scratch maintenance database. The scratch role needs CREATEDB. Upload the JSON masking policy described in the [migration guide](postgresql-migration.md). The dashboard records the stages and can resume a saved checkpoint. Changing a saved connection blocks resume and routing for that run.

After reconciliation, initialize the libpq service file on the source and configure clients to read that file. Cutover and rollback require confirmation that writers and pools are stopped on both databases. DBRaft checks the migration marker and drift before switching the route. Applications reconnect to pick up the active endpoint.

Run the dashboard as one self-hosted server with the Plan 1–2 DBRaft binary and its database tools installed. Keep the management state directory on a persistent private volume. It contains run state, masking policies, checkpoints, and private libpq password and certificate files referenced by the service file. Interrupted preparation can leave an unmasked export or scratch database. Follow the scratch and checkpoint handling in the [migration guide](postgresql-migration.md).

## Backup metadata and worker schedules

Select a saved connection in **Backup** to include provider metadata. MongoDB metadata uses the saved database connection. Set `DBRAFT_SUPABASE_API_TOKEN` for Supabase. DBRaft derives the project reference from the saved direct or pooler connection. Set `DBRAFT_NEON_API_KEY` and `DBRAFT_NEON_PROJECT_ID` for Neon, then check that the configured project displayed in Backup matches the selected connection. Keep hosted API credentials on the dashboard host. Recovery downloads the full ZIP package and extracts the native archive when restoring to an empty database.

In **Schedules**, select a managed connection with encrypted backup storage. Choose **Interval** with a Go duration of at least one second, such as `30m`, or **Cron** with an IANA timezone and a five-field expression such as `0 2 * * *`. Six fields are supported with seconds first. Cron follows its timezone and interval timing starts when the worker starts. The dashboard host resumes saved schedules on startup and keeps recent runs available for recovery. Worker schedules run full backups and have their own settings alongside SendMQ delivery.
