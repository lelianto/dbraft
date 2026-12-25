import {randomUUID} from "node:crypto";
import type {DatabaseSync} from "node:sqlite";
import type {Database} from "./databases";
import {dbraftEnv} from "./env";
import {RequestError} from "./request-error";
import {store} from "./store";

export type RetentionTiers = {daily: number; weekly: number; monthly: number; yearly: number; timezone: string};
export type RetentionValues = {days: number; minKeep: number; gfs?: RetentionTiers};
type TemplateVersion = {id: string; name: string; version: number};
export type RetentionTemplate = TemplateVersion & RetentionValues;
export type Policy = RetentionValues & {configured: boolean; template?: TemplateVersion};
export type RetentionPolicyHistory = {at: string; policy: Policy}[];
type Connection = Pick<Database, "stateDir">;

function openPolicyStore(db: Connection) {
  if (!db.stateDir) throw new RequestError(503, "State directory not configured");
  return store(db.stateDir);
}

function readPolicy(sqlite: DatabaseSync): Policy {
  const row = sqlite.prepare("SELECT value FROM settings WHERE key='retention'").get();
  return row ? JSON.parse(String(row.value)) : {days: 30, minKeep: 2, configured: false};
}

export function policy(db: Connection): Policy {
  const sqlite = openPolicyStore(db);
  try {
    return readPolicy(sqlite);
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

function parseValues(days: unknown, minKeep: unknown, tiers: unknown): RetentionValues {
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650 ||
      typeof minKeep !== "number" || !Number.isInteger(minKeep) || minKeep < 2 || minKeep > 1000) {
    throw new RequestError(400, "Set days between 1 and 3650 and minimum verified copies between 2 and 1000.");
  }
  const gfs = tiers == null ? undefined : parseTiers(tiers);
  return {days, minKeep, ...(gfs && {gfs})};
}

export function policyQuery({days, minKeep, gfs}: RetentionValues) {
  return new URLSearchParams({days: String(days), minKeep: String(minKeep),
    ...(gfs && {daily: String(gfs.daily), weekly: String(gfs.weekly), monthly: String(gfs.monthly), yearly: String(gfs.yearly), timezone: gfs.timezone})});
}

function openHistory(sqlite: DatabaseSync) {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS retention_policy_history (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, policy TEXT NOT NULL
  )`);
}

export function retentionPolicyHistory(db: Connection): RetentionPolicyHistory {
  const sqlite = openPolicyStore(db);
  try {
    openHistory(sqlite);
    return sqlite.prepare("SELECT at,policy FROM retention_policy_history ORDER BY id DESC LIMIT 25").all()
      .map(row => ({at: String(row.at), policy: JSON.parse(String(row.policy))}));
  } finally {
    sqlite.close();
  }
}

function writePolicy<T extends Policy>(db: Connection, change: (current: Policy) => T): T {
  const sqlite = openPolicyStore(db);
  try {
    openHistory(sqlite);
    sqlite.exec("BEGIN IMMEDIATE");
    const current = readPolicy(sqlite);
    const next = change(current);
    const encoded = JSON.stringify(next);
    if (encoded !== JSON.stringify(current)) {
      sqlite.prepare("INSERT INTO settings(key,value) VALUES('retention',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(encoded);
      sqlite.prepare("INSERT INTO retention_policy_history(at,policy) VALUES(?,?)").run(new Date().toISOString(), encoded);
    }
    sqlite.exec("COMMIT");
    return next;
  } finally {
    sqlite.close();
  }
}

// Omitting tiers keeps the saved ones, so a client that predates them cannot weaken the policy. Null removes them.
export function savePolicy(db: Connection, days: unknown, minKeep: unknown, tiers?: unknown, replaceTemplate = false): Policy {
  return writePolicy(db, current => {
    if (current.template && !replaceTemplate) throw new RequestError(409, "Confirm replacing the applied template with a manual policy.");
    return {...parseValues(days, minKeep, tiers === undefined ? current.gfs : tiers), configured: true};
  });
}

function openTemplates() {
  const root = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!root) throw new RequestError(503, "Workspace state directory not configured");
  const sqlite = store(root);
  try {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS retention_templates (
      id TEXT PRIMARY KEY, version INTEGER NOT NULL, name_key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, policy TEXT NOT NULL
    )`);
    return sqlite;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

function templateFromRow(row: Record<string, unknown>): RetentionTemplate {
  return {...JSON.parse(String(row.policy)), id: String(row.id), name: String(row.name), version: Number(row.version)};
}

function templateValues(input: Record<string, unknown>) {
  const name = typeof input.name === "string" ? input.name.trim().normalize() : "";
  if (!name || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(String(input.name))) {
    throw new RequestError(400, "Enter a template name between 1 and 80 characters without control characters.");
  }
  return {name, key: name.toLowerCase(), values: parseValues(input.days, input.minKeep, input.gfs)};
}

function templateVersion(id: unknown, version: unknown): asserts id is string {
  if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
      typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new RequestError(400, "Select a valid template and version.");
  }
}

