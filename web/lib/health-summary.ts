import {listAuditEventsAsync, type AuditEvent} from "./audit";
import {databaseFor, databases, type Database} from "./databases";
import {dbraftEnv} from "./env";
import {workerManagement} from "./management-http";
import {history} from "./management-state";
import {legacyStorageUsage, storageUsage, type StorageUsage} from "./storage-usage";

export type HealthStatus = "healthy" | "degraded" | "failed" | "setup";

export type HealthReason = {
  code: string;
  severity: Exclude<HealthStatus, "healthy">;
  message: string;
  remediationLabel: string;
  remediationHref: string;
};

export type StorageHealthStatus = "ok" | "warning" | "critical" | "unavailable" | "unconfigured";

export type ConnectionHealth = {
  id: string;
  name: string;
  type: string;
  status: HealthStatus;
  workerAvailable: boolean;
  lastSuccessfulBackup: {id: string; timestamp: string; ageSeconds: number} | null;
  lastVerifiedRecovery: {id: string; action: "recovery.verify" | "archive.restore"; timestamp: string} | null;
  storage: {
    configured: boolean;
    status: StorageHealthStatus;
    usedPercent: number | null;
    backupBytes: number | null;
    destination: string | null;
    backend: string | null;
  };
  openAlerts: number;
  reasons: HealthReason[];
};

export type HealthSummaryResponse = {
  overallStatus: HealthStatus;
  checkedAt: string;
  counts: Record<HealthStatus, number>;
  connections: ConnectionHealth[];
  connection?: ConnectionHealth;
};

export type EvaluationInput = {
  id: string;
  name: string;
  type: string;
  nowMs: number;
  storageConfigured: boolean;
  managementReady: boolean;
  workerAvailable: boolean;
  executions: Array<{ID: string; Status: string; Started: string; Finished: string}> | null;
  alerts: Array<{id: string; kind: string; since?: string}> | null;
  storage: StorageUsage | null;
  auditEvents: AuditEvent[];
  maxAgeSeconds?: number;
  quotaWarningPercent?: number;
  quotaCriticalPercent?: number;
};

const defaultFreshnessSeconds = 48 * 3600;
const warningQuotaPercent = 80;
const criticalQuotaPercent = 95;

const statusRank: Record<HealthStatus, number> = {
  healthy: 0,
  setup: 1,
  degraded: 2,
  failed: 3,
};

function parseTimestampMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function extractVerifiedRecovery(id: string, events: AuditEvent[]): ConnectionHealth["lastVerifiedRecovery"] {
  let best: {id: string; action: "recovery.verify" | "archive.restore"; timestamp: string; ms: number} | null = null;
  for (const event of events) {
    if (event.resource !== id) continue;
    if (event.action !== "recovery.verify" && event.action !== "archive.restore") continue;
    const ms = parseTimestampMs(event.timestamp);
    if (ms === null) continue;
    if (!best || ms > best.ms) {
      const match = /\bid=([A-Za-z0-9_-]{1,100})/.exec(event.detail);
      best = {
        id: match?.[1] ?? event.resource,
        action: event.action,
        timestamp: event.timestamp,
        ms,
      };
    }
  }
  return best ? {id: best.id, action: best.action, timestamp: best.timestamp} : null;
}

