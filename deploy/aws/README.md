# Deploy a DBRaft worker on AWS

This example runs one DBRaft worker per database on EC2, stores encrypted archives in an S3 bucket, and triggers backups with EventBridge Scheduler. The worker uses `dbraft serve`: a backup request is sent to `POST /backup` with a bearer token, and the worker creates a dump, encrypts it with age, uploads it with rclone, reads the ciphertext back, then writes a signed manifest.

Database credentials, the age recipient, the manifest key, tokens, and the rclone configuration stay on the worker. The S3 bucket receives only ciphertext and manifests. Do not expose the worker port to the public.

## Folder contents

- `Dockerfile`: worker image with `dbraft`, `age`, `rclone`, and `postgresql-client` (Debian bookworm includes version 15; use the PGDG repository for PostgreSQL 16/17). For MongoDB, SQLite, or MySQL/MariaDB, also install the matching client tools in the image or on the host.
- `dbraft-worker.service`: systemd unit for a worker on EC2 with persistent state in `/var/lib/dbraft`.
- `s3-backup-policy.json`: example least-privilege IAM policy per bucket prefix. Replace `REPLACE_BUCKET` and `REPLACE_PREFIX`.
- `scheduler-forwarder/index.py`: Lambda function that forwards EventBridge Scheduler to `POST /backup` with a stable delivery ID.

## 1. Prepare EC2 and the worker

1. Create a small EC2 instance in a private subnet, or a subnet with a security group that allows only the required inbound access. Attach an instance profile with the S3 policy above (replace the placeholders with your bucket and prefix, for example `dbraft/orders`).
2. Install the tools: `dbraft` (built from `./cmd/dbraft` or copied from the image), `age`, `age-keygen`, `rclone`, and `postgresql-client` at least at the database server version. Create a `dbraft` system user.
3. Create `/etc/dbraft/worker.env` owned by `root:root` with mode `0600` (systemd reads it before dropping to the `dbraft` user). Minimum contents for PostgreSQL:

   ```sh
   DBRAFT_SOURCE=postgres
   DBRAFT_LISTEN_ADDR=127.0.0.1:8080
   DBRAFT_STATE_DIR=/var/lib/dbraft/state
   DBRAFT_WORKER_TOKEN=<token of at least 32 characters>
   DBRAFT_MANAGEMENT_TOKEN=<another token of at least 32 characters>
   DBRAFT_REMOTE=s3:REPLACE_BUCKET/REPLACE_PREFIX
   DBRAFT_AGE_RECIPIENT=age1...
   DBRAFT_MANIFEST_KEY_FILE=/etc/dbraft/manifest.key
   PGHOST=<database endpoint>
   PGPORT=5432
   PGUSER=<backup role>
   PGDATABASE=<database name>
   PGPASSFILE=/etc/dbraft/pgpass
   PGSSLROOTCERT=/etc/dbraft/ca.crt
   ```

   Create `manifest.key` with `openssl rand -out /etc/dbraft/manifest.key 32`, owned by `dbraft:dbraft` with mode `0600` (or `0400`). Store copies of the manifest key and age identity in a separate recovery location. Create `pgpass` (and `rclone.conf` if used) owned by `dbraft:dbraft` with mode `0600`, and the CA with mode `0644`.
4. Make sure that `rclone` can use the bucket. With an instance profile, configure rclone to use the instance credentials:

   ```sh
   export RCLONE_CONFIG=/etc/dbraft/rclone.conf
   export RCLONE_CONFIG_S3_TYPE=s3
   export RCLONE_CONFIG_S3_PROVIDER=AWS
   export RCLONE_CONFIG_S3_REGION=ap-southeast-1
   export RCLONE_CONFIG_S3_ENV_AUTH=true
   rclone lsf s3:REPLACE_BUCKET/REPLACE_PREFIX/
   ```

   For Docker, use `-e DBRAFT_LISTEN_ADDR=0.0.0.0:8080`, mount the state directory (`/var/lib/dbraft`) read-write, mount credential files read-only (owned by UID `10001` with mode `0600`/`0400`), and publish the port only to the private network. The image already uses a non-root user.
5. Install the systemd unit:

   ```sh
   sudo install -m 0644 deploy/aws/dbraft-worker.service /etc/systemd/system/dbraft-worker.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now dbraft-worker
   ```

   The worker's HTTP server uses plain HTTP. Put a TLS reverse proxy in front of it (also when a Lambda inside the VPC calls it, because the forwarder requires `https://`). Use the example proxy in `deploy/sendmq-trigger.caddy`, which forwards only `POST /backup`. Do not forward `GET /backup` or `/manage/*`.

