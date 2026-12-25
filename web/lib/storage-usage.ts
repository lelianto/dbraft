import {execFile} from "node:child_process";
import {promisify} from "node:util";
import type {ManagedStorage} from "./managed-connections";

export type StorageUsage = {
  configured: boolean;
  destination: string | null;
  backend: string | null;
  backupBytes: number | null;
  archiveBytes: number | null;
  manifestBytes: number | null;
  objectCount: number | null;
  total: number | null;
  used: number | null;
  free: number | null;
};

const destinationPattern = /^[A-Za-z0-9_-]+:[A-Za-z0-9_/-]*$/;
const bytes = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const sum = (first: number | null, second: number | null) => first === null || second === null ? null : bytes(first + second);
const exec = promisify(execFile);

export function storageUsage(value: unknown, configured: boolean, storage?: ManagedStorage): StorageUsage {
  const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    configured,
    destination: storage?.destination ?? (typeof data.destination === "string" && destinationPattern.test(data.destination) ? data.destination : null),
    backend: storage?.google ? "drive" : storage?.s3 ? "s3" :
      typeof data.backend === "string" && /^[a-z0-9_-]{1,40}$/.test(data.backend) ? data.backend : null,
    backupBytes: bytes(data.backupBytes),
    archiveBytes: bytes(data.archiveBytes),
    manifestBytes: bytes(data.manifestBytes),
    objectCount: bytes(data.objectCount),
    total: bytes(data.total),
    used: bytes(data.used),
    free: bytes(data.free),
  };
}

export async function legacyStorageUsage(destination: string | undefined, signal: AbortSignal,
  destinationOnly = false, env?: NodeJS.ProcessEnv): Promise<StorageUsage> {
  if (!destination || !destinationPattern.test(destination)) return storageUsage(null, false);
  const remote = destination;
  const name = destination.split(":", 1)[0].toLowerCase() + ":";
  async function rclone(timeout: number, ...args: string[]) {
    try {
      const {stdout} = await exec("rclone", args, {timeout, signal, env, maxBuffer: 65536});
      return stdout;
    } catch {
      return "";
    }
  }
  function parse(output: string): Record<string, unknown> {
    try { return JSON.parse(output) ?? {}; } catch { return {}; }
  }
  const remotes = await rclone(1000, "listremotes", "--long");
  const backend = remotes.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .find(([remote]) => remote.toLowerCase() === name)?.[1];
  if (destinationOnly) return storageUsage({destination, backend}, true);
  async function size(pattern: string) {
    const data = parse(await rclone(10_000, "size", "--json", "--max-depth", "1", "--include", pattern, "--", remote));
    return {bytes: (data.sizeless ?? 0) === 0 ? bytes(data.bytes) : null, count: bytes(data.count)};
  }
  const [archives, manifests, quota] = await Promise.all([
    size("/*.age"), size("/*.age.json"), rclone(4000, "about", destination, "--json").then(parse),
  ]);
  return storageUsage({...quota, destination, backend, backupBytes: sum(archives.bytes, manifests.bytes),
    archiveBytes: archives.bytes, manifestBytes: manifests.bytes, objectCount: sum(archives.count, manifests.count)}, true);
}
