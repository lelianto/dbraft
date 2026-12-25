import type {DatabaseSync} from "node:sqlite";
import type {StorageUsage} from "./storage-usage";

const day = 86_400_000;
const retentionDays = 90;
const maxSamples = 180;

type Metrics = Pick<StorageUsage, "backupBytes" | "archiveBytes" | "manifestBytes" | "objectCount" | "total" | "used" | "free">;
type Sample = Metrics & {at: string};
type SampleRow = Metrics & {at: number; id: string; destination: string; backend: string | null};
export type StorageSeries = Pick<SampleRow, "id" | "destination" | "backend"> & {samples: Sample[]};
export type StorageHistory = {
  timezone: string;
  fromDate: string;
  throughDate: string;
  backupSource: "estimated";
  quotaSource: "provider-reported";
  series: StorageSeries[];
};

function range(now: number, days: string, timezone: string) {
  if (!["7", "30", "90"].includes(days)) throw new RangeError("Choose a storage history range of 7, 30, or 90 days.");
  let formatter: Intl.DateTimeFormat;
  try {
    if (!timezone || timezone.length > 100 || /^[+-]/.test(timezone)) throw Error();
    formatter = new Intl.DateTimeFormat("en", {timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit"});
  } catch {
    throw new RangeError("Choose an IANA timezone for storage history.");
  }
  function localDate(at: number) {
    const parts = formatter.formatToParts(at);
    const part = (type: string) => parts.find(item => item.type === type)?.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  }
  const throughDate = localDate(now);
  const from = Date.parse(throughDate) - (Number(days) - 1) * day;
  return {timezone: formatter.resolvedOptions().timeZone, from, throughDate, localDate,
    fromDate: new Date(from).toISOString().slice(0, 10)};
}

export function storageHistory(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS storage_usage_samples (
    day INTEGER NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL,
    destination TEXT NOT NULL, backend TEXT,
    backupBytes INTEGER, archiveBytes INTEGER, manifestBytes INTEGER, objectCount INTEGER,
    total INTEGER, used INTEGER, free INTEGER,
    PRIMARY KEY (day, id)
  );`);
  function prune(at: number) {
    db.prepare("DELETE FROM storage_usage_samples WHERE day < ?").run(Math.floor(at / day) - retentionDays + 1);
    db.prepare(`DELETE FROM storage_usage_samples WHERE rowid IN (
      SELECT rowid FROM storage_usage_samples ORDER BY day DESC, at DESC, id LIMIT -1 OFFSET ?
    )`).run(maxSamples);
  }
  return {
    due(at: number, id?: string) {
      const bucket = Math.floor(at / day);
      return id
        ? !db.prepare("SELECT 1 FROM storage_usage_samples WHERE day=? AND id=?").get(bucket, id)
        : !db.prepare("SELECT 1 FROM storage_usage_samples WHERE day=?").get(bucket);
    },
    prune,
    record(at: number, id: string, usage: StorageUsage) {
      const {configured, destination, backend, backupBytes, archiveBytes, manifestBytes, objectCount, total, used, free} = usage;
      if (!configured || !destination || [backupBytes, archiveBytes, manifestBytes, objectCount, total, used, free].every(value => value === null)) {
        return false;
      }
      const result = db.prepare(`INSERT OR IGNORE INTO storage_usage_samples
        (day, id, at, destination, backend, backupBytes, archiveBytes, manifestBytes, objectCount, total, used, free)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        Math.floor(at / day), id, at, destination, backend, backupBytes, archiveBytes, manifestBytes, objectCount, total, used, free,
      );
      if (result.changes) prune(at);
      return Boolean(result.changes);
    },
    read(now: number, days: string, requestedTimezone: string): StorageHistory {
      const {from, fromDate, throughDate, localDate, timezone} = range(now, days, requestedTimezone);
      const rows = db.prepare(`SELECT id, at, destination, backend, backupBytes, archiveBytes, manifestBytes, objectCount, total, used, free
        FROM storage_usage_samples WHERE day >= ? AND at <= ? ORDER BY at, id LIMIT ?`).all(
        Math.max(Math.floor((from - day) / day), Math.floor(now / day) - retentionDays + 1), now, maxSamples,
      ) as SampleRow[];
      const series = new Map<string, StorageSeries>();
      for (const {id, at, destination, backend, ...metrics} of rows) {
        if (localDate(at) < fromDate) continue;
        let item = series.get(id);
        if (!item) {
          item = {id, destination, backend, samples: []};
          series.set(id, item);
        }
        item.samples.push({at: new Date(at).toISOString(), ...metrics});
      }
      return {timezone, fromDate, throughDate, backupSource: "estimated", quotaSource: "provider-reported", series: [...series.values()]};
    },
  };
}
