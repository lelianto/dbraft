import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {registerHooks} from "node:module";
import test from "node:test";

const skip = !process.features.typescript && "this Node build cannot load TypeScript";

test("managed sampling skips worker launch and cleans up credentials on shutdown", {skip, timeout: 10_000}, async () => {
  const connection = {id: "managed-test", revision: 3, storage: {destination: "remote:orders"}};
  const database = {id: connection.id, stateDir: "fixture", managed: connection};
  const next = {id: "managed-next", revision: 1, storage: {destination: "remote:next"}};
  const calls = {workers: 0, rclone: [], samples: []};
  let beginSecond;
  const secondStarted = new Promise(resolve => {beginSecond = resolve;});
  let releaseSecond = () => {};
  let endPoll;
  const finished = new Promise(resolve => {endPoll = resolve;});
  const fixture = {
    databases: {databases: () => [database, {id: next.id, stateDir: "next", managed: next}]},
    env: {dbraftEnv: () => undefined},
    "managed-connections": {getManagedConnection: id => id === connection.id ? connection : next},
    "managed-storage": {storageEnv: async (_, dir) => ({RCLONE_CONFIG: dir})},
    "managed-worker": {isShuttingDown: () => false},
    "management-http": {workerManagement: async () => {calls.workers++; return Response.json({backupBytes: 120});}},
    store: {store: () => ({close() {}})},
    "storage-history": {storageHistory: () => ({
      prune() {}, due: () => true, record: (_, id, usage) => calls.samples.push({id, usage}),
    })},
    "storage-usage": {
      storageUsage: (value, configured, settings) => ({...value, configured, destination: settings?.destination}),
      legacyStorageUsage: async (destination, signal, destinationOnly, env) => {
        calls.rclone.push({destination, signal, destinationOnly, env, directoryExisted: existsSync(env.RCLONE_CONFIG)});
        if (destination === next.storage.destination) {
          await new Promise(resolve => {
            releaseSecond = resolve;
            signal.addEventListener("abort", resolve, {once: true});
            beginSecond();
          });
        }
        return {configured: true, destination, backupBytes: 120};
      },
    },
    "workspace-context": {forEachWorkspace: async action => {try {await action();} finally {endPoll();}}},
  };
  globalThis.dbraftTestStorageSampling = fixture;
  const source = new URL("../lib/storage-sampling.ts", import.meta.url);
  const hook = registerHooks({resolve(specifier, context, next) {
    const name = specifier.slice(2);
    if (context.parentURL === source.href && specifier.startsWith("./") && Object.hasOwn(fixture, name)) {
      const setup = Object.keys(fixture[name]).map(key =>
        `export const ${key} = globalThis.dbraftTestStorageSampling[${JSON.stringify(name)}][${JSON.stringify(key)}];`).join("\n");
      return {url: "data:text/javascript," + encodeURIComponent(setup), shortCircuit: true};
    }
    return next(specifier, context);
  }});
  try {
    const {startStorageSampling, stopStorageSampling} = await import(source.href);
    startStorageSampling();
    await Promise.race([finished, secondStarted]);
    assert.equal(calls.workers, 0);
    assert.equal(calls.rclone.length, 2);
    const [read, pending] = calls.rclone;
    assert.equal(read.destination, "remote:orders");
    assert.ok(read.signal instanceof AbortSignal);
    assert.equal(read.directoryExisted, true);
    assert.equal(existsSync(read.env.RCLONE_CONFIG), false);
    assert.equal(calls.samples[0].usage.backupBytes, 120);
    await stopStorageSampling();
    assert.equal(pending.signal.aborted, true);
    assert.equal(existsSync(pending.env.RCLONE_CONFIG), false);
    assert.equal(calls.samples.length, 1);
  } finally {
    releaseSecond();
    await finished;
    hook.deregister();
    clearInterval(globalThis.dbraftStorageSampler?.timer ?? globalThis.dbraftStorageSampler);
    delete globalThis.dbraftStorageSampler;
    delete globalThis.dbraftTestStorageSampling;
  }
});
