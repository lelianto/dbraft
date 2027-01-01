import assert from "node:assert/strict";
import {execFile as execFileCb} from "node:child_process";
import {access, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, delimiter, join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {promisify} from "node:util";
import test from "node:test";
import {password, startDashboard} from "./dashboard-harness.mjs";

const exec = promisify(execFileCb);

test("retention refuses a streaming recovery link and a restore with a lowercase manifest path", {timeout: 180_000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "dbraft-held-archive-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const {stdout} = await exec("sh", ["-c", "command -v rclone"]);
  // Pause only the first read of the armed archive so the competing retention
  // request can still read the catalog on builds that lack the dashboard lease.
  await writeFile(join(dir, "rclone"), `#!/bin/sh
cd '${dir}' || exit 1
if [ "$1" = cat ]; then
  parent=$(cat "/proc/$PPID/comm")
  case "$3:$parent" in
    *old-link.age:next-server*|*old-link.age:node|*old-manifest.age:*)
      if [ -f armed ] && mkdir started 2>/dev/null; then
        while [ ! -f released ]; do sleep 0.05; done
      fi ;;
  esac
fi
exec '${stdout.trim()}' "$@"
`, {mode: 0o700});
  const dashboard = await startDashboard(t, {PATH: dir + delimiter + process.env.PATH});
  const {call} = dashboard;
  const source = await dashboard.connect("Source");
  const target = await dashboard.connect("Target");
  await exec("sqlite3", [target.file, "DROP TABLE t"]);
  const manage = "/api/manage?database=" + source.id;
  await call(`/api/backup?database=${source.id}&id=latest`, 200, {}, "run");
  for (const [id, hours] of [["recent", 2], ["old-link", 72], ["old-manifest", 96]]) {
    await dashboard.backdate(source, "latest", id, new Date(Math.floor(Date.now() / 1000) * 1000 - hours * 3_600_000));
  }
  await call(manage, 200, {action: "retention-policy", days: 1, minKeep: 2});
  assert.deepEqual((await call(manage, 200, {action: "retention-dry-run"})).candidates.sort(), ["old-link", "old-manifest"]);

  const link = await call(`/api/recovery/links?database=${source.id}`, 200, {id: "old-link", artifact: "encrypted-archive"});
  const auth = "Basic " + Buffer.from(`admin:${password}`).toString("base64");
  const {Path, ...manifest} = JSON.parse(await readFile(join(source.archives, "old-manifest.age.json"), "utf8"));
  const scenarios = [
    ["old-link", async () => {
      const response = await fetch(dashboard.origin + link.url, {headers: {Authorization: auth}});
      assert.equal(response.status, 200);
      assert.ok(Buffer.from(await response.arrayBuffer()).toString().startsWith("age-encryption.org/v1"));
    }],
    ["old-manifest", () => call(`/api/connections/operations?database=${source.id}`, 200, {
      action: "restore", target: target.id, confirmation: basename(target.file), identity: source.identity, manifest: {...manifest, path: Path},
    })],
  ];
  const results = [];
  for (const [id, start] of scenarios) {
    await writeFile(join(dir, "armed"), "");
    const operation = start().then(() => null, error => error);
    try {
      for (let attempt = 0; ; attempt++) {
        if (await access(join(dir, "started")).then(() => true, () => false)) break;
        assert.ok(attempt < 400, `Archive read did not start for ${id}`);
        await delay(50);
      }
      results.push(await fetch(dashboard.origin + manage, {
        method: "POST", headers: {Authorization: auth, Origin: dashboard.origin, "x-backup-action": "manage", "Content-Type": "application/json"},
        body: JSON.stringify({action: "retention-delete", confirm: "DELETE", ids: [id]}),
      }).then(async response => ({id, status: response.status, result: await response.json()})));
    } finally {
      await writeFile(join(dir, "released"), "");
      const error = await operation;
      if (results.at(-1)?.status === 409 && error) throw error;
      await Promise.all([rm(join(dir, "started"), {recursive: true, force: true}), rm(join(dir, "released")), rm(join(dir, "armed"))]);
    }
  }
  assert.deepEqual(results.map(({id, status}) => [id, status]), [["old-link", 409], ["old-manifest", 409]], JSON.stringify(results));
  assert.equal((await exec("sqlite3", [target.file, "SELECT id FROM t"])).stdout.trim(), "1");
  await call(manage, 200, {action: "retention-delete", confirm: "DELETE", ids: ["old-link", "old-manifest"]});
});