export function evaluateConnectionHealth(input: EvaluationInput): ConnectionHealth {
  const reasons: HealthReason[] = [];
  const lastVerifiedRecovery = extractVerifiedRecovery(input.id, input.auditEvents);

  const used = input.storage?.used ?? null;
  const total = input.storage?.total ?? null;
  let usedPercent: number | null = null;
  let storageStatus: StorageHealthStatus = "unconfigured";

  if (!input.storageConfigured) {
    storageStatus = "unconfigured";
    reasons.push({
      code: "storage-unconfigured",
      severity: "setup",
      message: "Backup storage destination is not configured yet.",
      remediationLabel: "Set up storage",
      remediationHref: "#connections",
    });
  } else if (used != null && total != null && total > 0) {
    const warnThreshold = input.quotaWarningPercent ?? warningQuotaPercent;
    const critThreshold = input.quotaCriticalPercent ?? criticalQuotaPercent;
    usedPercent = Math.min(100, Math.max(0, Math.round((used / total) * 100)));
    if (usedPercent >= critThreshold) {
      storageStatus = "critical";
      reasons.push({
        code: "storage-critical",
        severity: "failed",
        message: `Storage quota is critically full (${usedPercent}% used, threshold ${critThreshold}%).`,
        remediationLabel: "Review retention",
        remediationHref: "#retention",
      });
    } else if (usedPercent >= warnThreshold) {
      storageStatus = "warning";
      reasons.push({
        code: "storage-high",
        severity: "degraded",
        message: `Storage quota usage is high (${usedPercent}% used, threshold ${warnThreshold}%).`,
        remediationLabel: "Review retention",
        remediationHref: "#retention",
      });
    } else {
      storageStatus = "ok";
    }
  } else if (input.storage && input.storage.configured) {
    storageStatus = "unavailable";
  } else {
    storageStatus = "unavailable";
  }

  let lastSuccessfulBackup: ConnectionHealth["lastSuccessfulBackup"] = null;
  let openAlerts = 0;

  if (!input.managementReady) {
    if (input.storageConfigured) {
      reasons.push({
        code: "worker-unconfigured",
        severity: "setup",
        message: "Backup worker management is not configured yet.",
        remediationLabel: "Open Connections",
        remediationHref: "#connections",
      });
    }
  } else if (!input.workerAvailable) {
    reasons.push({
      code: "worker-unavailable",
      severity: "failed",
      message: "Backup worker is currently unreachable.",
      remediationLabel: "Inspect connections",
      remediationHref: "#connections",
    });
  } else {
    if (input.alerts === null) {
      reasons.push({
        code: "alerts-unavailable",
        severity: "degraded",
        message: "Backup alerts could not be loaded from the worker.",
        remediationLabel: "Inspect activity",
        remediationHref: "#overview",
      });
    }
    const alertList = input.alerts ?? [];
    openAlerts = alertList.length;
    const failedAlerts = alertList.filter(item => item.kind === "failed").length;
    const stalledAlerts = alertList.filter(item => item.kind === "stalled").length;
    const integrityAlerts = alertList.filter(item => item.kind.startsWith("integrity")).length;

    if (failedAlerts > 0) {
      reasons.push({
        code: "alerts-failed",
        severity: "failed",
        message: `${failedAlerts} failed backup alert${failedAlerts === 1 ? "" : "s"} active.`,
        remediationLabel: "Review alerts",
        remediationHref: "#overview",
      });
    }
    if (stalledAlerts > 0) {
      reasons.push({
        code: "alerts-stalled",
        severity: "degraded",
        message: `${stalledAlerts} stalled backup execution${stalledAlerts === 1 ? "" : "s"} detected.`,
        remediationLabel: "Inspect activity",
        remediationHref: "#overview",
      });
    }
    if (integrityAlerts > 0) {
      reasons.push({
        code: "alerts-integrity",
        severity: "failed",
        message: `${integrityAlerts} storage integrity issue${integrityAlerts === 1 ? "" : "s"} detected.`,
        remediationLabel: "Review recovery",
        remediationHref: "#recovery",
      });
    }

    if (input.executions === null) {
      reasons.push({
        code: "history-unavailable",
        severity: "degraded",
        message: "Backup execution history could not be loaded from the worker.",
        remediationLabel: "Inspect connections",
        remediationHref: "#connections",
      });
    } else {
      const executions = input.executions;
      const sorted = [...executions].sort((a, b) => {
        const aMs = parseTimestampMs(a.Started) ?? 0;
        const bMs = parseTimestampMs(b.Started) ?? 0;
        return bMs - aMs;
      });
      const latest = sorted[0];
      if (latest && latest.Status === "failed") {
        reasons.push({
          code: "latest-backup-failed",
          severity: "failed",
          message: "The most recent backup execution failed.",
          remediationLabel: "Run backup",
          remediationHref: "#overview",
        });
      }

      const latestSuccess = sorted.find(item => item.Status === "succeeded");
      if (latestSuccess) {
        const ts = latestSuccess.Finished && parseTimestampMs(latestSuccess.Finished) !== null
          ? latestSuccess.Finished
          : latestSuccess.Started;
        const ms = parseTimestampMs(ts);
        const ageSeconds = ms !== null ? Math.max(0, Math.floor((input.nowMs - ms) / 1000)) : 0;
        lastSuccessfulBackup = {id: latestSuccess.ID, timestamp: ts, ageSeconds};

        const maxAge = input.maxAgeSeconds ?? defaultFreshnessSeconds;
        if (ageSeconds > maxAge) {
          const hours = Math.round(ageSeconds / 3600);
          reasons.push({
            code: "backup-stale",
            severity: "degraded",
            message: `Last successful backup is ${hours}h old, exceeding the freshness threshold.`,
            remediationLabel: "Review schedules",
            remediationHref: "#schedules",
          });
        }

        if (!lastVerifiedRecovery) {
          reasons.push({
            code: "recovery-unverified",
            severity: "degraded",
            message: "No manifest verification or restore drill has been recorded yet.",
            remediationLabel: "Verify in Recovery",
            remediationHref: "#recovery",
          });
        }
      } else if (!latest) {
        reasons.push({
          code: "no-backups-yet",
          severity: "setup",
          message: "No backups have been recorded for this connection yet.",
          remediationLabel: "Run first backup",
          remediationHref: "#overview",
        });
      } else {
        reasons.push({
          code: "no-successful-backup",
          severity: "degraded",
          message: "No successful backup has completed yet.",
          remediationLabel: "Check Overview",
          remediationHref: "#overview",
        });
      }
    }
  }

  let status: HealthStatus = "healthy";
  for (const reason of reasons) {
    if (statusRank[reason.severity] > statusRank[status]) {
      status = reason.severity;
    }
  }

  return {
    id: input.id,
    name: input.name,
    type: input.type,
    status,
    workerAvailable: input.workerAvailable,
    lastSuccessfulBackup,
    lastVerifiedRecovery,
    storage: {
      configured: input.storageConfigured,
      status: storageStatus,
      usedPercent,
      backupBytes: input.storage?.backupBytes ?? null,
      destination: input.storage?.destination ?? null,
      backend: input.storage?.backend ?? null,
    },
    openAlerts,
    reasons,
  };
}

