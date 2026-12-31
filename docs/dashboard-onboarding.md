# Connect a database and Google Drive to DBRaft

From an empty dashboard, click **Start setup**. The **Backup setup guide** in **Connections** walks you through testing and saving a database connection, choosing a backup destination, then running and verifying the first backup. The guide follows the selected connection. For a new installation, prepare the dashboard and choose how to connect Drive in [One-time admin setup](#one-time-admin-setup).

## 1. Get the database connection URL

Prepare a dedicated backup database account with read access to the data you need to back up. Connections come from the **DBRaft server**, so allow the server's outbound address or its private network in the database settings. Use admin access or a separate writer role on the recovery database when you run a restore. [Worker configuration and isolation](isolation.md)

| Provider | Where to get the URL and required settings |
| --- | --- |
| **Neon** | Open the project → **Connect**. Select the branch, database, and backup role. Turn off **Connection pooling** and copy the direct URL. Use a `*.neon.tech` host without `-pooler`. [Neon guide](https://neon.com/docs/connect/connect-from-any-app) |
| **Supabase** | Open the project → **Connect**. Select **Direct connection** if the server can reach that endpoint. For an IPv4-only server without the IPv4 add-on, select **Session pooler**. Both use port `5432`. Copy the hostname and username as shown, including the `.PROJECT_REF` suffix on the pooler username. Use the database password. If needed, download the Supabase CA from the database SSL settings. [End-to-end Supabase example](supabase-example.md) · [Supabase connections](https://supabase.com/docs/guides/database/connecting-to-postgres) · [CA and TLS](https://supabase.com/docs/guides/platform/ssl-enforcement) |
| **Other PostgreSQL** | Ask the database admin for the host, port, database name, username, password, and trusted CA, or get them from the provider's console. Use the hostname listed in the certificate. [DBRaft PostgreSQL guide](postgresql.md) |
| **MongoDB / Atlas** | In Atlas, create a **database user** with read access to the source database, then set **Network Access** for the DBRaft server. Open **Connect → Drivers** and copy the URL. Put the database name in the path, for example `/my_database` before `?`. For self-hosted MongoDB, use a TLS endpoint and prepare the CA if you use a private certificate. [Atlas guide](https://www.mongodb.com/docs/atlas/driver-connection/) · [DBRaft MongoDB guide](mongodb.md) |

The examples below use placeholder hostnames and credentials. Replace them with your own values in the dashboard URL field. If the password contains URL characters such as `@`, `:`, `/`, `#`, `%`, or a space, percent-encode only the password part. For example, `@` becomes `%40`. Do not send a URL that contains a password through chat or Git.

```text
postgresql://backup_reader:PASSWORD@db.example.com:5432/my_database
mongodb+srv://backup_reader:PASSWORD@cluster.example.com/my_database?authSource=admin
```

## 2. Add and test the connection in the dashboard

1. Sign in to the dashboard as admin, then open **Connections**.
2. Under **Supported databases**, click **Connect** on Neon, Supabase, PostgreSQL, or MongoDB. The provider name is already filled in on the form. Enter a **Connection name**, then paste the URL into **Database connection URL**.
3. Paste a PEM certificate into **CA certificate** if the database uses a private CA or a provider CA that the server does not trust yet. Use the CA certificate, not a private key.
4. Click **Test connection**. After **Connection test passed** appears, click **Save connection**. DBRaft tests the connection again before it stores the credentials encrypted.
5. Click **Open storage setup** in the guide. **Saved connections** shows the source database and provider and the backup folder on the same row. If **Destination needed** appears, click **Manage** to choose a destination. Workers configured on the server can still be opened with **View backups**.

The connection test checks whether the DBRaft server can reach and sign in to the database. The first backup also tests the read permissions for the dump process and the ability to write to storage.

## 3. Connect Google Drive

1. In **Backup storage**, enter a **Backup folder**, for example `dbraft`. DBRaft creates a separate subfolder for this connection.
2. Enter the **Public age recipient** if you already have one. If not, click **Generate and download age identity**. The dashboard fills in the public recipient and downloads the private identity file. Store that file in a protected place that you can access during a restore.
3. Choose one of the following methods.
   - **Connect Google Drive** if the admin has enabled OAuth. Sign in with the account that will own the backups, review the permissions, then approve. You return to the dashboard and see the message **Google Drive connected**. If the authorization needs to be renewed, use **Reconnect Google Drive** with the same account.
   - **Existing storage** if the server already has a Google Drive rclone remote. Select the remote name, for example `gdrive`, then click **Save storage**. You do not need to repeat the Google sign-in in the dashboard. [rclone remote setup](remote.md)
4. Click **Open in Google Drive** in **Backup storage** or **Recovery** to open the folder in one click. Sign in to Google with an account that has access to the folder. The button uses the sharing permissions already set in Drive.

## 4. Run the first backup and check the result

1. After saving the backup destination, click **Open Overview** in the guide, then click **Run backup**. Leave **Execution ID** empty so that DBRaft creates an ID. The **Storage used** card shows the storage destination and the size of the archives and manifests for the selected connection. Disk or account quota appears separately when available.
2. Wait for the **succeeded** status in the history. Click **Open Recovery**, select the latest backup ID, then click **Verify backup**. A successful result shows **Backup verified · Signed manifest ready** and an **Open Schedules** link for creating a regular schedule.
3. Click **Open in Google Drive**. For one successful backup, the folder contains the encrypted `<backup-id>.age` and `<backup-id>.age.json` with the signed manifest.
4. Before using backups in production, test recovery from **Connections → Manage → Restore and verify archives**. Prepare a separate empty target database, select a recovery point, enter the matching age identity file, select the target, and type the target database name. Click **Restore to database**, then compare the test rows or documents in the target with the source. [Recovery guide](recovery.md)

## One-time admin setup

### Dashboard and worker

Follow the [commands for running the dashboard in the README](../README.md#3-run-the-dashboard-locally). Install `dbraft`, `age`, `age-keygen`, `rclone`, and the database tools on the same server as the dashboard. PostgreSQL, Neon, and Supabase need `psql`, `pg_dump`, and `pg_restore`. MongoDB needs `mongosh`, `mongodump`, and `mongorestore`.

For deployment, use HTTPS and set `DBRAFT_DASHBOARD_ORIGIN` to the exact origin that users open, without a path or trailing slash. Prepare `DBRAFT_DASHBOARD_PASSWORD`, a private `DBRAFT_MANAGEMENT_STATE_DIR` state directory, and a `DBRAFT_MANAGED_KEY_FILE` containing 32 bytes with permission `0600`. Keep a protected backup of this key so that encrypted settings can be recovered. [Server settings reference](dashboard.md#enable-managed-connections)

### Google Drive OAuth from the dashboard

1. Create or select a project in Google Cloud Console. In **APIs & Services → Library**, find **Google Drive API** and enable it.
2. Open **Google Auth Platform**. Fill in **Branding** and choose the **Audience** that matches the application's users. For an external application in **Testing** status, add the Google account that will connect Drive to **Test users**. In **Data Access**, add the scope `https://www.googleapis.com/auth/drive.file` so that the application can access files that it created or that the user granted access to. [Google OAuth configuration](https://developers.google.com/workspace/drive/api/quickstart/js) · [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
3. Open **Clients → Create client**, select **Web application**, then fill in **Authorized redirect URIs** to match the server origin. For example, use `https://backup.example.com/api/connections/google/callback` for production, or `http://127.0.0.1:3000/api/connections/google/callback` for a loopback preview. If the preview runs on another port, register that port. The host, scheme, port, and path must match exactly. [Google credentials](https://developers.google.com/workspace/guides/create-credentials) · [Redirect URI rules](https://developers.google.com/identity/protocols/oauth2/web-server)
4. Store the Client ID and Client Secret in a secret manager or the service's private environment as `DBRAFT_GOOGLE_CLIENT_ID` and `DBRAFT_GOOGLE_CLIENT_SECRET`. Set `DBRAFT_DASHBOARD_ORIGIN` to the origin part of the registered URI. Restart the dashboard. In **Backup storage**, make sure that **Connect Google Drive** appears.
5. For regular backups, match the publishing status and OAuth policy to the permitted users. Google can expire refresh tokens after seven days for external applications in **Testing** status that use Drive scopes. [Google refresh token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)

If you already have a Drive remote, skip the web OAuth setup. Make sure that the dashboard service user can read the rclone configuration, then set `DBRAFT_RCLONE_CONFIG` to that private configuration file. To create a new remote, run `rclone config`, create a remote of type `drive`, select the `drive.file` scope, and complete the Google sign-in with an OAuth client for rclone. Make sure that `rclone listremotes --long` shows the remote name with type `drive`, then select that remote in the dashboard. [rclone Google Drive guide](https://rclone.org/drive/) · [DBRaft storage guide](remote.md)

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| **Test connection** fails for Neon | Use the direct URL without `-pooler`, check the selected branch and role, then make sure that the DBRaft server can reach the host. |
| **Test connection** fails for Supabase | For an IPv4-only server, try the **Session pooler** on port `5432`. Check the pooler username suffix, database password, and CA. Port `6543` is the transaction pooler. |
| **Test connection** fails for MongoDB | Check the Atlas IP access list, database user, database name in the path, and CA chain. |
| The **Connect Google Drive** button does not appear | The admin needs to set both Google OAuth variables and a valid dashboard origin. If an rclone remote already exists, select **Existing storage**. |
| Google shows `redirect_uri_mismatch` or `access_denied` | Match the origin and callback with the list of redirect URIs. Check whether the account is registered as a test user or belongs to a permitted organization. |
| Drive shows **Request access** | Open the link with the Google account that connected the storage or an account that the folder owner has granted access to. |
| The connection test succeeds but the backup fails | Check the dump permissions on schemas and tables, tool version compatibility, storage write access, and the worker execution history. |
