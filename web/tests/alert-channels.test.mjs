import assert from "node:assert/strict";
import nodeTest from "node:test";

// Some distribution builds of Node leave out TypeScript support. The end-to-end alert tests still run there.
const skip = process.features.typescript ? false : "this Node build cannot load TypeScript";
const {alertRequest, deliver, deliveryError, nativeTarget} = skip ? {} : await import("../lib/alert-channels.ts");
const test = (name, run) => nodeTest(name, {skip}, run);

const secret = "s".repeat(68);
const discord = "https://discord.com/api/webhooks/123456789012345678/" + secret;
const slack = "https://hooks.slack.com/services/T0001/B0001/" + "x".repeat(24);
const botToken = "123456789:" + "A".repeat(35);
const message = {name: "Orders", id: "managed-1", dashboard: "https://backup.example.test/dashboard",
  event: {kind: "failed", execution: "nightly_01", since: "2026-06-30T02:00:00Z"}};
const response = (status, body = "", headers = {}) => new Response(status === 204 ? null : body, {status, headers});
const gotifyToken = "A" + "G".repeat(14);
const pushoverToken = "P".repeat(30);
const userKey = "U".repeat(30);
const gotifySettings = {serverURL: "https://push.example.test/gotify/", appToken: gotifyToken};
const pushoverSettings = {appToken: pushoverToken, userKey};
const ntfyServer = "https://ntfy.example.test/";
const ntfyTopic = "orders-TestOnly-8432";
const ntfyToken = "tk_" + "N".repeat(29);
const ntfySettings = {serverURL: ntfyServer, topic: ntfyTopic};

test("ntfy validates its HTTPS publishing origin, topic and optional authentication", () => {
  const target = nativeTarget("ntfy", {...ntfySettings, bearer: ntfyToken});
  assert.deepEqual(target, {channel: "ntfy", webhook: ntfyServer, topic: ntfyTopic, bearer: ntfyToken});
  assert.deepEqual(nativeTarget("ntfy", target), target);
  assert.deepEqual(nativeTarget("ntfy", {...ntfySettings, username: "operator", password: "secret:ñ"}),
    {channel: "ntfy", webhook: ntfyServer, topic: ntfyTopic, username: "operator", password: "secret:ñ"});
  assert.deepEqual(nativeTarget("ntfy", ntfySettings), {channel: "ntfy", webhook: ntfyServer, topic: ntfyTopic});
  for (const input of [
    {serverURL: ntfyServer.replace("https:", "http:")}, {serverURL: ntfyServer + "channel"},
    {serverURL: ntfyServer + "?auth=fixture"}, {serverURL: ntfyServer + "#"}, {serverURL: "https://user@ntfy.example.test/"},
    {serverURL: "https://ntfy.example.test:8443"}, {topic: "bad/topic"}, {topic: ""}, {topic: "x".repeat(65)},
    {bearer: "bad token"}, {bearer: ntfyToken, username: "operator", password: "password"},
    {username: "operator"}, {password: "password"}, {username: "bad:name", password: "password"},
    {username: "operator", password: "bad\npassword"},
  ]) assert.throws(() => nativeTarget("ntfy", {...ntfySettings, ...input}), /ntfy/i);
});

test("ntfy publishes redacted JSON to the server root with severity and header-only auth", () => {
  const target = nativeTarget("ntfy", {...ntfySettings, bearer: ntfyToken});
  const requests = ["failed", "stale", "test", "quota-recovered"].map(kind =>
    alertRequest(target, {...message, event: {...message.event, kind, workerToken: "private worker token"}}, "k"));
  assert.deepEqual(requests.map(({body}) => body.priority), [5, 4, 3, 2]);
  const [request] = requests;
  assert.equal(request.url, ntfyServer);
  assert.equal(request.headers.Authorization, "Bearer " + ntfyToken);
  assert.equal(request.body.topic, ntfyTopic);
  assert.equal(request.body.click, message.dashboard);
  assert.match(request.body.message, /Orders[\s\S]*nightly_01/);
  assert.doesNotMatch(JSON.stringify(request.body), /private worker token|tk_N/);
  const basic = nativeTarget("ntfy", {...ntfySettings, username: "operator", password: "secret:ñ"});
  assert.equal(alertRequest(basic, message, "k").headers.Authorization, "Basic " + Buffer.from("operator:secret:ñ").toString("base64"));
  assert.equal(alertRequest(nativeTarget("ntfy", ntfySettings), message, "k").headers.Authorization, undefined);
});

