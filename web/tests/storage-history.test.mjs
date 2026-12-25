import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import nodeTest from "node:test";

const skip = process.features.typescript ? false : "this Node build cannot load TypeScript";
const load = () => import("../lib/storage-history.ts");
const test = (name, run) => nodeTest(name, {skip}, run);
const ms = value => Date.parse(value);
const usage = {
  configured: true, destination: "remote:orders", backend: "s3",
  backupBytes: 0, archiveBytes: 0, manifestBytes: 0, objectCount: 0, total: null, used: null, free: null,
};

test("samples each destination once per UTC day and keeps backup and quota sources separate", async () => {
  const {storageHistory} = await load();
  usingDb(db => {
    const history = storageHistory(db);
    const at = ms("2026-12-08T20:00:00Z");
    assert.equal(history.due(at, "bucket-a"), true);
    assert.equal(history.record(at, "bucket-a", usage), true);
    assert.equal(history.due(at + 60_000, "bucket-a"), false);
    assert.equal(history.record(at + 60_000, "bucket-a", {...usage, backupBytes: 100}), false);
    assert.equal(history.record(at + 60_000, "bucket-b", {...usage, used: 500, total: 800, free: 300}), true);
    assert.equal(history.record(at + 60_000, "bucket-c", {...usage, configured: false}), false);
    assert.equal(history.record(at + 60_000, "bucket-c", {...usage, backupBytes: null, archiveBytes: null,
      manifestBytes: null, objectCount: null}), false);
    assert.equal(history.due(at + 60_000, "bucket-c"), true);

    const data = history.read(at + 120_000, "7", "UTC");
    assert.equal(data.backupSource, "estimated");
    assert.equal(data.quotaSource, "provider-reported");
    assert.deepEqual(data.series.map(series => [series.id, series.destination]), [
      ["bucket-a", "remote:orders"], ["bucket-b", "remote:orders"],
    ]);
    assert.deepEqual(data.series[0].samples, [{
      at: "2026-12-08T20:00:00.000Z", backupBytes: 0, archiveBytes: 0, manifestBytes: 0,
      objectCount: 0, total: null, used: null, free: null,
    }]);
    assert.equal(data.series[1].samples[0].used, 500);
  });
});

test("bounds retention and response volume while preserving large safe integer counts", async () => {
  const {storageHistory} = await load();
  usingDb(db => {
    const history = storageHistory(db);
    const at = ms("2026-12-08T20:00:00Z");
    const day = 86_400_000;
    const max = Number.MAX_SAFE_INTEGER;
    history.record(at - 100 * day, "bucket-old", usage);
    for (let i = 0; i < 250; i++) {
      history.record(at, "bucket-" + i, {...usage, archiveBytes: max, backupBytes: max, objectCount: max});
    }
    history.prune(at);
    const data = history.read(at, "90", "UTC");
    assert.ok(data.series.length > 0 && data.series.length <= 180);
    assert.equal(data.series.some(series => series.id === "bucket-old"), false);
    assert.equal(data.series[0].samples[0].backupBytes, max);
    assert.equal(data.series[0].samples[0].objectCount, max);
    history.prune(at + 100 * day);
    assert.equal(db.prepare("SELECT count(*) AS count FROM storage_usage_samples").get().count, 0);
  });
});

test("calendar ranges respect the requested timezone across a DST change", async () => {
  const {storageHistory} = await load();
  usingDb(db => {
    const history = storageHistory(db);
    const now = ms("2026-03-10T23:00:00Z");
    history.record(ms("2026-03-04T07:59:00Z"), "previous-day", usage);
    history.record(ms("2026-03-04T08:00:00Z"), "start-day", usage);
    history.record(ms("2026-03-08T10:00:00Z"), "dst-day", usage);
    const data = history.read(now, "7", "America/Los_Angeles");
    assert.equal(data.fromDate, "2026-03-04");
    assert.equal(data.throughDate, "2026-03-10");
    assert.deepEqual(data.series.map(series => series.id), ["start-day", "dst-day"]);
    assert.equal(history.read(now, "7", "UTC").series.length, 3);
    for (const invalid of [["999", "UTC"], ["7", "Moon/City"], ["7", "+02:00"]]) {
      assert.throws(() => history.read(now, ...invalid), /range|timezone/i);
    }
  });
});

function usingDb(run) {
  const db = new DatabaseSync(":memory:");
  try { run(db); } finally { db.close(); }
}

test("worker usage normalizes unavailable and oversized values without losing zero", async () => {
  const {storageUsage} = await import("../lib/storage-usage.ts");
  const metrics = storageUsage({...usage, backupBytes: Number.MAX_SAFE_INTEGER + 1, archiveBytes: Number.MAX_SAFE_INTEGER,
    manifestBytes: 0, objectCount: 3_000_000, free: -1}, true);
  assert.deepEqual(metrics, {...usage, backupBytes: null, archiveBytes: Number.MAX_SAFE_INTEGER, objectCount: 3_000_000});
});
