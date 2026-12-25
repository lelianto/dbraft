import assert from "node:assert/strict";
import {readdir} from "node:fs/promises";
import test from "node:test";
import {openBrowser, startDashboard} from "./dashboard-harness.mjs";

const gfs = {daily: 0, weekly: 0, monthly: 3, yearly: 0, timezone: "Asia/Jakarta"};
// Every archive is reverified through rclone, which can take a while on small hosts.
const slow = {timeout: 60_000};
const month = (back, day) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, day, 5));
};

test("GFS retention keeps tiered copies of real encrypted backups and deletes only the rest", {timeout: 180_000}, async t => {
  const dashboard = await startDashboard(t);
  const {call} = dashboard;
  const source = await dashboard.connect("Orders");
  const manage = "/api/manage?database=" + source.id;
  await call(`/api/backup?database=${source.id}&id=today`, 200, {}, "run");
  for (const [id, back, day] of [["m2-late", 2, 20], ["m2-early", 2, 10], ["m3-late", 3, 20], ["m4-late", 4, 20]]) {
    await dashboard.backdate(source, "today", id, month(back, day));
  }
  // Two copies meet the floor: today and m2-late. Three monthly slots hold today, m2-late and m3-late.
  const policy = {action: "retention-policy", days: 1, minKeep: 2};
  await call(manage, 200, policy);
  assert.equal((await call(manage + "&view=policy", 200)).gfs, undefined);

  for (const bad of [{...gfs, monthly: 0}, {...gfs, monthly: -1}, {...gfs, monthly: 1.5}, {...gfs, monthly: 121}, {...gfs, daily: "7"},
    {...gfs, timezone: "Mars/Base"}, {...gfs, timezone: ""}, {...gfs, timezone: "+07:00"}, {...gfs, timezone: "asia/jakarta"},
    {monthly: 2, timezone: "UTC"}, "monthly", []]) {
    await call(manage, 400, {...policy, gfs: bad});
  }
  await call(manage, 200, {...policy, gfs});
  assert.deepEqual((await call(manage + "&view=policy", 200)).gfs, gfs);
  // Clients that predate tiers must not remove them by omission.
  await call(manage, 200, policy);
  assert.deepEqual((await call(manage + "&view=policy", 200)).gfs, gfs);

  const preview = await call(manage, 200, {action: "retention-dry-run"});
  assert.deepEqual(preview.candidates, ["m2-early", "m4-late"]);
  assert.deepEqual(preview.kept.map(({id, reasons}) => [id, reasons]), [
    ["today", ["minimum", "recent", "monthly"]], ["m2-late", ["minimum", "monthly"]], ["m3-late", ["monthly"]]]);

  const remove = ids => ({action: "retention-delete", confirm: "DELETE", ids});
  await call(manage, 409, remove(["m4-late", "m3-late"]));
  assert.equal((await readdir(source.archives)).length, 10, "a refused request deletes nothing");

  if (process.env.DBRAFT_BROWSER_TEST === "1") {
    const page = await openBrowser(t, dashboard.origin, "retention");
    const toggle = page.getByLabel("Keep daily, weekly, monthly, and yearly copies");
    await toggle.waitFor();
    await page.waitForFunction(() => document.querySelector("input[name=gfs-monthly]")?.value === "3");
    assert.equal(await page.getByLabel("Tier timezone").inputValue(), "Asia/Jakarta");
    await page.getByLabel("Daily copies").fill("1");
    assert.equal(await page.getByRole("button", {name: "Preview retention"}).isDisabled(), true, "preview uses the saved policy");
    await page.getByRole("button", {name: "Save policy"}).click();
    await page.getByRole("button", {name: "Preview retention"}).click();
    const kept = page.getByRole("list", {name: "Kept backups"});
    await kept.getByText("m3-late").waitFor(slow);
    assert.match(await kept.getByRole("listitem").filter({hasText: "m3-late"}).innerText(), /Monthly/);
    await page.getByRole("checkbox", {name: "m4-late"}).check();
    await page.getByLabel("Type DELETE to confirm permanent removal").fill("DELETE");
    await page.getByRole("button", {name: "Delete selected backups"}).click();
    await page.getByText("Deleted 1 backup.").waitFor(slow);
  } else {
    assert.deepEqual(await call(manage, 200, remove(["m4-late"])), {deleted: ["m4-late"]});
  }
  assert.deepEqual((await readdir(source.archives)).filter(name => name.endsWith(".age")).sort(),
    ["m2-early.age", "m2-late.age", "m3-late.age", "today.age"]);
  await call("/api/recovery?database=" + source.id, 200, {action: "verify", id: "m3-late"});

  await call(manage, 200, {...policy, gfs: null});
  assert.equal((await call(manage + "&view=policy", 200)).gfs, undefined);
  const audit = (await call("/api/manage?view=audit&action=retention", 200)).items.map(item => item.action + " " + item.detail);
  assert.ok(audit.includes("retention.policy days=1 minKeep=2 gfs=0d/0w/3m/0y Asia/Jakarta"), audit.join("\n"));
  assert.ok(audit.includes("retention.policy days=1 minKeep=2 gfs=off"));
  assert.ok(audit.includes("retention.delete count=1"));
});