test("ntfy retries rate limits and requires a confirmation for its selected topic", async () => {
  const request = alertRequest(nativeTarget("ntfy", ntfySettings), message, "k");
  const confirmed = () => response(200, JSON.stringify({event: "message", id: "mock-delivery", topic: ntfyTopic}));
  const run = async replies => {
    const waits = [];
    const result = await deliver(request, {fetch: async (_, init) => {
      assert.equal(init.redirect, "error");
      return replies.shift()();
    }, sleep: async ms => {waits.push(ms);}});
    return {...result, waits};
  };
  assert.deepEqual(await run([confirmed]), {delivered: true, status: 200, attempts: 1, waits: []});
  assert.deepEqual(await run([() => response(429, "", {"retry-after": "1"}), confirmed]),
    {delivered: true, status: 200, attempts: 2, waits: [1000]});
  assert.deepEqual(await run([() => response(401, ntfyTopic)]), {delivered: false, status: 401, attempts: 1, waits: []});
  assert.deepEqual(await run([() => response(200, '{"event":"message","id":"mock-delivery","topic":"different"}')]),
    {delivered: false, status: 200, attempts: 1, waits: []});
  assert.doesNotMatch(deliveryError("ntfy", 401), new RegExp(ntfyTopic));
});

test("Gotify validates and round-trips a server URL and app token", () => {
  const target = nativeTarget("gotify", gotifySettings);
  assert.deepEqual(target, {channel: "gotify", webhook: "https://push.example.test/gotify/message", appToken: gotifyToken});
  assert.deepEqual(nativeTarget("gotify", target), target);
  for (const serverURL of ["http://push.example.test", "https://user@push.example.test", "https://push.example.test:8040",
    "https://push.example.test?token=x", "https://push.example.test/#x"]) {
    assert.throws(() => nativeTarget("gotify", {...gotifySettings, serverURL}), /Gotify server/i);
  }
  assert.throws(() => nativeTarget("gotify", {...target, webhook: "https://push.example.test/admin"}), /Gotify server/i);
  assert.throws(() => nativeTarget("gotify", {...gotifySettings, appToken: "bad token"}), /Gotify application token/i);
});

test("Pushover validates credentials and always targets its fixed API", () => {
  const target = nativeTarget("pushover", {...pushoverSettings, webhook: "https://push.example.test/"});
  assert.deepEqual(target, {channel: "pushover", webhook: "https://api.pushover.net/1/messages.json", ...pushoverSettings});
  assert.deepEqual(nativeTarget("pushover", target), target);
  for (const settings of [{...pushoverSettings, appToken: "wrong"}, {...pushoverSettings, userKey: "bad-key"}]) {
    assert.throws(() => nativeTarget("pushover", settings), /Pushover (application token|user or group key)/i);
  }
});

test("push adapters send only selected alert fields at provider-specific priorities", () => {
  const event = {...message.event, internalError: "raw database error", managementToken: "private token"};
  for (const [channel, settings, priorities] of [["gotify", gotifySettings, [8, 5, 2, 2]], ["pushover", pushoverSettings, [1, 0, -1, -1]]]) {
    const target = nativeTarget(channel, settings);
    const requests = ["failed", "stale", "test", "quota-recovered"].map(kind =>
      alertRequest(target, {...message, event: {...event, kind}}, "key-1"));
    assert.deepEqual(requests.map(({body}) => body.priority), priorities);
    const [{body, headers, url}] = requests;
    assert.equal(url, target.webhook);
    assert.match(body.title, /Backup failed/);
    assert.match(body.message, /Orders[\s\S]*nightly_01/);
    assert.doesNotMatch(JSON.stringify(body), /raw database error|private token/);
    if (channel === "gotify") {
      assert.equal(headers["X-Gotify-Key"], gotifyToken);
      assert.equal(JSON.stringify(body).includes(gotifyToken), false);
      assert.match(body.message, /backup\.example\.test/);
    } else {
      assert.equal(body.token, pushoverToken);
      assert.equal(body.user, userKey);
      assert.equal(body.url, message.dashboard);
    }
  }
});

