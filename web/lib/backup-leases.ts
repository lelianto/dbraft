/**
 * In-process leases that stop retention from deleting a backup while this
 * dashboard restores or downloads it, and the reverse. They cover one dashboard
 * process. A worker on another host applies its own lock to scheduled jobs.
 */
export class BackupInUseError extends Error {
  readonly status = 409;
  constructor(message = "A selected backup is being restored or downloaded. Try again when it finishes.") {
    super(message);
  }
}

type Leases = {holders: Map<string, number>, deleting: Set<string>};
const globals = globalThis as typeof globalThis & {dbraftBackupLeases?: Leases};
const leases = globals.dbraftBackupLeases ??= {holders: new Map(), deleting: new Set()};
const key = (connection: string, backup: string) => JSON.stringify([connection, backup]);

function once(action: () => void) {
  let done = false;
  return () => {
    if (!done) {
      done = true;
      action();
    }
  };
}

/** Marks a backup as in use for a restore or download. Call the result when finished. */
export function holdBackup(connection: string, backup: string): () => void {
  const id = key(connection, backup);
  if (leases.deleting.has(id)) throw new BackupInUseError("This backup is being deleted by retention.");
  leases.holders.set(id, (leases.holders.get(id) ?? 0) + 1);
  return once(() => {
    const count = (leases.holders.get(id) ?? 1) - 1;
    if (count > 0) leases.holders.set(id, count);
    else leases.holders.delete(id);
  });
}

/** Reserves every selected backup for deletion, or none of them. Call the result when finished. */
export function claimForDeletion(connection: string, backups: string[]): () => void {
  const ids = [...new Set(backups.map(backup => key(connection, backup)))];
  if (ids.some(id => leases.holders.has(id) || leases.deleting.has(id))) throw new BackupInUseError();
  for (const id of ids) leases.deleting.add(id);
  return once(() => {
    for (const id of ids) leases.deleting.delete(id);
  });
}
