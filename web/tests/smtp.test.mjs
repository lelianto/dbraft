import assert from "node:assert/strict";
import nodeTest from "node:test";
import {certificates, openssl, smtpServer as startServer} from "./smtp-fixture.mjs";

const skip = !process.features.typescript ? "this Node build cannot load TypeScript" : !openssl ? "openssl is required" : false;
const {emailTarget, sendMail} = skip ? {} : await import("../lib/smtp.ts");
const {emailContent} = skip ? {} : await import("../lib/alert-channels.ts");
const test = (name, run) => nodeTest(name, {skip}, run);
const certs = skip ? undefined : certificates();
const smtpServer = (t, behavior) => startServer(t, certs, behavior);
const password = "smtp-fixture-password";
const settings = (port, security = "starttls") => emailTarget({host: "localhost", port, security, username: "alerts",
  password, from: "DBRaft <dbraft@example.test>", to: "ops@example.test, oncall@example.test"});
const mail = {subject: "Critical: Backup failed (Orders)", text: "Connection: Orders\n.leading dot\nBackup ID: nightly_01", messageId: "key-1"};
const io = {ca: undefined, timeoutMs: 2_000, sleep: async () => {}};

test("settings require TLS, valid addresses and a password with a username", () => {
  const base = {host: "smtp.example.test", port: 587, security: "starttls", from: "a@example.test", to: "b@example.test"};
  const target = emailTarget(base);
  assert.deepEqual(target, {channel: "email", webhook: "smtp://smtp.example.test:587", security: "starttls", from: "a@example.test", to: ["b@example.test"]});
  assert.deepEqual(emailTarget(target), target, "stored settings validate again before each send");
  assert.equal(emailTarget({...base, security: "tls", port: 465}).webhook, "smtps://smtp.example.test:465");
  assert.deepEqual(emailTarget({...base, from: "DBRaft Alerts <a@example.test>", username: "u", password: "p"}),
    {...target, from: "DBRaft Alerts <a@example.test>", username: "u", password: "p"});
  for (const input of [
    {security: "none"}, {security: undefined}, {port: 0}, {port: 70000}, {port: "587"}, {host: "smtp.example.test:25"},
    {host: "-bad.example.test"}, {host: ""}, {from: "no-at-sign"}, {from: "a@example.test\r\nBcc: x@evil.test"},
    {to: ""}, {to: "a@example.test\nb@example.test"}, {to: Array.from({length: 11}, (_, i) => `u${i}@example.test`).join(",")},
    {username: "alerts"}, {password: "secret"}, {username: "alerts", password: "bad\r\npassword"},
  ]) assert.throws(() => emailTarget({...base, ...input}), /SMTP|email|address|recipient|password|port|host|TLS/i, JSON.stringify(input));
});

test("STARTTLS delivery authenticates only after TLS and sends one dot-stuffed message", async t => {
  const server = await smtpServer(t);
  const result = await sendMail(settings(server.port), mail, {...io, ca: certs.ca});
  assert.deepEqual(result, {delivered: true, code: 250, attempts: 1});
  const [session] = server.sessions;
  assert.equal(session.tls, true);
  assert.equal(session.auth, "\0alerts\0" + password);
  const authIndex = session.lines.findIndex(line => line.startsWith("AUTH"));
  assert.ok(authIndex > session.lines.indexOf("STARTTLS"), "credentials were sent before STARTTLS");
  assert.deepEqual(session.lines.filter(line => line.startsWith("RCPT")), ["RCPT TO:<ops@example.test>", "RCPT TO:<oncall@example.test>"]);
  assert.ok(session.lines.includes("MAIL FROM:<dbraft@example.test>"));
  assert.match(session.data, /^Subject: Critical: Backup failed \(Orders\)$/m);
  assert.match(session.data, /^Message-ID: <key-1@dbraft\.invalid>$/m);
  assert.match(session.data, /^To: ops@example\.test, oncall@example\.test$/m);
  assert.match(session.data, /^\.\.leading dot$/m, "a leading dot must be doubled");
  assert.equal(session.data.includes(password), false);
});

test("implicit TLS delivers on a TLS port", async t => {
  const server = await smtpServer(t, {implicit: true});
  assert.deepEqual(await sendMail(settings(server.port, "tls"), mail, {...io, ca: certs.ca}), {delivered: true, code: 250, attempts: 1});
});

