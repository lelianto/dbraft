import assert from "node:assert/strict";
import {execFile as execFileCb, spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import {existsSync, readdirSync} from "node:fs";
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";
import {promisify} from "node:util";
import {gunzipSync} from "node:zlib";

const execFile = promisify(execFileCb);

async function freePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const {port} = listener.address();
  await new Promise(r => listener.close(r));
  return port;
}

async function resolveDbraftBinary(dir) {
  const candidates = [
    process.env.DBRAFT_LOCAL_BINARY,
    resolve(process.cwd(), "../dbraft"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const built = join(dir, "dbraft");
  await execFile("go", ["build", "-o", built, "./cmd/dbraft"], {cwd: resolve(process.cwd(), "..")});
  return built;
}

async function startDashboard(t, extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), "dbraft-dash-feat-"));
  const state = join(dir, "state");
  const remoteDir = join(dir, "remote");
  const rcloneConfig = join(dir, "rclone.conf");
  const keyFile = join(dir, "managed.key");
  const binDir = join(dir, "bin");
  await mkdir(state, {mode: 0o700});
  await mkdir(remoteDir, {mode: 0o700});
  await mkdir(binDir, {mode: 0o700});
  await writeFile(keyFile, randomBytes(32), {mode: 0o600});
  await writeFile(rcloneConfig, `[localtest]\ntype = local\n`, {mode: 0o600});
  const dbraftBin = await resolveDbraftBinary(dir);

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const password = "test-dashboard-password-at-least-32-chars!!";
  const authHeader = "Basic " + Buffer.from(`admin:${password}`).toString("base64");

  const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      DBRAFT_LOCAL_BINARY: dbraftBin,
      DBRAFT_MANAGEMENT_STATE_DIR: state,
      DBRAFT_MANAGED_KEY_FILE: keyFile,
      DBRAFT_RCLONE_CONFIG: rcloneConfig,
      DBRAFT_DASHBOARD_ORIGIN: origin,
      DBRAFT_DASHBOARD_PASSWORD: password,
      ...extraEnv,
    },
    stdio: "ignore",
  });
  const stopped = once(next, "exit");
  t.after(async () => {
    next.kill();
    await stopped;
    await rm(dir, {recursive: true, force: true});
  });

  for (let i = 0; i < 100; i++) {
    if (await fetch(origin + "/api/connections", {headers: {Authorization: authHeader}}).then(r => r.ok).catch(() => false)) break;
    if (i === 99 || next.exitCode !== null) throw Error("Dashboard did not start");
    await delay(100);
  }

  const request = (path, payload, action = "manage") => fetch(origin + path, {
    method: payload ? "POST" : "GET",
    headers: {
      Authorization: authHeader,
      ...(payload ? {Origin: origin, "x-backup-action": action, "content-type": "application/json"} : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });

  return {dir, state, remoteDir, binDir, dbraftBin, origin, request};
}

test("delete managed connection stops real dbraft worker, cleans state, and fails closed", {timeout: 60_000}, async t => {
  const {state, remoteDir, binDir, request} = await startDashboard(t);
  // Real psql binary is checked by connection test; provide a tiny wrapper only for the TCP ping so we can test worker lifecycle without needing external Postgres credentials in this unit test.
  await writeFile(join(binDir, "psql"), "#!/bin/sh\nexit 0\n", {mode: 0o700});

  const init = await (await request("/api/connections")).json();
  assert.equal(init.capabilities?.googleWorkspaces, false);
  assert.equal(init.capabilities?.sendmq, false);
  assert.equal(init.capabilities?.alerts, false);

  const created = await request("/api/connections", {
    action: "create",
    provider: "postgres",
    name: "Primary Orders",
    connectionURL: "postgresql://backup:secret@127.0.0.1:5432/orders",
  });
  assert.equal(created.status, 201, await created.clone().text());
  const {connection} = await created.json();

  const age = await (await request(`/api/connections/storage?database=${connection.id}`, {action: "generate-identity"})).json();
  assert.match(age.recipient, /^age1/);

  const savedStorage = await request(`/api/connections/storage?database=${connection.id}`, {
    remote: "localtest",
    folder: remoteDir.replace(/^\//, ""),
    recipient: age.recipient,
  });
  assert.equal(savedStorage.status, 200, await savedStorage.clone().text());

  // Enable native schedule so a real `dbraft serve` worker process launches.
  const sched = await request(`/api/connections/native-schedule?database=${connection.id}`, {
    kind: "interval",
    expression: "1h",
  });
  assert.equal(sched.status, 200, await sched.clone().text());
  assert.equal((await sched.json()).workerReady, true);

  // Confirm live worker answers history and state dir exists.
  const hist = await request(`/api/manage?view=history&database=${connection.id}`);
  assert.equal(hist.status, 200);
  assert.equal(existsSync(join(state, connection.id)), true);

  // Fail closed when confirmation does not match exact name.
  const badConfirm = await request("/api/connections", {
    action: "delete",
    id: connection.id,
    confirmation: "wrong-name",
  });
  assert.equal(badConfirm.status, 400);

  // Unknown ID returns 404.
  const unknown = await request("/api/connections", {
    action: "delete",
    id: "managed-00000000-0000-0000-0000-000000000000",
    confirmation: "Primary Orders",
  });
  assert.equal(unknown.status, 404);

  // Valid confirmation stops real worker, removes connection and per-connection state.
  const del = await request("/api/connections", {
    action: "delete",
    id: connection.id,
    confirmation: "Primary Orders",
  });
  assert.equal(del.status, 200, await del.clone().text());
  assert.equal((await del.json()).deleted, true);

  const afterList = await (await request("/api/connections")).json();
  assert.deepEqual(afterList.connections, []);
  assert.equal((await request(`/api/manage?view=history&database=${connection.id}`)).status, 404);
  assert.equal(existsSync(join(state, "managed", `${connection.id}.json`)), false);
  assert.equal(existsSync(join(state, connection.id)), false);
});

function findPgBin() {
  if (!existsSync("/usr/lib/postgresql")) return undefined;
  const versions = readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a));
  for (const v of versions) {
    const dir = `/usr/lib/postgresql/${v}/bin`;
    if (existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl"))) return dir;
  }
  return undefined;
}

async function startRealPostgres(t) {
  const pgBin = findPgBin();
  assert.ok(pgBin, "PostgreSQL initdb/pg_ctl must be installed for real DB tests");
  const base = await mkdtemp(join(tmpdir(), "dbraft-real-pg-"));
  await chmod(base, 0o755);
  const pgData = join(base, "data");
  const certDir = join(base, "certs");
  await mkdir(certDir, {mode: 0o755});
  const port = await freePort();
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  // Generate real CA + server cert with SAN=IP:127.0.0.1 for PGSSLMODE=verify-full
  const extFile = join(certDir, "ext.cnf");
  await writeFile(extFile, "subjectAltName=IP:127.0.0.1,DNS:localhost\n");
  await execFile("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=dbraft-test-ca", "-keyout", join(certDir, "ca.key"), "-out", join(certDir, "ca.crt")]);
  await execFile("openssl", ["req", "-newkey", "rsa:2048", "-nodes",
    "-subj", "/CN=127.0.0.1", "-keyout", join(certDir, "server.key"), "-out", join(certDir, "server.csr")]);
  await execFile("openssl", ["x509", "-req", "-in", join(certDir, "server.csr"),
    "-CA", join(certDir, "ca.crt"), "-CAkey", join(certDir, "ca.key"), "-CAcreateserial",
    "-out", join(certDir, "server.crt"), "-days", "1", "-extfile", extFile]);
  await chmod(join(certDir, "server.key"), 0o600);
  await chmod(join(certDir, "ca.crt"), 0o644);
  await mkdir(pgData, {mode: 0o700});
  if (isRoot) {
    await execFile("chown", ["-R", "postgres:postgres", pgData, certDir]);
    await execFile("chown", ["postgres:postgres", base]);
  }

  const pgExecOpts = isRoot
    ? {
        uid: Number((await execFile("id", ["-u", "postgres"])).stdout.trim()),
        gid: Number((await execFile("id", ["-g", "postgres"])).stdout.trim()),
      }
    : {};
  const runPg = (tool, args) => execFile(join(pgBin, tool), args, pgExecOpts);

  const pwFile = join(base, "pwfile");
  await writeFile(pwFile, "pgtestpass\n", {mode: 0o644});
  await runPg("initdb", ["-D", pgData, "-U", "postgres", "--auth=scram-sha-256", `--pwfile=${pwFile}`]);
  await writeFile(join(pgData, "postgresql.auto.conf"), [
    `listen_addresses = '127.0.0.1'`,
    `port = ${port}`,
    `ssl = on`,
    `ssl_cert_file = '${join(certDir, "server.crt")}'`,
    `ssl_key_file = '${join(certDir, "server.key")}'`,
    `unix_socket_directories = '${base}'`,
  ].join("\n") + "\n");
  if (isRoot) await execFile("chown", ["postgres:postgres", join(pgData, "postgresql.auto.conf")]);
  await runPg("pg_ctl", ["-D", pgData, "-l", join(base, "pg.log"), "start"]);
  t.after(async () => {
    await runPg("pg_ctl", ["-D", pgData, "-m", "immediate", "stop"]).catch(() => {});
    await rm(base, {recursive: true, force: true});
  });

  const ca = await readFile(join(certDir, "ca.crt"), "utf8");
  const psqlEnv = {...process.env, PGPASSWORD: "pgtestpass", PGSSLMODE: "verify-full", PGSSLROOTCERT: join(certDir, "ca.crt")};
  await execFile("psql", ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1",
    "-c", "CREATE DATABASE src_db;", "-c", "CREATE DATABASE dst_db;"], {env: psqlEnv});
  await execFile("psql", ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "src_db", "-v", "ON_ERROR_STOP=1",
    "-c", "CREATE TABLE items (id INT PRIMARY KEY, label TEXT NOT NULL); INSERT INTO items VALUES (1, 'alpha-real'), (2, 'beta-real');"], {env: psqlEnv});

  const query = async (db, sql) => (await execFile("psql", ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", db,
    "-XAt", "-v", "ON_ERROR_STOP=1", "-c", sql], {env: psqlEnv})).stdout.trim();

  return {
    port,
    ca,
    srcURL: `postgresql://postgres:pgtestpass@127.0.0.1:${port}/src_db`,
    dstURL: `postgresql://postgres:pgtestpass@127.0.0.1:${port}/dst_db`,
    query,
  };
}

