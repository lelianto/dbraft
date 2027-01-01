"use client";

import {FormEvent, useEffect, useState} from "react";
import {Activity, AlertTriangle, Bell, CheckCircle2, FlaskConical, HardDrive, History as HistoryIcon, RefreshCw, ShieldAlert, ShieldCheck, Wrench} from "lucide-react";
import {toast} from "sonner";
import {Card} from "./ui/card";
import {Pagination} from "./ui/pagination";
import {dangerButton, dashboardRequest, databaseURL, field, primaryButton, secondaryButton} from "../lib/dashboard-client";
import type {ConnectionHealth, HealthStatus, HealthSummaryResponse} from "../lib/health-summary";
import type {Policy, RetentionPolicyHistory, RetentionTiers} from "../lib/retention-state";
import type {StorageUsage} from "../lib/storage-usage";
import {storageProviderName} from "../lib/storage-label";
import {drillAlertLabel, drillSummary, type DrillHistory} from "../lib/restore-drills";
import {StorageHistoryCard} from "./storage-history";
import {retentionDescription, RetentionFields, RetentionTemplates} from "./retention-templates";

type Execution = {ID: string; Status: string; Started: string; Finished: string};
type History = {
  items: Execution[];
  latest?: Execution;
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
};
type BackupAlert = {id: string; kind: string; since: string; destinations?: string[]};
type IntegrityIssue = {backupId?: string; object?: string; kind: string; detail?: string};
type IntegrityReport = {destination?: string; scannedAt?: string; scanned?: number; healthy?: string[]; issues?: IntegrityIssue[]; truncated?: boolean};
type IntegrityState = {available: boolean; report: IntegrityReport | null};
type AuditItem = {id: number; timestamp: string; actor: string; action: string; resource: string; outcome?: "success" | "denied" | "error"; detail: string};
type AuditPage = {items: AuditItem[]; total: number; page: number; pageSize: number; pageCount: number};
type Plan = {candidates: string[]; unverified: string[]; verifiedCount: number; kept?: {id: string; created: string; reasons: string[]}[]};
const tierNames = ["daily", "weekly", "monthly", "yearly"] as const;
const reasonNames: Record<string, string> = {minimum: "Minimum copies", recent: "Within age limit", daily: "Daily", weekly: "Weekly", monthly: "Monthly", yearly: "Yearly", "restore-tested": "Last successful restore drill"};
const sizeNumber = new Intl.NumberFormat(undefined, {maximumFractionDigits: 1});
function size(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) {
    bytes /= 1000;
    unit++;
  }
  return `${sizeNumber.format(bytes)} ${units[unit]}`;
}

const date = new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "short"});
const statusNames: Record<string, string> = {succeeded: "Succeeded", failed: "Failed", running: "Running"};
const healthLabels: Record<HealthStatus, string> = {
  healthy: "Healthy",
  degraded: "Degraded",
  failed: "Failed",
  setup: "Setup needed",
};

const drillStateLabels = {unavailable: "Unavailable", none: "Not run", passed: "Passed", attention: "Needs attention", failed: "Failed"} as const;

function formatAge(seconds: number) {
  if (seconds < 60) return "Just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function storageHealthLabel(storage: ConnectionHealth["storage"]) {
  if (!storage.configured || storage.status === "unconfigured") return "Not configured";
  if (storage.status === "critical") return `Critical (${storage.usedPercent}% used)`;
  if (storage.status === "warning") return `High (${storage.usedPercent}% used)`;
  if (storage.status === "ok") return storage.usedPercent != null ? `OK (${storage.usedPercent}% used)` : "OK";
  return "Quota unavailable";
}

function HealthIcon({status}: {status: HealthStatus}) {
  if (status === "healthy") return <ShieldCheck size={18} aria-hidden="true"/>;
  if (status === "failed") return <ShieldAlert size={18} aria-hidden="true"/>;
  if (status === "degraded") return <AlertTriangle size={18} aria-hidden="true"/>;
  return <Wrench size={18} aria-hidden="true"/>;
}