test("a 7-bit relay accepts Unicode content and long recipient lists", async t => {
  const server = await smtpServer(t, {sevenBitOnly: true});
  const domain = Array.from({length: 3}, () => "d".repeat(58)).join(".") + ".test";
  const to = Array.from({length: 10}, (_, i) => "u".repeat(60) + i + "@" + domain);
  const target = emailTarget({...settings(server.port), to});
  const original = "Order Montréal 📦".repeat(10);
  assert.equal((await sendMail(target, {...mail, text: original, subject: original}, {...io, ca: certs.ca})).delivered, true);
  const [headers, body] = server.sessions[0].data.split("\n\n");
  assert.equal(Buffer.from(body.replace(/\s/g, ""), "base64").toString(), original);
  const encodedWords = headers.match(/=\?UTF-8\?B\?[^?]+\?=/g);
  assert.ok(encodedWords.length > 1 && encodedWords.every(word => word.length <= 75));
  assert.equal(encodedWords.map(word => Buffer.from(word.slice(10, -2), "base64").toString()).join(""), original);
  assert.equal(server.sessions[0].lines.filter(line => line.startsWith("RCPT TO:")).length, 10);
});

test("losing the final reply after DATA is distinguishable from rejection", async t => {
  const server = await smtpServer(t, {dropAfterData: true});
  const result = await sendMail(settings(server.port), mail, {...io, ca: certs.ca});
  assert.deepEqual(result, {delivered: false, code: 0, attempts: 1, unconfirmed: true});
  assert.equal(server.sessions.length, 1);
});

test("a server without STARTTLS is refused before any credential is sent", async t => {
  const server = await smtpServer(t, {starttls: false});
  const result = await sendMail(settings(server.port), mail, {...io, ca: certs.ca});
  assert.equal(result.delivered, false);
  assert.equal(result.attempts, 1);
  assert.equal(server.sessions.some(session => session.auth !== undefined || session.lines.some(line => line.startsWith("MAIL"))), false);
});

test("an untrusted certificate fails closed without sending credentials", async t => {
  for (const [implicit, security] of [[false, "starttls"], [true, "tls"]]) {
    const server = await smtpServer(t, {implicit});
    const result = await sendMail(settings(server.port, security), mail, {...io, ca: certs.otherCA});
    assert.equal(result.delivered, false, security);
    assert.equal(result.attempts, 1, "certificate errors are not retried");
    assert.equal(server.sessions.some(session => session.auth !== undefined), false);
  }
});

test("an authentication failure is permanent", async t => {
  const server = await smtpServer(t, {authReply: "535 5.7.8 bad credentials"});
  assert.deepEqual(await sendMail(settings(server.port), mail, {...io, ca: certs.ca}), {delivered: false, code: 535, attempts: 1});
  assert.equal(server.sessions[0].lines.some(line => line.startsWith("MAIL")), false);
});

test("transient failures before the message is accepted are retried with backoff", async t => {
  const server = await smtpServer(t, {greeting: n => n === 1 ? "421 4.3.2 try later" : undefined});
  const waits = [];
  const result = await sendMail(settings(server.port), mail, {...io, ca: certs.ca, sleep: async ms => {waits.push(ms);}});
  assert.deepEqual(result, {delivered: true, code: 250, attempts: 2});
  assert.deepEqual(waits, [500]);
});

test("a server that never answers times out and is retried a bounded number of times", async t => {
  const server = await smtpServer(t, {greeting: null});
  const waits = [];
  const started = Date.now();
  const result = await sendMail(settings(server.port), mail, {...io, ca: certs.ca, timeoutMs: 300, sleep: async ms => {waits.push(ms);}});
  assert.deepEqual(result, {delivered: false, code: 0, attempts: 3});
  assert.deepEqual(waits, [500, 1000]);
  assert.ok(Date.now() - started < 5_000);
});

test("a rejected message is not resent", async t => {
  const server = await smtpServer(t, {dataReply: "554 5.6.0 rejected"});
  assert.deepEqual(await sendMail(settings(server.port), mail, {...io, ca: certs.ca}), {delivered: false, code: 554, attempts: 1});
  assert.equal(server.sessions.length, 1);
});

test("alert email text is plain, redacted and cannot inject headers", () => {
  const content = emailContent({name: "Orders\r\nBcc: attacker@evil.test", id: "managed-1", dashboard: "https://backup.example.test/dashboard",
    event: {kind: "failed", execution: "nightly_01", since: "2026-06-30T02:00:00Z", workerToken: "private worker token"}});
  assert.equal(/[\r\n]/.test(content.subject), false);
  assert.match(content.subject, /^Critical: Backup failed/);
  assert.match(content.text, /nightly_01[\s\S]*https:\/\/backup\.example\.test\/dashboard/);
  assert.equal(content.text.includes("private worker token"), false);
});
