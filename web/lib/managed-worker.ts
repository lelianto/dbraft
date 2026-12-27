import {spawn, type ChildProcessWithoutNullStreams} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {dbraftEnv} from "./env";
import {getManagedConnection, managedConnections, managedEnabled, type ManagedConnection} from "./managed-connections";
import {connectionEnv} from "./managed-tools";
import {storageEnv} from "./managed-storage";
import {RequestError} from "./request-error";
import {forEachWorkspace} from "./workspace-context";

type Running = {origin: string; stop: () => Promise<void>};
type Slot = {revision: number; fingerprint: string; running: Promise<Running>};
const processState = globalThis as typeof globalThis & {
  dbraftManagedWorkers?: Map<string, Slot>;
  dbraftChangingWorkers?: Set<string>;
  dbraftScheduleMonitor?: NodeJS.Timeout;
  dbraftShuttingDown?: boolean;
  dbraftShutdownRegistered?: boolean;
};
const workers = processState.dbraftManagedWorkers ??= new Map<string, Slot>();
const changing = processState.dbraftChangingWorkers ??= new Set<string>();

export const dbraftBinary = () => dbraftEnv("LOCAL_BINARY") || "dbraft";

function workerAddress(child: ChildProcessWithoutNullStreams) {
  return new Promise<string>((resolve, reject) => {
    let line = "";
    const fail = () => reject(Error("Worker failed to start"));
    const timeout = setTimeout(fail, 8_000);
    const cleanup = () => {clearTimeout(timeout); child.stdout.off("data", data); child.off("exit", fail); child.off("error", fail);};
    const data = (chunk: Buffer) => {
      line += chunk.toString();
      if (!line.includes("\n") && line.length < 128) return;
      const match = /^127\.0\.0\.1:([1-9][0-9]{0,4})\r?\n/.exec(line);
      cleanup();
      if (!match || Number(match[1]) > 65535) fail();
      else resolve("http://" + match[0].trim());
    };
    child.stdout.on("data", data);
    child.once("exit", fail);
    child.once("error", fail);
    child.once("close", cleanup);
  });
}

export async function backupEnv(connection: ManagedConnection, dir: string) {
  const storage = connection.storage;
  if (!storage) throw new RequestError(409, "Set up a backup destination for this connection first.");
  const env = {...await storageEnv(storage, dir), ...await connectionEnv(connection, dir)};
  const sourceName = connection.provider === "neon" ? "postgres" : connection.provider;
  if (connection.manifestKeyring) {
    const keyFiles: Record<string, string> = {};
    for (const [keyID, keyB64] of Object.entries(connection.manifestKeyring.keys)) {
      const fileName = `manifest-${keyID}.key`;
      await writeFile(join(dir, fileName), Buffer.from(keyB64, "base64"), {mode: 0o600, flag: "wx"});
      keyFiles[keyID] = fileName;
    }
    const keyringPath = join(dir, "manifest-keyring.json");
    await writeFile(keyringPath, JSON.stringify({active: connection.manifestKeyring.active, keys: keyFiles}), {mode: 0o600, flag: "wx"});
    return {...env, DBRAFT_SOURCE: sourceName, DBRAFT_REMOTE: storage.destination, DBRAFT_AGE_RECIPIENT: storage.recipient,
      DBRAFT_MANIFEST_KEYRING_FILE: keyringPath};
  }
  const manifest = join(dir, "manifest.key");
  await writeFile(manifest, Buffer.from(connection.manifestKey, "base64"), {mode: 0o600, flag: "wx"});
  return {...env, DBRAFT_SOURCE: sourceName, DBRAFT_REMOTE: storage.destination, DBRAFT_AGE_RECIPIENT: storage.recipient,
    DBRAFT_MANIFEST_KEY_FILE: manifest};
}

