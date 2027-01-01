import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import test from "node:test";
import {exportJWK, generateKeyPair, SignJWT} from "jose";
import {openBrowser, startDashboard} from "./dashboard-harness.mjs";

const secret = "d".repeat(68);
const slackSecret = "x".repeat(24);
const botToken = "123456789:" + "T".repeat(35);
const channels = {
  discord: {channel: "discord", webhook: "https://discord.com/api/webhooks/123456789012345678/" + secret},
  slack: {channel: "slack", webhook: "https://hooks.slack.com/services/T0001/B0001/" + slackSecret},
  telegram: {channel: "telegram", botToken, chatId: "-1001234567890"},
};
const hosts = {discord: "discord.com", slack: "hooks.slack.com", telegram: "api.telegram.org"};
const gotifyToken = "A" + "G".repeat(14);
const pushoverToken = "P".repeat(30);
const pushoverUser = "U".repeat(30);
const pushHosts = {gotify: "gotify.example.test", pushover: "api.pushover.net"};
const pushChannels = {
  gotify: {channel: "gotify", serverURL: "https://gotify.example.test/gotify", appToken: gotifyToken},
  pushover: {channel: "pushover", appToken: pushoverToken, userKey: pushoverUser},
};
const ntfyHost = "ntfy.example.test";
const ntfyToken = "tk_" + "N".repeat(29);
const ntfyTopic = "orders-ntfy-e2e-5618";

// mock-sendmq.mjs routes the providers to this local server.
async function providers(t) {
  const received = [];
  const replies = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    received.push({url: req.url, body: payload, gotifyKey: req.headers["x-gotify-key"], authorization: req.headers.authorization});
    let success = "ok";
    if (req.url.startsWith("/api.pushover.net/")) success = '{"status":1}';
    if (req.url === `/${ntfyHost}/`) success = JSON.stringify({id: "mock-delivery", event: "message", topic: payload.topic});
    const [status, data = "", headers = {}] = replies.shift() ?? [200, success];
    res.writeHead(status, headers).end(data);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return {received, replies, origin: `http://127.0.0.1:${server.address().port}`};
}

