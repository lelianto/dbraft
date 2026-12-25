import {DatabaseSync} from "node:sqlite";
import {mkdirSync} from "node:fs";
import {join} from "node:path";
import {accountsDatabaseEnabled, getCachedWorkspaceAccount, listRemoteAuditEvents, queueRemoteAuditEvent} from "./account-store";
import {dbraftEnv} from "./env";
import {currentWorkspace, googleWorkspaces} from "./workspace-context";

export type AuditOutcome = "success" | "denied" | "error";

export type AuditEvent = {
  id: number;
  timestamp: string;
  actor: string;
  action: string;
  resource: string;
  outcome: AuditOutcome;
  detail: string;
};

export type AuditQueryFilter = {
  action?: string;
  resource?: string;
  actor?: string;
  outcome?: AuditOutcome;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
};

export type AuditQueryResult = {
  items: AuditEvent[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
};

const sensitivePattern = /(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?):\/\/\S+|AGE-SECRET-KEY-\S+|(?:Bearer|Basic)\s+\S+|(?:password|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)=\S+/gi;

export function sanitize(value: string, maxLength: number) {
  return value.replace(sensitivePattern, "[redacted]").replace(/[\p{Cc}]/gu, " ").trim().slice(0, maxLength);
}

function normalizeOutcome(value: unknown): AuditOutcome {
  if (value === "denied" || value === "error" || value === "success") return value;
  return "success";
}

function auditRetentionDays() {
  const raw = Number(dbraftEnv("AUDIT_RETENTION_DAYS") ?? "90");
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= 3650 ? raw : 90;
}

function openAuditStore() {
  const dir = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!dir) return undefined;
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const db = new DatabaseSync(join(dir, "audit.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        outcome TEXT NOT NULL DEFAULT 'success',
        detail TEXT NOT NULL
      )`);
    const columns = db.prepare("PRAGMA table_info(audit_events)").all() as Array<{name: string}>;
    if (!columns.some(col => col.name === "outcome")) {
      db.exec("ALTER TABLE audit_events ADD COLUMN outcome TEXT NOT NULL DEFAULT 'success'");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function pruneAuditEvents(db: DatabaseSync) {
  const cutoff = new Date(Date.now() - auditRetentionDays() * 86_400_000).toISOString();
  db.prepare("DELETE FROM audit_events WHERE timestamp < ?").run(cutoff);
}

export function recordAudit(action: string, resource: string, detail = "", outcome: AuditOutcome = "success") {
  const workspaceId = currentWorkspace();
  const cachedEmail = workspaceId ? getCachedWorkspaceAccount(workspaceId)?.email : undefined;
  const actor = googleWorkspaces() ? sanitize(cachedEmail || "workspace-user", 120) : "admin";
  const cleanAction = sanitize(action, 80);
  const cleanResource = sanitize(resource, 120);
  const cleanDetail = sanitize(detail, 240);
  const cleanOutcome = normalizeOutcome(outcome);
  try {
    const db = openAuditStore();
    if (db) {
      try {
        pruneAuditEvents(db);
        db.prepare("INSERT INTO audit_events(timestamp,actor,action,resource,outcome,detail) VALUES(?,?,?,?,?,?)")
          .run(new Date().toISOString(), actor, cleanAction, cleanResource, cleanOutcome, cleanDetail);
      } finally {
        db.close();
      }
    }
  } catch {
    // Audit logging must not leak errors or break completed mutations.
  }
  if (workspaceId && accountsDatabaseEnabled()) {
    queueRemoteAuditEvent(workspaceId, {actor, action: cleanAction, resource: cleanResource, detail: cleanDetail});
  }
}

function applyFilters(events: AuditEvent[], filter: AuditQueryFilter): AuditEvent[] {
  const action = filter.action?.trim().toLowerCase();
  const resource = filter.resource?.trim().toLowerCase();
  const actor = filter.actor?.trim().toLowerCase();
  const outcome = filter.outcome;
  const fromMs = filter.from ? Date.parse(filter.from) : NaN;
  const toMs = filter.to ? Date.parse(filter.to) : NaN;

  return events.filter(item => {
    if (action && !item.action.toLowerCase().includes(action)) return false;
    if (resource && !item.resource.toLowerCase().includes(resource)) return false;
    if (actor && !item.actor.toLowerCase().includes(actor)) return false;
    if (outcome && item.outcome !== outcome) return false;
    const ts = Date.parse(item.timestamp);
    if (Number.isFinite(fromMs) && (!Number.isFinite(ts) || ts < fromMs)) return false;
    if (Number.isFinite(toMs) && (!Number.isFinite(ts) || ts > toMs)) return false;
    return true;
  });
}

export function listAuditEvents(limit = 50): AuditEvent[] {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit) || 50));
  const db = openAuditStore();
  if (!db) return [];
  try {
    const rows = db.prepare("SELECT id,timestamp,actor,action,resource,outcome,detail FROM audit_events ORDER BY id DESC LIMIT ?")
      .all(safeLimit) as Array<Omit<AuditEvent, "outcome"> & {outcome?: string}>;
    return rows.map(row => ({...row, outcome: normalizeOutcome(row.outcome)}));
  } finally {
    db.close();
  }
}

export async function listAuditEventsAsync(limit = 50): Promise<AuditEvent[]> {
  const workspaceId = currentWorkspace();
  if (workspaceId && accountsDatabaseEnabled()) {
    const remote = await listRemoteAuditEvents(workspaceId, limit);
    if (remote) return remote.map(item => ({...item, outcome: "success"}));
  }
  return listAuditEvents(limit);
}

export async function queryAuditEventsAsync(filter: AuditQueryFilter = {}): Promise<AuditQueryResult> {
  const pageSize = Math.max(1, Math.min(100, Math.trunc(filter.limit ?? 20) || 20));
  const page = Math.max(1, Math.min(10_000, Math.trunc(filter.page ?? 1) || 1));

  const workspaceId = currentWorkspace();
  let all: AuditEvent[];
  if (workspaceId && accountsDatabaseEnabled()) {
    const remote = await listRemoteAuditEvents(workspaceId, 500);
    all = remote ? remote.map(item => ({...item, outcome: "success"})) : listAuditEvents(500);
  } else {
    const db = openAuditStore();
    if (!db) {
      all = [];
    } else {
      try {
        pruneAuditEvents(db);
        const rows = db.prepare("SELECT id,timestamp,actor,action,resource,outcome,detail FROM audit_events ORDER BY id DESC LIMIT 2000")
          .all() as Array<Omit<AuditEvent, "outcome"> & {outcome?: string}>;
        all = rows.map(row => ({...row, outcome: normalizeOutcome(row.outcome)}));
      } finally {
        db.close();
      }
    }
  }

  const filtered = applyFilters(all, filter);
  const total = filtered.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const clampedPage = Math.min(page, pageCount);
  const start = (clampedPage - 1) * pageSize;
  return {
    items: filtered.slice(start, start + pageSize),
    total,
    page: clampedPage,
    pageSize,
    pageCount,
  };
}

function escapeCSVCell(value: string) {
  // Defuse spreadsheet formula injection (=, +, -, @, tab, CR).
  const safe = /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function exportAuditCSV(events: AuditEvent[]): string {
  const header = ["id", "timestamp", "actor", "action", "resource", "outcome", "detail"].join(",");
  const rows = events.map(item => [
    String(item.id),
    item.timestamp,
    item.actor,
    item.action,
    item.resource,
    item.outcome,
    item.detail,
  ].map(escapeCSVCell).join(","));
  return [header, ...rows].join("\n") + "\n";
}
