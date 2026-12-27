import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {registerHooks, stripTypeScriptTypes} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

const skip = !process.features.typescript && "this Node build cannot load TypeScript";
const hook = !skip && registerHooks({resolve(specifier, context, next) {
  if (context.parentURL?.endsWith(".ts") && /^\.\/[^.]+$/.test(specifier)) return next(specifier + ".ts", context);
  return next(specifier, context);
}, load(url, context, next) {
  if (url.startsWith(new URL("../lib/", import.meta.url).href) && url.endsWith(".ts")) {
    const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {mode: "transform"});
    return {format: "module", source, shortCircuit: true};
  }
  return next(url, context);
}});
const state = skip ? {} : await import("../lib/retention-state.ts");
const workspace = skip ? {} : await import("../lib/workspace-context.ts");
if (hook) hook.deregister();

const gfs = {daily: 0, weekly: 4, monthly: 3, yearly: 0, timezone: "Asia/Jakarta"};
const policyInput = {days: 45, minKeep: 3, gfs};

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "dbraft-retention-"));
  const previous = process.env.DBRAFT_MANAGEMENT_STATE_DIR;
  process.env.DBRAFT_MANAGEMENT_STATE_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.DBRAFT_MANAGEMENT_STATE_DIR;
    else process.env.DBRAFT_MANAGEMENT_STATE_DIR = previous;
    rmSync(root, {recursive: true, force: true});
  });
  return root;
}

test("updates and deletion preserve the applied version until an explicit replacement", {skip}, t => {
  const root = setup(t);
  const orders = {stateDir: join(root, "orders")};
  const billing = {stateDir: join(root, "billing")};
  assert.deepEqual(state.policy(orders), {days: 30, minKeep: 2, configured: false});
  const first = state.createRetentionTemplate({name: "Standard", ...policyInput});
  assert.equal(first.version, 1);
  assert.deepEqual(state.listRetentionTemplates(), [first]);
  const applied = state.applyRetentionTemplate(orders, first.id, 1);
  assert.deepEqual(applied.template, {id: first.id, name: "Standard", version: 1});
  assert.deepEqual(state.policy(billing), {days: 30, minKeep: 2, configured: false});
  assert.equal(state.policyQuery(applied).get("monthly"), "3");

  const second = state.updateRetentionTemplate(first.id, 1, {name: "Standard v2", days: 90, minKeep: 4, gfs: null});
  assert.equal(second.version, 2);
  assert.deepEqual(state.policy(orders), applied);
  assert.throws(() => state.applyRetentionTemplate(billing, first.id, 1), {status: 409});
  assert.throws(() => state.deleteRetentionTemplate(first.id, 1), {status: 409});
  assert.throws(() => state.updateRetentionTemplate(first.id, 1, {name: "Stale edit", ...policyInput}), {status: 409});
  const updated = state.applyRetentionTemplate(orders, first.id, 2, true);
  assert.equal(state.policyQuery(updated).has("monthly"), false);
  state.deleteRetentionTemplate(first.id, 2);
  assert.deepEqual(state.listRetentionTemplates(), []);
  assert.throws(() => state.applyRetentionTemplate(billing, first.id, 2), {status: 404});
  assert.deepEqual(state.policy(orders), updated);
  assert.deepEqual(state.retentionPolicyHistory(orders).map(entry => entry.policy), [updated, applied]);
});

test("conflicting connection overrides require explicit replacement in both directions", {skip}, t => {
  const root = setup(t);
  const orders = {stateDir: join(root, "orders")};
  const manual = state.savePolicy(orders, 7, 5, gfs);
  const template = state.createRetentionTemplate({name: "Quarterly", ...policyInput});
  assert.throws(() => state.applyRetentionTemplate(orders, template.id, 1), {status: 409});
  assert.deepEqual(state.policy(orders), manual);
  const applied = state.applyRetentionTemplate(orders, template.id, 1, true);
  assert.throws(() => state.savePolicy(orders, 14, 5), {status: 409});
  assert.deepEqual(state.policy(orders), applied);
  const override = state.savePolicy(orders, 14, 5, undefined, true);
  assert.equal(override.template, undefined);
  assert.deepEqual(override.gfs, gfs, "omitting tiers preserves them for older clients");
  assert.deepEqual(state.retentionPolicyHistory(orders).map(entry => entry.policy), [override, applied, manual]);
});

test("templates validate the same bounds as policies and are isolated by workspace", {skip}, t => {
  setup(t);
  const previous = process.env.DBRAFT_GOOGLE_WORKSPACES;
  process.env.DBRAFT_GOOGLE_WORKSPACES = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.DBRAFT_GOOGLE_WORKSPACES;
    else process.env.DBRAFT_GOOGLE_WORKSPACES = previous;
  });
  const alice = workspace.provisionWorkspace("retention-alice");
  const bob = workspace.provisionWorkspace("retention-bob");
  const input = {name: "Monthly", ...policyInput};
  let template;
  assert.throws(() => state.listRetentionTemplates(), {status: 503});
  workspace.withWorkspace(alice, () => {
    for (const invalid of [{name: " "}, {name: "A\nB"}, {days: 0}, {minKeep: 1}, {gfs: {...gfs, timezone: "Mars/Base"}}]) {
      assert.throws(() => state.createRetentionTemplate({...input, ...invalid}), {status: 400});
    }
    template = state.createRetentionTemplate(input);
    assert.throws(() => state.createRetentionTemplate({...input, name: " monthly "}), {status: 409});
  });
  workspace.withWorkspace(bob, () => {
    const ownConnection = {stateDir: join(workspace.workspaceDirectory(bob), "billing")};
    assert.deepEqual(state.listRetentionTemplates(), []);
    assert.throws(() => state.updateRetentionTemplate(template.id, 1, input), {status: 404});
    assert.throws(() => state.deleteRetentionTemplate(template.id, 1), {status: 404});
    assert.throws(() => state.applyRetentionTemplate(ownConnection, template.id, 1, true), {status: 404});
    assert.equal(state.policy(ownConnection).configured, false);
    assert.notEqual(state.createRetentionTemplate(input).id, template.id);
  });
  workspace.withWorkspace(alice, () => assert.deepEqual(state.listRetentionTemplates(), [template]));
});