test("Native channels deliver a real backup failure once and keep secrets private", {timeout: 120_000}, async t => {
  const mock = await providers(t);
  const allHosts = {...hosts, ...pushHosts};
  const dashboard = await startDashboard(t, {DBRAFT_ALERT_HOSTS: Object.values(allHosts).join(","), TEST_SENDMQ_ORIGIN: mock.origin});
  const {call} = dashboard;
  const source = await dashboard.connect("Orders");
  const url = "/api/connections/notifications?database=" + source.id;

  const initial = await call(url, 200);
  assert.deepEqual(initial.channels, ["webhook", "discord", "slack", "telegram", "pushover", "gotify", "ntfy", "email"]);
  await call(url, 400, {action: "save", channel: "discord", webhook: channels.slack.webhook});
  await call(url, 400, {action: "save", channel: "telegram", botToken: "nope", chatId: "1"});
  await call(url, 400, {action: "save", channel: "pager", webhook: channels.slack.webhook});
  await call(url, 400, {action: "save", ...pushChannels.gotify, serverURL: "https://unapproved.example.test"});
  await call(url, 409, {action: "test"});

  // A real failure: the worker cannot read the missing source.
  await call(`/api/backup?database=${source.id}&id=good-1`, 200, {}, "run");
  const original = await readFile(source.file);
  await rm(source.file);
  await fetch(dashboard.origin + `/api/backup?database=${source.id}&id=nightly_fail`, {method: "POST", headers: {
    Authorization: "Basic " + Buffer.from("admin:e2e-test-password-at-least-32-characters").toString("base64"),
    Origin: dashboard.origin, "x-backup-action": "run"}}).then(r => assert.notEqual(r.status, 200));
  await writeFile(source.file, original);
  const recordPath = join(dashboard.state, source.id, "worker", "nightly_fail.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  record.Destinations = [
    {destination: "primary:orders", role: "primary", status: "verified", attempts: 1},
    {destination: "mirror:orders", role: "replica", status: "failed", attempts: 3},
  ];
  await writeFile(recordPath, JSON.stringify(record));
  const alerts = await call(`/api/manage?view=alerts&database=${source.id}`, 200);
  assert.deepEqual(alerts.items.find(item => item.id === "nightly_fail").destinations, ["mirror:orders"]);

  for (const [name, settings] of Object.entries({...channels, ...pushChannels})) {
    await t.test(name, async () => {
      mock.received.length = 0;
      const saved = await call(url, 200, {action: "save", ...settings, maxAgeSeconds: 3600});
      assert.equal(saved.channel, name);
      assert.equal(saved.host, allHosts[name]);
      assert.equal(saved.lastDelivery, undefined, "a new destination starts without delivery history");

      // Rate limited once, then accepted.
      mock.replies.push([429, '{"retry_after":0.01}', {"retry-after": "1"}], [200, name === "pushover" ? '{"status":1}' : "ok"]);
      assert.deepEqual(await call(url, 200, {action: "test"}), {delivered: true});
      assert.equal(mock.received.length, 2);
      assert.ok(mock.received[0].url.startsWith("/" + allHosts[name] + "/"));
      if (name === "gotify") {
        assert.equal(mock.received[0].url, "/gotify.example.test/gotify/message");
        assert.equal(mock.received[0].gotifyKey, gotifyToken);
      }
      if (name === "pushover") {
        assert.equal(mock.received[0].url, "/api.pushover.net/1/messages.json");
        assert.equal(mock.received[0].body.token, pushoverToken);
        assert.equal(mock.received[0].body.user, pushoverUser);
      }
      let last = (await call(url, 200)).lastDelivery;
      assert.deepEqual({...last, at: undefined}, {at: undefined, kind: "test", delivered: true, attempts: 2, status: 200});

      // A rejected credential is not retried and explains itself.
      mock.received.length = 0;
      mock.replies.push([name === "telegram" ? 400 : 404, '{"ok":false,"description":"chat not found"}']);
      const rejected = await call(url, 502, {action: "test"});
      assert.match(rejected.error, name === "telegram" ? /chat/i : /credentials/i);
      assert.equal(mock.received.length, 1);

      // An outage leaves the incident undelivered, so the next check sends it.
      mock.received.length = 0;
      mock.replies.push([503], [503], [503]);
      await call(url, 502, {action: "evaluate"});
      assert.equal(mock.received.length, 3);
      last = (await call(url, 200)).lastDelivery;
      assert.equal(last.delivered, false);
      assert.equal(last.status, 503);
      mock.received.length = 0;
      await call(url, 200, {action: "evaluate"});
      await call(url, 200, {action: "evaluate"});
      assert.equal(mock.received.length, 1, "one incident is delivered once");
      const text = JSON.stringify(mock.received[0].body).replaceAll("\\\\", "");
      for (const part of ["Backup failed", "Orders", "nightly_fail", "mirror:orders", dashboard.origin + "/dashboard"]) assert.ok(text.includes(part), part);
      assert.equal(text.includes("primary:orders"), false);

      // Switching the destination back does not repeat an incident it already received.
      await call(url, 200, {action: "save", ...settings});
      await call(url, 200, {action: "evaluate"});
      assert.equal(mock.received.length, 1);
    });
  }

  await call(url, 200, {action: "disable"});
  assert.equal((await call(url, 200)).configured, false);
  const audit = await call("/api/manage?view=audit&action=notifications", 200);
  const details = audit.items.map(item => `${item.action} ${item.outcome} ${item.detail}`);
  for (const name of Object.keys(allHosts)) assert.ok(details.some(d => d.startsWith("notifications.save success") && d.includes(name)), name);
  assert.ok(details.some(d => d.startsWith("notifications.test error")));
  assert.ok(details.some(d => d.startsWith("notifications.disable success")));

  // No secret appears in responses, logs, or files at rest.
  const exposed = [JSON.stringify(audit), JSON.stringify(await call(url, 200)), dashboard.logs()];
  for (const entry of await readdir(dashboard.state, {recursive: true, withFileTypes: true})) {
    if (entry.isFile()) exposed.push((await readFile(join(entry.parentPath, entry.name))).toString("latin1"));
  }
  for (const value of [secret, slackSecret, botToken, gotifyToken, pushoverToken, pushoverUser]) {
    assert.equal(exposed.some(text => text.includes(value)), false);
  }
});