6. Test from the worker host with synthetic data: run `dbraft check-config -source postgres`, then `dbraft backup -source postgres`, `dbraft restore-archive -id ...`, and `pg_restore` to a separate empty database. Record the result in [docs/validation.md](../../docs/validation.md).

## 2. IAM and S3

- Create the bucket with **Block Public Access** enabled, default encryption enabled, and versioning according to policy. For Object Lock, create the bucket with Object Lock enabled from the start. Object Lock validation and separate delete credentials are in the development plan and are not yet enforced by the worker.
- The `s3-backup-policy.json` policy limits list, read, write, and delete to one prefix. Move the delete permission to other credentials or another role if retention runs separately. For a worker that does not run retention, remove the `DeleteBackupObjects` statement.
- The manifest key and age identity must not be stored in the same bucket as the archives.

## 3. EventBridge Scheduler (optional, replaces SendMQ)

Use the `scheduler-forwarder/index.py` Lambda with the Python 3.12 runtime in the same VPC as the worker, or point it to the worker's private HTTPS endpoint.

1. Create a Lambda function from `deploy/aws/scheduler-forwarder/index.py`. Set the environment:
   - `DBRAFT_WORKER_URL`: HTTPS URL that ends in `/backup`, for example `https://backup.example.com/backup`
   - `DBRAFT_WORKER_TOKEN`: must equal the worker's `DBRAFT_WORKER_TOKEN`
   Store the token as a secret or a KMS-encrypted environment variable, and limit read permission to this function only.
2. Give the Lambda role the network permissions it needs (an ENI in the VPC when it calls a private address), and give the EventBridge Scheduler role `lambda:InvokeFunction` on that function.
3. Create a schedule with the AWS CLI. Replace the ARN, role, and cron expression:

   ```sh
   aws scheduler create-schedule \
     --name dbraft-orders-daily \
     --schedule-expression 'cron(0 2 * * ? *)' \
     --schedule-expression-timezone 'Asia/Jakarta' \
     --flexible-time-window Mode=OFF \
     --target '{"Arn":"arn:aws:lambda:ap-southeast-1:ACCOUNT:function:dbraft-scheduler-forwarder","RoleArn":"arn:aws:iam::ACCOUNT:role/dbraft-scheduler-role","Input":"{\"schedule_arn\":\"<aws.scheduler.schedule-arn>\",\"scheduled_time\":\"<aws.scheduler.scheduled-time>\"}"}'
   ```

   The Lambda forms the delivery ID from the schedule ARN and the scheduled trigger time. Retries for the same occurrence use the same delivery ID. When you deploy this Lambda, update the input of schedules that still send the `id` field. The worker replies `202` and runs the backup in the background. If the worker is busy, it replies `503`. Configure retries or an alarm on the EventBridge side.

## 4. Alerts and freshness

- Send worker logs to CloudWatch Logs (the `awslogs` driver for containers, or the CloudWatch agent for systemd). The worker logs failures with `event=backup_failed` and the execution ID. Create a metric filter on the pattern `"backup_failed"` and an alarm for values above zero.
- Run a freshness probe from the private network at regular intervals:

  ```sh
  curl -fsS -H "Authorization: Bearer $DBRAFT_MANAGEMENT_TOKEN" \
    "http://WORKER:8080/manage/backup-freshness?maxAgeSeconds=93600"
  ```

  A non-`200` response means `missing`, `stale`, or an error. Create an alarm for probe failures. Do not route this path through a public proxy.
- Also monitor the age of the last successful backup, duration, bucket quota, and state disk space.

## 5. Limitations not covered yet

- Object Lock: the worker does not set object retention yet. Do not enable automatic deletion on a bucket with Object Lock before the validation feature is complete.
- This image installs only `postgresql-client` 15 from Debian bookworm. For PostgreSQL 16/17, use the PGDG repository. For MongoDB, SQLite, or MySQL/MariaDB, add the matching client tools (`mongodb-database-tools`, `sqlite3`, `default-mysql-client`, or `mariadb-client`).
- This example does not cover ECS/Fargate with EFS, KMS for secrets, or Terraform/CloudFormation. Use Secrets Manager or SSM Parameter Store to store tokens and keys in production.
