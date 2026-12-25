import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {readFile} from "node:fs/promises";
import {createServer} from "node:net";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";

const password = "changelog-test-password-do-not-use-elsewhere";
const changelog = await readFile(new URL("../../CHANGELOG.md", import.meta.url), "utf8");
const versions = [...changelog.matchAll(/^## (v\S+)/gm)].map(match => match[1]);

async function start(t, extraEnv) {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const {port} = listener.address();
  await new Promise(done => listener.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {...process.env, DBRAFT_DASHBOARD_ORIGIN: origin, DBRAFT_DASHBOARD_PASSWORD: password, ...extraEnv},
    stdio: "ignore",
  });
  const stopped = once(next, "exit");
  t.after(async () => {next.kill(); await stopped;});
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await fetch(origin + "/api/health").then(() => true, () => false)) return origin;
    if (next.exitCode !== null) break;
    await delay(150);
  }
  throw Error("Dashboard did not start");
}

for (const [mode, env, landing] of [
  ["self-hosted", {}, false],
  ["public landing", {DBRAFT_PUBLIC_LANDING: "1"}, true],
  ["Google workspaces", {DBRAFT_GOOGLE_WORKSPACES: "1"}, false],
]) {
  test(`changelog is public without exposing the dashboard: ${mode}`, {timeout: 60_000}, async t => {
    const origin = await start(t, env);
    const response = await fetch(origin + "/changelog");
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(versions.length > 0);
    for (const version of versions) assert.ok(html.includes(`id="${version}"`), version);
    assert.ok(html.includes(`Download <!-- -->${versions[0]}`), "the newest version is offered for download");
    for (const logo of ["/brand/dbraft-logo.svg", "/brand/dbraft-logo-dark.svg"]) {
      assert.equal((await fetch(origin + logo)).status, 200, logo);
    }
    assert.equal((await fetch(origin + "/")).status, landing ? 200 : 401);
    for (const path of ["/dashboard", "/api/connections", "/api/manage?view=inventory", "/changelog/private"]) {
      assert.equal((await fetch(origin + path)).status, 401, path);
    }
    assert.equal((await fetch(origin + "/changelog", {method: "POST"})).status, 401);

    if (process.env.DBRAFT_BROWSER_TEST !== "1" || !landing) return;
    const {chromium} = await import("playwright");
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const visitor = await browser.newPage({viewport: {width: 1280, height: 800}, colorScheme: "dark"});
    await visitor.goto(origin);
    // The landing page is always light, so its wordmark must not switch to the dark-theme version.
    const mark = visitor.getByRole("banner").getByRole("link", {name: "DBRaft home"}).locator("img");
    assert.equal(await mark.getAttribute("src"), "/brand/dbraft-logo.svg");
    assert.ok(await mark.evaluate(image => image.complete && image.naturalWidth > 0));
    const colors = await visitor.locator(".dbraft-landing").evaluate(page => {
      const card = page.querySelector(".landing-diagram li:last-child strong");
      return [getComputedStyle(page).backgroundColor, getComputedStyle(card).color];
    });
    assert.deepEqual(colors, ["rgb(255, 255, 255)", "rgb(16, 37, 43)"], "landing stays light for visitors with a dark system theme");
    await visitor.getByRole("navigation", {name: "Main navigation"}).getByRole("link", {name: "Changelog"}).click();
    await visitor.getByRole("heading", {name: "Changelog", level: 1}).waitFor();
    await visitor.locator(".landing-header .brand-dark").waitFor({state: "visible"});
    await visitor.locator(".landing-header .brand-light").waitFor({state: "hidden"});
    for (const width of [320, 360, 390, 768, 1280]) {
      await visitor.setViewportSize({width, height: 800});
      assert.equal(await visitor.evaluate(() => document.documentElement.scrollWidth), width, `changelog at ${width}px`);
    }

    const context = await browser.newContext({viewport: {width: 360, height: 800}, httpCredentials: {username: "admin", password}});
    const page = await context.newPage();
    await page.goto(origin + "/dashboard");
    await page.getByRole("button", {name: "Open menu"}).click();
    const link = page.getByRole("complementary").getByRole("link", {name: "Changelog"});
    assert.ok((await link.boundingBox()).height >= 43.5, "mobile changelog link is a full touch target");
    await link.click();
    await page.getByRole("heading", {name: "Changelog", level: 1}).waitFor();
  });
}
