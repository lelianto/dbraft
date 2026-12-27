import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import test from "node:test";

const mobileViewports = [
  {name: "iPhone 14 (390x844)", width: 390, height: 844},
  {name: "Small Android (360x800)", width: 360, height: 800},
];

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {server, origin: `http://127.0.0.1:${server.address().port}`};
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

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `${label}: horizontal overflow detected (scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth})`,
  );
}

async function assertMinTouchTarget(locator, label, minSize = 44) {
  const box = await locator.boundingBox();
  assert.ok(box, `${label}: element has no bounding box`);
  assert.ok(
    box.height >= minSize - 0.5,
    `${label}: touch target height ${box.height.toFixed(1)}px is smaller than ${minSize}px`,
  );
}

async function openView(page, name) {
  await page.getByRole("button", {name: "Open menu"}).click();
  await page.getByRole("navigation", {name: "Dashboard"}).getByRole("link", {name, exact: true}).click();
  await page.getByRole("button", {name: "Open menu"}).waitFor();
}

test("mobile viewports support onboarding, connections, backup, recovery, schedules, calendar, retention, and error states without overflow", {timeout: 90_000}, async t => {
  if (process.env.DBRAFT_BROWSER_TEST !== "1") {
    t.skip("Set DBRAFT_BROWSER_TEST=1 to run Playwright mobile viewport tests");
    return;
  }

  const {chromium} = await import("playwright");
  const dir = await mkdtemp(join(tmpdir(), "dbraft-mobile-ux-"));
  t.after(() => rm(dir, {recursive: true, force: true}));

  const password = "mobile-ux-synthetic-password".padEnd(32, "m");
  const workerToken = "mobile-worker-token-".padEnd(36, "w");
  const mgmtToken = "mobile-mgmt-token-".padEnd(36, "m");
  const sendmqKey = "mobile-sendmq-key-".padEnd(32, "s");
  const secretPassword = "SuperSecretMobileDbPassword99!";

  let retentionDeleted = false;
  const recent = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const worker = await listen(async (req, res) => {
    const {pathname, searchParams} = new URL(req.url, "http://127.0.0.1");
    const expected = pathname === "/backup" ? workerToken : mgmtToken;
    if (req.headers.authorization !== `Bearer ${expected}`) return send(res, 401, {});
    switch (pathname) {
      case "/backup":
        return send(res, 200, {ID: req.headers["idempotency-key"], Status: "succeeded"});
      case "/manage/history":
        return send(res, 200, [
          {ID: "mobile-bk-01", Status: "succeeded", Started: recent, Finished: recent},
        ]);
      case "/manage/calendar":
        return send(res, 200, {items: [{ID: "mobile-bk-01", At: recent, Status: "succeeded", Recorded: true}], more: false});
      case "/manage/alerts":
        return send(res, 200, {items: []});
      case "/manage/storage":
        return send(res, 200, {destination: "fixture-drive:backups/alpha", backend: "drive", backupBytes: 12_000_000, total: 100e9, used: 12e9, free: 88e9});
      case "/manage/recovery":
        if (req.method === "GET") return send(res, 200, {items: ["mobile-bk-01"]});
        if (req.method === "POST" && searchParams.get("id") === "mobile-bk-01") {
          return send(res, 200, {verified: true, manifest: {Version: 1, Path: "fixture-drive:backups/alpha/mobile-bk-01.age"}});
        }
        return send(res, 422, {error: "invalid"});
      case "/manage/retention":
        return send(res, 200, {
          dryRun: true,
          verifiedCount: 3,
          candidates: retentionDeleted ? [] : ["mobile-bk-old-01"],
          unverified: [],
        });
      case "/manage/retention/delete": {
        const body = await readJSON(req);
        assert.deepEqual(body, {ids: ["mobile-bk-old-01"], confirm: "DELETE"});
        retentionDeleted = true;
        return send(res, 200, {deleted: ["mobile-bk-old-01"]});
      }
      default:
        return send(res, 404, {});
    }
  });
  t.after(() => worker.server.close());

  const schedules = [{
    id: "sched-mobile-1",
    target_url: "https://alpha.invalid/backup",
    expression: "cron(0 9 * * ? *)",
    timezone: "Asia/Jakarta",
    status: "paused",
    sync_status: "synced",
  }];
  const sendmq = await listen(async (req, res) => {
    const {pathname} = new URL(req.url, "http://127.0.0.1");
    if (req.headers.authorization !== `Bearer ${sendmqKey}`) return send(res, 401, {});
    if (req.method === "GET" && pathname === "/v1/schedules") {
      return send(res, 200, {schedules});
    }
    if (req.method === "PATCH" && pathname === "/v1/schedules/sched-mobile-1") {
      const payload = await readJSON(req);
      if (payload?.expression) schedules[0].expression = payload.expression;
      if (payload?.timezone) schedules[0].timezone = payload.timezone;
      return send(res, 200, {});
    }
    return send(res, 200, {});
  });
  t.after(() => sendmq.server.close());

  const stateDir = join(dir, "state");
  const keyFile = join(dir, "managed.key");
  const registry = join(dir, "databases.json");
  const fixtureBin = join(dir, "bin");
  await mkdir(stateDir, {mode: 0o700});
  await mkdir(fixtureBin, {mode: 0o700});
  await writeFile(keyFile, Buffer.alloc(32, 9), {mode: 0o600});
  await writeFile(registry, JSON.stringify([{
    id: "alpha",
    name: "Alpha Production DB",
    type: "postgres",
    workerOrigin: worker.origin,
    publicTarget: "https://alpha.invalid/backup",
    workerTokenEnv: "MOBILE_WORKER_TOKEN",
    managementTokenEnv: "MOBILE_MGMT_TOKEN",
    sendmqKeyEnv: "MOBILE_SENDMQ_KEY",
  }]));
  await writeFile(join(fixtureBin, "psql"), `#!${process.execPath}
if (process.env.PGHOST === 'unreachable.example.test') process.exit(1);
process.stdout.write('1\\n');
`, {mode: 0o700});
  await writeFile(join(fixtureBin, "rclone"), `#!${process.execPath}
if (process.argv[2] === 'listremotes') process.stdout.write(process.argv.includes('--long') ? 'fixture-drive: drive\\n' : 'fixture-drive:\\n');
`, {mode: 0o700});

  const probe = await listen();
  const port = new URL(probe.origin).port;
  await new Promise(done => probe.server.close(done));
  const origin = probe.origin;

  const preload = pathToFileURL(resolve("tests/mock-sendmq.mjs")).href;
  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + preload].filter(Boolean).join(" "),
      PATH: `${fixtureBin}:${process.env.PATH}`,
      DBRAFT_DASHBOARD_USER: "admin",
      DBRAFT_DASHBOARD_PASSWORD: password,
      DBRAFT_DASHBOARD_ORIGIN: origin,
      DBRAFT_DATABASES_FILE: registry,
      DBRAFT_MANAGEMENT_STATE_DIR: stateDir,
      DBRAFT_MANAGED_KEY_FILE: keyFile,
      TEST_SENDMQ_ORIGIN: sendmq.origin,
      DBRAFT_MANAGED_ORIGIN: "https://delivery.invalid",
      MOBILE_WORKER_TOKEN: workerToken,
      MOBILE_MGMT_TOKEN: mgmtToken,
      MOBILE_SENDMQ_KEY: sendmqKey,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", c => { logs += c.toString(); });
  child.stderr.on("data", c => { logs += c.toString(); });
  t.after(async () => {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(3000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
  });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.status === 200 || res.status === 503) { ready = true; break; }
    } catch {
      // Waiting for startup
    }
    await delay(250);
  }
  assert.ok(ready, `Dashboard failed to start:\n${logs}`);

  const browser = await chromium.launch();
  t.after(() => browser.close());

  for (const vp of mobileViewports) {
    await t.test(`viewport ${vp.name}`, async () => {
      retentionDeleted = false;
      const context = await browser.newContext({
        viewport: {width: vp.width, height: vp.height},
        colorScheme: "light",
        httpCredentials: {username: "admin", password},
      });
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);

      try {
        // 1. Onboarding empty state
        await page.route("**/api/manage?view=inventory", route => route.fulfill({json: {connections: []}}), {times: 1});
        await page.goto(origin);
        await page.getByRole("heading", {name: "Connect your first database"}).waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} onboarding`);
        await assertMinTouchTarget(page.getByRole("link", {name: "Start setup"}), `${vp.name} Start setup CTA`);

        // Keyboard accessibility: Skip to content link receives focus on first Tab
        await page.keyboard.press("Tab");
        const focusedClass = await page.evaluate(() => document.activeElement?.className || "");
        assert.match(focusedClass, /skip-link/, `${vp.name}: Skip link should be first Tab stop`);

        // Navigation stays behind the menu button, with full touch targets once open
        const menuButton = page.getByRole("button", {name: "Open menu"});
        assert.equal(await page.getByRole("navigation", {name: "Dashboard"}).isVisible(), false, `${vp.name}: menu starts closed`);
        await assertMinTouchTarget(menuButton, `${vp.name} menu button`);
        await menuButton.click();
        await assertNoHorizontalOverflow(page, `${vp.name} open menu`);
        await assertMinTouchTarget(page.getByRole("combobox", {name: "Color theme"}), `${vp.name} theme picker`);
        const nav = page.getByRole("navigation", {name: "Dashboard"});
        const navLinks = nav.getByRole("link");
        const viewNames = ["Overview", "Connections", "Backup", "Schedules", "Calendar", "Retention", "Recovery", "Migration", "Context Timeline"];
        assert.equal(await navLinks.count(), viewNames.length, `${vp.name}: every view is in the menu`);
        for (const name of viewNames) {
          await assertMinTouchTarget(nav.getByRole("link", {name, exact: true}), `${vp.name} ${name} nav link`);
        }

        // Escape closes an open theme picker first, then the menu, and returns focus
        await page.getByRole("combobox", {name: "Color theme"}).click();
        await page.getByRole("option", {name: "Dark"}).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("option", {name: "Dark"}).waitFor({state: "hidden"});
        assert.equal(await navLinks.first().isVisible(), true, `${vp.name}: menu survives closing the theme picker`);
        await page.keyboard.press("Escape");
        await navLinks.first().waitFor({state: "hidden"});
        assert.equal(await menuButton.evaluate(button => button === document.activeElement), true, `${vp.name}: focus returns to the menu button`);

        // Tapping outside or growing past the mobile layout also closes it
        await menuButton.click();
        await page.locator(".menu-backdrop").click({position: {x: vp.width / 2, y: vp.height - 10}});
        await navLinks.first().waitFor({state: "hidden"});
        await menuButton.click();
        await page.setViewportSize({width: 1024, height: vp.height});
        await page.locator(".dashboard-shell[data-menu-open=false]").waitFor();
        await page.setViewportSize({width: vp.width, height: vp.height});

        // 2. Connections: onboarding form, error state (without secret leak!), and save
        await page.getByRole("link", {name: "Start setup"}).click();
        await page.getByRole("region", {name: "Supported databases"}).waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} connections list`);

        await page.getByRole("button", {name: "Connect Neon"}).click();
        await page.getByLabel("Connection name").fill(`Mobile Neon ${vp.width}`);
        await page.getByLabel("Database connection URL").fill(`postgresql://user:${secretPassword}@unreachable.example.test/app?sslmode=verify-full`);
        await page.getByRole("button", {name: "Test connection", exact: true}).click();
        const errorNotice = page.locator(".notice-error").first();
        await errorNotice.waitFor();
        const errorText = await errorNotice.innerText();
        assert.equal(errorText.includes(secretPassword), false, `${vp.name}: error state must not leak database password`);
        assert.equal(errorText.includes(workerToken), false, `${vp.name}: error state must not leak worker token`);
        await assertNoHorizontalOverflow(page, `${vp.name} connection error state`);

        // Save valid connection
        await page.getByLabel("Database connection URL").fill(`postgresql://user:${secretPassword}@ep-mobile.us-east-2.aws.neon.tech/neondb?sslmode=verify-full`);
        await page.getByRole("button", {name: "Save connection", exact: true}).click();
        await page.getByText(`Backup storage for Mobile Neon ${vp.width}`).waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} connection saved + storage form`);

        // Switch back to alpha (which has active worker + SendMQ + retention)
        await page.getByRole("combobox", {name: "Database"}).click();
        await page.getByRole("option", {name: /Alpha Production DB/i}).click();

        // 3. Overview + Health Summary + Run backup modal
        await openView(page, "Overview");
        await page.getByRole("region", {name: "Backup health summary"}).waitFor();
        await page.getByRole("heading", {name: "Backup health summary"}).waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} overview + health summary`);

        // The header stays in reach while scrolling, and a chosen view starts at the top
        await page.evaluate(() => window.scrollTo(0, 400));
        await page.waitForFunction(() => window.scrollY > 0);
        assert.equal((await page.getByRole("complementary").boundingBox()).y, 0, `${vp.name}: header is sticky`);
        await openView(page, "Overview");
        assert.equal(await page.evaluate(() => window.scrollY), 0, `${vp.name}: view opens at the top`);

        const runBtn = page.getByRole("button", {name: "Run backup", exact: true});
        await assertMinTouchTarget(runBtn, `${vp.name} Run backup button`);
        await runBtn.click();
        const dialog = page.getByRole("dialog");
        await dialog.waitFor();
        const dialogBox = await dialog.boundingBox();
        assert.ok(dialogBox && dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= vp.width + 1, `${vp.name}: modal overflows horizontally`);
        assert.ok(dialogBox && dialogBox.y >= 0 && dialogBox.y + dialogBox.height <= vp.height + 1, `${vp.name}: modal overflows vertically`);
        await assertMinTouchTarget(dialog.getByRole("button", {name: "Close dialog"}), `${vp.name} modal close button`);
        await dialog.getByRole("button", {name: "Run backup", exact: true}).click();
        await dialog.getByText("Status: succeeded", {exact: true}).waitFor();
        await page.keyboard.press("Escape");
        await dialog.waitFor({state: "hidden"});

        // 4. Recovery verification + Download Recovery Kit
        await openView(page, "Recovery");
        await page.locator("#recovery-backup").waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} recovery initial`);
        await page.locator("#recovery-backup").click();
        await page.getByRole("option", {name: "mobile-bk-01"}).click();
        await page.getByRole("button", {name: "Verify backup"}).click();
        await page.getByText("Signed manifest ready", {exact: false}).waitFor();
        await page.getByRole("button", {name: "Download Recovery Kit"}).waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} recovery verified`);

        // 5. Schedules edit
        await openView(page, "Schedules");
        await page.locator("#schedule-choice").waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} schedules list`);
        await page.locator("#schedule-choice").click();
        await page.getByRole("option", {name: /sched-mobile-1/}).click();
        const saveScheduleBtn = page.getByRole("button", {name: "Save changes"});
        await saveScheduleBtn.waitFor();
        await assertMinTouchTarget(saveScheduleBtn, `${vp.name} Save schedule button`);
        await assertNoHorizontalOverflow(page, `${vp.name} schedule edit`);
        await saveScheduleBtn.click();
        await page.getByText("Schedule updated").first().waitFor();

        await openView(page, "Calendar");
        await page.getByLabel("Timezone", {exact: true}).fill("UTC");
        await page.getByRole("button", {name: "Apply timezone"}).click();
        await page.getByLabel("Calendar date").fill(recent.slice(0, 10));
        await page.getByRole("link", {name: "Recovery and manifest: mobile-bk-01"}).waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} calendar month`);
        await page.getByRole("button", {name: "Day", exact: true}).click();
        await page.getByRole("link", {name: "Recovery and manifest: mobile-bk-01"}).waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} calendar day`);

        // 6. Retention policy + preview + DELETE confirmation
        await openView(page, "Retention");
        await page.getByRole("heading", {name: "Backup policy"}).waitFor();
        await assertNoHorizontalOverflow(page, `${vp.name} retention initial`);
        await page.getByLabel("Days to keep").fill(vp.width === 390 ? "14" : "21");
        await page.getByRole("button", {name: "Save policy"}).click();
        await page.getByRole("button", {name: "Preview retention"}).click();
        await page.getByText("3 verified", {exact: false}).waitFor();
        await page.getByLabel("mobile-bk-old-01").check();
        await page.getByLabel("Type DELETE to confirm permanent removal").fill("DELETE");
        await assertNoHorizontalOverflow(page, `${vp.name} retention delete confirmation`);
        await page.getByRole("button", {name: "Delete selected backups"}).click();
        await page.getByText("Deleted 1 backup.", {exact: true}).waitFor();
      } finally {
        await context.close();
      }
    });
  }
});