test("a native channel needs its host approved", {timeout: 60_000}, async t => {
  const dashboard = await startDashboard(t, {DBRAFT_ALERT_HOSTS: "notify.invalid,hooks.slack.com"});
  const source = await dashboard.connect("Orders");
  const url = "/api/connections/notifications?database=" + source.id;
  assert.deepEqual((await dashboard.call(url, 200)).channels, ["webhook", "slack", "gotify", "ntfy", "email"]);
  const refused = await dashboard.call(url, 400, {action: "save", ...channels.telegram});
  assert.match(refused.error, /api\.telegram\.org/);
  await dashboard.call(url, 200, {action: "save", ...channels.slack});
});

test("Google workspaces send alerts automatically without crossing accounts", {timeout: 90_000}, async t => {
  const mock = await providers(t);
  const tools = await mkdtemp(join(tmpdir(), "dbraft-workspace-alerts-"));
  t.after(() => rm(tools, {recursive: true, force: true}));
  // Storage and connection checks pass, and every dump fails, so the real worker records a failed backup.
  for (const [name, code] of [["psql", 0], ["rclone", 0], ["pg_dump", 1]]) await writeFile(join(tools, name), `#!/bin/sh\nexit ${code}\n`, {mode: 0o700});
  const key = await generateKeyPair("RS256");
  const jwk = {...await exportJWK(key.publicKey), kid: "test-key", alg: "RS256"};
  // Substitutes Google's key response and shortens the one-minute monitoring interval in the test server only.
  const preload = join(tools, "preload.mjs");
  await writeFile(preload, `const realFetch = globalThis.fetch, realInterval = globalThis.setInterval;
globalThis.fetch = (url, options) => String(url) === "https://www.googleapis.com/oauth2/v3/certs"
  ? Promise.resolve(Response.json(${JSON.stringify({keys: [jwk]})})) : realFetch(url, options);
globalThis.setInterval = (run, ms, ...args) => realInterval(run, ms === 60_000 ? 400 : ms, ...args);`);
  const audience = "workspace-test-client";
  const dashboard = await startDashboard(t, {
    NODE_OPTIONS: [preload, join(import.meta.dirname, "mock-sendmq.mjs")].map(file => "--import=" + pathToFileURL(file).href).join(" "),
    PATH: tools + ":" + process.env.PATH, TEST_SENDMQ_ORIGIN: mock.origin,
    DBRAFT_GOOGLE_WORKSPACES: "1", DBRAFT_GOOGLE_LOGIN_CLIENT_ID: audience,
    DBRAFT_ALERT_HOSTS: [...Object.values(hosts), "notify.invalid", ntfyHost].join(","),
  });
  const signIn = async subject => {
    const token = await new SignJWT({email: subject + "@example.test", email_verified: true}).setProtectedHeader({alg: "RS256", kid: "test-key"})
      .setIssuer("https://accounts.google.com").setAudience(audience).setSubject(subject).setIssuedAt().setExpirationTime("10m").sign(key.privateKey);
    return async (path, status, body, action = "manage") => {
      const response = await fetch(dashboard.origin + path, {method: body ? "POST" : "GET", body: body && JSON.stringify(body),
        headers: {Authorization: "Bearer " + token, ...(body && {Origin: dashboard.origin, "x-backup-action": action, "Content-Type": "application/json"})}});
      const text = await response.text();
      if (status) assert.equal(response.status, status, `${path}: ${text}`);
      return JSON.parse(text);
    };
  };
  const connect = async (call, name, settings) => {
    const {connection} = await call("/api/connections", 201, {action: "create", provider: "postgres", name, connectionURL: "postgresql://synthetic:fixture@8.8.8.8/demo"});
    const url = "/api/connections/notifications?database=" + connection.id;
    assert.deepEqual((await call(url, 200)).channels, ["discord", "slack", "telegram"]);
    await call(url, 400, {action: "save", webhook: "https://notify.invalid/dbraft"});
    await call(url, 400, {action: "save", channel: "ntfy", serverURL: `https://${ntfyHost}`, topic: ntfyTopic});
    const storage = "/api/connections/storage?database=" + connection.id;
    const {recipient} = await call(storage, 200, {action: "generate-identity"});
    await call(storage.replace("?", "/s3?"), 200, {bucket: "test-bucket", folder: "backups", region: "us-east-1", accessKey: "test", secretKey: "test", recipient});
    await call(url, 200, {action: "save", ...settings});
    return {id: connection.id, url};
  };
  const alice = await signIn("alice"), bob = await signIn("bob");
  assert.equal((await alice("/api/connections", 200)).capabilities.alerts, true);
  const orders = await connect(alice, "Alice orders", channels.telegram);
  const billing = await connect(bob, "Bob billing", channels.discord);
  await bob(orders.url, 404);
  await bob(orders.url, 404, {action: "test"});
  await alice(orders.url, 200, {action: "test"});
  assert.equal(mock.received.length, 1);

  // Neither account asks for an evaluation: the background monitor has to find both failures.
  mock.received.length = 0;
  await alice(`/api/backup?database=${orders.id}&id=alice_fail`, undefined, {}, "run");
  await bob(`/api/backup?database=${billing.id}&id=bob_fail`, undefined, {}, "run");
  for (let i = 0; i < 100 && mock.received.length < 2; i++) await delay(100);
  await delay(1500);
  assert.equal(mock.received.length, 2, "each failure is delivered once: " + JSON.stringify(mock.received));
  const telegram = mock.received.find(item => item.url.startsWith("/api.telegram.org/"));
  const discord = mock.received.find(item => item.url.startsWith("/discord.com/"));
  for (const [message, own, other] of [[telegram, "alice_fail", "bob"], [discord, "bob_fail", "alice"]]) {
    const text = JSON.stringify(message.body).replaceAll("\\\\", "");
    assert.ok(text.includes("Backup failed") && text.includes(own), text);
    assert.equal(text.toLowerCase().includes(other), false);
  }
});