test("push provider failures are bounded and never expose response bodies", async () => {
  const gotify = alertRequest(nativeTarget("gotify", gotifySettings), message, "k");
  const pushover = alertRequest(nativeTarget("pushover", pushoverSettings), message, "k");
  const run = (request, fetch, sleep = async () => {}) => deliver(request, {fetch, sleep});
  assert.deepEqual(await run(gotify, async () => response(200)), {delivered: true, status: 200, attempts: 1});
  assert.deepEqual(await run(gotify, async () => response(401, gotifyToken)), {delivered: false, status: 401, attempts: 1});
  assert.deepEqual(await run(gotify, async (_, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    throw new DOMException(gotifyToken, "TimeoutError");
  }), {delivered: false, status: 0, attempts: 1});
  assert.deepEqual(await run(gotify, async () => response(503)), {delivered: false, status: 503, attempts: 3});
  assert.deepEqual(await run(pushover, async () => response(400, pushoverToken)), {delivered: false, status: 400, attempts: 1});
  assert.match(deliveryError("pushover", 400), /application token and user or group key/i);
  for (const body of ["invalid", '{"status":0}', "{}"]) {
    assert.deepEqual(await run(pushover, async () => response(200, body)), {delivered: false, status: 200, attempts: 1});
  }
  const replies = [response(429, "", {"retry-after": "1"}), response(200, '{"status":1}')];
  assert.deepEqual(await run(pushover, async () => replies.shift(), async ms => assert.equal(ms, 1000)),
    {delivered: true, status: 200, attempts: 2});
  const reset = String(Math.ceil(Date.now() / 1000) + 3600);
  assert.deepEqual(await run(pushover, async () => response(429, '{"status":0}', {"x-limit-app-reset": reset}),
    async () => assert.fail("a monthly quota reset must not trigger immediate retries")),
    {delivered: false, status: 429, attempts: 1});
});

test("native channel settings accept only the provider's own endpoints", () => {
  assert.deepEqual(nativeTarget("discord", {webhook: discord}), {channel: "discord", webhook: discord});
  assert.ok(nativeTarget("discord", {webhook: discord + "?thread_id=123456789012345678"}));
  assert.deepEqual(nativeTarget("slack", {webhook: slack}), {channel: "slack", webhook: slack});
  const telegram = nativeTarget("telegram", {botToken, chatId: "-1001234567890"});
  assert.deepEqual(telegram, {channel: "telegram", webhook: `https://api.telegram.org/bot${botToken}/sendMessage`, chatId: "-1001234567890"});
  assert.deepEqual(nativeTarget("telegram", telegram), telegram, "stored settings validate again before each send");
  assert.ok(nativeTarget("telegram", {botToken, chatId: "@backup_alerts"}));

  for (const [channel, input] of [
    ["discord", {webhook: slack}],
    ["discord", {webhook: discord.replace("https:", "http:")}],
    ["discord", {webhook: discord.replace("discord.com", "discord.com.evil.test")}],
    ["discord", {webhook: discord.replace("discord.com", "user@discord.com")}],
    ["discord", {webhook: discord.replace("discord.com", "discord.com:8443")}],
    ["discord", {webhook: discord + "/slack"}],
    ["discord", {webhook: discord + "?wait=false"}],
    ["discord", {webhook: discord + "#x"}],
    ["discord", {webhook: "https://discord.com/api/webhooks/1/short"}],
    ["discord", {}],
    ["slack", {webhook: discord}],
    ["slack", {webhook: "https://hooks.slack.com/services/T0001"}],
    ["slack", {webhook: slack + "?x=1"}],
    ["telegram", {botToken: "bad", chatId: "1"}],
    ["telegram", {botToken: botToken + "/../x", chatId: "1"}],
    ["telegram", {botToken, chatId: ""}],
    ["telegram", {botToken, chatId: "two words"}],
    ["telegram", {botToken, chatId: 42}],
    ["telegram", {webhook: "https://api.telegram.org/bot/getMe", chatId: "1"}],
  ]) assert.throws(() => nativeTarget(channel, input), Error, channel + JSON.stringify(input));
});