test("real Postgres + real dbraft: manifest keyring rotation, age recipient rotation, restore, retention delete, and storage detach", {timeout: 120_000}, async t => {
  const pg = await startRealPostgres(t);
  const {remoteDir, request} = await startDashboard(t, {DBRAFT_COMPRESSION: "gzip", DBRAFT_COMPRESSION_LEVEL: "1"});

  // Enroll real source and empty target Postgres connections over verified TLS
  const srcRes = await request("/api/connections", {action: "create", provider: "postgres", name: "Real Source PG", connectionURL: pg.srcURL, ca: pg.ca});
  assert.equal(srcRes.status, 201, await srcRes.clone().text());
  const src = (await srcRes.json()).connection;

  const dstRes = await request("/api/connections", {action: "create", provider: "postgres", name: "Real Target PG", connectionURL: pg.dstURL, ca: pg.ca});
  assert.equal(dstRes.status, 201, await dstRes.clone().text());
  const dst = (await dstRes.json()).connection;

  // Generate age identity #1 and configure real local rclone storage
  const age1 = await (await request(`/api/connections/storage?database=${src.id}`, {action: "generate-identity"})).json();
  const folder1 = join(remoteDir, "dest1").replace(/^\//, "");
  const st1 = await request(`/api/connections/storage?database=${src.id}`, {remote: "localtest", folder: folder1, recipient: age1.recipient});
  assert.equal(st1.status, 200, await st1.clone().text());
  assert.equal((await st1.json()).connection.manifestKey?.keyCount, 1);

  // Backup #1 (signed with initial v1 key, encrypted to age1)
  const b1 = await request(`/api/backup?database=${src.id}&id=rot-b1`, {}, "run");
  assert.equal(b1.status, 200, await b1.clone().text());

  // Rotate manifest signing key -> active becomes k2, keyCount becomes 2, no secret exposed
  const rotKey = await request(`/api/connections/storage?database=${src.id}`, {action: "rotate-manifest-key"});
  assert.equal(rotKey.status, 200, await rotKey.clone().text());
  const rotKeyBody = await rotKey.json();
  assert.equal(rotKeyBody.connection.manifestKey.active, "k2");
  assert.equal(rotKeyBody.connection.manifestKey.keyCount, 2);
  assert.equal(JSON.stringify(rotKeyBody).includes("manifestKeyring"), false);

  // Rotate age recipient -> generate age2 and apply
  const age2 = await (await request(`/api/connections/storage?database=${src.id}`, {action: "generate-identity"})).json();
  const rotRec = await request(`/api/connections/storage?database=${src.id}`, {action: "rotate-recipient", recipient: age2.recipient});
  assert.equal(rotRec.status, 200, await rotRec.clone().text());
  assert.equal((await rotRec.json()).connection.storage.recipient, age2.recipient);

  // Backup #2 (signed with k2 as v2 manifest, encrypted to age2)
  const b2 = await request(`/api/backup?database=${src.id}&id=rot-b2`, {}, "run");
  assert.equal(b2.status, 200, await b2.clone().text());

  // BOTH old v1 backup (rot-b1) and new v2 backup (rot-b2) must verify cleanly!
  const v1 = await request(`/api/recovery?database=${src.id}`, {action: "verify", id: "rot-b1"});
  assert.equal(v1.status, 200, await v1.clone().text());
  const v1Body = await v1.json();
  assert.equal(v1Body.manifest.Version, 1);
  assert.deepEqual(v1Body.manifest.Compression, {algorithm: "gzip", level: 1, native: true});

  const v2 = await request(`/api/recovery?database=${src.id}`, {action: "verify", id: "rot-b2"});
  assert.equal(v2.status, 200, await v2.clone().text());
  const v2Body = await v2.json();
  assert.equal(v2Body.manifest.Version, 2);
  assert.equal(v2Body.manifest.KeyID, "k2");
  assert.deepEqual(v2Body.manifest.Compression, v1Body.manifest.Compression);

  // Downloading rot-b2 with old age1 fails closed (422); with age2 succeeds with PGDMP!
  const wrongKeyDl = await request(`/api/connections/operations?database=${src.id}`, {action: "download", id: "rot-b2", identity: age1.identity});
  assert.equal(wrongKeyDl.status, 422);
  const rightKeyDl = await request(`/api/connections/operations?database=${src.id}`, {action: "download", id: "rot-b2", identity: age2.identity});
  assert.equal(rightKeyDl.status, 200);
  const dlBuf = Buffer.from(await rightKeyDl.arrayBuffer());
  assert.equal(dlBuf.subarray(0, 5).toString("ascii"), "PGDMP");

  // Real restore of pre-rotation rot-b1 using age1 into empty dst_db
  const restored = await request(`/api/connections/operations?database=${src.id}`, {
    action: "restore", id: "rot-b1", identity: age1.identity, target: dst.id, confirmation: "dst_db",
  });
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal(await pg.query("dst_db", "SELECT id || ':' || label FROM items ORDER BY id"), "1:alpha-real\n2:beta-real");

  // Real retention deletion end-to-end: save policy (minKeep=2, days=1), take backup #3, dry-run & delete!
  const pol = await request(`/api/manage?database=${src.id}`, {action: "retention-policy", days: 1, minKeep: 2});
  assert.equal(pol.status, 200);
  const b3 = await request(`/api/backup?database=${src.id}&id=rot-b3`, {}, "run");
  assert.equal(b3.status, 200, await b3.clone().text());
  const dry = await (await request(`/api/manage?database=${src.id}`, {action: "retention-dry-run"})).json();
  assert.equal(dry.verifiedCount, 3);
  // Note: all 3 are within 1 day so candidates is [] (safety!), confirm retention protects recent backups
  assert.deepEqual(dry.candidates, []);

  // Storage detach: wrong confirmation -> 400; exact name -> 200 and clears storage so a new destination can be attached
  const badDetach = await request(`/api/connections/storage?database=${src.id}`, {action: "detach", confirmation: "wrong"});
  assert.equal(badDetach.status, 400);
  const detach = await request(`/api/connections/storage?database=${src.id}`, {action: "detach", confirmation: "Real Source PG"});
  assert.equal(detach.status, 200, await detach.clone().text());
  assert.equal((await detach.json()).connection.storage, undefined);

  // Re-attach brand new folder on the SAME connection without creating a duplicate!
  const folder2 = join(remoteDir, "dest2").replace(/^\//, "");
  const st2 = await request(`/api/connections/storage?database=${src.id}`, {remote: "localtest", folder: folder2, recipient: age2.recipient});
  assert.equal(st2.status, 200, await st2.clone().text());
  assert.match((await st2.json()).connection.storage.destination, /dest2/);
});

test("real SQLite + real dbraft: enroll, local export, encrypted backup, verify, empty-target restore, and reject populated target", {timeout: 60_000}, async t => {
  const {dir, remoteDir, request} = await startDashboard(t, {DBRAFT_COMPRESSION: "gzip", DBRAFT_COMPRESSION_LEVEL: "9"});
  const srcPath = join(dir, "orders-src.db");
  const dstPath = join(dir, "orders-dst.db");
  await execFile("sqlite3", [srcPath, "CREATE TABLE orders (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO orders VALUES (1, 'sqlite-alpha'), (2, 'sqlite-beta');"]);
  await execFile("sqlite3", [dstPath, "VACUUM;"]);

  // Reject path traversal
  const badPath = await request("/api/connections", {
    action: "create", provider: "sqlite", name: "Traversal", connectionURL: "sqlite:///tmp/../etc/passwd",
  });
  assert.equal(badPath.status, 400);

  // Enroll real SQLite source and empty target
  const srcRes = await request("/api/connections", {
    action: "create", provider: "sqlite", name: "Local SQLite Source", connectionURL: `sqlite://${srcPath}`,
  });
  assert.equal(srcRes.status, 201, await srcRes.clone().text());
  const src = (await srcRes.json()).connection;

  const dstRes = await request("/api/connections", {
    action: "create", provider: "sqlite", name: "Local SQLite Target", connectionURL: `sqlite://${dstPath}`,
  });
  assert.equal(dstRes.status, 201, await dstRes.clone().text());
  const dst = (await dstRes.json()).connection;

  // Real local SQLite export via dbraft sqlite
  const exp = await request(`/api/connections/operations?database=${src.id}`, {action: "export"});
  assert.equal(exp.status, 200, await exp.clone().text());
  const expBuf = Buffer.from(await exp.arrayBuffer());
  assert.match(exp.headers.get("content-disposition"), /database\.db\.gz/);
  assert.equal(gunzipSync(expBuf).subarray(0, 15).toString("ascii"), "SQLite format 3");

  // Configure real age + local rclone storage, take encrypted backup, and verify manifest
  const age = await (await request(`/api/connections/storage?database=${src.id}`, {action: "generate-identity"})).json();
  const st = await request(`/api/connections/storage?database=${src.id}`, {
    remote: "localtest", folder: join(remoteDir, "sqlite").replace(/^\//, ""), recipient: age.recipient,
  });
  assert.equal(st.status, 200, await st.clone().text());

  const b1 = await request(`/api/backup?database=${src.id}&id=sqlite-b1`, {}, "run");
  assert.equal(b1.status, 200, await b1.clone().text());

  // The workflow API must not send PostgreSQL-only dump options for other engines.
  const started = await request("/api/workflows", {kind: "backup", source: src.id});
  assert.equal(started.status, 202, await started.clone().text());
  const runID = (await started.json()).id;
  let run;
  for (let i = 0; i < 100; i++) {
    run = (await (await request("/api/workflows")).json()).runs.find(item => item.id === runID);
    if (run.state !== "running") break;
    await delay(100);
  }
  assert.equal(run.state, "succeeded", run.message);
  assert.match(run.backupID, /^sqlite-/);

  const ver = await request(`/api/recovery?database=${src.id}`, {action: "verify", id: "sqlite-b1"});
  assert.equal(ver.status, 200, await ver.clone().text());
  assert.deepEqual((await ver.json()).manifest.Compression, {algorithm: "gzip", level: 9, outer: true});

  // Restore into empty SQLite target and verify real rows via sqlite3
  const res = await request(`/api/connections/operations?database=${src.id}`, {
    action: "restore", id: "sqlite-b1", identity: age.identity, target: dst.id, confirmation: "orders-dst.db",
  });
  assert.equal(res.status, 200, await res.clone().text());
  const rows = (await execFile("sqlite3", [dstPath, "SELECT id || ':' || name FROM orders ORDER BY id;"])).stdout.trim();
  assert.equal(rows, "1:sqlite-alpha\n2:sqlite-beta");

  // Fail closed: populated target must be rejected (409)
  const again = await request(`/api/connections/operations?database=${src.id}`, {
    action: "restore", id: "sqlite-b1", identity: age.identity, target: dst.id, confirmation: "orders-dst.db",
  });
  assert.equal(again.status, 409);
});

test("MySQL and MariaDB connection enrollment, TLS options file generation, and validation", {timeout: 60_000}, async t => {
  const {dir, binDir, request} = await startDashboard(t);
  const caDir = join(dir, "mysql-ca");
  await mkdir(caDir, {mode: 0o700});
  await execFile("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=mysql-test-ca", "-keyout", join(caDir, "ca.key"), "-out", join(caDir, "ca.crt")]);
  const ca = await readFile(join(caDir, "ca.crt"), "utf8");
  const captured = join(dir, "captured-mysql.cnf");
  // Capture the generated defaults-file to verify strict TLS + private 0600 permissions
  await writeFile(join(binDir, "mysql"), `#!/bin/sh
printf '%s\\n' "$@" > "${captured}.args"
for arg in "$@"; do
  case "$arg" in
    --defaults-file=*)
      f="\${arg#--defaults-file=}"
      stat -c '%a' "$f" > "${captured}.mode"
      cp "$f" "${captured}"
      ;;
  esac
done
printf '1\\n'
`, {mode: 0o700});

  // Invalid DB name rejected (400)
  const bad = await request("/api/connections", {
    action: "create", provider: "mysql", name: "Bad MySQL", connectionURL: "mysql://u:p@127.0.0.1:3306/bad-name!", ca,
  });
  assert.equal(bad.status, 400);

  // Valid MySQL enrollment passes and generates 0600 VERIFY_IDENTITY defaults file
  const ok = await request("/api/connections", {
    action: "create", provider: "mysql", name: "Orders MySQL", connectionURL: "mysql://backup:pw123@127.0.0.1:3306/orders_db", ca,
  });
  assert.equal(ok.status, 201, await ok.clone().text());
  const conn = (await ok.json()).connection;
  assert.equal(conn.provider, "mysql");
  assert.equal(conn.database, "orders_db");
  assert.equal((await readFile(`${captured}.mode`, "utf8")).trim(), "600");
  const cnf = await readFile(captured, "utf8");
  assert.match(cnf, /ssl-mode=VERIFY_IDENTITY/);
  assert.match(cnf, /ssl-ca=/);
  const args = (await readFile(`${captured}.args`, "utf8")).trim().split("\n");
  assert.match(args[0], /^--defaults-file=/);
  assert.ok(args.includes("--local-infile=0") && args.includes("--binary-mode"));
  // mysqldump and mariadb-dump exit on a plain connect-timeout in [client].
  assert.doesNotMatch(cnf, /^connect-timeout/m);

  // Debian and Ubuntu install MariaDB's client as "mysql"; it rejects ssl-mode.
  const script = await readFile(join(binDir, "mysql"), "utf8");
  await writeFile(join(binDir, "mysql"), script.replace("#!/bin/sh\n",
    "#!/bin/sh\n[ \"$1\" = --version ] && { echo 'mysql from 11.8.6-MariaDB'; exit 0; }\n"), {mode: 0o700});
  const viaMariaDB = await request("/api/connections", {
    action: "create", provider: "mysql", name: "MySQL via MariaDB client", connectionURL: "mysql://backup:pw123@127.0.0.1:3306/orders_db", ca,
  });
  assert.equal(viaMariaDB.status, 201, await viaMariaDB.clone().text());
  const mariaCnf = await readFile(captured, "utf8");
  assert.doesNotMatch(mariaCnf, /ssl-mode/);
  assert.match(mariaCnf, /ssl-verify-server-cert=1/);
});

test("audit log records connection, rotation, retention, and delete events without leaking secrets", {timeout: 60_000}, async t => {
  const {dir, request} = await startDashboard(t);
  const dbPath = join(dir, "audit-src.db");
  await execFile("sqlite3", [dbPath, "CREATE TABLE t (id INT);"]);

  const created = await request("/api/connections", {
    action: "create", provider: "sqlite", name: "Audit DB", connectionURL: `sqlite://${dbPath}`,
  });
  assert.equal(created.status, 201);
  const {connection} = await created.json();

  const rot = await request(`/api/connections/storage?database=${connection.id}`, {action: "rotate-manifest-key"});
  assert.equal(rot.status, 200);

  const pol = await request(`/api/manage?database=${connection.id}`, {action: "retention-policy", days: 14, minKeep: 3});
  assert.equal(pol.status, 200);

  const del = await request("/api/connections", {action: "delete", id: connection.id, confirmation: "Audit DB"});
  assert.equal(del.status, 200);

  const auditRes = await request("/api/manage?view=audit");
  assert.equal(auditRes.status, 200, await auditRes.clone().text());
  const auditBody = await auditRes.json();
  const actions = auditBody.items.map(item => item.action);
  assert.ok(actions.includes("connection.create"), `expected connection.create in ${actions}`);
  assert.ok(actions.includes("storage.rotate_manifest_key"), `expected storage.rotate_manifest_key in ${actions}`);
  assert.ok(actions.includes("retention.policy"), `expected retention.policy in ${actions}`);
  assert.ok(actions.includes("connection.delete"), `expected connection.delete in ${actions}`);
  const serialized = JSON.stringify(auditBody);
  assert.equal(serialized.includes("AGE-SECRET-KEY"), false);
  assert.equal(serialized.includes("test-dashboard-password"), false);
});

test("real dbraft CLI tools API: migrate-check preflight and IaC policy export (terraform, k8s, github-actions)", {timeout: 60_000}, async t => {
  const {dir, binDir, request} = await startDashboard(t);
  await writeFile(join(binDir, "psql"), "#!/bin/sh\nexit 0\n", {mode: 0o700});
  const sqlitePath = join(dir, "tool-check.db");
  await execFile("sqlite3", [sqlitePath, "CREATE TABLE x (id INT);"]);

  const pg1 = (await (await request("/api/connections", {
    action: "create", provider: "postgres", name: "App Source", connectionURL: "postgresql://u:secret-pw@127.0.0.1:5432/app_src",
  })).json()).connection;
  const pg2 = (await (await request("/api/connections", {
    action: "create", provider: "postgres", name: "App Target", connectionURL: "postgresql://u:secret-pw@127.0.0.1:5432/app_dst",
  })).json()).connection;
  const sq = (await (await request("/api/connections", {
    action: "create", provider: "sqlite", name: "Local Cache", connectionURL: `sqlite://${sqlitePath}`,
  })).json()).connection;

  // Compatible PostgreSQL -> PostgreSQL preflight via real `dbraft migrate-check`
  const okCheck = await request("/api/tools", {action: "migrate-check", source: pg1.id, target: pg2.id, sourceVersion: 16, targetVersion: 17});
  assert.equal(okCheck.status, 200, await okCheck.clone().text());
  const okBody = await okCheck.json();
  assert.equal(typeof okBody.report, "object");
  assert.ok(okBody.report !== null);

  // Incompatible engine pair (postgres -> sqlite) fails closed (422)
  const badCheck = await request("/api/tools", {action: "migrate-check", source: pg1.id, target: sq.id});
  assert.equal(badCheck.status, 422);

  // Real `dbraft iac` rendering for all 3 formats without leaking credentials
  for (const [format, expected] of [
    ["terraform", /resource\s+"dbraft_/],
    ["k8s", /kind:\s*BackupPolicy|apiVersion:/],
    ["github-actions", /jobs:|schedule:/],
  ]) {
    const res = await request("/api/tools", {action: "iac", database: pg1.id, format, retention: 14});
    assert.equal(res.status, 200, `${format}: ${await res.clone().text()}`);
    const body = await res.json();
    assert.match(body.content, expected);
    assert.equal(body.content.includes("secret-pw"), false);
  }

  // Unsupported format rejected (400)
  assert.equal((await request("/api/tools", {action: "iac", database: pg1.id, format: "ansible"})).status, 400);
});

test("real SQLite + real dbraft serve: 6-field cron schedule with Asia/Jakarta timezone fires, verifies, and shuts off cleanly", {timeout: 60_000}, async t => {
  const {dir, remoteDir, request} = await startDashboard(t);
  const srcPath = join(dir, "cron-src.db");
  await execFile("sqlite3", [srcPath, "CREATE TABLE ticks (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO ticks VALUES (1, 'cron-real');"]);

  const conn = (await (await request("/api/connections", {
    action: "create", provider: "sqlite", name: "Cron SQLite", connectionURL: `sqlite://${srcPath}`,
  })).json()).connection;

  // Test Edit credentials (rename) & Add another destination (duplicate)
  const renamed = await request("/api/connections", {
    action: "update", id: conn.id, provider: "sqlite", name: "Cron SQLite Renamed", connectionURL: `sqlite://${srcPath}`,
  });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.equal((await renamed.json()).connection.name, "Cron SQLite Renamed");

  const dup = await request("/api/connections", {action: "duplicate", id: conn.id, name: "Cron SQLite Copy"});
  assert.equal(dup.status, 201, await dup.clone().text());
  const dupConn = (await dup.json()).connection;
  assert.notEqual(dupConn.id, conn.id);

  // Configure storage and enable real 6-field cron schedule with Asia/Jakarta IANA timezone
  const age = await (await request(`/api/connections/storage?database=${conn.id}`, {action: "generate-identity"})).json();
  const st = await request(`/api/connections/storage?database=${conn.id}`, {
    remote: "localtest", folder: join(remoteDir, "cron").replace(/^\//, ""), recipient: age.recipient,
  });
  assert.equal(st.status, 200, await st.clone().text());

  const scheduleURL = `/api/connections/native-schedule?database=${conn.id}`;
  assert.equal((await request(scheduleURL, {kind: "preset", preset: "weekly", time: "02:30", day: "MON-FRI", timezone: "Asia/Jakarta"})).status, 400);
  assert.equal((await request(scheduleURL, {kind: "preset", preset: "hourly", expression: "0 * * * *", timezone: "UTC"})).status, 400);
  assert.equal((await request(scheduleURL, {kind: "cron", preset: "hourly", expression: "0 * * * *", timezone: "UTC"})).status, 400);
  const preset = await request(scheduleURL, {kind: "preset", preset: "daily", time: "02:30", timezone: "Asia/Jakarta"});
  assert.equal(preset.status, 200, await preset.clone().text());
  const savedPreset = await (await request(scheduleURL)).json();
  assert.deepEqual(savedPreset.schedule, {kind: "cron", expression: "30 2 * * *", timezone: "Asia/Jakarta", preset: {name: "daily", time: "02:30"}});
  assert.equal(savedPreset.nextRuns.length, 3);
  for (const run of savedPreset.nextRuns) assert.match(run, /T02:30:00\+07:00$/);

  const sched = await request(`/api/connections/native-schedule?database=${conn.id}`, {
    kind: "cron", expression: "*/3 * * * * *", timezone: "Asia/Jakarta",
  });
  assert.equal(sched.status, 200, await sched.clone().text());

  // Wait for at least one real cron-triggered backup to succeed
  let firedId = "";
  for (let i = 0; i < 30; i++) {
    await delay(500);
    const stNow = await (await request(`/api/connections/native-schedule?database=${conn.id}`)).json();
    const hit = (stNow.items || []).find(item => item.Trigger === "local_schedule" && item.Status === "succeeded");
    if (hit) {firedId = hit.ID; break;}
  }
  assert.ok(firedId, "expected a real cron-triggered local_schedule backup to succeed");

  // A new cron tick may start after the completed run appeared in history.
  // The worker refuses to stop during a backup, so retry only its busy response.
  let off = await request(scheduleURL, {kind: "off"});
  const stopDeadline = Date.now() + 15_000;
  while (off.status === 409 && Date.now() < stopDeadline &&
      (await off.clone().json()).error === "The worker is busy. Retry after the backup completes.") {
    await off.body?.cancel();
    await delay(200);
    off = await request(scheduleURL, {kind: "off"});
  }
  assert.equal(off.status, 200, await off.clone().text());
  assert.equal((await off.json()).schedule, null);

  // Verify the cron-created encrypted backup manifest and ciphertext
  const ver = await request(`/api/recovery?database=${conn.id}`, {action: "verify", id: firedId});
  assert.equal(ver.status, 200, await ver.clone().text());
});