test("operators connect Telegram from the dashboard", {timeout: 90_000, skip: process.env.DBRAFT_BROWSER_TEST !== "1"}, async t => {
  const mock = await providers(t);
  const dashboard = await startDashboard(t, {DBRAFT_ALERT_HOSTS: Object.values(hosts).join(","), TEST_SENDMQ_ORIGIN: mock.origin});
  await dashboard.connect("Orders");
  const page = await openBrowser(t, dashboard.origin, "connections");
  await page.getByRole("button", {name: "Manage Orders"}).click();
  await page.getByRole("combobox", {name: "Send alerts to"}).click();
  await page.getByRole("option", {name: "Telegram"}).click();
  await page.getByLabel("Bot token").fill(botToken);
  await page.getByLabel("Chat ID").fill("-1001234567890");
  await page.getByRole("button", {name: "Save alerts"}).click();
  await page.getByText("Telegram connected").waitFor();
  assert.equal(await page.getByLabel("Bot token").inputValue(), "");
  assert.match(await page.getByRole("combobox", {name: "Send alerts to"}).innerText(), /Telegram/, "saving keeps the selected channel");
  await page.getByRole("button", {name: "Send test notification"}).click();
  await page.getByText("Test notification delivered.").waitFor();
  await page.getByText(/Last delivery succeeded/).waitFor();
  assert.equal(mock.received[0].url, `/api.telegram.org/bot${botToken}/sendMessage`);
  assert.equal(mock.received[0].body.chat_id, "-1001234567890");
});

test("operators connect Gotify and Pushover from the dashboard", {timeout: 90_000, skip: process.env.DBRAFT_BROWSER_TEST !== "1"}, async t => {
  const mock = await providers(t);
  const dashboard = await startDashboard(t, {DBRAFT_ALERT_HOSTS: Object.values(pushHosts).join(","), TEST_SENDMQ_ORIGIN: mock.origin});
  await dashboard.connect("Orders");
  const page = await openBrowser(t, dashboard.origin, "connections");
  await page.getByRole("button", {name: "Manage Orders"}).click();

  for (const [name, appToken, field, value, expectedPath] of [
    ["Gotify", gotifyToken, "Gotify server URL", pushChannels.gotify.serverURL, "/gotify.example.test/gotify/message"],
    ["Pushover", pushoverToken, "User or group key", pushoverUser, "/api.pushover.net/1/messages.json"],
  ]) {
    await page.getByRole("combobox", {name: "Send alerts to"}).click();
    await page.getByRole("option", {name}).click();
    await page.getByLabel("Application token").fill(appToken);
    await page.getByLabel(field).fill(value);
    await page.getByRole("button", {name: "Save alerts"}).click();
    await page.getByText(`${name} connected`).waitFor();
    assert.equal(await page.getByLabel("Application token").inputValue(), "");
    assert.equal(await page.getByLabel(field).inputValue(), "");
    await page.getByRole("button", {name: "Send test notification"}).click();
    await page.getByText("Test notification delivered.").waitFor();
    assert.equal(mock.received.at(-1).url, expectedPath);
  }
});