async function launch(connection: ManagedConnection, slot: Slot): Promise<Running> {
  const state = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!state || !connection.storage) throw new RequestError(409, "Set up a backup destination for this connection first.");
  const stateDir = join(state, connection.id, "worker");
  await mkdir(stateDir, {recursive: true, mode: 0o700});
  const dir = await mkdtemp(join(tmpdir(), "dbraft-worker-"));
  try {
    const env = await backupEnv(connection, dir);
    const schedule = connection.nativeSchedule;
    const child = spawn(dbraftBinary(), ["serve"], {env: {...env, DBRAFT_STATE_DIR: stateDir, DBRAFT_LISTEN_ADDR: "127.0.0.1:0",
      DBRAFT_WORKER_TOKEN: connection.workerToken, DBRAFT_MANAGEMENT_TOKEN: connection.managementToken, DBRAFT_SUPERVISED: "1",
      DBRAFT_SCHEDULE_CRON: schedule?.kind === "cron" ? schedule.expression : undefined,
      DBRAFT_SCHEDULE_TIMEZONE: schedule?.kind === "cron" ? schedule.timezone : undefined,
      DBRAFT_SCHEDULE_INTERVAL: schedule?.kind === "interval" ? schedule.expression : undefined,
      DBRAFT_EPHEMERAL_DIR: dir}});
    child.stdin.on("error", () => {});
    child.stderr.resume();
    child.on("error", () => {});
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    void closed.then(async () => {
      if (workers.get(connection.id) === slot) workers.delete(connection.id);
      await rm(dir, {recursive: true, force: true});
    }).catch(() => {});
    const stop = async () => {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {await closed;} finally {clearTimeout(timer);}
    };
    try {
      return {origin: await workerAddress(child), stop};
    } catch {
      await stop();
      throw new RequestError(503, "The local backup worker could not start.");
    }
  } catch (error) {
    await rm(dir, {recursive: true, force: true});
    throw error;
  }
}

export async function managedWorkerOrigin(connection: ManagedConnection) {
  if (changing.has(connection.id)) throw new RequestError(409, "The worker configuration is being updated.");
  connection = getManagedConnection(connection.id);
  const current = workers.get(connection.id);
  const fingerprint = createHash("sha256").update(JSON.stringify([connection.url, connection.ca, connection.storage, connection.nativeSchedule, connection.manifestKeyring])).digest("hex");
  if (current && current.fingerprint === fingerprint) {
    current.revision = Math.max(current.revision, connection.revision);
    return (await current.running).origin;
  }
  if (current) throw new RequestError(409, "Refresh after the worker configuration update.");
  const slot = {revision: connection.revision, fingerprint} as Slot;
  slot.running = (async () => {
    return launch(connection, slot);
  })();
  workers.set(connection.id, slot);
  try {
    return (await slot.running).origin;
  } catch (error) {
    if (workers.get(connection.id) === slot) workers.delete(connection.id);
    throw error;
  }
}

export function startManagedSchedules() {
  if (!managedEnabled() || processState.dbraftScheduleMonitor || process.env.NEXT_PHASE === "phase-production-build") return;
  let busy = false;
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      await forEachWorkspace(async () => {
        await Promise.allSettled(managedConnections().filter(connection => connection.nativeSchedule && connection.storage)
          .map(connection => managedWorkerOrigin(connection)));
      });
    } catch {
      // Retry registry and worker startup failures on the next poll.
    } finally {
      busy = false;
    }
  }
  processState.dbraftScheduleMonitor = setInterval(poll, 10_000).unref();
  void poll();
}

export async function changeManagedWorker<T>(connection: ManagedConnection, update: () => T) {
  if (changing.has(connection.id)) throw new RequestError(409, "The worker configuration is being updated.");
  changing.add(connection.id);
  try {
    const slot = workers.get(connection.id);
    if (slot) {
      const running = await slot.running;
      const response = await fetch(running.origin + "/manage/drain", {method: "POST",
        headers: {Authorization: "Bearer " + connection.managementToken}, redirect: "error", signal: AbortSignal.timeout(5_000)});
      await response.body?.cancel();
      if (!response.ok) throw new RequestError(409, "The worker is busy. Retry after the backup completes.");
      await running.stop();
    }
    return update();
  } finally {
    changing.delete(connection.id);
  }
}

export function isShuttingDown() {
  return processState.dbraftShuttingDown === true;
}

export async function stopAllManagedWorkers() {
  processState.dbraftShuttingDown = true;
  if (processState.dbraftScheduleMonitor) {
    clearInterval(processState.dbraftScheduleMonitor);
    processState.dbraftScheduleMonitor = undefined;
  }
  const active = [...workers.values()];
  workers.clear();
  await Promise.allSettled(active.map(async slot => {
    const running = await slot.running;
    await running.stop();
  }));
}

export function registerGracefulShutdown(stopSampling: () => Promise<void>) {
  if (processState.dbraftShutdownRegistered || process.env.NEXT_PHASE === "phase-production-build") return;
  processState.dbraftShutdownRegistered = true;
  const shutdown = (signal: NodeJS.Signals) => {
    if (processState.dbraftShuttingDown) return;
    void Promise.allSettled([stopAllManagedWorkers(), stopSampling()]).finally(() => {
      process.exit(signal === "SIGTERM" || signal === "SIGINT" ? 0 : 1);
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
