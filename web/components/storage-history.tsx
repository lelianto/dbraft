"use client";

import {useEffect, useState} from "react";
import {Card} from "./ui/card";
import {dashboardRequest, databaseURL, field} from "../lib/dashboard-client";
import type {StorageHistory, StorageSeries} from "../lib/storage-history";

function BackupTrend({series, timezone, size}: {series: StorageSeries; timezone: string; size: (bytes: number) => string}) {
  const samples = series.samples;
  const known = samples.filter(sample => sample.backupBytes !== null);
  if (!known.length) return <p className="text-sm text-raft-muted">Backup file sizes are unavailable for this destination.</p>;
  const first = Date.parse(samples[0].at);
  const last = Date.parse(samples[samples.length - 1].at);
  const peak = Math.max(...known.map(sample => sample.backupBytes ?? 0));
  const date = new Intl.DateTimeFormat(undefined, {month: "short", day: "numeric", timeZone: timezone});
  return <figure className="space-y-1">
    <figcaption className="text-sm">Backup files (estimated)</figcaption>
    <div className="relative mx-1 h-24 border-b border-raft-muted/50" role="img"
      aria-label={`Peak estimated backup storage ${size(peak)}`}>
      {known.map(({at, backupBytes}) => <span key={at}
        className="absolute bottom-0 w-1 -translate-x-1/2 rounded-t bg-raft-accent"
        title={`${date.format(Date.parse(at))} · ${size(backupBytes ?? 0)}`}
        style={{
          left: (first === last ? 50 : 100 * (Date.parse(at) - first) / (last - first)) + "%",
          height: Math.max(2, 100 * (backupBytes ?? 0) / Math.max(1, peak)) + "%",
        }}/>)}
    </div>
    <div className="flex justify-between text-xs text-raft-muted">
      <span>{date.format(first)}</span>
      {last !== first && <span>{date.format(last)}</span>}
    </div>
  </figure>;
}

export function StorageHistoryCard({database, refresh, size}: {database: string; refresh: number; size: (bytes: number) => string}) {
  const [days, setDays] = useState("30");
  const [destination, setDestination] = useState("");
  const [state, setState] = useState<{url: string; data?: StorageHistory; error?: string}>();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const url = databaseURL("/api/storage-history", database, {days, timezone});
  useEffect(() => {
    let current = true;
    dashboardRequest<StorageHistory>(url).then(
      data => { if (current) setState({url, data}); },
      error => { if (current) setState({url, error: error.message}); },
    );
    return () => { current = false; };
  }, [url, refresh]);

  const result = state?.url === url ? state : undefined;
  const data = result?.data;
  const latest = data?.series.reduce<StorageSeries | undefined>((current, series) =>
    !current || series.samples[series.samples.length - 1].at > current.samples[current.samples.length - 1].at ? series : current, undefined);
  const series = data?.series.find(item => item.id === destination) ?? latest;
  const format = (value: number | null) => value === null ? "—" : size(value);
  const date = data && new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "short", timeZone: data.timezone});

  return <Card className="space-y-3">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <h2 className="text-lg font-semibold">Storage usage history</h2>
      <label className="grid gap-1">Period
        <select className={field} value={days} onChange={event => setDays(event.target.value)}>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
        </select>
      </label>
    </div>
    {!result ? <p className="text-sm text-raft-muted" role="status">Loading storage history…</p> :
      result.error ? <p className="notice notice-error" role="status">{result.error}</p> :
      !series || !data ? <p className="text-sm text-raft-muted">No storage samples in this period.</p> : <>
        {data.series.length > 1 ? <label className="grid gap-1">Destination
          <select className={field} value={series.id} onChange={event => setDestination(event.target.value)}>
            {data.series.map(item => <option key={item.id} value={item.id}>
              {item.destination} · {date?.format(Date.parse(item.samples[item.samples.length - 1].at))}
            </option>)}
          </select>
        </label> : <p className="break-all text-sm text-raft-muted">{series.destination}</p>}
        <BackupTrend series={series} timezone={data.timezone} size={size}/>
        <details>
          <summary className="cursor-pointer">Storage samples ({data.timezone})</summary>
          <div className="overflow-x-auto">
            <table className="history-table">
              <thead><tr>
                <th scope="col">Sample time</th><th scope="col">Archive bytes (est.)</th><th scope="col">Manifest bytes (est.)</th>
                <th scope="col">Objects (est.)</th><th scope="col">Provider used</th><th scope="col">Provider free</th><th scope="col">Provider total</th>
              </tr></thead>
              <tbody>{[...series.samples].reverse().map(sample => <tr key={sample.at}>
                <td><time dateTime={sample.at}>{date?.format(Date.parse(sample.at))}</time></td>
                <td>{format(sample.archiveBytes)}</td><td>{format(sample.manifestBytes)}</td>
                <td>{sample.objectCount?.toLocaleString() ?? "—"}</td>
                <td>{format(sample.used)}</td><td>{format(sample.free)}</td><td>{format(sample.total)}</td>
              </tr>)}</tbody>
            </table>
          </div>
          <p className="text-sm text-raft-muted">A dash marks an unavailable measurement. Provider quota may cover the whole storage account.</p>
        </details>
      </>}
  </Card>;
}