test("ntfy validates its destination, delivers with both auth modes and protects the topic", {timeout: 90_000}, async t => {
  const mock = await providers(t);
  const dashboard = await startDashboard(t, {DBRAFT_ALERT_HOSTS: ntfyHost, TEST_SENDMQ_ORIGIN: mock.origin});
  const {call} = dashboard;
  const source = await dashboard.connect("Orders");
  const url = "/api/connections/notifications?database=" + source.id;
  assert.ok((await call(url, 200)).channels.includes("ntfy"));
  const settings = {action: "save", channel: "ntfy", serverURL: `https://${ntfyHost}`, topic: ntfyTopic};
  await call(url, 400, {...settings, serverURL: "https://unapproved.example.test"});
  await call(url, 400, {...settings, topic: "bad/topic"});
  assert.equal(mock.received.length, 0);

  const exposures = [JSON.stringify(await call(url, 200, {...settings, bearer: ntfyToken}))];
  mock.replies.push([429, "", {"retry-after": "1"}]);
  assert.deepEqual(await call(url, 200, {action: "test"}), {delivered: true});
  assert.equal(mock.received.length, 2);
  assert.equal(mock.received[1].url, `/${ntfyHost}/`);
  assert.equal(mock.received[1].body.topic, ntfyTopic);
  assert.equal(mock.received[1].authorization, "Bearer " + ntfyToken);
  mock.replies.push([401, ntfyTopic + ntfyToken]);
  exposures.push(JSON.stringify(await call(url, 502, {action: "test"})));
  assert.equal(mock.received.length, 3);

  const username = "ntfy-e2e-operator";
  const password = "ntfy-e2e-secret:ñ";
  if (process.env.DBRAFT_BROWSER_TEST === "1") {
    const page = await openBrowser(t, dashboard.origin, "connections");
    await page.getByRole("button", {name: "Manage Orders"}).click();
    await page.getByLabel("ntfy server URL").fill(settings.serverURL);
    await page.getByLabel("ntfy topic").fill(ntfyTopic);
    await page.getByLabel("ntfy authentication").selectOption("basic");
    await page.getByLabel("ntfy username").fill(username);
    await page.getByLabel("ntfy password").fill(password);
    await page.getByRole("button", {name: "Save alerts"}).click();
    await page.getByText("Notification settings saved.").waitFor();
    assert.equal(await page.getByLabel("ntfy topic").inputValue(), "");
    assert.equal(await page.getByLabel("ntfy password").inputValue(), "");
    await page.getByRole("button", {name: "Send test notification"}).click();
    await page.getByText("Test notification delivered.").waitFor();
  } else {
    await call(url, 200, {...settings, username, password});
    await call(url, 200, {action: "test"});
  }
  const basic = Buffer.from(`${username}:${password}`).toString("base64");
  assert.equal(mock.received.at(-1).authorization, "Basic " + basic);
  const audit = await call("/api/manage?view=audit&action=notifications", 200);
  assert.ok(audit.items.some(event => event.action === "notifications.save" && event.detail.includes("channel=ntfy")));
  exposures.push(JSON.stringify(audit), JSON.stringify(await call(url, 200)), dashboard.logs());
  for (const entry of await readdir(dashboard.state, {recursive: true, withFileTypes: true})) {
    if (entry.isFile()) exposures.push((await readFile(join(entry.parentPath, entry.name))).toString("latin1"));
  }
  for (const secret of [ntfyTopic, ntfyToken, username, password, basic]) {
    assert.ok(exposures.every(text => !text.includes(secret)));
  }
});
