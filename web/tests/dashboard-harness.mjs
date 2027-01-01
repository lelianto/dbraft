// Runs the built dashboard with the real dbraft binary, worker, age and rclone.
import {execFile as execFileCb, spawn} from "node:child_process";
import {createDecipheriv, createHmac, randomBytes} from "node:crypto";
import {existsSync} from "node:fs";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {promisify} from "node:util";
import assert from "node:assert/strict";

const execFile = promisify(execFileCb);
export const password = "e2e-test-password-at-least-32-characters";

async function freePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const {port} = listener.address();
  await new Promise(done => listener.close(done));
  return port;
}

export async function startDashboard(t, env = {}) {
  const dir = await mkdtemp(join(tmpdir(), "dbraft-e2e-"));
  const state = join(dir, "state");
  const remote = join(dir, "remote");
  const keyFile = join(dir, "managed.key");
  const rclone = join(dir, "rclone.conf");
  for (const path of [state, remote]) await mkdir(path, {mode: 0o700});
  await writeFile(keyFile, randomBytes(32), {mode: 0o600});
  await writeFile(rclone, `[localtest]\ntype = alias\nremote = ${remote}\n`, {mode: 0o600});

  let binary = [process.env.DBRAFT_LOCAL_BINARY, resolve("../dbraft")].find(path => path && existsSync(path));
  if (!binary) {
    binary = join(dir, "dbraft");
    await execFile("go", ["build", "-o", binary, "./cmd/dbraft"], {cwd: resolve("..")});
  }
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const auth = "Basic " + Buffer.from(`admin:${password}`).toString("base64");
  const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {...process.env,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(resolve("tests/mock-sendmq.mjs")).href].filter(Boolean).join(" "),
      DBRAFT_LOCAL_BINARY: binary, DBRAFT_MANAGEMENT_STATE_DIR: state, DBRAFT_MANAGED_KEY_FILE: keyFile,
      DBRAFT_RCLONE_CONFIG: rclone, DBRAFT_DASHBOARD_ORIGIN: origin, DBRAFT_DASHBOARD_PASSWORD: password, ...env},
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  for (const stream of [next.stdout, next.stderr]) stream.on("data", chunk => {logs += chunk;});
  const stopped = once(next, "exit");
  t.after(async () => {
    next.kill();
    await stopped;
    await rm(dir, {recursive: true, force: true});
  });
  for (let attempt = 0; ; attempt++) {
    if (await fetch(origin + "/api/health").then(r => r.ok, () => false)) break;
    if (attempt === 150 || next.exitCode !== null) throw Error("Dashboard did not start:\n" + logs);
    await delay(100);
  }

  async function call(path, status, body, action = "manage") {
    const response = await fetch(origin + path, {
      method: body ? "POST" : "GET",
      headers: {Authorization: auth, ...(body && {Origin: origin, "x-backup-action": action, "Content-Type": "application/json"})},
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${path}: ${text}`);
    return JSON.parse(text);
  }

  // Enrolls a real SQLite source with encrypted local storage.
  async function connect(name) {
    const file = join(dir, name + ".db");
    await execFile("sqlite3", [file, "CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);"]);
    const {connection} = await call("/api/connections", 201, {action: "create", provider: "sqlite", name, connectionURL: "sqlite://" + file});
    const storage = "/api/connections/storage?database=" + connection.id;
    const {recipient, identity} = await call(storage, 200, {action: "generate-identity"});
    const saved = await call(storage, 200, {remote: "localtest", folder: name, recipient});
    return {id: connection.id, file, identity, archives: join(remote, saved.connection.storage.destination.replace("localtest:", ""))};
  }

  // Copies a real archive to a new ID with an earlier, validly signed manifest.
  async function backdate({id, archives}, from, to, created) {
    const sealed = JSON.parse(await readFile(join(state, "managed", id + ".json"), "utf8"));
    const decipher = createDecipheriv("aes-256-gcm", await readFile(keyFile), Buffer.from(sealed.iv, "base64"));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    const {manifestKey} = JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString());
    const manifest = JSON.parse(await readFile(join(archives, from + ".age.json"), "utf8"));
    manifest.Path = manifest.Path.replace(from + ".age", to + ".age");
    manifest.VerifiedAt = created.toISOString().replace(".000Z", "Z");
    manifest.Signature = "";
    manifest.Signature = createHmac("sha256", Buffer.from(manifestKey, "base64")).update(JSON.stringify(manifest)).digest("hex");
    await writeFile(join(archives, to + ".age"), await readFile(join(archives, from + ".age")));
    await writeFile(join(archives, to + ".age.json"), JSON.stringify(manifest));
  }

  return {dir, state, origin, call, connect, backdate, logs: () => logs};
}

export async function openBrowser(t, origin, view) {
  const {chromium} = await import("playwright");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({httpCredentials: {username: "admin", password}});
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(origin + "/dashboard#" + view);
  return page;
}
