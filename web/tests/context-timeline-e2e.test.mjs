import assert from "node:assert/strict";
import {execFile as execFileCallback} from "node:child_process";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import test from "node:test";
import {openBrowser, startDashboard} from "./dashboard-harness.mjs";

const execFile = promisify(execFileCallback);

test("dashboard reads real saved context, finds evidence and previews a handoff without a database", {timeout: 120_000}, async t => {
  const fixture = await mkdtemp(join(tmpdir(), "dbraft-context-ui-"));
  t.after(() => rm(fixture, {recursive: true, force: true}));
  const root = join(fixture, "context");
  const repo = join(fixture, "checkout");
  await mkdir(repo);
  const git = args => execFile("git", args, {cwd: repo});
  await git(["init", "-b", "restore/windows-paths"]);
  await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Restore fixture"]);
  const binary = process.env.DBRAFT_LOCAL_BINARY || join(fixture, "dbraft");
  if (!process.env.DBRAFT_LOCAL_BINARY) await execFile("go", ["build", "-o", binary, "./cmd/dbraft"], {cwd: ".."});
  const cli = async (...args) => JSON.parse((await execFile(binary, ["context", ...args], {
    cwd: repo, env: {...process.env, DBRAFT_CONTEXT_DIR: root},
  })).stdout);
  const dashboard = await startDashboard(t, {DBRAFT_LOCAL_BINARY: binary, DBRAFT_CONTEXT_DIR: root, DBRAFT_GOOGLE_WORKSPACES: "0"});
  const endpoint = "/api/context";
  assert.equal((await fetch(dashboard.origin + endpoint)).status, 401);
  assert.deepEqual(await dashboard.call(endpoint, 200), {projects: []});

  const {project_id: project} = await cli("init");
  const claude = join(fixture, "claude.jsonl");
  const codex = join(fixture, "codex.jsonl");
  const record = entry => JSON.stringify(entry) + "\n";
  const common = ["-project", project, "-task", "DBR-42"];
  await writeFile(claude, record({type: "user", sessionId: "fixture-claude", cwd: repo, message: {
    content: "Restore fails when the workspace path contains spaces. Preserve verified SHA-256 checks.",
  }}));
  const start = await cli("checkpoint", ...common, "-source", "claude-code", "-session", claude, "-label", "Investigate restore failure",
    "-goal", "Recover a backup when the Windows workspace path contains spaces.");
  await writeFile(codex, record({type: "session_meta", payload: {id: "fixture-codex", cwd: repo}}) +
    record({type: "response_item", payload: {type: "function_call_output", output: "Restore smoke test passed for a path containing spaces."}}));
  const latest = await cli("checkpoint", ...common, "-source", "codex", "-session", codex, "-parent", start.checkpoint_id,
    "-label", "Confirm restore test", "-next", "Run the same restore drill with a non-ASCII path.");

  assert.deepEqual(await dashboard.call(endpoint, 200), {projects: [project]});
  const context = (view, params = {}) => endpoint + "?" + new URLSearchParams({view, project, ...params});
  const month = latest.captured_at.slice(0, 7);
  const timeline = await dashboard.call(context("timeline"), 200);
  assert.deepEqual(timeline.checkpoints.map(item => item.checkpoint_id), [latest.checkpoint_id, start.checkpoint_id]);
  assert.ok(timeline.months.includes(month));
  const emptyPage = await dashboard.call(context("timeline", {offset: "100", month}), 200);
  assert.deepEqual(emptyPage.checkpoints, []);
  assert.deepEqual(emptyPage.months, timeline.months);
  assert.deepEqual((await dashboard.call(context("timeline", {source: "claude-code"}), 200)).checkpoints.map(item => item.checkpoint_id), [start.checkpoint_id]);
  await dashboard.call(context("timeline", {project: "a".repeat(32)}), 404);
  await dashboard.call(context("evidence", {checkpoint: "../private"}), 400);
  const found = await dashboard.call(endpoint, 200, {project, query: "smoke test"});
  assert.equal(found.hits[0].checkpoint_id, latest.checkpoint_id);
  const evidence = await dashboard.call(context("evidence", {checkpoint: latest.checkpoint_id, event: found.hits[0].event_id}), 200);
  assert.match(evidence.events[0].text, /smoke test passed/);
  const handoff = await dashboard.call(context("handoff", {checkpoint: latest.checkpoint_id, target: "claude-code"}), 200);
  assert.match(handoff.markdown, /non-ASCII path/);
  assert.match(handoff.markdown, /Preserve verified SHA-256 checks/);
  const local = await cli("run", ...common, "--", "git", "diff", "--exit-code");
  const commands = await dashboard.call(context("timeline", {source: "local-run"}), 200);
  assert.deepEqual(commands.checkpoints.map(item => item.checkpoint_id), [local.checkpoint_id]);
  const savedRun = await dashboard.call(context("evidence", {checkpoint: local.checkpoint_id}), 200);
  assert.equal(savedRun.run.exit_code, 0);
  const runPreview = await dashboard.call(context("handoff", {checkpoint: local.checkpoint_id, target: "claude-code"}), 200);
  assert.match(runPreview.markdown, /git diff --exit-code.*exit 0.*current files not checked/);

  if (process.env.DBRAFT_BROWSER_TEST === "1") {
    const page = await openBrowser(t, dashboard.origin, "context");
    await page.setViewportSize({width: 1440, height: 1050});
    await page.getByRole("link", {name: "Context Timeline"}).waitFor();
    await page.getByRole("heading", {name: "Local command", exact: true}).waitFor();
    await page.getByText("Exit code 0", {exact: true}).waitFor();
    await page.getByRole("button", {name: /Confirm restore test/}).click();
    await page.getByRole("heading", {name: "Confirm restore test"}).waitFor();
    assert.equal(await page.getByText("Connect your first database").count(), 0);
    for (const name of ["Context project", "Source", "Month (UTC)", "Target agent", "Mode"]) {
      const picker = page.getByRole("combobox", {name, exact: true});
      assert.equal(await picker.evaluate(element => element.tagName), "BUTTON", name);
      const arrowInset = await picker.evaluate(element => element.getBoundingClientRect().right - element.querySelector("svg").getBoundingClientRect().right);
      assert.ok(arrowInset >= 12, `${name} arrow has a ${arrowInset}px inset`);
    }
    await page.getByRole("button", {name: "Preview handoff"}).click();
    const preview = page.getByLabel("Handoff Markdown");
    await preview.waitFor();
    assert.match(await preview.textContent(), /non-ASCII path/);
    const mode = page.getByRole("combobox", {name: "Mode", exact: true});
    await mode.click();
    await page.getByRole("option", {name: "Review changes"}).waitFor();
    if (process.env.DBRAFT_CONTEXT_SCREENSHOT) await page.screenshot({path: process.env.DBRAFT_CONTEXT_SCREENSHOT});
    await page.keyboard.press("Escape");
    assert.equal(await mode.evaluate(element => element === document.activeElement), true);
    await page.getByRole("textbox", {name: "Search saved evidence"}).fill("smoke test");
    await page.getByRole("button", {name: "Search", exact: true}).click();
    await page.getByRole("heading", {name: "Evidence matches"}).waitFor();
    await page.getByText("Restore smoke test passed for a path containing spaces.", {exact: true}).last().waitFor();
    await page.getByRole("button", {name: "Back to timeline"}).click();
    const agent = page.getByRole("combobox", {name: "Source", exact: true});
    await agent.focus();
    await agent.press("Enter");
    await page.getByRole("option", {name: "Claude Code", exact: true}).click();
    await page.getByRole("heading", {name: "Investigate restore failure"}).waitFor();
    const monthPicker = page.getByRole("combobox", {name: "Month (UTC)"});
    await monthPicker.click();
    const monthText = new Intl.DateTimeFormat("en-US", {month: "short", year: "numeric", timeZone: "UTC"}).format(new Date(month + "-01T00:00:00Z"));
    await page.getByRole("option", {name: monthText, exact: true}).click();
    await page.setViewportSize({width: 390, height: 844});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
});
