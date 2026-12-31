import assert from "node:assert/strict";
import {test} from "node:test";
import {createDecipheriv, createHash} from "node:crypto";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:http";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";

const password = "dashboard-synthetic-fixture".padEnd(32, "d");
const databaseNames = ["alpha", "beta"];
const token = (kind, database) => `${kind}-${database}`.padEnd(32, "x");
const target = database => `https://${database}.invalid/backup`;

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {server, origin: "http://127.0.0.1:" + server.address().port};
}

async function readJSON(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : null;
}

function send(res, status, value) {
  res.writeHead(status, {"Content-Type": "application/json"});
  res.end(JSON.stringify(value));
}

test("authenticated management API scopes policies, histories, recovery and schedules", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dbraft-api-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const mockErrors = [];
  const workers = [];
  const mutations = [];
  const trialExecution = "smq-" + createHash("sha256").update("delivery-trial-alpha").digest("hex");
  let trialBackupStatus = "running";
  for (const db of databaseNames) {
    const worker = await listen(async (req, res) => {
      const {pathname, searchParams} = new URL(req.url, "http://test");
      const kind = pathname === "/backup" ? "delivery" : "management";
      if (req.headers.authorization !== "Bearer " + token(kind, db)) return send(res, 401, {});
      switch (pathname) {
        case "/backup": {
          const ID = req.headers["idempotency-key"];
          if (ID === trialExecution && db === "alpha") return send(res, 200, {ID, Status: trialBackupStatus});
          return send(res, 200, {ID, database: db});
        }
        case "/manage/history": {
          const latest = {ID: db, Status: "succeeded", Started: "2026-01-01T01:00:00Z", Finished: "2026-01-01T01:01:00Z"};
          const older = db === "alpha" ? Array.from({length: 42}, (_, index) => ({
            ID: `alpha-${String(index + 1).padStart(3, "0")}`,
            Status: "succeeded",
            Started: new Date(Date.UTC(2025, 11, 31, 12, -index)).toISOString(),
            Finished: new Date(Date.UTC(2025, 11, 31, 12, -index, 20)).toISOString(),
          })) : [];
          return send(res, 200, [...older, latest]);
        }
        case "/manage/alerts":
          return send(res, 200, {items: db === "alpha" ? [{id: "alpha-failure", kind: "failed"}] : []});
        case "/manage/integrity":
          return send(res, 200, db === "alpha"
            ? {available: true, report: {scannedAt: "2026-01-01T00:00:00Z", scanned: 1, healthy: [], issues: [{backupId: "alpha", kind: "checksum-mismatch"}]}}
            : {available: false, report: null});
        case "/manage/restore-drills": {
          const run = {slot: "2026-01-01T02:00:00Z", finished: "2026-01-01T02:00:03Z", backupId: "alpha",
            recoveryPoint: "2026-01-01T01:00:00Z", recoveryPointAgeSeconds: 3600, durationMillis: 3000, status: "succeeded"};
          return send(res, 200, db === "alpha" ? {runs: [run], lastSuccess: run} : {runs: [], lastSuccess: null});
        }
        case "/manage/integrity/scan":
          assert.equal(req.method, "POST");
          assert.equal(searchParams.get("limit"), "100");
          return send(res, 200, {scannedAt: "2026-01-01T00:00:00Z", scanned: 1, healthy: ["alpha"], issues: []});
        case "/manage/storage":
          return send(res, 200, db === "alpha"
            ? {destination: "fixture-drive:backups/alpha", backend: "drive", backupBytes: 42_000_000, archiveBytes: 41_999_000,
              manifestBytes: 1000, objectCount: 2, total: 100e9, used: 10e9, free: 90e9}
            : {destination: "local:/backups/beta", backend: "local", backupBytes: 0, archiveBytes: 0,
              manifestBytes: 0, objectCount: 0, total: null, used: null, free: null});
        case "/manage/retention":
          if (req.method !== "POST") return send(res, 405, {});
          return send(res, 200, {dryRun: true, candidates: [db], days: +searchParams.get("days"), minKeep: +searchParams.get("minKeep")});
        case "/manage/retention/delete": {
          assert.equal(req.method, "POST");
          assert.equal(searchParams.get("days"), "90");
          assert.equal(searchParams.get("minKeep"), "3");
          const body = await readJSON(req);
          assert.deepEqual(body, {ids: ["alpha"], confirm: "DELETE"});
          return send(res, 200, {deleted: ["alpha"]});
        }
        case "/manage/recovery":
          if (req.method === "GET") return send(res, 200, {items: [db]});
          if (req.method === "POST" && searchParams.get("id") === db) return send(res, 200, {verified: true, manifest: {Path: db}});
          return send(res, 422, {error: "invalid"});
        default:
          return send(res, 404, {});
      }
    });
    t.after(() => worker.server.close());
    workers.push(worker);
  }

  const schedules = databaseNames.map(id => ({
    id, target_url: target(id), expression: "cron(0 9 * * ? *)", timezone: "Asia/Jakarta",
    status: id === "alpha" ? "paused" : "active", sync_status: "synced",
  }));
  let insufficientScheduleScope = false;
  const sendmq = await listen(async (req, res) => {
    try {
      const {pathname} = new URL(req.url, "http://test");
      if (pathname === "/google-test-token") {
        let data = "";
        for await (const chunk of req) data += chunk;
        const form = new URLSearchParams(data);
        assert.equal(form.get("code"), "synthetic-oauth-code");
        assert.match(form.get("code_verifier"), /^[A-Za-z0-9_-]{43}$/);
        return send(res, 200, {access_token: "synthetic-drive-access", refresh_token: "synthetic-drive-refresh", expires_in: 3600});
      }
      if (pathname === "/test-notification") {
        assert.equal(req.headers.authorization, "Bearer synthetic-alert-token");
        const data = await readJSON(req);
        assert.equal(data.kind, "test");
        assert.match(data.database, /^managed-/);
        return send(res, 200, {});
      }
      if (pathname === "/google-test-account") {
        assert.equal(req.headers.authorization, "Bearer synthetic-drive-access");
        return send(res, 200, {user: {permissionId: "fixture-google-account"}});
      }
      assert.match(req.headers.authorization, /^Bearer (key-alpha|key-beta|key-managed)$/);
      if (req.method === "GET" && pathname === "/v1/schedules") {
        if (insufficientScheduleScope) return send(res, 403, {error: {code: "INSUFFICIENT_SCOPE", message: "missing required permission: schedules:read"}});
        return send(res, 200, {schedules: schedules.map(schedule => ({...schedule, headers: {Authorization: "private"}}))});
      }
      if (pathname === "/v1/schedules/alpha/runs") {
        return send(res, 200, {runs: [
          {id: "trial-alpha", status: "succeeded", manual: true, delivery_id: "delivery-trial-alpha"},
          {id: "other-target", status: "succeeded", manual: true, test_target: true, delivery_id: "delivery-other"},
        ]});
      }
      const payload = await readJSON(req);
      mutations.push({method: req.method, pathname, payload, key: req.headers["idempotency-key"]});
      assert.equal(req.headers.authorization, "Bearer key-alpha");
      if (pathname === "/v1/schedules/alpha/run-once") {
        assert.match(req.headers["idempotency-key"], /^(trial-request|[a-f0-9-]{36})$/);
        assert.deepEqual(payload, {});
        return send(res, 202, {id: "trial-alpha", status: "pending", delivery_id: "delivery-trial-alpha"});
      }
      if (req.method === "POST") {
        assert.equal(pathname, "/v1/schedules");
        assert.equal(payload.status, "paused");
        assert.equal(payload.url, target("alpha"));
        assert.equal(payload.headers.Authorization, "Bearer " + token("delivery", "alpha"));
        Object.assign(schedules[0], {status: "paused", expression: payload.expression, timezone: payload.timezone});
        return send(res, 201, {});
      }
      assert.equal(pathname, "/v1/schedules/alpha");
      if (payload?.status === "active") {
        if (payload.successful_run_id !== "trial-alpha") return send(res, 409, {});
        schedules[0].status = "active";
      }
      if (payload?.status === "paused") schedules[0].status = "paused";
      if (payload?.expression) schedules[0].expression = payload.expression;
      if (req.method === "DELETE") schedules[0].status = "canceled";
      return send(res, 200, {});
    } catch (error) {
      mockErrors.push(error);
      return send(res, 500, {});
    }
  });
  t.after(() => sendmq.server.close());

  const registry = join(dir, "databases.json");
  await writeFile(registry, JSON.stringify(databaseNames.map((id, index) => ({
    id, name: id, type: "postgres", workerOrigin: workers[index].origin, publicTarget: target(id),
    workerTokenEnv: "DELIVERY_" + id.toUpperCase(), managementTokenEnv: "MANAGEMENT_" + id.toUpperCase(),
    sendmqKeyEnv: "SENDMQ_" + id.toUpperCase(),
  }))));
  const socket = await listen();
  const port = new URL(socket.origin).port;
  await new Promise(done => socket.server.close(done));
  const origin = socket.origin;
  const keyFile = join(dir, "managed.key");
  await writeFile(keyFile, Buffer.alloc(32, 17), {mode: 0o600});
  const fixtureBin = join(dir, "bin");
  await mkdir(fixtureBin);
  await writeFile(join(fixtureBin, "age"), "#!/bin/sh\ncat >/dev/null\n", {mode: 0o700});
  await writeFile(join(fixtureBin, "mongosh"), `#!${process.execPath}
const fs = require('node:fs');
const script = fs.readFileSync(process.argv.at(-1), 'utf8');
if (!script.includes('mongo-password') || !script.includes('tls=true') || process.argv.join().includes('mongo-password')) process.exit(1);
`, {mode: 0o700});
  await writeFile(join(fixtureBin, "psql"), `#!${process.execPath}
const fs = require('node:fs');
const env = process.env;
if (env.PGHOST === 'unreachable.example.test' || env.PGSSLMODE !== 'verify-full' || env.PGPASSWORD ||
    (fs.statSync(env.PGPASSFILE).mode & 0o077) !== 0 || !fs.readFileSync(env.PGPASSFILE, 'utf8').includes('staging-password')) process.exit(1);
process.stdout.write('1\\n');
`, {mode: 0o700});
  await writeFile(join(fixtureBin, "rclone"), `#!${process.execPath}
if (process.argv[2] === 'listremotes') process.stdout.write(process.argv.includes('--long') ? 'fixture-drive: drive\\n' : 'fixture-drive:\\n');
if (process.argv[2] === 'lsjson' && process.argv.at(-1).startsWith('fixture-drive:')) {
  const rule = process.argv[process.argv.indexOf('--include') + 1];
  const name = rule.match(/^\\/(managed-[a-f0-9-]+)\\/$/)?.[1];
  if (name) process.stdout.write(JSON.stringify([{Name: name, ID: 'fixture-drive-folder-id', IsDir: true}]));
}
`, {mode: 0o700});
  await writeFile(join(fixtureBin, "dbraft"), `#!${process.execPath}
const {createServer} = require('node:http');
const fs = require('node:fs');
const env = process.env;
const args = process.argv.slice(2);
if (['postgres', 'supabase', 'mongo', 'restore-archive'].includes(args[0])) {
  fs.writeFileSync(args[args.indexOf('-output') + 1], 'synthetic archive');
  process.exit(0);
}
if (['verify', 'check-config'].includes(args[0])) process.exit(0);
if (args[0] === 'restore') {
  const valid = env.PGHOST === 'restore.example.test' && env.PGDATABASE === 'restore_target' && env.PGSSLMODE === 'verify-full' &&
    env.DBRAFT_REMOTE.startsWith('fixture-drive:') && env.DBRAFT_MANIFEST_KEY_FILE &&
    args[args.indexOf('-target-db') + 1] === 'restore_target' && args[args.indexOf('-id') + 1] === 'managed-test';
  process.exit(valid ? 0 : 1);
}
if (args[0] === 'backup') {
  if (env.DBRAFT_WORKFLOW_PROGRESS !== '1' || !env.DBRAFT_REMOTE.startsWith('fixture-drive:') ||
      env.PGDATABASE !== 'neondb' || !args.includes('public.fixture') || !args.includes('-include-dependencies')) process.exit(1);
  process.stderr.write('DBRAFT_STAGE export\\nDBRAFT_STAGE upload\\nDBRAFT_STAGE verify\\n');
  process.stdout.write(JSON.stringify({ID: 'postgres-fixture-backup'}));
  process.exit(0);
}
if (env.DBRAFT_SUPERVISED !== '1' || !env.DBRAFT_REMOTE.startsWith('fixture-drive:') || !env.DBRAFT_REMOTE.includes('/managed-')) process.exit(1);
const backups = new Set();
const server = createServer((req, res) => {
  const management = req.url.startsWith('/manage/');
  if (req.headers.authorization !== 'Bearer ' + (management ? env.DBRAFT_MANAGEMENT_TOKEN : env.DBRAFT_WORKER_TOKEN)) {
    res.writeHead(401).end();
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  if (req.headers['x-sendmq-delivery-id']) {
    res.writeHead(202).end(JSON.stringify({Status: 'running', Delivery: req.headers['x-sendmq-delivery-id']}));
    return;
  }
  if (req.url === '/manage/recovery') {
    res.end(JSON.stringify({items: [...backups]}));
    return;
  }
  if (req.url.startsWith('/manage/recovery?')) {
    const id = new URL(req.url, 'http://fixture').searchParams.get('id');
    if (!backups.has(id)) { res.writeHead(404).end('{}'); return; }
    res.end(JSON.stringify({verified: true, manifest: {ID: id}}));
    return;
  }
  if (req.url === '/backup' && req.method === 'POST') {
    backups.add(req.headers['idempotency-key']);
    res.end(JSON.stringify({ID: req.headers['idempotency-key'], Status: 'succeeded'}));
    return;
  }
  res.end(JSON.stringify(management ? [] : {ID: req.headers['idempotency-key'], Status: 'succeeded'}));
});
process.stdin.on('end', () => server.close());
process.stdin.resume();
server.listen(0, '127.0.0.1', () => console.log('127.0.0.1:' + server.address().port));
`, {mode: 0o700});
  const env = {
    ...process.env, NEXT_TELEMETRY_DISABLED: "1", DBRAFT_DATABASES_FILE: registry,
    BACKUP_DATABASES_FILE: join(dir, "unused-legacy-registry.json"),
    DBRAFT_MANAGEMENT_STATE_DIR: join(dir, "state"), DASHBOARD_PASSWORD: password, DASHBOARD_ORIGIN: origin,
    DBRAFT_MANAGED_KEY_FILE: keyFile, DBRAFT_POSTGRES_CA_FILE: keyFile,
    DBRAFT_LOCAL_BINARY: join(fixtureBin, "dbraft"),
    DBRAFT_MANAGED_TRIGGER_ORIGIN: "https://delivery.invalid",
    DBRAFT_GOOGLE_CLIENT_ID: "synthetic-client.apps.googleusercontent.com", DBRAFT_GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
    DBRAFT_ALERT_HOSTS: "notify.invalid",
    PATH: fixtureBin + ":" + process.env.PATH,
    TEST_SENDMQ_ORIGIN: sendmq.origin, SENDMQ_ALPHA: "key-alpha", SENDMQ_BETA: "key-beta",
  };
  delete env.DBRAFT_DASHBOARD_PASSWORD;
  delete env.DBRAFT_DASHBOARD_ORIGIN;
  for (const id of databaseNames) {
    env["DELIVERY_" + id.toUpperCase()] = token("delivery", id);
    env["MANAGEMENT_" + id.toUpperCase()] = token("management", id);
  }
  const preload = pathToFileURL(resolve("tests/mock-sendmq.mjs")).href;
  env.NODE_OPTIONS = [env.NODE_OPTIONS, "--import=" + preload].filter(Boolean).join(" ");
  const child = spawn(process.execPath, [resolve("node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", port], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {output += chunk;});
  const childClosed = once(child, "close");
  t.after(async () => {child.kill(); await childClosed;});
  const auth = "Basic " + Buffer.from("admin:" + password).toString("base64");
  const call = (path, body, opts = {}) => {
    const headers = opts.noAuth ? {} : {Authorization: auth};
    if (body) Object.assign(headers, {
      "Content-Type": "application/json", Origin: opts.origin ?? origin, "x-backup-action": "manage",
    });
    return fetch(origin + path, {headers, ...(body && {method: "POST", body: JSON.stringify(body)})});
  };
  for (let i = 0; i < 80; i++) {
    try {
      if ((await call("/api/manage?view=inventory")).ok) break;
    } catch {}
    if (child.exitCode !== null || i === 79) assert.fail("Next server unavailable\n" + output);
    await delay(100);
  }

  async function expect(path, status, body, opts) {
    const response = await call(path, body, opts);
    const raw = await response.text();
    assert.equal(response.status, status, `${path}: ${raw}\n${output}`);
    return JSON.parse(raw);
  }

  const inventory = "/api/manage?view=inventory";
  for (const path of ["/", inventory, "/api/schedules", "/api/recovery", "/api/workflows", "/api/backup?id=trial", "/api/storage-history?database=alpha"]) {
    const response = await call(path, undefined, {noAuth: true});
    assert.equal(response.status, 401);
    await response.arrayBuffer();
  }
  const dashboard = await call("/");
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /DBRaft Dashboard/);
  const icon = await call("/favicon.ico", undefined, {noAuth: true});
  assert.equal(icon.status, 200);
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()).subarray(0, 4), Buffer.from([0, 0, 1, 0]));
  const listed = await expect(inventory, 200);
  assert.deepEqual(listed.connections.map(item => item.id), databaseNames);
  assert.deepEqual(Object.keys(listed.connections[0]).sort(), ["configuration", "executionReady", "id", "managementReady", "name", "scheduleReady", "type"]);
  assert.equal(listed.connections[0].executionReady, true);
  assert.equal(listed.connections[0].managementReady, true);
  assert.equal(listed.connections[0].scheduleReady, true);
  for (const id of databaseNames) {
    const url = "/api/storage-history?database=" + id;
    let data;
    for (let attempt = 0; attempt < 20; attempt++) {
      data = await expect(url + "&days=7&timezone=Asia%2FJakarta", 200);
      if (data.series.length) break;
      await delay(50);
    }
    assert.equal(data.database, id);
    assert.equal(data.timezone, "Asia/Jakarta");
    assert.equal(data.series.length, 1);
    assert.ok(data.series[0].destination.endsWith("/" + id));
    const [sample] = data.series[0].samples;
    assert.equal(sample.objectCount, id === "alpha" ? 2 : 0);
    assert.equal(sample.manifestBytes, id === "alpha" ? 1000 : 0);
    assert.equal(sample.free, id === "alpha" ? 90e9 : null);
    await expect(url + "&days=999", 400);
  }
  await expect("/api/storage-history?database=unknown", 404);
  assert.deepEqual(await expect("/api/workflows", 200), {connections: [], runs: []});
  await expect("/api/workflows", 403, {kind: "backup", source: "alpha"}, {origin: "https://untrusted.invalid"});
  await expect("/api/manage?view=history", 400);
  await expect("/api/manage?view=history&database=..%2Fbeta", 404);
  await expect("/api/manage?view=history&database=alpha&page=0", 400);
  const alphaHistoryURL = "/api/manage?view=history&database=alpha";
  const firstPage = await expect(alphaHistoryURL, 200);
  const secondPage = await expect(alphaHistoryURL + "&page=2", 200);
  const thirdPage = await expect(alphaHistoryURL + "&page=3", 200);
  const pastEnd = await expect(alphaHistoryURL + "&page=4", 200);
  assert.equal(firstPage.pageSize, 20);
  assert.equal(firstPage.pageCount, 3);
  assert.equal(firstPage.total, 43);
  assert.equal(firstPage.latest.ID, "alpha");
  assert.equal(secondPage.latest.ID, "alpha");
  assert.deepEqual([firstPage.items.length, secondPage.items.length, thirdPage.items.length], [20, 20, 3]);
  assert.deepEqual(
    [...firstPage.items, ...secondPage.items, ...thirdPage.items].map(item => item.ID),
    ["alpha", ...Array.from({length: 42}, (_, index) => `alpha-${String(index + 1).padStart(3, "0")}`)],
  );
  assert.deepEqual(pastEnd.items, []);
  assert.equal(pastEnd.pageCount, 3);
  const betaHistory = await expect("/api/manage?view=history&database=beta", 200);
  assert.deepEqual(betaHistory.items.map(item => item.ID), ["beta"]);
  assert.equal(betaHistory.total, 1);
  assert.equal(betaHistory.pageCount, 1);

  assert.deepEqual((await expect("/api/manage?view=alerts&database=alpha", 200)).items,
    [{id: "alpha-failure", kind: "failed"}]);
  assert.deepEqual((await expect("/api/manage?view=alerts&database=beta", 200)).items, []);
  assert.equal((await call("/api/manage?view=alerts&database=alpha", undefined, {noAuth: true})).status, 401);

  const integrityAlpha = await expect("/api/manage?view=integrity&database=alpha", 200);
  assert.equal(integrityAlpha.available, true);
  assert.equal(integrityAlpha.report.issues[0].kind, "checksum-mismatch");
  assert.equal((await expect("/api/manage?view=integrity&database=beta", 200)).available, false);
  assert.equal((await call("/api/manage?view=integrity&database=alpha", undefined, {noAuth: true})).status, 401);
  const integrityURL = "/api/manage?database=alpha";
  await expect(integrityURL, 403, {action: "integrity-scan", limit: 100}, {origin: "https://foreign.invalid"});
  await expect(integrityURL, 400, {action: "integrity-scan", limit: 0});
  const scan = await expect(integrityURL, 200, {action: "integrity-scan", limit: 100});
  assert.deepEqual(scan.healthy, ["alpha"]);
  assert.deepEqual(scan.issues, []);

  const alpha = "/api/manage?database=alpha";
  const policy = {action: "retention-policy", days: 90, minKeep: 3};
  await expect(alpha, 403, policy, {origin: "https://foreign.invalid"});
  await expect(alpha, 400, {...policy, minKeep: 1});
  await expect(alpha, 200, policy);
  assert.equal((await expect(alpha + "&view=policy", 200)).days, 90);
  assert.equal((await expect("/api/manage?database=beta&view=policy", 200)).days, 30);
  const dryRun = await expect(alpha, 200, {action: "retention-dry-run", days: 1});
  assert.deepEqual(dryRun, {dryRun: true, candidates: ["alpha"], days: 90, minKeep: 3});
  await expect(alpha, 400, {action: "retention-delete"});
  assert.deepEqual(await expect(alpha, 200, {action: "retention-delete", ids: ["alpha"], confirm: "DELETE"}), {deleted: ["alpha"]});

  const recovery = "/api/recovery?database=alpha";
  assert.deepEqual((await expect(recovery, 200)).items, ["alpha"]);
  assert.equal((await expect(recovery + "&view=drills", 200)).lastSuccess.backupId, "alpha");
  assert.deepEqual(await expect("/api/recovery?database=beta&view=drills", 200), {runs: [], lastSuccess: null});
  assert.equal((await call(recovery + "&view=drills", undefined, {noAuth: true})).status, 401);
  await expect(recovery, 403, {action: "verify", id: "alpha"}, {origin: "https://foreign.invalid"});
  await expect(recovery, 400, {action: "verify", id: "../beta"});
  await expect(recovery, 422, {action: "verify", id: "beta"});
  assert.equal((await expect(recovery, 200, {action: "verify", id: "alpha"})).manifest.Path, "alpha");

  const backup = "/api/backup?id=demo&database=beta";
  assert.equal((await expect(backup, 200)).database, "beta");
  const backupResponse = await fetch(origin + backup, {
    method: "POST", headers: {Authorization: auth, Origin: origin, "x-backup-action": "run"},
  });
  assert.equal(backupResponse.status, 200);
  assert.equal((await backupResponse.json()).database, "beta");

  const api = "/api/schedules?database=alpha";
  insufficientScheduleScope = true;
  assert.deepEqual(await expect(api, 403), {error: "The SendMQ API key requires schedules:read and schedules:write permissions."});
  insufficientScheduleScope = false;
  const publicSchedules = await expect(api, 200);
  assert.deepEqual(publicSchedules.items.map(item => item.id), ["alpha"]);
  assert.equal("headers" in publicSchedules.items[0], false);
  await expect(api, 403, {action: "delete", id: "alpha"}, {origin: "https://foreign.invalid"});
  await expect(api, 404, {action: "delete", id: "beta"});
  await expect(api, 400, {action: "resume", id: "alpha"});
  assert.equal(mutations.length, 0);
  await expect(api, 200, {action: "create", expression: "cron(0 9 * * ? *)", timezone: "Asia/Jakarta", url: target("beta")});
  await expect(api, 200, {action: "update", id: "alpha", expression: "rate(1 hour)", timezone: "UTC"});
  const run = (await expect(api, 200, {action: "run-once", id: "alpha", idempotencyKey: "trial-request"})).run;
  assert.equal(run.id, "trial-alpha");
  assert.equal(run.executionID, trialExecution);
  assert.deepEqual((await expect(api + "&runsFor=alpha", 200)).items.map(run => run.id), ["trial-alpha"]);
  await expect(api, 409, {action: "resume", id: "alpha", successfulRunId: "trial-beta"});
  await expect(api, 409, {action: "resume", id: "alpha", successfulRunId: "trial-alpha"});
  trialBackupStatus = "failed";
  await expect(api, 409, {action: "resume", id: "alpha", successfulRunId: "trial-alpha"});
  trialBackupStatus = "succeeded";
  await expect(api, 200, {action: "resume", id: "alpha", successfulRunId: "trial-alpha"});
  await expect(api, 200, {action: "pause", id: "alpha"});
  await expect(api, 200, {action: "delete", id: "alpha"});
  assert.equal(mutations.length, 6);
  assert.deepEqual(mockErrors, []);

  if (process.env.DBRAFT_BROWSER_TEST === "1") {
    await t.test("browser schedules a backup and verifies recovery for the selected database", async t => {
      const {chromium} = await import("playwright");
      const browser = await chromium.launch();
      t.after(() => browser.close());
      const context = await browser.newContext({httpCredentials: {username: "admin", password}});
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      trialBackupStatus = "running";
      const choose = async (id, name) => {
        await page.locator(`#${id}`).click();
        await page.getByRole("option", {name}).click();
      };

      await page.goto(origin);
      await page.setViewportSize({width: 1440, height: 900});
      await choose("database-choice", "alpha · postgres");
      const storage = page.getByRole("group", {name: "Storage used"});
      await storage.getByText("Google Drive", {exact: true}).waitFor();
      await storage.getByText("fixture-drive:backups/alpha", {exact: true}).waitFor();
      await storage.getByText("42 MB", {exact: true}).waitFor();
      await storage.getByText("Provider quota: 10 GB used of 100 GB", {exact: true}).waitFor();
      const drillMetric = page.getByRole("group", {name: "Restore drill"});
      await drillMetric.getByText("Passed · backup age 1h 0m · duration 3s", {exact: true}).waitFor();
      const bounds = async (heading) => {
        const panel = page.locator("main .panel").filter({has: page.getByRole("heading", {name: heading, exact: true})});
        await panel.waitFor();
        return panel.boundingBox();
      };
      const overview = await page.getByRole("region", {name: "Backup summary"}).boundingBox();
      for (const [view, heading] of [["Connections", "Saved connections"], ["Recovery", "Recovery points"], ["Retention", "Backup policy"]]) {
        await page.getByRole("link", {name: view, exact: true}).click();
        const panel = await bounds(heading);
        assert.equal(panel.x, overview.x, view + " start edge");
        assert.equal(panel.width, overview.width, view + " panel width");
        if (view === "Connections") {
          const cols = await page.locator(".provider-catalog").evaluate(el => getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).length);
          assert.equal(cols, 4, "Connections provider grid should cap at 4 columns on desktop");
        }
        if (view === "Recovery") {
          const drills = page.getByRole("region", {name: "Restore drills"});
          await drills.getByText("Last successful restore drill").waitFor();
          await drills.getByText("alpha", {exact: true}).waitFor();
        }
      }
      await page.getByRole("link", {name: "Overview", exact: true}).click();
      await choose("database-choice", "beta · postgres");
      await storage.getByText("Local storage", {exact: true}).waitFor();
      await drillMetric.getByText("No restore drill recorded", {exact: true}).waitFor();
      await storage.getByText("0 B", {exact: true}).waitFor();
      await storage.getByText("Provider quota unavailable", {exact: true}).waitFor();
      await choose("database-choice", "alpha · postgres");
      await page.getByRole("link", {name: "Schedules", exact: true}).click();
      const schedulesPanel = await bounds("SendMQ schedules");
      assert.equal(schedulesPanel.x, overview.x);
      assert.equal(schedulesPanel.width, overview.width);
      const expression = "cron(0 2 * * ? *)";
      await page.getByLabel("Expression", {exact: true}).fill(expression);
      await page.getByRole("button", {name: "Create paused schedule"}).click();
      await choose("schedule-choice", "cron(0 2 * * ? *) · Asia/Jakarta · paused · synced · alpha");
      await page.getByRole("button", {name: "Run one backup test"}).click();
      await choose("successful-tests", "trial-alpha");
      await page.getByText("Worker backup is still running.").waitFor();
      const resume = page.getByRole("button", {name: "Resume schedule"});
      assert.equal(await resume.isEnabled(), false);
      trialBackupStatus = "succeeded";
      await page.getByRole("button", {name: "Refresh schedules", exact: true}).click();
      await page.getByText("Worker backup succeeded.").waitFor();
      await resume.click();
      await page.getByRole("button", {name: "Pause schedule"}).click();
      await page.getByRole("button", {name: "Run one backup test"}).waitFor();

      await choose("database-choice", "beta · postgres");
      await choose("schedule-choice", /active.*beta/);
      await page.getByRole("link", {name: "Recovery", exact: true}).click();
      await choose("recovery-backup", "beta");
      await page.getByRole("button", {name: "Verify backup"}).click();
      await page.getByRole("button", {name: "Download manifest"}).waitFor();
      assert.deepEqual(mockErrors, []);
    });
  }

  await t.test("dashboard enrolls tested provider connections without returning or storing plaintext secrets", async t => {
    const path = "/api/connections";
    const neon = {action: "create", name: "Neon test", provider: "neon", connectionURL:
      "postgresql://reader:staging-password@ep-testing.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require"};
    assert.equal((await call(path, undefined, {noAuth: true})).status, 401);
    await expect(path, 403, neon, {origin: "https://foreign.invalid"});
    await expect(path, 400, {...neon, connectionURL: neon.connectionURL.replace("ep-testing.", "ep-testing-pooler.")});
    await expect(path, 400, {...neon, connectionURL: neon.connectionURL + "&hostaddr=127.0.0.1"});
    await expect(path, 422, {...neon, provider: "postgres", connectionURL: neon.connectionURL.replace("ep-testing.us-east-2.aws.neon.tech", "unreachable.example.test")});
    const saved = (await expect(path, 201, neon)).connection;
    assert.equal(saved.provider, "neon");
    assert.equal(saved.name, neon.name);
    assert.match(saved.id, /^[a-z0-9_-]+$/);
    assert.equal(JSON.stringify(saved).includes("staging-password"), false);
    const listed = await expect(path, 200);
    assert.equal(JSON.stringify(listed).includes("staging-password"), false);
    assert.ok(listed.connections.some(item => item.id === saved.id));
    assert.ok((await expect(inventory, 200)).connections.some(item => item.id === saved.id));
    const encrypted = await readFile(join(dir, "state", "managed", saved.id + ".json"), "utf8");
    assert.equal(encrypted.includes("staging-password"), false);
    const supabase = {...neon, name: "Supabase test", provider: "supabase", connectionURL:
      "postgresql://reader.project:staging-password@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres"};
    await expect(path, 400, {...supabase, connectionURL: supabase.connectionURL.replace(":5432/", ":6543/")});
    const supabaseConnection = (await expect(path, 201, supabase)).connection;
    assert.equal(supabaseConnection.provider, "supabase");
    const mongo = {action: "create", name: "Mongo test", provider: "mongo", connectionURL:
      "mongodb+srv://reader:mongo-password@cluster.mongodb.net/fixture?authSource=admin"};
    await expect(path, 400, {...mongo, connectionURL: mongo.connectionURL + "&tlsInsecure=true"});
    assert.equal((await expect(path, 201, mongo)).connection.provider, "mongo");

    const storageURL = "/api/connections/storage?database=" + saved.id;
    assert.deepEqual((await expect(storageURL, 200)).remotes, ["fixture-drive"]);
    const destination = {remote: "fixture-drive", folder: "test-backups", recipient: "age1" + "a".repeat(58)};
    const googleURL = "/api/connections/google?database=" + supabaseConnection.id;
    const googleStart = await call(googleURL, destination);
    assert.equal(googleStart.status, 200);
    const googleAuth = new URL((await googleStart.json()).url);
    assert.equal(googleAuth.hostname, "accounts.google.com");
    assert.equal(googleAuth.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.file");
    assert.equal(googleAuth.searchParams.get("code_challenge_method"), "S256");
    const cookie = googleStart.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly/);
    const finish = (state) => fetch(origin + "/api/connections/google/callback?code=synthetic-oauth-code&state=" + state, {
      headers: {Authorization: auth, Cookie: cookie.split(";")[0]}, redirect: "manual",
    });
    assert.match((await finish("wrong-state")).headers.get("location"), /google=failed/);
    assert.match((await finish(googleAuth.searchParams.get("state"))).headers.get("location"), /google=connected/);
    const googleSettings = await expect("/api/connections/storage?database=" + supabaseConnection.id, 200);
    assert.equal(googleSettings.connection.storage.google, true);
    assert.equal(JSON.stringify(googleSettings).includes("synthetic-drive-refresh"), false);
    await expect(storageURL, 400, {...destination, remote: "unknown"});
    await expect(storageURL, 400, {...destination, folder: "../unsafe"});
    const configured = (await expect(storageURL, 200, destination)).connection;
    assert.equal(configured.storage.destination, `fixture-drive:test-backups/${saved.id}`);
    const workflow = {kind: "backup", source: saved.id, mode: "selective", selector: "table", objects: ["public.fixture"], dependencies: true};
    await expect("/api/workflows", 400, {...workflow, objects: ["fixture"]});
    const started = await expect("/api/workflows", 202, workflow);
    let completed;
    for (let i = 0; i < 40; i++) {
      completed = (await expect("/api/workflows", 200)).runs.find(item => item.id === started.id);
      if (completed?.state !== "running") break;
      await delay(50);
    }
    assert.equal(completed?.state, "succeeded");
    assert.equal(completed.backupID, "postgres-fixture-backup");
    assert.deepEqual(completed.steps, ["prepare", "export", "upload", "verify"]);
    const folderURL = "/api/connections/storage/folder?database=" + saved.id;
    assert.equal((await call(folderURL, undefined, {noAuth: true})).status, 401);
    assert.deepEqual(await expect(folderURL, 200), {url: "https://drive.google.com/drive/folders/fixture-drive-folder-id"});
    assert.deepEqual(await expect("/api/recovery?view=drills&database=" + saved.id, 200), {runs: [], lastSuccess: null});
    assert.deepEqual(await expect("/api/connections/storage/folder?database=alpha", 200), {url: null});
    const run = await fetch(`${origin}/api/backup?id=managed-test&database=${saved.id}`, {
      method: "POST", headers: {Authorization: auth, Origin: origin, "x-backup-action": "run"},
    });
    assert.equal(run.status, 200);
    assert.deepEqual(await run.json(), {ID: "managed-test", Status: "succeeded"});
    await expect(path, 400, {...neon, action: "update", id: saved.id, connectionURL: neon.connectionURL.replace("ep-testing.", "ep-other.")});
    assert.equal((await expect(path, 200, {...neon, action: "update", id: saved.id, name: "Neon rotated"})).connection.name, "Neon rotated");
    const settings = "/api/connections/scheduling?database=" + saved.id;
    assert.equal((await expect(settings, 200, {sendmqKey: "key-managed"})).connection.scheduling, true);
    assert.equal((await expect(settings, 200)).target, `https://delivery.invalid/api/delivery/${saved.id}`);
    assert.equal((await expect("/api/schedules?database=" + saved.id, 200)).items.length, 0);
    const delivery = await fetch(`${origin}/api/delivery/${saved.id}`, {method: "POST", headers: {
      Authorization: "Bearer invalid", "X-SendMQ-Delivery-Id": "untrusted",
    }});
    assert.equal(delivery.status, 401);
    const sealed = JSON.parse(await readFile(join(dir, "state", "managed", saved.id + ".json"), "utf8"));
    const decipher = createDecipheriv("aes-256-gcm", Buffer.alloc(32, 17), Buffer.from(sealed.iv, "base64"));
    decipher.setAAD(Buffer.from(saved.id));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    const sourceWorker = JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString());
    const validDelivery = await fetch(`${origin}/api/delivery/${saved.id}`, {method: "POST", headers: {
      Authorization: "Bearer " + sourceWorker.workerToken, "X-SendMQ-Delivery-Id": "fixture-delivery",
    }});
    assert.equal(validDelivery.status, 202);
    assert.equal((await validDelivery.json()).Delivery, "fixture-delivery");
    await expect(path, 400, {action: "duplicate", id: saved.id, name: ""});
    const copy = (await expect(path, 201, {action: "duplicate", id: saved.id, name: "Second destination"})).connection;
    assert.notEqual(copy.id, saved.id);
    assert.equal(copy.host, saved.host);
    assert.equal(copy.storage, undefined);
    assert.equal((await expect(inventory, 200)).connections.find(item => item.id === copy.id).managementReady, false);
    assert.equal((await expect("/api/manage?view=storage&database=" + copy.id, 200)).configured, false);
    const operations = "/api/connections/operations?database=" + saved.id;
    await expect(operations, 200, {action: "check"});
    const exported = await call(operations, {action: "export"});
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-disposition"), /^attachment;.*\.dump/);
    assert.equal(await exported.text(), "synthetic archive");
    await expect(operations, 200, {action: "verify-manifest", manifest: {Version: 1}});
    const identity = "AGE-SECRET-KEY-1" + "A".repeat(58);
    const restore = {action: "restore", id: "managed-test", identity, target: saved.id, confirmation: "neondb"};
    await expect(operations, 400, restore);
    const emptyTarget = (await expect(path, 201, {...neon, provider: "postgres", name: "Restore target", connectionURL:
      "postgresql://restorer:staging-password@restore.example.test/restore_target"})).connection;
    await expect(operations, 400, {...restore, target: emptyTarget.id, confirmation: "wrong database"});
    assert.equal((await expect(operations, 200, {...restore, target: emptyTarget.id, confirmation: "restore_target"})).restored, true);
    const alertsURL = "/api/connections/notifications?database=" + saved.id;
    const notification = {action: "save", webhook: "https://notify.invalid/dbraft", bearer: "synthetic-alert-token", maxAgeSeconds: 3600};
    await expect(alertsURL, 400, {...notification, webhook: "https://internal.invalid/dbraft"});
    await expect(alertsURL, 200, notification);
    assert.equal(JSON.stringify(await expect(alertsURL, 200)).includes("synthetic-alert-token"), false);
    assert.equal((await expect(alertsURL, 200, {action: "test"})).delivered, true);
    const s3URL = "/api/connections/storage/s3?database=" + emptyTarget.id;
    const s3 = {bucket: "fixture-backups", folder: "data", recipient: destination.recipient, region: "ap-southeast-1",
      accessKey: "fixture-key", secretKey: "fixture-s3-secret"};
    await expect(s3URL, 400, {...s3, endpoint: "https://unapproved.invalid"});
    const s3result = await expect(s3URL, 200, s3);
    assert.equal(s3result.connection.storage.destination, `dbraft-s3:fixture-backups/data/${emptyTarget.id}`);
    assert.equal(JSON.stringify(s3result).includes(s3.secretKey), false);
    assert.deepEqual(await expect("/api/connections/storage/folder?database=" + emptyTarget.id, 200), {url: null});

    if (process.env.DBRAFT_BROWSER_TEST === "1") {
      const {chromium} = await import("playwright");
      const browser = await chromium.launch();
      t.after(() => browser.close());
      const context = await browser.newContext({colorScheme: "light", httpCredentials: {username: "admin", password}});
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const inventoryRoute = "**/api/manage?view=inventory";
      await page.route(inventoryRoute, route => route.fulfill({json: {connections: []}}), {times: 1});
      await page.goto(origin);
      await page.getByRole("heading", {name: "Connect your first database"}).waitFor();
      await page.locator(".empty-image-light").waitFor({state: "visible"});
      await page.waitForFunction(() => document.querySelector(".empty-image-light")?.naturalWidth > 0);
      await page.getByRole("combobox", {name: "Color theme"}).click();
      await page.getByRole("option", {name: "Dark", exact: true}).click();
      await page.locator(".empty-image-light").waitFor({state: "hidden"});
      await page.locator(".empty-image-dark").waitFor({state: "visible"});
      await page.waitForFunction(() => document.querySelector(".empty-image-dark")?.naturalWidth > 0);
      await page.getByRole("link", {name: "Start setup"}).click();
      const catalog = page.getByRole("region", {name: "Supported databases"});
      for (const provider of ["Neon", "Supabase", "PostgreSQL", "MongoDB"]) {
        await catalog.getByRole("heading", {name: provider, exact: true}).waitFor();
      }
      const directory = page.getByRole("table", {name: "Saved connections"});
      const managedWorker = directory.getByRole("row", {name: /alpha.*Google Drive.*fixture-drive:backups\/alpha/i});
      await managedWorker.waitFor();
      const desktop = page.viewportSize();
      await page.setViewportSize({width: 390, height: 840});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
      assert.equal(await catalog.getByRole("button", {name: "Connect Neon"}).isVisible(), true);
      await page.setViewportSize(desktop);
      const guide = page.getByRole("region", {name: "Backup setup guide"});
      await guide.getByRole("button", {name: "Open database form"}).waitFor();
      await catalog.getByRole("button", {name: "Connect Neon"}).click();
      await page.getByLabel("Connection name").fill("Browser Neon fixture");
      await page.getByLabel("Database connection URL").fill(neon.connectionURL);
      await page.getByRole("button", {name: "Test connection", exact: true}).click();
      await page.getByText("Connection test passed.").waitFor();
      await page.getByRole("button", {name: "Save connection", exact: true}).click();
      await page.getByText("Backup storage for Browser Neon fixture").waitFor();
      const row = directory.getByRole("row", {name: /Browser Neon fixture/i});
      await row.getByText("Destination needed", {exact: true}).waitFor();
      assert.equal(await row.getByRole("button", {name: "Manage Browser Neon fixture"})
        .evaluate(button => getComputedStyle(button).whiteSpace), "nowrap");
      await guide.getByRole("button", {name: "Open storage setup"}).click();
      assert.equal(await page.locator("#backup-storage").evaluate(el => document.activeElement === el), true);
      await page.locator("#storage-remote").click();
      await page.getByRole("option", {name: "fixture-drive"}).click();
      await page.getByLabel("Public age recipient").fill(destination.recipient);
      await page.getByRole("button", {name: "Save storage", exact: true}).click();
      await row.getByText("Google Drive", {exact: true}).waitFor();
      await row.getByText(/^fixture-drive:dbraft\/managed-/).waitFor();
      await guide.getByRole("link", {name: "Open Overview"}).waitFor();
      await page.getByText("Backup destination saved.").waitFor();
      const openDrive = page.getByRole("link", {name: "Open in Google Drive", exact: true});
      await openDrive.waitFor();
      await context.route("https://drive.google.com/drive/folders/fixture-drive-folder-id", route => route.fulfill({status: 200, body: "Synthetic Drive folder"}));
      const newPage = context.waitForEvent("page");
      await openDrive.click();
      const drive = await newPage;
      await drive.getByText("Synthetic Drive folder").waitFor();
      await drive.close();
      await page.getByRole("link", {name: "Recovery", exact: true}).click();
      await page.getByRole("link", {name: "Open in Google Drive", exact: true}).waitFor();
      await page.getByRole("link", {name: "Overview", exact: true}).click();
      await page.getByRole("button", {name: "Run backup", exact: true}).click();
      await page.getByRole("dialog").getByLabel("Backup timeout in seconds (optional)").fill("45");
      await page.getByRole("dialog").getByRole("button", {name: "Run backup", exact: true}).click();
      await page.getByText("Status: succeeded", {exact: true}).waitFor();
      await page.getByRole("link", {name: "Open Recovery"}).click();
      await page.locator("#recovery-backup").click();
      await page.getByRole("option", {name: /^manual-/}).click();
      await page.getByRole("button", {name: "Verify backup"}).click();
      await page.getByText("Signed manifest ready", {exact: false}).waitFor();
      await page.getByRole("link", {name: "Open Schedules"}).waitFor();

      const navigation = page.getByRole("navigation", {name: "Dashboard"});
      await navigation.getByRole("link", {name: "Backup", exact: true}).click();
      await page.getByRole("button", {name: "Choose Supabase"}).click();
      await page.getByRole("heading", {name: "Supabase backup"}).waitFor();
      assert.match(await page.getByRole("combobox", {name: "Source connection"}).innerText(), /Supabase test/);
      await page.getByRole("button", {name: "Choose MongoDB"}).click();
      await page.getByRole("heading", {name: "MongoDB backup"}).waitFor();
      assert.equal(await page.getByRole("combobox", {name: "Dump mode"}).count(), 0);
      await navigation.getByRole("link", {name: "Migration", exact: true}).click();
      await page.getByRole("button", {name: "Choose Supabase"}).click();
      await page.getByRole("heading", {name: "Supabase migration"}).waitFor();
      assert.equal(await page.getByRole("button", {name: "Choose MongoDB"}).count(), 0);
      await page.getByRole("combobox", {name: "Target connection"}).click();
      await page.getByRole("option", {name: "Restore target · PostgreSQL"}).waitFor();
    }
  });
});