function requireTemplate(sqlite: DatabaseSync, id: string, version: unknown): RetentionTemplate {
  const row = sqlite.prepare("SELECT id,version,name,policy FROM retention_templates WHERE id=?").get(id);
  if (!row) throw new RequestError(404, "Retention template not found.");
  if (row.version !== version) throw new RequestError(409, "The retention template changed. Refresh and select its current version.");
  return templateFromRow(row);
}

export function listRetentionTemplates(): RetentionTemplate[] {
  const sqlite = openTemplates();
  try {
    return sqlite.prepare("SELECT id,version,name,policy FROM retention_templates ORDER BY name_key").all().map(templateFromRow);
  } finally {
    sqlite.close();
  }
}

function writeTemplate(work: (sqlite: DatabaseSync) => RetentionTemplate): RetentionTemplate {
  const sqlite = openTemplates();
  try {
    sqlite.exec("BEGIN IMMEDIATE");
    const template = work(sqlite);
    sqlite.exec("COMMIT");
    return template;
  } finally {
    sqlite.close();
  }
}

function assertUniqueName(sqlite: DatabaseSync, key: string, id: string) {
  if (sqlite.prepare("SELECT 1 FROM retention_templates WHERE name_key=? AND id<>?").get(key, id)) {
    throw new RequestError(409, "A retention template already uses that name.");
  }
}

export function createRetentionTemplate(input: Record<string, unknown>): RetentionTemplate {
  const {name, key, values} = templateValues(input);
  const id = randomUUID();
  return writeTemplate(sqlite => {
    assertUniqueName(sqlite, key, id);
    sqlite.prepare("INSERT INTO retention_templates(id,version,name_key,name,policy) VALUES(?,1,?,?,?)")
      .run(id, key, name, JSON.stringify(values));
    return {...values, id, name, version: 1};
  });
}

export function updateRetentionTemplate(id: unknown, version: unknown, input: Record<string, unknown>): RetentionTemplate {
  templateVersion(id, version);
  const {name, key, values} = templateValues(input);
  return writeTemplate(sqlite => {
    const current = requireTemplate(sqlite, id, version);
    assertUniqueName(sqlite, key, id);
    sqlite.prepare("UPDATE retention_templates SET version=version+1,name_key=?,name=?,policy=? WHERE id=?")
      .run(key, name, JSON.stringify(values), id);
    return {...values, id, name, version: current.version + 1};
  });
}

export function deleteRetentionTemplate(id: unknown, version: unknown): RetentionTemplate {
  templateVersion(id, version);
  return writeTemplate(sqlite => {
    const current = requireTemplate(sqlite, id, version);
    sqlite.prepare("DELETE FROM retention_templates WHERE id=?").run(id);
    return current;
  });
}

export function applyRetentionTemplate(db: Connection, id: unknown, version: unknown, replace = false): Policy & {template: TemplateVersion} {
  templateVersion(id, version);
  const sqlite = openTemplates();
  try {
    const {id: templateId, name, version: currentVersion, ...values} = requireTemplate(sqlite, id, version);
    const template = {id: templateId, name, version: currentVersion};
    return writePolicy(db, current => {
      const alreadyApplied = current.template?.id === templateId && current.template.version === currentVersion;
      if (current.configured && !alreadyApplied && !replace) throw new RequestError(409, "Confirm replacing this connection's existing policy.");
      return {...values, configured: true, template};
    });
  } finally {
    sqlite.close();
  }
}
