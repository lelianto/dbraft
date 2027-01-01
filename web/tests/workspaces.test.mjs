import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createHash, randomBytes} from "node:crypto";
import {mkdir, mkdtemp, readdir, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";
import {exportJWK, generateKeyPair, SignJWT} from "jose";

test("two Google identities create private workspaces without an email list", {timeout: 45_000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "dbraft-google-workspaces-"));
  const state = join(dir, "state");
  const tools = join(dir, "bin");
  const hostContext = join(dir, "host-context");
  const hostProject = "a".repeat(32);
  await mkdir(tools);
  await mkdir(join(hostContext, hostProject), {recursive: true, mode: 0o700});
  await writeFile(join(dir, "key"), randomBytes(32), {mode: 0o600});
  await writeFile(join(tools, "psql"), "#!/bin/sh\nexit 0\n", {mode: 0o700});
  // Only the test process substitutes Google's key response. JWT verification itself is unchanged.
  const key = await generateKeyPair("RS256");
  const jwk = {...await exportJWK(key.publicKey), kid: "test-key", alg: "RS256"};
  const preload = join(dir, "google-test-keys.mjs");
  await writeFile(preload, `const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => String(url) === "https://www.googleapis.com/oauth2/v3/certs"
  ? Promise.resolve(Response.json(${JSON.stringify({keys: [jwk]})})) : realFetch(url, options);`);
  const audience = "workspace-test-client";
  const issue = (subject, options = {}) => new SignJWT({email: "same-address@example.test", email_verified: options.verified ?? true})
    .setProtectedHeader({alg: "RS256", kid: "test-key"}).setIssuer(options.issuer ?? "https://accounts.google.com")
    .setAudience(options.audience ?? audience).setSubject(subject).setIssuedAt().setExpirationTime(options.expiry ?? "10m").sign(key.privateKey);

  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const {port} = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const next = spawn(process.execPath, ["--import", preload, "node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {...process.env, PATH: tools + ":" + process.env.PATH, DBRAFT_GOOGLE_WORKSPACES: "1", DBRAFT_GOOGLE_LOGIN_CLIENT_ID: audience,
      DBRAFT_PUBLIC_LANDING: "1", DBRAFT_DASHBOARD_ORIGIN: origin, DBRAFT_DASHBOARD_PASSWORD: "legacy-password-must-not-work-for-workspaces",
      DBRAFT_MANAGEMENT_STATE_DIR: state, DBRAFT_MANAGED_KEY_FILE: join(dir, "key"), DBRAFT_WORKER_TOKEN: "legacy-token", DBRAFT_CONTEXT_DIR: hostContext},
    stdio: "ignore",
  });
  const stopped = once(next, "exit");
  t.after(async () => {next.kill(); await stopped; await rm(dir, {recursive: true, force: true});});
  for (let i = 0; i < 100; i++) {
    if (await fetch(origin).then(r => r.ok).catch(() => false)) break;
    if (i === 99 || next.exitCode !== null) throw Error("Workspace test dashboard did not start");
    await delay(100);
  }
  const request = (path, token, payload) => fetch(origin + path, {
    method: payload ? "POST" : "GET",
    headers: {...token && {Authorization: "Bearer " + token}, ...(payload ? {Origin: origin, "x-backup-action": "manage",
      "content-type": "application/json"} : {})},
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const a = await issue("google-subject-a");
  const b = await issue("google-subject-b");
  assert.match(await (await fetch(origin)).text(), /Create workspace with Google/);
  assert.equal((await request("/api/connections")).status, 401);
  assert.equal((await request("/api/connections", await issue("a", {audience: "wrong"}))).status, 401);
  assert.equal((await request("/api/connections", await issue("a", {issuer: "https://identity.example.test"}))).status, 401);
  assert.equal((await request("/api/connections", await issue("a", {expiry: Math.floor(Date.now() / 1000) - 60}))).status, 401);
  assert.equal((await request("/api/connections", await issue("a", {verified: false}))).status, 401);
  const forged = a.slice(0, a.lastIndexOf(".") + 1) + "x".repeat(100);
  assert.equal((await request("/api/connections", forged)).status, 401);
  assert.equal((await fetch(origin + "/dashboard", {headers: {Authorization: "Basic " +
    Buffer.from("admin:legacy-password-must-not-work-for-workspaces").toString("base64")}})).status, 401);
  const visible = await request("/dashboard", a);
  assert.equal(visible.status, 200);
  assert.match(await visible.text(), /Personal workspace/);
  const read = async token => {
    const response = await request("/api/connections", token);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  };
  const readA = await read(a);
  assert.deepEqual(readA.workers, []);
  assert.deepEqual(readA.capabilities, {googleWorkspaces: true, sendmq: false, alerts: false, sqlite: false, mysql: false});
  assert.deepEqual((await read(b)).connections, []);
  const create = async (token, name) => {
    const r = await request("/api/connections", token, {action:"create", provider:"postgres", name,
      connectionURL:"postgresql://synthetic:fixture@8.8.8.8/demo"});
    assert.equal(r.status, 201, await r.clone().text());
    return (await r.json()).connection.id;
  };
  const [alice, bob] = await Promise.all([create(a, "Alice database"), create(b, "Bob database")]);
  assert.deepEqual((await read(a)).connections.map(x => x.id), [alice]);
  assert.deepEqual((await read(b)).connections.map(x => x.id), [bob]);
  assert.equal((await readdir(join(state, "workspaces"))).length, 2);
  const contextProject = "b".repeat(32);
  const aliceWorkspace = createHash("sha256").update("dbraft:google:google-subject-a").digest("hex");
  await mkdir(join(state, "workspaces", aliceWorkspace, "context", contextProject), {recursive: true, mode: 0o700});
  assert.equal((await request("/api/context")).status, 401);
  assert.equal((await request("/api/context?view=timeline&project=" + hostProject, a)).status, 404);
  assert.equal((await request("/api/context?view=timeline&project=" + contextProject, b)).status, 404);
  if (process.env.DBRAFT_LOCAL_BINARY) {
    const aliceContext = await request("/api/context", a);
    const bobContext = await request("/api/context", b);
    assert.equal(aliceContext.status, 200);
    assert.equal(bobContext.status, 200);
    assert.deepEqual(await aliceContext.json(), {projects: [contextProject]});
    assert.deepEqual(await bobContext.json(), {projects: []});
  }
  const calendar = async token => {
    const response = await request("/api/calendar", token);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  };
  assert.deepEqual((await calendar(a)).connections.map(item => item.id), [alice]);
  assert.deepEqual((await calendar(b)).connections.map(item => item.id), [bob]);
  for (const [token, foreign, name] of [[a, bob, "Bob database"], [b, alice, "Alice database"]]) {
    assert.equal((await request("/api/connections", token, {action:"duplicate", id:foreign, name:"Copy"})).status, 404);
    assert.equal((await request("/api/connections", token, {action:"delete", id:foreign, confirmation:name})).status, 404);
    assert.equal((await request("/api/connections/native-schedule?database=" + foreign, token)).status, 404);
    assert.equal((await request("/api/calendar?database=" + foreign, token)).status, 404);
    assert.equal((await request("/api/connections/operations?database=" + foreign, token, {action:"restore"})).status, 404);
    assert.equal((await request("/api/connections/storage?database=" + foreign, token)).status, 404);
    assert.equal((await request("/api/manage?database=" + foreign, token)).status, 404);
    // RT-10: retention in one workspace can neither preview nor delete another workspace's backups.
    for (const payload of [{action:"retention-dry-run"}, {action:"retention-delete", confirm:"DELETE", ids:["nightly_01"]},
      {action:"retention-policy", days:1, minKeep:2}]) {
      assert.equal((await request("/api/manage?database=" + foreign, token, payload)).status, 404, payload.action);
    }
    assert.equal((await request("/api/tools", token, {action:"iac", database:foreign, format:"terraform"})).status, 404);
  }
  const delAlice = await request("/api/connections", a, {action:"delete", id:alice, confirmation:"Alice database"});
  assert.equal(delAlice.status, 200, await delAlice.clone().text());
  assert.deepEqual((await read(a)).connections, []);
  assert.deepEqual((await read(b)).connections.map(x => x.id), [bob]);
  const auditA = await (await request("/api/manage?view=audit", a)).json();
  const auditB = await (await request("/api/manage?view=audit", b)).json();
  assert.ok(auditA.items.some(e => e.action === "connection.delete" && e.resource === alice));
  assert.equal(auditA.items.some(e => e.resource === bob), false);
  assert.ok(auditB.items.some(e => e.action === "connection.create" && e.resource === bob));
  assert.equal(auditB.items.some(e => e.resource === alice), false);
  const local = await request("/api/connections", a, {action:"test", name:"Private database", provider:"postgres",
    connectionURL:"postgresql://synthetic:fixture@127.0.0.1/demo"});
  assert.equal(local.status, 400);
  // A public address proves that the engine is refused, independently of the private-network check.
  for (const provider of ["mysql", "mariadb"]) {
    for (const action of ["test", "create"]) {
      const blocked = await request("/api/connections", a, {action, name:"Public MySQL", provider,
        connectionURL:provider + "://synthetic:fixture@8.8.8.8:3306/demo"});
      assert.equal(blocked.status, 400);
      assert.match((await blocked.json()).error, /MySQL and MariaDB are unavailable/);
    }
  }
  const sqliteBlocked = await request("/api/connections", a, {action:"create", name:"Host SQLite", provider:"sqlite",
    connectionURL:"sqlite:///etc/passwd"});
  assert.equal(sqliteBlocked.status, 400);
});
