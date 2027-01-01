import assert from "node:assert/strict";
import {mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {startDashboard, password as dashboardPassword} from "./dashboard-harness.mjs";
import {certificates, openssl, smtpServer} from "./smtp-fixture.mjs";

const smtpPassword = "smtp-e2e-password-" + "q".repeat(16);

test("email alerts use a trusted SMTP server, deliver each incident once, and keep the password private",
  {timeout: 120_000, skip: openssl ? false : "openssl is required"}, async t => {
    const certs = certificates();
    const dir = await mkdtemp(join(tmpdir(), "dbraft-email-e2e-"));
    t.after(() => rm(dir, {recursive: true, force: true}));
    await writeFile(join(dir, "ca.crt"), certs.ca);
    const smtp = await smtpServer(t, certs);
    // The dashboard trusts the test CA the way an operator adds a private CA.
    const dashboard = await startDashboard(t, {DBRAFT_ALERT_HOSTS: "localhost", NODE_EXTRA_CA_CERTS: join(dir, "ca.crt")});
    const {call} = dashboard;
    const source = await dashboard.connect("Orders");
    const url = "/api/connections/notifications?database=" + source.id;
    assert.ok((await call(url, 200)).channels.includes("email"));

    const settings = {action: "save", channel: "email", host: "localhost", port: smtp.port, security: "starttls",
      username: "alerts", password: smtpPassword, from: "DBRaft <dbraft@example.test>", to: "ops@example.test"};
    await call(url, 400, {...settings, host: "smtp.unapproved.test"});
    await call(url, 400, {...settings, security: "none"});
    await call(url, 400, {...settings, to: "ops@example.test\r\nBcc: attacker@evil.test"});
    const saved = await call(url, 200, settings);
    assert.equal(saved.channel, "email");
    assert.equal(saved.host, "localhost");

    assert.deepEqual(await call(url, 200, {action: "test"}), {delivered: true});
    assert.equal(smtp.sessions.length, 1);
    assert.equal(smtp.sessions[0].auth, "\0alerts\0" + smtpPassword);
    assert.match(smtp.sessions[0].data, /^Subject: Info: Test notification \(Orders\)$/m);

    smtp.behavior.authReply = "535 5.7.8 bad credentials";
    const rejected = await call(url, 502, {action: "test"});
    assert.match(rejected.error, /username or password/);
    assert.equal((await call(url, 200)).lastDelivery.status, 535);
    delete smtp.behavior.authReply;

    // A real failed backup is mailed once, even when the monitor runs again.
    await call(`/api/backup?database=${source.id}&id=good-1`, 200, {}, "run");
    const original = await readFile(source.file);
    await rm(source.file);
    await fetch(dashboard.origin + `/api/backup?database=${source.id}&id=nightly_fail`, {method: "POST", headers: {
      Authorization: "Basic " + Buffer.from("admin:" + dashboardPassword).toString("base64"),
      Origin: dashboard.origin, "x-backup-action": "run"}}).then(r => assert.notEqual(r.status, 200));
    await writeFile(source.file, original);
    const before = smtp.sessions.length;
    await call(url, 200, {action: "evaluate"});
    await call(url, 200, {action: "evaluate"});
    const mailed = smtp.sessions.slice(before).filter(session => session.data);
    assert.equal(mailed.length, 1, "one incident is mailed once");
    assert.match(mailed[0].data, /^Subject: Critical: Backup failed \(Orders\)$/m);
    assert.match(mailed[0].data, /nightly_fail[\s\S]*\/dashboard/);

    await rm(source.file);
    await call(`/api/backup?database=${source.id}&id=unconfirmed_fail`, 500, {}, "run");
    await writeFile(source.file, original);
    smtp.behavior.dropAfterData = true;
    await call(url, 200, {action: "evaluate"});
    const unconfirmed = (await call(url, 200)).lastDelivery;
    assert.equal(unconfirmed.delivered, false);
    assert.equal(unconfirmed.unconfirmed, true);
    delete smtp.behavior.dropAfterData;
    await call(url, 200, {action: "evaluate"});
    assert.equal(smtp.sessions.filter(session => session.data.includes("Backup ID: unconfirmed_fail")).length, 1);

    const audit = await call("/api/manage?view=audit&action=notifications", 200);
    const details = audit.items.map(item => `${item.action} ${item.outcome} ${item.detail}`);
    assert.ok(details.some(d => d.startsWith("notifications.save success") && d.includes("channel=email")));
    assert.ok(details.some(d => d.startsWith("notifications.test error")));

    const exposed = [JSON.stringify(audit), JSON.stringify(await call(url, 200)), dashboard.logs()];
    for (const entry of await readdir(dashboard.state, {recursive: true, withFileTypes: true})) {
      if (entry.isFile()) exposed.push((await readFile(join(entry.parentPath, entry.name))).toString("latin1"));
    }
    assert.equal(exposed.some(text => text.includes(smtpPassword)), false, "the SMTP password leaked");
  });
