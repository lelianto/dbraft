"use client";

import {useCallback, useEffect, useState} from "react";
import {Download, Link2, RefreshCw, ShieldCheck} from "lucide-react";
import {toast} from "sonner";
import {Picker} from "./ui/controls";
import {Card} from "./ui/card";
import {DriveFolderLink} from "./drive-folder-link";
import {DashboardEmptyState} from "./dashboard-empty-state";
import {dashboardRequest, databaseURL, primaryButton, secondaryButton} from "../lib/dashboard-client";

import {formatSeconds, type DrillHistory} from "../lib/restore-drills";

export function Recovery({database, initialID = ""}: {database: string; initialID?: string}) {
  const url = databaseURL("/api/recovery", database);
  const [items, setItems] = useState<string[]>();
  const [id, setID] = useState(initialID);
  const [manifest, setManifest] = useState<object>();
  const [directLink, setDirectLink] = useState<{url: string; artifact: "manifest" | "encrypted-archive"; expiresAt: string; maxDownloads: number}>();
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [drillResult, setDrillResult] = useState<{url: string; history?: DrillHistory}>();

  const load = useCallback(async () => {
    void dashboardRequest<DrillHistory>(url + "&view=drills").then(
      history => setDrillResult({url, history}),
      () => setDrillResult({url}),
    );
    setBusy("Loading backup inventory…");
    setMessage("");
    setManifest(undefined);
    setDirectLink(undefined);
    try {
      const data = await dashboardRequest<{items: string[]}>(url);
      setItems(data.items);
      setID(previous => data.items.includes(previous) ? previous : "");
    } catch (error) {
      setItems(undefined);
      setMessage((error as Error).message);
    } finally {
      setBusy("");
    }
  }, [url]);

  useEffect(() => { void load(); }, [load]);

  async function verify() {
    setBusy("Verifying signed manifest and encrypted bytes…");
    setMessage("");
    setManifest(undefined);
    setDirectLink(undefined);
    try {
      const data = await dashboardRequest<{manifest: object}>(url, {action: "verify", id});
      setManifest(data.manifest);
      toast.success("Backup verified");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy("");
    }
  }

  function download() {
    if (!manifest) return;
    const link = document.createElement("a");
    const href = URL.createObjectURL(new Blob([JSON.stringify(manifest, null, 2)], {type: "application/json"}));
    link.href = href;
    link.download = id + ".age.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }

  async function downloadKit() {
    if (!id) return;
    setBusy("Building offline Recovery Kit…");
    setMessage("");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {"x-backup-action": "manage", "content-type": "application/json"},
        body: JSON.stringify({action: "recovery-kit", id}),
      });
      if (!response.ok) {
        const text = await response.text();
        let detail = text.trim();
        try { detail = JSON.parse(text).error || detail; } catch {}
        throw Error(detail || "Recovery Kit could not be generated.");
      }
      const blob = await response.blob();
      const link = document.createElement("a");
      const href = URL.createObjectURL(blob);
      link.href = href;
      link.download = `dbraft-recovery-kit-${id}.zip`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      toast.success("Offline Recovery Kit downloaded");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function createDirectLink(artifact: "manifest" | "encrypted-archive") {
    if (!id) return;
    setBusy(artifact === "manifest" ? "Issuing encrypted manifest link…" : "Issuing encrypted archive link…");
    setMessage("");
    setDirectLink(undefined);
    try {
      const result = await dashboardRequest<{url: string; artifact: "manifest" | "encrypted-archive"; expiresAt: string; maxDownloads: number}>(
        databaseURL("/api/recovery/links", database),
        {id, artifact, ttlSeconds: 300, maxDownloads: 1},
      );
      setDirectLink(result);
      toast.success("Time-limited download link ready (5 min, single use)");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy("");
    }
  }

  const drillHistory = drillResult?.url === url ? drillResult.history : undefined;
  const lastDrill = drillHistory?.lastSuccess;
  return <Card className="space-y-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="text-lg font-semibold">Recovery points</h2>
        <p className="mt-1 text-sm text-raft-muted">Download the signed manifest after verification for use with <code>restore-archive</code>.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <DriveFolderLink database={database}/>
        <button className={secondaryButton} onClick={load} disabled={!!busy}><RefreshCw size={15} aria-hidden="true"/>Refresh backups</button>
      </div>
    </div>
    {drillResult?.url === url && !drillHistory && <p className="text-sm text-raft-muted">Restore drill history is unavailable.</p>}
    {!!drillHistory?.runs.length && <section className="space-y-2" aria-label="Restore drills">
      <h3 className="font-semibold">Restore drills</h3>
      {lastDrill ? <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div><dt>Last successful restore drill</dt><dd>{new Date(lastDrill.finished).toLocaleString()}</dd></div>
        <div><dt>Verified backup</dt><dd className="break-all">{lastDrill.backupId}</dd></div>
        <div><dt>Backup started</dt><dd>{lastDrill.recoveryPoint && new Date(lastDrill.recoveryPoint).toLocaleString()}</dd></div>
        <div><dt>Backup age at drill</dt><dd>{formatSeconds(lastDrill.recoveryPointAgeSeconds)}
          {!!lastDrill.recoveryPointObjectiveSeconds && <> · RPO {formatSeconds(lastDrill.recoveryPointObjectiveSeconds)}
            {lastDrill.exceeded?.includes("rpo") && " exceeded"}</>}</dd></div>
        <div><dt>Drill duration</dt><dd>{formatSeconds(lastDrill.durationMillis / 1000)}
          {!!lastDrill.recoveryTimeObjectiveMillis && <> · RTO {formatSeconds(lastDrill.recoveryTimeObjectiveMillis / 1000)}
            {lastDrill.exceeded?.includes("rto") && " exceeded"}</>}</dd></div>
      </dl> : <p className="text-sm">No successful restore drill recorded.</p>}
      <details>
        <summary>Recent drill results</summary>
        <ul className="mt-2 space-y-2 text-sm">
          {drillHistory.runs.map(run => <li key={run.slot}>
            {new Date(run.slot).toLocaleString()} · {run.status}{run.backupId && <> · {run.backupId}</>}
            {run.reason && <> · {run.reason.replaceAll("-", " ")}</>}
          </li>)}
        </ul>
      </details>
    </section>}
    {items && (items.length ? <div className="flex flex-wrap items-end gap-3">
      <div className="grid w-full min-w-0 max-w-sm gap-1.5">
        <label htmlFor="recovery-backup">Backup ID</label>
        <Picker id="recovery-backup" value={id} onChange={value => {
          setID(value);
          setManifest(undefined);
          setDirectLink(undefined);
          setMessage("");
        }} options={items.map(item => ({value: item, label: item}))} placeholder="Select a backup" disabled={!!busy}/>
      </div>
      <button className={primaryButton} disabled={!!busy || !id} onClick={verify}>
        <ShieldCheck size={16} aria-hidden="true"/>Verify backup
      </button>
    </div> : <DashboardEmptyState title="No recovery points yet"
      description="Run an encrypted backup for this database. Then return here to verify its signed manifest and encrypted archive.">
      <a className={primaryButton} href="#overview">Open Overview</a>
    </DashboardEmptyState>)}
    <div aria-live="polite">
      {(busy || message) && <p className={message ? "notice notice-error" : "notice"}>{busy || message}</p>}
      {manifest && <div className="notice space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span><strong>Backup verified</strong> · Signed manifest ready (encrypted downloads only; decrypted archives require an active session and age identity)</span>
          <div className="flex flex-wrap gap-2">
            <button className={secondaryButton} onClick={download} disabled={!!busy}><Download size={16} aria-hidden="true"/>Download manifest</button>
            <button className={primaryButton} onClick={downloadKit} disabled={!!busy}><Download size={16} aria-hidden="true"/>Download Recovery Kit</button>
            <button className={secondaryButton} onClick={() => void createDirectLink("manifest")} disabled={!!busy}><Link2 size={16} aria-hidden="true"/>Timed manifest link</button>
            <button className={secondaryButton} onClick={() => void createDirectLink("encrypted-archive")} disabled={!!busy}><Link2 size={16} aria-hidden="true"/>Timed encrypted .age link</button>
            <a className={secondaryButton} href="#schedules">Open Schedules</a>
          </div>
        </div>
        {directLink && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-raft-line pt-2 text-xs">
          <span>
            <strong>{directLink.artifact === "manifest" ? "Encrypted manifest (.age.json)" : "Encrypted archive (.age ciphertext)"}</strong>
            {" · "}Single-use link expires at {new Date(directLink.expiresAt).toLocaleTimeString()}
          </span>
          <a className={secondaryButton} href={directLink.url}>Download via timed link</a>
        </div>}
      </div>}
    </div>
  </Card>;
}
