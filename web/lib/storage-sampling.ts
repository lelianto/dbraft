import {createHash} from "node:crypto";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {databases, type Database} from "./databases";
import {dbraftEnv} from "./env";
import {getManagedConnection, type ManagedStorage} from "./managed-connections";
import {storageEnv} from "./managed-storage";
import {isShuttingDown} from "./managed-worker";
import {workerManagement} from "./management-http";
import {store} from "./store";
import {storageHistory} from "./storage-history";
import {legacyStorageUsage, storageUsage} from "./storage-usage";
import {forEachWorkspace} from "./workspace-context";

const destinationID = (destination: string, settings?: ManagedStorage) => createHash("sha256")
  .update(JSON.stringify([destination, settings?.google?.account, settings?.s3?.endpoint, settings?.s3?.region])).digest("hex");

type Sampler = {timer: NodeJS.Timeout; controller: AbortController; pending?: Promise<void>};
const state = globalThis as typeof globalThis & {dbraftStorageSampler?: Sampler};

async function sample(db: Database, shutdown: AbortSignal) {
  if (!db.stateDir) return;
  const now = Date.now();
  const sqlite = store(db.stateDir);
  try {
    const history = storageHistory(sqlite);
    history.prune(now);
    const settings = db.managed?.storage;
    if (db.managed && !settings) return;
    const configured = settings?.destination ?? (db.legacy && !db.managementToken ? dbraftEnv("REMOTE") : undefined);
    if (!history.due(now, configured ? destinationID(configured, settings) : undefined)) return;

    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(20_000)]);
    let usage;
    if (settings) {
      // Read the storage directly so a periodic sample does not start a backup worker.
      const dir = await mkdtemp(join(tmpdir(), "dbraft-storage-sample-"));
      try {
        const env = await storageEnv(settings, dir);
        usage = storageUsage(await legacyStorageUsage(settings.destination, signal, false, env), true, settings);
      } finally {
        await rm(dir, {recursive: true, force: true});
      }
    } else if (db.legacy && !db.managementToken) {
      usage = await legacyStorageUsage(configured, signal);
    } else {
      const response = await workerManagement(db, "storage", "GET", undefined, signal);
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      usage = storageUsage(await response.json(), true, settings);
    }
    if (!usage.destination || shutdown.aborted || isShuttingDown()) return;
    if (db.managed && db.managed.revision !== getManagedConnection(db.id).revision) return;
    history.record(now, destinationID(usage.destination, settings), usage);
  } finally {
    sqlite.close();
  }
}

export function startStorageSampling() {
  if (state.dbraftStorageSampler || process.env.NEXT_PHASE === "phase-production-build") return;
  const controller = new AbortController();
  async function poll() {
    try {
      await forEachWorkspace(async () => {
        for (const db of databases()) {
          if (controller.signal.aborted || isShuttingDown()) break;
          await sample(db, controller.signal).catch(() => {});
        }
      });
    } catch {
      // A registry or provider outage leaves a gap and the next polling pass can retry.
    }
  }
  function schedule() {
    if (sampler.pending || controller.signal.aborted || isShuttingDown()) return;
    sampler.pending = poll().finally(() => {sampler.pending = undefined;});
  }
  const sampler: Sampler = {timer: setInterval(schedule, 15 * 60_000).unref(), controller};
  state.dbraftStorageSampler = sampler;
  schedule();
}

export async function stopStorageSampling() {
  const sampler = state.dbraftStorageSampler;
  if (!sampler) return;
  clearInterval(sampler.timer);
  sampler.controller.abort();
  await sampler.pending;
}
