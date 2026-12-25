import assert from "node:assert/strict";
import nodeTest from "node:test";

// Some distribution builds of Node leave out TypeScript support. The end-to-end alert tests still run there.
const skip = process.features.typescript ? false : "this Node build cannot load TypeScript";
const {alertRequest, deliver, nativeTarget} = skip ? {} : await import("../lib/alert-channels.ts");
const test = (name, run) => nodeTest(name, {skip}, run);

const secret = "s".repeat(68);
const discord = "https://discord.com/api/webhooks/123456789012345678/" + secret;
const slack = "https://hooks.slack.com/services/T0001/B0001/" + "x".repeat(24);
const botToken = "123456789:" + "A".repeat(35);
const message = {name: "Orders", id: "managed-1", dashboard: "https://backup.example.test/dashboard",
  event: {kind: "failed", execution: "nightly_01", since: "2026-06-30T02:00:00Z"}};
const response = (status, body = "", headers = {}) => new Response(status === 204 ? null : body, {status, headers});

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
