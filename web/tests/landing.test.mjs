import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createServer} from "node:net";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import test from "node:test";

test("public landing leaves the dashboard and connection data protected", {timeout: 35_000}, async t => {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const {port} = listener.address();
  await new Promise((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));

  const origin = `http://127.0.0.1:${port}`;
  const password = "landing-test-password-do-not-use-elsewhere";
  const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {...process.env, DBRAFT_PUBLIC_LANDING: "1", DBRAFT_GOOGLE_SESSION: "1", DBRAFT_DASHBOARD_ORIGIN: origin, DBRAFT_DASHBOARD_PASSWORD: password},
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  next.stdout.on("data", chunk => {log = (log + chunk).slice(-8000);});
  next.stderr.on("data", chunk => {log = (log + chunk).slice(-8000);});
  const stopped = once(next, "exit");
  t.after(async () => {next.kill(); await stopped;});
  let root;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      root = await fetch(origin + "/");
      break;
    } catch {
      if (next.exitCode !== null) break;
      await delay(150);
    }
  }
  assert.ok(root, log);
  assert.equal(root.status, 200);
  const html = await root.text();
  assert.match(html, /github\.com\/lelianto\/dbraft/);
  assert.match(html, /Sign in with Google/);
  assert.doesNotMatch(html, /Configure a worker schedule/);
  for (const logo of ["/brand/dbraft-logo.svg", "/brand/dbraft-logo-dark.svg"]) {
    assert.equal((await fetch(origin + logo)).status, 200, logo);
  }
  const changelog = await (await fetch(origin + "/changelog")).text();
  for (const page of [html, changelog]) {
    assert.match(page, /<meta property="og:title" content="[^"]+"/);
    assert.match(page, /<meta property="og:description" content="[^"]+"/);
    assert.match(page, /<meta property="og:image" content="https:\/\/dbraft\.com\/brand\/dbraft-preview\.png"/);
    assert.match(page, /<meta name="twitter:card" content="summary_large_image"/);
  }
  const preview = await fetch(origin + "/brand/dbraft-preview.png");
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("content-type"), "image/png");
  const png = Buffer.from(await preview.arrayBuffer());
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  const logos = [...html.matchAll(/src="(\/brand\/databases\/[^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(logos).size, 7);
  for (const logo of new Set(logos)) {
    const response = await fetch(origin + logo);
    assert.equal(response.status, 200, logo);
    assert.match(response.headers.get("content-type"), /^image\//);
  }
  for (const path of ["/dashboard", "/api/connections", "/api/workflows"]) {
    const privatePage = await fetch(origin + path, {headers: {"x-auth-request-email": "fake@example.test"}});
    assert.equal(privatePage.status, 401, path);
  }
  const authorized = {Authorization: "Basic " + Buffer.from("admin:" + password).toString("base64")};
  const dashboard = await fetch(origin + "/dashboard", {headers: authorized});
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /href="\/oauth2\/sign_out\?rd=\/"[^>]+aria-label="Log out"/);

  if (process.env.DBRAFT_BROWSER_TEST === "1") {
    const {chromium} = await import("playwright");
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({viewport: {width: 390, height: 844}, permissions: ["clipboard-read", "clipboard-write"]});
    await page.goto(origin);
    await page.getByRole("heading", {name: "Database backups you can restore."}).waitFor();
    assert.equal(await page.getByRole("link", {name: "Sign in with Google"}).getAttribute("href"), "/dashboard");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    const marks = page.getByRole("region", {name: "Supported databases"});
    assert.equal(await marks.locator("img").count(), 7);
    assert.ok(await marks.locator("img").evaluateAll(images => images.every(image => image.complete && image.naturalWidth > 0)));
    const header = page.locator(".landing-header");
    assert.equal(await header.evaluate(element => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)");
    await page.evaluate(() => window.scrollTo(0, 500));
    await page.waitForFunction(() => window.scrollY >= 400 && document.querySelector(".landing-header").dataset.scrolled === "true");
    assert.notEqual(await header.evaluate(element => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)");
    assert.equal(await page.locator(".landing-header").evaluate(header => header.getBoundingClientRect().top), 0);
    assert.equal(await page.getByRole("heading", {level: 1}).evaluate(heading => getComputedStyle(heading).fontWeight), "500");
    const examples = [
      ["Backup", "Encrypted PostgreSQL backup"],
      ["Recovery", "Restore an encrypted backup"],
      ["Migration", "Rehearse a PostgreSQL cutover"],
    ];
    for (const width of [320, 360, 390, 430, 480, 667, 768]) {
      await page.setViewportSize({width, height: width === 667 ? 375 : 844});
      for (const [mode, heading] of examples) {
        await page.getByRole("button", {name: mode, exact: true}).press("Enter");
        await page.getByRole("heading", {name: heading}).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${mode} at ${width}px`);
      }
    }
    await page.setViewportSize({width: 390, height: 844});
    await page.getByRole("button", {name: "Copy command"}).click();
    await page.getByText("Command copied", {exact: true}).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "dbraft postgres -output backups/postgres.dump");
  }
});
