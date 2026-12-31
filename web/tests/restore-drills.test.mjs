import assert from "node:assert/strict";
import test from "node:test";

const skip = !process.features.typescript && "this Node build cannot load TypeScript";
const {drillSummary, formatSeconds, drillAlertLabel} = skip ? {} : await import("../lib/restore-drills.ts");

const run = (overrides = {}) => ({
  slot: "2026-01-01T02:00:00Z", finished: "2026-01-01T02:00:03Z", status: "succeeded", backupId: "alpha",
  recoveryPoint: "2026-01-01T01:00:00Z", recoveryPointAgeSeconds: 3600, durationMillis: 3000, ...overrides,
});

test("formats drill durations compactly", {skip}, () => {
  assert.equal(formatSeconds(0), "0s");
  assert.equal(formatSeconds(45.4), "45s");
  assert.equal(formatSeconds(185), "3m 5s");
  assert.equal(formatSeconds(3600), "1h 0m");
  assert.equal(formatSeconds(93600), "1d 2h");
});

test("summarizes the latest restore drill for the overview", {skip}, () => {
  assert.deepEqual(drillSummary(undefined), {state: "unavailable", text: "Restore drill status unavailable"});
  assert.deepEqual(drillSummary({runs: [], lastSuccess: null}), {state: "none", text: "No restore drill recorded"});
  assert.deepEqual(drillSummary({runs: [run()], lastSuccess: run()}),
    {state: "passed", text: "Passed · backup age 1h 0m · duration 3s"});
  const met = run({recoveryPointObjectiveSeconds: 93600, recoveryTimeObjectiveMillis: 900000});
  assert.deepEqual(drillSummary({runs: [met], lastSuccess: met}),
    {state: "passed", text: "Passed · backup age 1h 0m (RPO 1d 2h) · duration 3s (RTO 15m 0s)"});
  const late = run({recoveryPointObjectiveSeconds: 1800, recoveryTimeObjectiveMillis: 1000, exceeded: ["rpo", "rto"]});
  assert.deepEqual(drillSummary({runs: [late], lastSuccess: late}),
    {state: "attention", text: "Passed · backup age 1h 0m exceeds RPO 30m 0s · duration 3s exceeds RTO 1s"});
  const failed = run({status: "failed", reason: "validation-failed"});
  assert.deepEqual(drillSummary({runs: [failed, run()], lastSuccess: run()}), {state: "failed", text: "Failed: validation failed"});
  assert.deepEqual(drillSummary({runs: [run({status: "missed", reason: "worker-busy"})], lastSuccess: null}),
    {state: "failed", text: "Missed: worker busy"});
  assert.deepEqual(drillSummary({runs: [run({status: "running"})], lastSuccess: null}), {state: "none", text: "Restore drill running"});
});

test("labels restore drill alerts", {skip}, () => {
  assert.equal(drillAlertLabel("restore-drill-failed"), "Restore drill failed");
  assert.equal(drillAlertLabel("restore-drill-missed"), "Restore drill missed");
  assert.equal(drillAlertLabel("restore-drill-rpo-exceeded"), "Restore drill exceeded RPO");
  assert.equal(drillAlertLabel("restore-drill-rto-exceeded"), "Restore drill exceeded RTO");
  assert.equal(drillAlertLabel("failed"), undefined);
});