test("messages carry severity, connection, backup ID, next step and dashboard link", () => {
  for (const target of [{channel: "discord", webhook: discord}, {channel: "slack", webhook: slack},
    {channel: "telegram", webhook: `https://api.telegram.org/bot${botToken}/sendMessage`, chatId: "7"}]) {
    const {body} = alertRequest(target, message, "key-1");
    const text = JSON.stringify(body).replaceAll("\\\\", "");
    for (const part of ["Critical", "Backup failed", "Orders", "nightly_01", "2026-06-30", message.dashboard]) {
      assert.ok(text.includes(part), `${target.channel} omits ${part}: ${text}`);
    }
    assert.equal(text.includes(secret) || text.includes(botToken), false);
  }
  for (const [kind, title] of [["stalled", "Backup stalled"], ["stale", "Backup overdue"], ["missing", "No successful backup"],
    ["worker-unavailable", "Backup worker unavailable"], ["integrity-checksum-mismatch", "Backup failed verification"],
    ["quota-warning", "Storage almost full"], ["quota-critical", "Storage critically full"], ["quota-recovered", "Storage usage recovered"],
    ["test", "Test notification"], ["future-kind", "Backup alert"]]) {
    const {body} = alertRequest({channel: "telegram", webhook: "x", chatId: "7"}, {...message, event: {kind}}, "k");
    assert.ok(body.text.includes(title), `${kind}: ${body.text}`);
  }
  const quota = alertRequest({channel: "telegram", webhook: "x", chatId: "7"},
    {...message, event: {kind: "quota-critical", usedPercent: 96, thresholdPercent: 95}}, "k").body.text;
  assert.match(quota, /96%.*95%/);
});

test("untrusted names cannot mention people or inject formatting", () => {
  const hostile = {...message, name: "<!channel> @everyone [x](https://evil.test) *b* <b>&"};
  const d = alertRequest({channel: "discord", webhook: discord}, hostile, "k");
  assert.deepEqual(d.body.allowed_mentions, {parse: []});
  assert.equal(JSON.stringify(d.body).includes("[x](https://evil.test)"), false);
  const s = alertRequest({channel: "slack", webhook: slack}, hostile, "k").body;
  assert.equal(s.text.includes("<!channel>"), false);
  for (const block of s.blocks) for (const part of [block.text, ...(block.fields ?? []), ...(block.elements ?? [])].filter(Boolean)) {
    if (part.type === "mrkdwn") assert.equal(part.text.includes("channel>"), false);
  }
  const t = alertRequest({channel: "telegram", webhook: "x", chatId: "7"}, hostile, "k").body;
  assert.equal("parse_mode" in t, false);
  const long = alertRequest({channel: "discord", webhook: discord}, {...message, name: "*".repeat(5000)}, "k").body;
  assert.ok(JSON.stringify(long).length < 3000);
});

test("the generic webhook payload is unchanged", () => {
  assert.deepEqual(alertRequest({webhook: "https://notify.invalid/x", bearer: "token"}, message, "key-1"), {
    url: "https://notify.invalid/x",
    headers: {"Content-Type": "application/json", "Idempotency-Key": "key-1", Authorization: "Bearer token"},
    body: {database: "managed-1", name: "Orders", ...message.event},
  });
});

test("delivery retries rate limits and server errors within fixed bounds", async () => {
  const request = {url: discord, headers: {}, body: {}};
  const run = async replies => {
    const waits = [];
    let calls = 0;
    const result = await deliver(request, {
      fetch: async (url, init) => {
        assert.equal(url, discord);
        assert.equal(init.redirect, "error");
        const reply = replies[Math.min(calls++, replies.length - 1)];
        if (reply instanceof Error) throw reply;
        return reply();
      },
      sleep: async ms => {waits.push(ms);},
    });
    assert.equal(result.attempts, calls);
    return {...result, waits};
  };
  assert.deepEqual(await run([() => response(204)]), {delivered: true, status: 204, attempts: 1, waits: []});
  assert.deepEqual(await run([() => response(429, "", {"retry-after": "2"}), () => response(200, "ok")]),
    {delivered: true, status: 200, attempts: 2, waits: [2000]});
  assert.deepEqual((await run([() => response(429, '{"retry_after":0.25}', {"retry-after": "1"}), () => response(204)])).waits, [1000],
    "the longer of the two limits wins");
  assert.deepEqual((await run([() => response(429, '{"ok":false,"parameters":{"retry_after":3}}'), () => response(200)])).waits, [3000]);
  assert.deepEqual((await run([() => response(429, "not json"), () => response(200)])).waits, [500]);
  assert.deepEqual(await run([() => response(503)]), {delivered: false, status: 503, attempts: 3, waits: [500, 1000]});
  assert.deepEqual(await run([() => response(429, "", {"retry-after": "3600"})]), {delivered: false, status: 429, attempts: 1, waits: []},
    "a long rate limit is left to the next poll");
  for (const status of [400, 401, 403, 404]) {
    assert.deepEqual(await run([() => response(status)]), {delivered: false, status, attempts: 1, waits: []});
  }
  // A timed out request may have been delivered, so it is not repeated here.
  assert.deepEqual(await run([new Error("failed for " + discord)]), {delivered: false, status: 0, attempts: 1, waits: []});
});