function timestamp(value: string) {
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 ? date.format(time) : "—";
}

function statusLabel(status: string) {
  return statusNames[status] ?? status;
}

export function Management({database, view, historyVersion}: {
  database: string; view: "overview" | "retention"; historyVersion: number;
}) {
  const overview = view === "overview";
  const url = databaseURL("/api/manage", database);
  const [alerts, setAlerts] = useState<BackupAlert[]>();
  const [alertsUnavailable, setAlertsUnavailable] = useState(false);
  const [quota, setQuota] = useState<StorageUsage | null>();
  const [history, setHistory] = useState<History>();
  const [historyLoading, setHistoryLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [historyError, setHistoryError] = useState("");
  const [health, setHealth] = useState<HealthSummaryResponse>();
  const [healthUnavailable, setHealthUnavailable] = useState(false);
  const [integrity, setIntegrity] = useState<IntegrityState>();
  const [integrityBusy, setIntegrityBusy] = useState(false);
  const [integrityError, setIntegrityError] = useState("");
  const [drills, setDrills] = useState<{url: string; history: DrillHistory | null}>();
  const [audit, setAudit] = useState<AuditPage>();
  const [auditPage, setAuditPage] = useState(1);
  const [auditAction, setAuditAction] = useState("");
  const [auditOutcome, setAuditOutcome] = useState("");
  const [policy, setPolicy] = useState<Policy>();
  const [days, setDays] = useState(30);
  const [keep, setKeep] = useState(2);
  const [tiers, setTiers] = useState<RetentionTiers>();
  const [replaceTemplate, setReplaceTemplate] = useState(false);
  const [policyHistory, setPolicyHistory] = useState<RetentionPolicyHistory>();
  const [policyHistoryUnavailable, setPolicyHistoryUnavailable] = useState(false);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [plan, setPlan] = useState<Plan>();
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmation, setConfirmation] = useState("");

  useEffect(() => {
    let current = true;
    if (overview) return;
    dashboardRequest<Policy>(url + "&view=policy").then(p => {
      if (!current) return;
      setPolicy(p);
      setDays(p.days);
      setKeep(p.minKeep);
      setTiers(p.gfs);
    }).catch(error => {if (current) setMessage(error.message);});
    return () => {current = false;};
  }, [overview, url]);

  useEffect(() => {
    if (overview) return;
    let current = true;
    dashboardRequest<{items: RetentionPolicyHistory}>(url + "&view=retention-policy-history").then(({items}) => {
      if (current) {setPolicyHistory(items); setPolicyHistoryUnavailable(false);}
    }).catch(() => {if (current) setPolicyHistoryUnavailable(true);});
    return () => {current = false;};
  }, [historyRefresh, overview, url]);

  useEffect(() => {
    if (!overview) return;
    let current = true;
    dashboardRequest<StorageUsage>(url + "&view=storage").then(q => {
      if (current) setQuota(q);
    }).catch(() => {if (current) setQuota(null);});
    return () => {current = false;};
  }, [historyVersion, overview, url]);

  useEffect(() => {
    if (!overview) return;
    let current = true;
    setHistoryLoading(true);
    setHistoryError("");
    dashboardRequest<History>(url + "&view=history&page=" + page).then(result => {
      if (!current) return;
      if (result.page > result.pageCount) {
        setPage(result.pageCount);
        return;
      }
      setHistory(result);
      setHistoryLoading(false);
    }).catch(error => {
      if (!current) return;
      setHistoryError(error.message);
      setHistoryLoading(false);
    });
    return () => {current = false;};
  }, [page, historyRefresh, historyVersion, overview, url]);

  useEffect(() => {
    if (!overview) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const {items} = await dashboardRequest<{items: BackupAlert[]}>(url + "&view=alerts");
        if (current) {
          setAlerts(items);
          setAlertsUnavailable(false);
        }
      } catch {
        if (current) setAlertsUnavailable(true);
      } finally {
        if (current) timer = setTimeout(refresh, 30_000);
      }
    }
    void refresh();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [overview, url]);

  useEffect(() => {
    if (!overview) return;
    let current = true;
    const params = new URLSearchParams({view: "audit", limit: "15", page: String(auditPage)});
    if (auditAction.trim()) params.set("action", auditAction.trim());
    if (auditOutcome) params.set("outcome", auditOutcome);
    dashboardRequest<AuditPage>("/api/manage?" + params.toString())
      .then(data => {
        if (!current) return;
        setAudit({
          items: Array.isArray(data.items) ? data.items : [],
          total: typeof data.total === "number" ? data.total : (data.items?.length ?? 0),
          page: typeof data.page === "number" ? data.page : 1,
          pageSize: typeof data.pageSize === "number" ? data.pageSize : 15,
          pageCount: typeof data.pageCount === "number" ? data.pageCount : 1,
        });
      })
      .catch(() => {if (current) setAudit({items: [], total: 0, page: 1, pageSize: 15, pageCount: 1});});
    return () => {current = false;};
  }, [overview, historyVersion, historyRefresh, auditPage, auditAction, auditOutcome]);

  useEffect(() => {
    if (!overview) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refreshHealth() {
      try {
        const result = await dashboardRequest<HealthSummaryResponse>("/api/manage?view=health");
        if (current) {
          setHealth(result);
          setHealthUnavailable(false);
        }
      } catch {
        if (current) setHealthUnavailable(true);
      } finally {
        if (current) timer = setTimeout(refreshHealth, 30_000);
      }
    }
    void refreshHealth();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [overview, database, historyVersion, historyRefresh]);

  useEffect(() => {
    if (!overview) return;
    let current = true;
    dashboardRequest<IntegrityState>(url + "&view=integrity").then(result => {
      if (!current) return;
      setIntegrity(result);
      setIntegrityError("");
    }).catch(() => {
      if (current) setIntegrityError("Integrity scan status is unavailable.");
    });
    return () => {current = false;};
  }, [overview, url, historyRefresh]);

  useEffect(() => {
    if (!overview) return;
    let current = true;
    const drillURL = databaseURL("/api/recovery", database) + "&view=drills";
    dashboardRequest<DrillHistory>(drillURL).then(
      history => {if (current) setDrills({url: drillURL, history});},
      () => {if (current) setDrills({url: drillURL, history: null});},
    );
    return () => {current = false;};
  }, [overview, database, historyRefresh]);

  async function runIntegrityScan() {
    setIntegrityBusy(true);
    setIntegrityError("");
    try {
      const report = await dashboardRequest<IntegrityReport>(url, {action: "integrity-scan"});
      setIntegrity({available: true, report});
      setHistoryRefresh(v => v + 1);
      const issues = report.issues?.length ?? 0;
      if (issues === 0) toast.success("Integrity scan passed");
      else toast.error(`Integrity scan found ${issues} issue${issues === 1 ? "" : "s"}`);
    } catch (error) {
      setIntegrityError((error as Error).message);
    } finally {
      setIntegrityBusy(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy("Saving policy…");
    setMessage("");
    setPlan(undefined);
    try {
      await dashboardRequest(url, {action: "retention-policy", days, minKeep: keep, gfs: tiers ?? null, replace: replaceTemplate});
      acceptPolicy({days, minKeep: keep, configured: true, gfs: tiers});
      toast.success("Retention policy saved");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy("");
    }
  }

  function acceptPolicy(saved: Policy) {
    setPolicy(saved);
    setDays(saved.days);
    setKeep(saved.minKeep);
    setTiers(saved.gfs);
    setReplaceTemplate(false);
    setPlan(undefined);
    setSelected([]);
    setConfirmation("");
    setHistoryRefresh(value => value + 1);
  }

  async function dryRun() {
    setBusy("Verifying encrypted backups…");
    setMessage("");
    setPlan(undefined);
    setSelected([]);
    setConfirmation("");
    try {
      setPlan(await dashboardRequest<Plan>(url, {action: "retention-dry-run"}));
      toast.success("Retention preview ready");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function deleteBackups(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy("Rechecking eligibility and deleting backups…");
    setMessage("");
    try {
      const result = await dashboardRequest<{deleted: string[]}>(url, {action: "retention-delete", ids: selected, confirm: confirmation});
      setMessage(`Deleted ${result.deleted.length} backup${result.deleted.length === 1 ? "" : "s"}.`);
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setSelected([]);
      setConfirmation("");
      setPlan(undefined);
      setBusy("");
    }
  }

  if (overview) {
    const used = quota?.used;
    const total = quota?.total;
    const usage = used != null && total != null && total > 0 ? Math.min(100, Math.max(0, used / total * 100)) : null;
    const quotaDetail = used != null && total != null ? `${size(used)} used of ${size(total)}` :
      quota?.free != null ? `${size(quota.free)} free` : used != null ? `${size(used)} used` : total != null ? `${size(total)} capacity` : null;
    const latest = history?.latest;
    const pageLoading = historyLoading || (!historyError && history?.page !== page);
    const firstResult = history ? (history.page - 1) * history.pageSize + 1 : 0;
    const resultRange = history?.total
      ? `${firstResult.toLocaleString()}–${(firstResult + history.items.length - 1).toLocaleString()} of ${history.total.toLocaleString()} ${history.total === 1 ? "execution" : "executions"}`
      : "0 executions";
    const activeHealth = health?.connections.find(item => item.id === database);
    // Ignore a response for a previously selected database.
    const drillHistory = drills?.url === databaseURL("/api/recovery", database) + "&view=drills" ? drills.history : undefined;
    const drill = drillHistory === undefined ? undefined : drillSummary(drillHistory);
    const latestDrill = drillHistory?.runs[0];
    return <div className="overview-layout">
      <section className="panel stage health-summary" aria-label="Backup health summary">
        <div className="health-summary-header">
          <div className="health-summary-title">
            {activeHealth ? <span className="health-badge" data-health={activeHealth.status}>
              <HealthIcon status={activeHealth.status}/>
              {healthLabels[activeHealth.status]}
            </span> : <span className="health-badge" data-health="setup">
              <Wrench size={16} aria-hidden="true"/>
              {healthUnavailable ? "Unavailable" : "Checking…"}
            </span>}
            <div>
              <h2>Backup health summary</h2>
              <p className="metric-detail">
                {activeHealth
                  ? (activeHealth.status === "healthy"
                    ? "Fresh backups, verified recovery, worker reachability, and storage checks passed."
                    : `${activeHealth.reasons.length} ${activeHealth.reasons.length === 1 ? "check requires" : "checks require"} attention.`)
                  : healthUnavailable
                    ? "Health summary is temporarily unavailable."
                    : "Evaluating backup freshness, recovery verification, storage, and worker status…"}
              </p>
            </div>
          </div>
          <div className="health-summary-actions">
            <button className={secondaryButton} disabled={integrityBusy} onClick={runIntegrityScan}>
              <ShieldCheck size={15} aria-hidden="true"/>{integrityBusy ? "Scanning…" : "Run integrity scan"}
            </button>
            <button className={secondaryButton} onClick={() => setHistoryRefresh(v => v + 1)}>
              <RefreshCw size={15} aria-hidden="true"/>Refresh health
            </button>
          </div>
        </div>
        {activeHealth && <>
          <dl className="health-checks">
            <div className="health-check">
              <dt>Worker</dt>
              <dd>{activeHealth.workerAvailable ? "Online" : activeHealth.status === "setup" ? "Needs setup" : "Unavailable"}</dd>
            </div>
            <div className="health-check">
              <dt>Last successful backup</dt>
              <dd>{activeHealth.lastSuccessfulBackup
                ? `${formatAge(activeHealth.lastSuccessfulBackup.ageSeconds)} · ${timestamp(activeHealth.lastSuccessfulBackup.timestamp)}`
                : "No successful backup yet"}</dd>
            </div>
            <div className="health-check">
              <dt>Last verified recovery</dt>
              <dd>{activeHealth.lastVerifiedRecovery
                ? `${activeHealth.lastVerifiedRecovery.action === "archive.restore" ? "Restore" : "Manifest"} · ${timestamp(activeHealth.lastVerifiedRecovery.timestamp)}`
                : "Not verified yet"}</dd>
            </div>
            <div className="health-check">
              <dt>Storage &amp; alerts</dt>
              <dd>{storageHealthLabel(activeHealth.storage)} · {activeHealth.openAlerts === 0 ? "0 open alerts" : `${activeHealth.openAlerts} open ${activeHealth.openAlerts === 1 ? "alert" : "alerts"}`}</dd>
            </div>
          </dl>
          {activeHealth.reasons.length > 0 && <ul className="health-reasons" aria-label="Health findings">
            {activeHealth.reasons.map(reason => <li key={reason.code} data-severity={reason.severity}>
              <span>{reason.message}</span>
              <a className="health-remediation-link" href={reason.remediationHref}>{reason.remediationLabel}</a>
            </li>)}
          </ul>}
          {integrity?.available && integrity.report && <div className="metric-detail" aria-live="polite">
            Integrity scan: {integrity.report.healthy?.length ?? 0} verified, {integrity.report.issues?.length ?? 0} issue{integrity.report.issues?.length === 1 ? "" : "s"} · {timestamp(integrity.report.scannedAt ?? "")}
          </div>}
          {integrity?.report?.issues && integrity.report.issues.length > 0 && <ul className="health-reasons" aria-label="Integrity scan findings">
            {integrity.report.issues.slice(0, 10).map((issue, index) => <li key={`${issue.backupId ?? issue.object ?? "issue"}-${issue.kind}-${index}`} data-severity="failed">
              <span>{issue.backupId ?? issue.object ?? "object"}: {issue.kind}{issue.detail ? ` — ${issue.detail}` : ""}</span>
            </li>)}
          </ul>}
          {integrityError && <p className="metric-detail" role="alert">{integrityError}</p>}
        </>}
        {health && health.connections.length > 1 && <div className="health-fleet" aria-label="Workspace connection health">
          <span className="metric-detail">Workspace connections:</span>
          <ul>
            {health.connections.map(item => <li key={item.id} data-current={item.id === database ? "true" : undefined}>
              <span>{item.name}</span>
              <span className="health-pill" data-health={item.status}>{healthLabels[item.status]}</span>
            </li>)}
          </ul>
        </div>}
      </section>
      <section className="overview-metrics panel" aria-label="Backup summary">
        <div className="metric">
          <div className="metric-label"><HistoryIcon size={17} aria-hidden="true"/>Backup executions</div>
          <strong className="metric-value">{history?.total.toLocaleString() ?? "—"}</strong>
          <span className="metric-detail">Recorded by this worker</span>
        </div>
        <div className="metric">
          <div className="metric-label"><Activity size={17} aria-hidden="true"/>Latest execution</div>
          <strong className="metric-value">{latest ? statusLabel(latest.Status) : history ? "No activity" : "—"}</strong>
          <span className="metric-detail">{latest ? timestamp(latest.Started) : history ? "No execution recorded" : historyError ? "History unavailable" : "Loading history…"}</span>
        </div>
        <div className="metric" role="group" aria-labelledby="storage-used-label">
          <div className="metric-label" id="storage-used-label"><HardDrive size={17} aria-hidden="true"/>Storage used</div>
          {quota === undefined ? <span className="metric-detail">Loading storage…</span> :
            quota?.configured === false ? <a className="storage-setup-link" href="#connections">Set up a backup destination</a> : <>
              <strong className="metric-value">{quota?.backupBytes != null ? size(quota.backupBytes) : "—"}</strong>
              <div className="storage-destination">
                <strong>{quota?.backend || quota?.destination ? storageProviderName(quota.backend) : "Backup destination"}</strong>
                {quota?.destination && <span className="metric-detail">{quota.destination}</span>}
              </div>
              <span className="metric-detail">{quota?.backupBytes != null ? "Backup archives and manifests" : "Backup size unavailable"}</span>
              <span className="metric-detail">{quotaDetail ? `Provider quota: ${quotaDetail}` : "Provider quota unavailable"}</span>
              {used != null && total != null && quota?.free != null && <span className="metric-detail">{size(quota.free)} free</span>}
              {usage !== null && <div className="storage-meter" role="meter" aria-label="Provider quota used" aria-valuemin={0}
                aria-valuemax={100} aria-valuenow={Math.round(usage)}><span style={{width: usage + "%"}}/></div>}
            </>}
        </div>
        <div className="metric" role="group" aria-labelledby="restore-drill-label">
          <div className="metric-label" id="restore-drill-label"><FlaskConical size={17} aria-hidden="true"/>Restore drill</div>
          {drill ? <>
            <strong className="metric-value" data-drill={drill.state}>{drillStateLabels[drill.state]}</strong>
            <span className="metric-detail">{drill.text}</span>
            {latestDrill && <span className="metric-detail">{timestamp(latestDrill.finished)}</span>}
          </> : <span className="metric-detail">Loading restore drills…</span>}
        </div>
      </section>
      <StorageHistoryCard database={database} refresh={historyRefresh} size={size}/>
      <div className="overview-content">
        <Card className="history-panel p-0 sm:p-0">
          <div className="panel-header">
            <h2>Execution history</h2>
            <button className={secondaryButton} aria-disabled={pageLoading}
              onClick={() => {if (!pageLoading) setHistoryRefresh(value => value + 1);}}>
              <RefreshCw size={15} aria-hidden="true"/>Refresh
            </button>
          </div>
          {history ? <>
            {history.items.length > 0 ? <div className="overflow-x-auto" aria-busy={pageLoading}>
              <table className="history-table">
                <thead><tr><th scope="col">Execution ID</th><th scope="col">Status</th><th scope="col" className="history-time">Started</th></tr></thead>
                <tbody>{history.items.map(item => <tr key={item.ID}>
                  <td>
                    <span className="execution-id">{item.ID}</span>
                    <span className="history-mobile-time">{timestamp(item.Started)}</span>
                  </td>
                  <td><span className="execution-status" data-status={item.Status}>{statusLabel(item.Status)}</span></td>
                  <td className="history-time whitespace-nowrap text-raft-muted">{timestamp(item.Started)}</td>
                </tr>)}</tbody>
              </table>
            </div> : <p className="panel-empty">No backups have run for this database yet.</p>}
            <div className="history-footer">
              <p role="status">{pageLoading ? `Loading page ${page}…` : resultRange}</p>
              <Pagination page={history.page} pageCount={history.pageCount} pending={pageLoading} onChange={setPage}/>
              {historyError && <p role="alert" className="text-raft-danger basis-full">{historyError}. Refresh to try again.</p>}
            </div>
          </> : <p className={historyError ? "panel-empty text-raft-danger" : "panel-empty"} role="status">{historyError || "Loading history…"}</p>}
        </Card>
        <Card className="alerts-panel space-y-4">
          <div className="flex items-center gap-2.5"><Bell size={17} className="text-raft-muted" aria-hidden="true"/><h2>Backup alerts</h2></div>
          {alertsUnavailable ? <p role="status" className="notice notice-error">Alerts are temporarily unavailable.</p> :
            !alerts ? <p role="status" className="text-sm text-raft-muted">Loading alerts…</p> :
            alerts.length === 0 ? <div className="alert-empty">
              <CheckCircle2 size={21} aria-hidden="true"/>
              <div><p>No recent alerts</p><span>Failures and stalled executions appear here.</span></div>
            </div> : <ul className="alert-list">
              {alerts.map(alert => <li key={alert.id}>
                <strong>{alert.kind === "failed" ? "Failed" : alert.kind === "stalled" ? "Stalled" :
                  drillAlertLabel(alert.kind) ?? alert.kind.replaceAll("-", " ")}</strong>
                <span className="execution-id">{alert.id}</span><span>{timestamp(alert.since)}</span>
                {Array.isArray(alert.destinations) && alert.destinations.length > 0 &&
                  <span className="break-all">Destinations needing attention {alert.destinations.join(", ")}</span>}
              </li>)}
            </ul>}
        </Card>
      </div>
      <Card className="audit-panel space-y-4">
        <div className="panel-header">
          <h2>Recent audit activity</h2>
          <div className="flex flex-wrap items-center gap-2">
            <a className={secondaryButton} href={`/api/manage?view=audit&format=json${auditAction.trim() ? `&action=${encodeURIComponent(auditAction.trim())}` : ""}${auditOutcome ? `&outcome=${encodeURIComponent(auditOutcome)}` : ""}`}>
              Export JSON
            </a>
            <a className={secondaryButton} href={`/api/manage?view=audit&format=csv${auditAction.trim() ? `&action=${encodeURIComponent(auditAction.trim())}` : ""}${auditOutcome ? `&outcome=${encodeURIComponent(auditOutcome)}` : ""}`}>
              Export CSV
            </a>
            <button className={secondaryButton} onClick={() => setHistoryRefresh(v => v + 1)}>
              <RefreshCw size={15} aria-hidden="true"/>Refresh
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1">Filter action
            <input className={field} value={auditAction} placeholder="e.g. backup, recovery, auth"
              onChange={event => { setAuditAction(event.target.value); setAuditPage(1); }}/>
          </label>
          <label className="grid gap-1">Outcome
            <select className={field} value={auditOutcome} onChange={event => { setAuditOutcome(event.target.value); setAuditPage(1); }}>
              <option value="">All outcomes</option>
              <option value="success">Success</option>
              <option value="denied">Denied</option>
              <option value="error">Error</option>
            </select>
          </label>
        </div>
        {!audit ? <p className="text-sm text-raft-muted">Loading audit log…</p> :
          audit.items.length === 0 ? <p className="text-sm text-raft-muted">No recorded actions match the current filter.</p> :
          <>
            <div className="overflow-x-auto">
              <table className="history-table">
                <thead><tr><th scope="col">Action</th><th scope="col">Outcome</th><th scope="col">Resource</th><th scope="col">Detail</th><th scope="col">Time</th></tr></thead>
                <tbody>{audit.items.map(entry => <tr key={entry.id}>
                  <td><code>{entry.action}</code></td>
                  <td><span className="health-pill" data-health={entry.outcome === "denied" || entry.outcome === "error" ? "failed" : "healthy"}>{entry.outcome ?? "success"}</span></td>
                  <td className="break-all text-sm">{entry.resource}</td>
                  <td className="text-sm text-raft-muted">{entry.detail || "—"}</td>
                  <td className="whitespace-nowrap text-sm text-raft-muted">{timestamp(entry.timestamp)}</td>
                </tr>)}</tbody>
              </table>
            </div>
            {audit.pageCount > 1 && <div className="history-footer">
              <p role="status">Page {audit.page} of {audit.pageCount} ({audit.total} events)</p>
              <Pagination page={audit.page} pageCount={audit.pageCount} pending={false} onChange={setAuditPage}/>
            </div>}
          </>}
      </Card>
    </div>;
  }

  const dirty = policy?.days !== days || policy?.minKeep !== keep ||
    [...tierNames, "timezone" as const].some(name => policy?.gfs?.[name] !== tiers?.[name]);
  return <Card className="space-y-5">
      <h2 className="text-lg font-semibold">Backup policy</h2>
      {policy?.template && <p>Applied template <strong>{policy.template.name}</strong> (v{policy.template.version})</p>}
      <form className="flex flex-wrap items-end gap-3" onSubmit={save}>
        <RetentionFields value={{days, minKeep: keep, gfs: tiers}} disabled={!!busy || !policy}
          savedTiers={policy?.gfs} onChange={value => {setDays(value.days); setKeep(value.minKeep); setTiers(value.gfs);}}/>
        {policy?.template && dirty && <label className="inline-flex w-full items-center gap-2">
          <input type="checkbox" checked={replaceTemplate} disabled={!!busy} onChange={event => setReplaceTemplate(event.target.checked)}/>
          Replace the applied template with this manual policy
        </label>}
        <div className="flex flex-wrap gap-3">
          <button className={primaryButton} disabled={!!busy || !policy || (!dirty && policy.configured) || (!!policy.template && !replaceTemplate)}>Save policy</button>
          <button type="button" className={secondaryButton} disabled={!!busy || !policy || dirty} onClick={dryRun}>
            Preview retention
          </button>
        </div>
      </form>
      <div aria-live="polite">{(busy || message) && <p className="notice">{busy || message}</p>}</div>
      {plan && <div className="notice space-y-2">
        <p>{plan.verifiedCount} verified · {plan.candidates.length} candidates · {plan.unverified.length} unverified</p>
        {plan.candidates.length > 0 && <form className="space-y-2" onSubmit={deleteBackups}>
          <h3 className="font-semibold">Candidates</h3>
          <ul>{plan.candidates.map(id => <li className="break-all" key={id}><label className="inline-flex items-center gap-2">
            <input type="checkbox" checked={selected.includes(id)} disabled={!!busy || dirty || (selected.length >= 100 && !selected.includes(id))}
              onChange={event => setSelected(previous => event.target.checked ? [...previous, id] : previous.filter(item => item !== id))}/>{id}
          </label></li>)}</ul>
          {selected.length > 0 && <div className="flex flex-wrap items-end gap-2">
            <label className="grid gap-1">Type DELETE to confirm permanent removal
              <input className={field} value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" disabled={!!busy || dirty}/>
            </label>
            <button className={dangerButton} disabled={!!busy || dirty || confirmation !== "DELETE"}>Delete selected backups</button>
          </div>}
        </form>}
        {!!plan.kept?.length && <div>
          <h3 id="kept-backups" className="font-semibold">Kept backups</h3>
          <ul aria-labelledby="kept-backups">{plan.kept.map(item => <li className="break-all" key={item.id}>
            {item.id} <span className="text-sm text-raft-muted">{timestamp(item.created)} · {item.reasons.map(reason => reasonNames[reason] ?? reason).join(", ")}</span>
          </li>)}</ul>
        </div>}
        {plan.unverified.length > 0 && <div>
          <h3 className="font-semibold">Unverified backups kept</h3>
          <ul>{plan.unverified.map(id => <li className="break-all" key={id}>{id}</li>)}</ul>
        </div>}
      </div>}
      <RetentionTemplates url={url} policy={policy} disabled={!!busy} setBusy={setBusy} onApply={acceptPolicy}/>
      <details className="space-y-2 border-t border-raft-line pt-4">
        <summary className="cursor-pointer font-semibold">Connection policy history</summary>
        {policyHistoryUnavailable ? <p>Policy history is unavailable.</p> :
          policyHistory?.length ? <ul className="space-y-2">{policyHistory.map(({at, policy}, index) => <li key={at + "-" + index}>
            <p>{policy.template ? `${policy.template.name} (v${policy.template.version})` : "Manual policy"}
              {" · "}<time dateTime={at}>{timestamp(at)}</time></p>
            <p className="text-sm text-raft-muted">{retentionDescription(policy)}</p>
          </li>)}</ul> : <p>{policyHistory ? "No policy changes recorded." : "Loading policy history…"}</p>}
      </details>
    </Card>;
}
