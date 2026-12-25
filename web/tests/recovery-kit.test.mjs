import assert from "node:assert/strict";
import {execFile as execFileCb, spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import {existsSync} from "node:fs";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {createServer as createHttpServer} from "node:http";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";
import {promisify} from "node:util";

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
  for (const candidate of [process.env.DBRAFT_LOCAL_BINARY, resolve(process.cwd(), "../dbraft")].filter(Boolean)) {
    if (existsSync(candidate)) return candidate;
  }
  const built = join(dir, "dbraft");
  await execFile("go", ["build", "-o", built, "./cmd/dbraft"], {cwd: resolve(process.cwd(), "..")});
  return built;
}

test("POST /api/recovery recovery-kit returns a verified offline ZIP, logs audit, and fails closed on 422", {timeout: 45_000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "dbraft-kit-api-"));
  const state = join(dir, "state");
  const keyFile = join(dir, "managed.key");
  await mkdir(state, {mode: 0o700});
  await writeFile(keyFile, randomBytes(32), {mode: 0o600});
  const dbraftBin = await resolveDbraftBinary(dir);

  const workerToken = "worker-kit-token-at-least-32-chars!!";
  const mgmtToken = "mgmt-kit-token-at-least-32-chars!!!!";
  const verifiedManifest = {
    Version: 1,
    Signature: "deadbeef".repeat(8),
    Path: "s3backup:prod/kit-backup-01.age",
    Bytes: 2048,
    SHA256: "a".repeat(64),
    VerifiedAt: "2026-12-18T08:00:00Z",
  };

  // Local stub worker serving verified and unverified backup IDs.
  const workerServer = createHttpServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${mgmtToken}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/manage/recovery") {
      res.writeHead(200, {"content-type": "application/json"}).end(JSON.stringify({items: ["kit-backup-01", "corrupt-01"]}));
      return;
    }
    if (req.method === "POST" && url.pathname === "/manage/recovery") {
      const id = url.searchParams.get("id");
      if (id === "kit-backup-01") {
        res.writeHead(200, {"content-type": "application/json"}).end(JSON.stringify({verified: true, manifest: verifiedManifest}));
        return;
      }
      res.writeHead(422, {"content-type": "application/json"}).end(JSON.stringify({error: "corrupted"}));
      return;
    }
    res.writeHead(404).end();
  });
  workerServer.listen(0, "127.0.0.1");
  await once(workerServer, "listening");
  const workerPort = workerServer.address().port;
  t.after(() => new Promise(r => workerServer.close(r)));

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const password = "recovery-kit-test-password-at-least-32-chars";
  const auth = "Basic " + Buffer.from(`admin:${password}`).toString("base64");
  const databasesFile = join(dir, "databases.json");
  await writeFile(databasesFile, JSON.stringify([{
    id: "kit-pg",
    name: "Kit Postgres",
    type: "postgres",
    workerOrigin: `http://127.0.0.1:${workerPort}`,
    workerTokenEnv: "KIT_WORKER_TOKEN",
    managementTokenEnv: "KIT_MGMT_TOKEN",
  }]), {mode: 0o600});

  const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {
      ...process.env,
      DBRAFT_LOCAL_BINARY: dbraftBin,
      DBRAFT_DASHBOARD_ORIGIN: origin,
      DBRAFT_DASHBOARD_PASSWORD: password,
      DBRAFT_MANAGEMENT_STATE_DIR: state,
      DBRAFT_MANAGED_KEY_FILE: keyFile,
      DBRAFT_DATABASES_FILE: databasesFile,
      KIT_WORKER_TOKEN: workerToken,
      KIT_MGMT_TOKEN: mgmtToken,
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
    if (await fetch(origin + "/api/health").then(r => r.ok).catch(() => false)) break;
    if (i === 99 || next.exitCode !== null) throw Error("Recovery kit test server did not start");
    await delay(100);
  }

  // 1. Valid verified backup produces downloadable ZIP recovery kit.
  const kitRes = await fetch(origin + "/api/recovery?database=kit-pg", {
    method: "POST",
    headers: {
      Authorization: auth,
      Origin: origin,
      "x-backup-action": "manage",
      "content-type": "application/json",
    },
    body: JSON.stringify({action: "recovery-kit", id: "kit-backup-01"}),
  });
  assert.equal(kitRes.status, 200, await kitRes.clone().text());
  assert.equal(kitRes.headers.get("content-type"), "application/zip");
  assert.match(kitRes.headers.get("content-disposition") ?? "", /dbraft-recovery-kit-kit-backup-01\.zip/);
  const zipBuf = Buffer.from(await kitRes.arrayBuffer());
  assert.equal(zipBuf[0], 0x50); // 'P'
  assert.equal(zipBuf[1], 0x4b); // 'K'
  const zipText = zipBuf.toString("latin1");
  assert.match(zipText, /README-RECOVERY\.md/);
  assert.match(zipText, /manifest\.age\.json/);
  assert.match(zipText, /recovery-metadata\.json/);
  assert.match(zipText, /Restore-DBRaft\.ps1/);
  assert.match(zipText, /SHA256SUMS\.txt/);
  assert.equal(zipText.includes("AGE-SECRET-KEY-"), false);
  assert.equal(zipText.includes(password), false);

  // 2. Audit log recorded recovery.kit event.
  const auditRes = await fetch(origin + "/api/manage?view=audit", {headers: {Authorization: auth}});
  assert.equal(auditRes.status, 200);
  const audit = await auditRes.json();
  assert.ok(audit.items.some(e => e.action === "recovery.kit" && e.resource === "kit-pg" && e.detail.includes("kit-backup-01")));

  // 3. Corrupted / unverified backup must fail closed with 422.
  const failRes = await fetch(origin + "/api/recovery?database=kit-pg", {
    method: "POST",
    headers: {
      Authorization: auth,
      Origin: origin,
      "x-backup-action": "manage",
      "content-type": "application/json",
    },
    body: JSON.stringify({action: "recovery-kit", id: "corrupt-01"}),
  });
  assert.equal(failRes.status, 422);
});
