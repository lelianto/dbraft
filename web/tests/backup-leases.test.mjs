import assert from "node:assert/strict";
import nodeTest from "node:test";
// RT-05: a backup that is being restored or downloaded must not be deleted by retention.
const skip = process.features.typescript ? false : "this Node build cannot load TypeScript";
const {BackupInUseError, claimForDeletion, holdBackup} = skip ? {} : await import("../lib/backup-leases.ts");
const test = (name, run) => nodeTest(name, {skip}, run);

test("a held backup cannot be claimed for deletion until every holder releases it", () => {
  const releaseFirst = holdBackup("conn-a", "nightly_01");
  const releaseSecond = holdBackup("conn-a", "nightly_01");
  assert.throws(() => claimForDeletion("conn-a", ["old_01", "nightly_01"]), BackupInUseError);
  releaseFirst();
  releaseFirst(); // Releasing twice must not drop the other holder.
  assert.throws(() => claimForDeletion("conn-a", ["nightly_01"]), BackupInUseError);
  releaseSecond();
  const done = claimForDeletion("conn-a", ["nightly_01"]);
  done();
});

test("a failed claim does not leave part of the selection reserved", () => {
  const release = holdBackup("conn-b", "in_use");
  assert.throws(() => claimForDeletion("conn-b", ["free", "in_use"]), BackupInUseError);
  release();
  const releaseFree = holdBackup("conn-b", "free");
  releaseFree();
});

test("a backup being deleted cannot be restored or downloaded", () => {
  const done = claimForDeletion("conn-c", ["expiring"]);
  assert.throws(() => holdBackup("conn-c", "expiring"), BackupInUseError);
  assert.throws(() => claimForDeletion("conn-c", ["expiring"]), BackupInUseError);
  done();
  done();
  holdBackup("conn-c", "expiring")();
});

test("leases are scoped to one connection", () => {
  const release = holdBackup("conn-d", "shared_name");
  claimForDeletion("conn-e", ["shared_name"])();
  release();
});
