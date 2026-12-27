import assert from "node:assert/strict";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";
import {openBrowser, startDashboard} from "./dashboard-harness.mjs";

test("calendar scopes real history and future native schedules and opens verified recovery points", {timeout: 120_000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "dbraft-calendar-test-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const registry = join(dir, "worker-registry.json");
  await writeFile(registry, JSON.stringify([{id: "offline", name: "Offline worker", type: "sqlite",
    workerOrigin: "http://127.0.0.1:1/", workerTokenEnv: "CALENDAR_WORKER_TOKEN", managementTokenEnv: "CALENDAR_MANAGEMENT_TOKEN"}]));
  const dashboard = await startDashboard(t, {DBRAFT_DATABASES_FILE: registry,
    CALENDAR_WORKER_TOKEN: "w".repeat(32), CALENDAR_MANAGEMENT_TOKEN: "m".repeat(32)});
  const {call, origin} = dashboard;
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const calendar = date => "/api/calendar?" + new URLSearchParams({date, view: "day", timezone: "UTC"});
  assert.equal((await fetch(origin + calendar(today))).status, 401);
  assert.deepEqual((await call(calendar(today), 200)).events, []);

  const orders = await dashboard.connect("Orders");
  const billing = await dashboard.connect("Billing");
  const execution = "calendar-backup";
  await call(`/api/backup?database=${orders.id}&id=${execution}`, 200, {}, "run");
  const recorded = {database: orders.id, id: execution, status: "succeeded", recorded: true};
  const entries = await call(calendar(today), 200);
  assert.deepEqual(entries.events.map(({at, ...item}) => item), [recorded]);
  assert.equal(entries.connections.length, 3);
  assert.deepEqual(entries.connections.find(item => item.id === "offline"),
    {id: "offline", name: "Offline worker", more: false, unavailable: true});
  assert.deepEqual((await call(calendar(today) + "&database=" + billing.id, 200)).events, []);
  await call(calendar(today) + "&database=foreign-connection", 404);
  await call(calendar(today) + "&afterId=invalid", 400);

  await call("/api/connections/native-schedule?database=" + billing.id, 200,
    {kind: "cron", expression: "0 8 * * *", timezone: "UTC"});
  let planned = [];
  for (let attempt = 0; planned.length === 0 && attempt < 20; attempt++) {
    planned = (await call(calendar(tomorrow) + "&database=" + billing.id, 200)).events;
    if (!planned.length) await delay(100);
  }
  assert.equal(planned.length, 1);
  assert.equal(planned[0].status, "scheduled");
  assert.equal(planned[0].at, tomorrow + "T08:00:00Z");

  if (process.env.DBRAFT_BROWSER_TEST === "1") {
    const page = await openBrowser(t, origin, "calendar");
    await page.getByRole("heading", {name: "Backup calendar"}).waitFor();
    await page.getByRole("button", {name: "Day", exact: true}).click();
    await page.getByLabel("Timezone").fill("UTC");
    await page.getByRole("button", {name: "Apply timezone"}).click();
    await page.getByLabel("Calendar date").fill(today);
    await page.getByText("Calendar details unavailable for Offline worker.").waitFor();
    const details = page.getByRole("link", {name: "Execution details: " + execution});
    await details.waitFor();
    await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === "/api/calendar" && url.searchParams.get("database") === "offline";
      }),
      page.getByLabel("Connection", {exact: true}).selectOption("offline"),
    ]);
    await details.waitFor({state: "hidden"});
    await page.getByText("Calendar details unavailable for Offline worker.").waitFor();
    assert.equal(await page.getByText("No backup runs in this period.").count(), 0);
    await page.getByLabel("Connection", {exact: true}).selectOption("");
    await details.waitFor();
    await page.getByRole("link", {name: "Recovery and manifest: " + execution}).click();
    await page.getByRole("button", {name: "Verify backup"}).click();
    await page.getByRole("button", {name: "Download manifest"}).waitFor();
  }
});
