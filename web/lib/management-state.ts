import {readdir, readFile} from "node:fs/promises";
import {join} from "node:path";
import {Database, RequestError} from "./databases";
import {workerManagement} from "./management-http";
import {store} from "./store";

export type RetentionTiers = {daily: number; weekly: number; monthly: number; yearly: number; timezone: string};
export type Policy = {days: number; minKeep: number; configured: boolean; gfs?: RetentionTiers};
type Execution = {ID: string; Status: string; Started: string; Finished: string};
const historyPageSize = 20;
export const maxHistoryPage = 100_000;

function stateDir(db: Database) {
  if (!db.stateDir) throw new RequestError(503, "State directory not configured");
  return db.stateDir;
}

export function policy(db: Database): Policy {
  const sqlite = store(stateDir(db));
  try {
    const row = sqlite.prepare("SELECT value FROM settings WHERE key='retention'").get();
    return row ? JSON.parse(String(row.value)) : {days: 30, minKeep: 2, configured: false};
  } finally {
    sqlite.close();
  }
}

// The worker enforces the same limits.
const maxTierKeep = {daily: 366, weekly: 260, monthly: 120, yearly: 50};

// The worker loads zones by exact IANA name, while Intl also accepts offsets and other letter cases.
function ianaZone(name: unknown): name is string {
  if (typeof name !== "string") return false;
  if (name === "UTC") return true;
  if (!/^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*){1,2}$/.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en", {timeZone: name});
    return true;
  } catch {
    return false;
  }
}

function parseTiers(input: unknown): RetentionTiers {
  if (!input || typeof input !== "object") throw new RequestError(400, "Invalid retention tiers");
  const {timezone, ...values} = input as Record<string, unknown>;
  const counts = Object.entries(maxTierKeep).map(([name, limit]) => {
    const count = values[name];
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > limit) {
      throw new RequestError(400, `Set ${name} copies between 0 and ${limit}.`);
    }
    return count;
  });
  if (!counts.some(Boolean)) throw new RequestError(400, "Keep at least one daily, weekly, monthly, or yearly copy.");
  if (!ianaZone(timezone)) throw new RequestError(400, "Enter an IANA timezone, such as Asia/Jakarta.");
  const [daily, weekly, monthly, yearly] = counts;
  return {daily, weekly, monthly, yearly, timezone};
}

export function policyQuery({days, minKeep, gfs}: Policy) {
  return new URLSearchParams({days: String(days), minKeep: String(minKeep),
    ...(gfs && {daily: String(gfs.daily), weekly: String(gfs.weekly), monthly: String(gfs.monthly), yearly: String(gfs.yearly), timezone: gfs.timezone})});
}

// Omitting tiers keeps the saved ones, so a client that predates them cannot weaken the policy. Null removes them.
export function savePolicy(db: Database, days: unknown, minKeep: unknown, tiers?: unknown): Policy {
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650 ||
      typeof minKeep !== "number" || !Number.isInteger(minKeep) || minKeep < 2 || minKeep > 1000) {
    throw new RequestError(400, "Invalid policy");
  }
  const gfs = tiers === undefined ? policy(db).gfs : tiers === null ? undefined : parseTiers(tiers);
  const saved = {days, minKeep, configured: true, gfs};
  const sqlite = store(stateDir(db));
  try {
    sqlite.prepare("INSERT INTO settings(key,value) VALUES('retention',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify(saved));
    return saved;
  } finally {
    sqlite.close();
  }
}

async function records(db: Database): Promise<Execution[]> {
  if (!db.legacy || db.managementToken) {
    const response = await workerManagement(db, "history");
    if (!response.ok) throw Error("Worker history unavailable");
    return response.json();
  }

  const dir = stateDir(db);
  const result: Execution[] = [];
  for (const name of await readdir(dir)) {
    if (!/^[A-Za-z0-9_-]{1,100}\.json$/.test(name)) continue;
    try {
      const data = JSON.parse(await readFile(join(dir, name), "utf8"));
      if (data.ID === name.slice(0, -5)) result.push(data);
    } catch {
      // The worker may still be writing its initial record.
    }
  }
  return result;
}

export async function history(db: Database, page: number) {
  const items = await records(db);
  const sqlite = store(stateDir(db));
  try {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const up = sqlite.prepare(`INSERT INTO executions(id,status,started,finished) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,started=excluded.started,finished=excluded.finished
        WHERE executions.status='running'`);
      for (const r of items) {
        if (typeof r.ID === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(r.ID) &&
            ["running", "failed", "succeeded"].includes(r.Status) &&
            typeof r.Started === "string" && typeof r.Finished === "string") up.run(r.ID, r.Status, r.Started, r.Finished);
      }
      const ordered = sqlite.prepare(`SELECT id AS ID,status AS Status,started AS Started,finished AS Finished
        FROM executions ORDER BY julianday(started) DESC,id LIMIT ? OFFSET ?`);
      const itemsPage = ordered.all(historyPageSize, (page - 1) * historyPageSize) as Execution[];
      const count = sqlite.prepare("SELECT count(*) AS total FROM executions").get();
      const total = Number(count?.total);
      const pageCount = Math.max(1, Math.min(maxHistoryPage, Math.ceil(total / historyPageSize)));
      const latest = page === 1 ? itemsPage[0] : ordered.get(1, 0) as Execution | undefined;
      sqlite.exec("COMMIT");
      return {items: itemsPage, total, page, pageSize: historyPageSize, pageCount, latest};
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  } finally {
    sqlite.close();
  }
}