export function summarizeHealth(connections: ConnectionHealth[], checkedAt: string, single?: ConnectionHealth): HealthSummaryResponse {
  const counts: Record<HealthStatus, number> = {healthy: 0, degraded: 0, failed: 0, setup: 0};
  let overallStatus: HealthStatus = connections.length === 0 ? "setup" : "healthy";
  for (const item of connections) {
    counts[item.status]++;
    if (statusRank[item.status] > statusRank[overallStatus]) {
      overallStatus = item.status;
    }
  }
  return {
    overallStatus,
    checkedAt,
    counts,
    connections,
    ...(single ? {connection: single} : {}),
  };
}

async function fetchStorageForHealth(db: Database, signal: AbortSignal): Promise<StorageUsage> {
  if (db.managed && !db.managed.storage) return storageUsage(null, false);
  if (db.legacy && !db.managementToken) return legacyStorageUsage(dbraftEnv("REMOTE"), signal, false);
  try {
    const response = await workerManagement(db, "storage");
    if (response.ok) return storageUsage(await response.json(), true, db.managed?.storage);
  } catch {
    // Gracefully report storage metadata without failing the entire health summary.
  }
  return storageUsage(null, true, db.managed?.storage);
}

async function inspectDatabaseHealth(db: Database, auditEvents: AuditEvent[], signal: AbortSignal, nowMs: number): Promise<ConnectionHealth> {
  const storageConfigured = !db.managed || Boolean(db.managed.storage);
  const managementReady = Boolean((db.managementToken || db.legacy) && storageConfigured);

  if (!managementReady) {
    return evaluateConnectionHealth({
      id: db.id,
      name: db.name,
      type: db.type,
      nowMs,
      storageConfigured,
      managementReady: false,
      workerAvailable: false,
      executions: null,
      alerts: null,
      storage: storageUsage(null, storageConfigured, db.managed?.storage),
      auditEvents,
      maxAgeSeconds: db.managed?.alerts?.maxAgeSeconds,
      quotaWarningPercent: db.managed?.alerts?.quotaWarningPercent,
      quotaCriticalPercent: db.managed?.alerts?.quotaCriticalPercent,
    });
  }

  const [historyResult, alertsResult, storageResult] = await Promise.allSettled([
    history(db, 1),
    workerManagement(db, "alerts").then(async response => {
      if (!response.ok) throw Error("Alerts unavailable");
      const data = await response.json();
      return Array.isArray(data?.items) ? data.items as Array<{id: string; kind: string; since?: string}> : [];
    }),
    fetchStorageForHealth(db, signal),
  ]);

  const historyOk = historyResult.status === "fulfilled";
  const alertsOk = alertsResult.status === "fulfilled";
  const workerAvailable = historyOk || alertsOk;

  return evaluateConnectionHealth({
    id: db.id,
    name: db.name,
    type: db.type,
    nowMs,
    storageConfigured,
    managementReady: true,
    workerAvailable,
    executions: historyOk ? historyResult.value.items : null,
    alerts: alertsOk ? alertsResult.value : null,
    storage: storageResult.status === "fulfilled" ? storageResult.value : storageUsage(null, storageConfigured, db.managed?.storage),
    auditEvents,
    maxAgeSeconds: db.managed?.alerts?.maxAgeSeconds,
    quotaWarningPercent: db.managed?.alerts?.quotaWarningPercent,
    quotaCriticalPercent: db.managed?.alerts?.quotaCriticalPercent,
  });
}

export async function workspaceHealthSummary(databaseId: string | null, signal: AbortSignal): Promise<HealthSummaryResponse> {
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const auditEvents = await listAuditEventsAsync(200).catch(() => [] as AuditEvent[]);

  if (databaseId) {
    const db = databaseFor(databaseId);
    const single = await inspectDatabaseHealth(db, auditEvents, signal, nowMs);
    return summarizeHealth([single], checkedAt, single);
  }

  const all = databases();
  const results = await Promise.all(all.map(db => inspectDatabaseHealth(db, auditEvents, signal, nowMs)));
  return summarizeHealth(results, checkedAt);
}
