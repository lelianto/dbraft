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
  assert.match(html, /href="#local-agents"/);
  assert.match(html, /Keep your context when you switch coding agents/);
  assert.match(html, /href="https:\/\/github.com\/lelianto\/dbraft\/blob\/main\/docs\/context-quickstart\.md"/);
  assert.doesNotMatch(html, /Configure a worker schedule/);
  for (const logo of ["/brand/dbraft-logo.svg", "/brand/dbraft-logo-dark.svg"]) {
    assert.equal((await fetch(origin + logo)).status, 200, logo);
  }
  const discovery = await fetch(origin + "/.well-known/dbraft.json");
  assert.equal(discovery.status, 200);
  const npm = (await discovery.json()).installation.npm;
  assert.equal(npm.status, "prerelease");
  assert.equal(npm.distTag, "next");
  assert.equal(npm.packageName, "@dbraft/cli");
  assert.match(npm.version, /^\d+\.\d+\.\d+-rc\.\d+$/);
  const llms = await fetch(origin + "/.well-known/llms.txt");
  assert.equal(llms.status, 200);
  assert.match(await llms.text(), /^# DBRaft/);
  const security = await fetch(origin + "/.well-known/security.txt");
  assert.equal(security.status, 200);
  assert.match(security.headers.get("content-type"), /^text\/plain/);
  assert.match(await security.text(), /^Contact: https:\/\/github.com\/lelianto\/dbraft\/security\/advisories\/new/m);
  const mcp = await fetch(origin + "/.well-known/mcp.json");
  assert.equal(mcp.status, 200);
  const server = await mcp.json();
  assert.equal(server._meta["io.modelcontextprotocol.registry/publisher-provided"].transport, "stdio");
  assert.equal(server.version, npm.version);
  assert.ok(server.packages.some(entry => entry.identifier === npm.packageName && entry.version === npm.version));
  const cardResponse = await fetch(origin + "/.well-known/agent-card.json");
  assert.equal(cardResponse.status, 200);
  const card = await cardResponse.json();
  const endpoint = origin + new URL(card.supportedInterfaces[0].url).pathname;
  const headers = { "content-type": "application/json", "a2a-version": "1.0" };
  const request = { jsonrpc: "2.0", id: "fixture", method: "SendMessage", params: { message: {
    messageId: "test", role: "ROLE_USER", parts: [{ text: "MCP handoff canary-not-to-echo" }],
  } } };
  const a2a = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(request) });
  assert.equal(a2a.status, 200);
  const answer = await a2a.json();
  assert.equal(answer.id, "fixture");
  assert.equal(answer.result.message.role, "ROLE_AGENT");
  assert.match(answer.result.message.contextId, /^[0-9a-f-]{36}$/);
  assert.match(answer.result.message.parts[0].text, /context-quickstart\.md/);
  assert.doesNotMatch(answer.result.message.parts[0].text, /canary-not-to-echo/);
  const versionError = await fetch(endpoint, { method: "POST", headers: { ...headers, "a2a-version": "0.3" }, body: JSON.stringify(request) });
  assert.equal((await versionError.json()).error.code, -32009);
  const large = await fetch(endpoint, { method: "POST", headers, body: "x".repeat(17000) });
  assert.equal(large.status, 413);
  const streaming = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ ...request, method: "SendStreamingMessage" }) });
  assert.equal((await streaming.json()).error.code, -32004);
  assert.equal((await fetch(origin + "/.well-known/private.json")).status, 401);
  const changelog = await (await fetch(origin + "/changelog")).text();
  assert.match(changelog, /Added Context Timeline for local Codex and Claude Code sessions/);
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
  const contextPreview = await fetch(origin + "/brand/context-timeline.webp");
  assert.equal(contextPreview.status, 200);
  assert.match(contextPreview.headers.get("content-type"), /^image\/webp/);
  const logos = [...html.matchAll(/src="(\/brand\/databases\/[^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(logos).size, 7);
  for (const logo of new Set(logos)) {
    const response = await fetch(origin + logo);
    assert.equal(response.status, 200, logo);
    assert.match(response.headers.get("content-type"), /^image\//);
  }
  for (const path of ["/dashboard", "/api/connections", "/api/workflows", "/api/context"]) {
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
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".landing-header")).backgroundColor !== "rgba(0, 0, 0, 0)");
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
    for (const [name, command] of [["Copy install command", "npm install -g @dbraft/cli@next"],
      ["Copy export command", "dbraft postgres -output backups/postgres.dump"]]) {
      await page.getByRole("button", {name}).click();
      await page.getByText("Command copied", {exact: true}).first().waitFor();
      await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, command);
    }
    // Every block plays when it scrolls into view, comes to rest within five seconds, and rewinds once it has left.
    const active = selector => page.locator(selector).evaluate(element => element.getAnimations({subtree: true})
      .filter(animation => animation instanceof CSSAnimation && animation.timeline === document.timeline && animation.playState === "running").length);
    const blocks = [".landing-diagram", ".landing-commands", ".landing-engines ul", ".landing-capabilities article:nth-child(1)",
      ".landing-capabilities article:nth-child(2)", ".landing-capabilities article:nth-child(3)", ".landing-handoff"];
    for (const block of blocks) {
      const target = page.locator(block);
      const state = value => page.waitForFunction(([selector, expected]) => document.querySelector(selector).dataset.motion === expected, [block, value]);
      // Leave the block behind first, toward whichever end of the page is farther away.
      await target.evaluate(element => {
        const middle = element.getBoundingClientRect().top + window.scrollY;
        window.scrollTo({top: middle > document.documentElement.scrollHeight / 2 ? 0 : document.documentElement.scrollHeight, behavior: "instant"});
      });
      await state("ready");
      await target.evaluate(element => element.scrollIntoView({block: "center", behavior: "instant"}));
      await state("play");
    }
    await page.waitForTimeout(4800);
    for (const block of blocks) assert.equal(await active(block), 0, block + " comes to rest");
    await page.locator(".landing-diagram").scrollIntoViewIfNeeded();
    await page.getByRole("button", {name: "Migration", exact: true}).click();
    await page.getByRole("button", {name: "Backup", exact: true}).click();
    assert.ok(await active(".landing-diagram") > 0, "a chosen example plays");
    await page.emulateMedia({reducedMotion: "reduce"});
    await page.getByRole("button", {name: "Recovery", exact: true}).click();
    assert.equal(await active(".landing-diagram"), 0, "reduced motion shows the finished steps at once");
    const overlaps = await page.locator(".landing-step-link").evaluateAll(links => links.filter(link => {
      const line = link.getBoundingClientRect();
      return [...document.querySelectorAll(".landing-diagram li")].some(tile => {
        const box = tile.getBoundingClientRect();
        return Math.min(line.right, box.right) - Math.max(line.left, box.left) > 1 && Math.min(line.bottom, box.bottom) - Math.max(line.top, box.top) > 1;
      });
    }).length);
    assert.equal(overlaps, 0, "connector lines stay between the tiles");
    await page.emulateMedia({reducedMotion: "no-preference"});
    await page.getByRole("link", {name: /Explore Context Timeline/}).click();
    await page.waitForURL("**/#local-agents");
    const section = page.getByRole("region", {name: "Keep your context when you switch coding agents"});
    await section.getByRole("link", {name: "Set up Context Timeline"}).waitFor();
    assert.equal(await section.getByRole("link", {name: "Open full-size Context Timeline preview"}).getAttribute("href"), "/brand/context-timeline.webp");
  }
});
