"use client";

import {useEffect, useRef, useState, type FormEvent} from "react";
import {Card} from "./ui/card";
import {Picker} from "./ui/controls";
import {dashboardRequest, databaseURL, field, primaryButton, secondaryButton} from "../lib/dashboard-client";
import type {NativeSchedule} from "../lib/managed-connections";

type Status = {schedule: NativeSchedule | null; storageReady: boolean; workerReady: boolean; nextRuns: string[];
  items: {ID: string; Status: string; Started: string}[]};

const presets = [
  {value: "hourly", label: "Hourly"}, {value: "daily", label: "Daily"}, {value: "weekdays", label: "Weekdays"},
  {value: "weekly", label: "Weekly"}, {value: "monthly", label: "Monthly"},
];
const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
  .map(label => ({label, value: label.slice(0, 3).toUpperCase()}));

export function NativeScheduleSettings({database}: {database: string}) {
  const url = databaseURL("/api/connections/native-schedule", database);
  const [status, setStatus] = useState<Status>();
  const [kind, setKind] = useState("interval");
  const [pickedPreset, setPickedPreset] = useState<string>();
  const [pickedDay, setPickedDay] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const request = useRef({version: 0, saving: false});

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const version = request.current.version;
      try {
        if (request.current.saving) return;
        const next = await dashboardRequest<Status>(url);
        if (current && version === request.current.version) {
          setStatus(next);
          setRefreshError("");
        }
      } catch (err) {
        if (current && version === request.current.version) setRefreshError((err as Error).message);
      } finally {
        if (current) timer = setTimeout(refresh, 5000);
      }
    }
    void refresh();
    return () => {current = false; clearTimeout(timer);};
  }, [url]);

  const cron = status?.schedule?.kind === "cron" ? status.schedule : undefined;
  const preset = cron?.preset;
  const mode = dirty ? kind : preset ? "preset" : status?.schedule?.kind ?? "interval";
  const presetName = pickedPreset ?? preset?.name ?? "daily";
  const weeklyDay = pickedDay ?? (preset?.name === "weekly" ? preset.day : undefined) ?? "MON";

  async function save(body: object) {
    request.current = {version: request.current.version + 1, saving: true};
    setBusy(true);
    setError("");
    try {
      setStatus(await dashboardRequest<Status>(url, body));
      setDirty(false);
      setPickedPreset(undefined);
      setPickedDay(undefined);
      setRefreshError("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      request.current.saving = false;
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const timezone = data.get("timezone");
    if (mode === "preset") {
      void save({kind: mode, preset: presetName, time: data.get("time") ?? undefined,
        day: presetName === "weekly" ? weeklyDay : data.get("day") ?? undefined, timezone});
    } else {
      void save({kind: mode, expression: data.get("expression"), timezone});
    }
  }

  return <Card className="space-y-4">
    <h2 className="text-lg font-semibold">Worker schedule</h2>
    {!status && !refreshError && <p role="status" className="notice">Loading worker schedule…</p>}
    {status && !status.storageReady && <p className="notice">Set up encrypted backup storage in <a className="underline" href="#connections">Connections</a> first.</p>}
    {status?.storageReady && <>
      <p className="text-sm text-raft-muted" role="status">{status.schedule ?
        status.workerReady ? "Worker schedule active." : "Schedule saved. Waiting for the worker to start." : "Worker schedule off."}</p>
      <form className="dashboard-form flex flex-wrap items-end gap-3" onSubmit={submit}>
        <div className="grid gap-1">
          <label htmlFor="native-schedule-kind">Schedule type</label>
          <Picker id="native-schedule-kind" placeholder="Select a schedule type" value={mode} disabled={busy}
            options={[{value: "preset", label: "Preset"}, {value: "interval", label: "Interval"}, {value: "cron", label: "Cron"}]}
            onChange={value => {setKind(value); setDirty(true); setPickedPreset(undefined); setPickedDay(undefined);}}/>
        </div>
        {mode === "preset" ? <>
          <div className="grid gap-1">
            <label htmlFor="native-schedule-preset">Preset</label>
            <Picker id="native-schedule-preset" placeholder="Select a preset" value={presetName} disabled={busy}
              options={presets} onChange={value => {setPickedPreset(value); setPickedDay(undefined);}}/>
          </div>
          {presetName !== "hourly" && <label className="grid gap-1">Local time
            <input key={preset?.time ?? "02:00"} className={field} type="time" name="time" required disabled={busy}
              defaultValue={preset?.time ?? "02:00"}/>
          </label>}
          {presetName === "weekly" && <div className="grid gap-1">
            <label htmlFor="native-schedule-weekday">Day of week</label>
            <Picker id="native-schedule-weekday" placeholder="Select a day" value={weeklyDay} disabled={busy} options={weekdays} onChange={setPickedDay}/>
          </div>}
          {presetName === "monthly" && <label className="grid gap-1">Day of month
            <input key={preset?.day} className={field} type="number" name="day" min={1} max={31} required disabled={busy}
              defaultValue={preset?.name === "monthly" ? preset.day : "1"}/>
          </label>}
        </> : <label className="grid gap-1">{mode === "cron" ? "Worker cron expression" : "Backup interval"}
          <input key={`${mode}:${status.schedule?.expression || ""}`} className={field} name="expression" required disabled={busy} maxLength={200}
            defaultValue={mode === status.schedule?.kind && !preset ? status.schedule.expression : ""} placeholder={mode === "cron" ? "0 2 * * *" : "30m"}/>
        </label>}
        {mode !== "interval" && <label className="grid gap-1">Worker timezone
          <input key={cron?.timezone ?? "UTC"} className={field} name="timezone" required disabled={busy} maxLength={100}
            defaultValue={cron?.timezone ?? "UTC"} placeholder="Asia/Jakarta"/>
        </label>}
        <button className={primaryButton} disabled={busy}>Save worker schedule</button>
        {status.schedule && <button className={secondaryButton} disabled={busy} type="button" onClick={() => void save({kind: "off"})}>Turn off worker schedule</button>}
      </form>
      {cron && preset && <div className="space-y-2 text-sm" aria-label="Effective preset schedule">
        <p>Effective cron <code>{cron.expression}</code> in {cron.timezone}</p>
        <p>Daylight saving skips nonexistent times and can run repeated times twice. The worker skips missed runs.</p>
        {preset.name === "monthly" && <p>Months without the selected day are skipped.</p>}
        {status.nextRuns.length ? <>
          <p>Next scheduled slots</p>
          <ul className="space-y-1">{status.nextRuns.map(run => <li key={run}><time dateTime={run}>{run.replace("T", " ")}</time></li>)}</ul>
        </> : <p>Upcoming slots are currently unavailable.</p>}
      </div>}
      {status.items.length > 0 && <ul className="space-y-2 text-sm" aria-label="Recent worker backups">
        {status.items.map(item => <li key={item.ID} className="flex flex-wrap items-center gap-2">
          <span className="execution-status" data-status={item.Status}>{item.Status}</span>
          <code>{item.ID}</code><time dateTime={item.Started}>{new Date(item.Started).toLocaleString()}</time>
          {item.Status === "succeeded" && <a href="#recovery" className="underline">Recovery</a>}
        </li>)}
      </ul>}
    </>}
    {(error || refreshError) && <p role="alert" className="notice notice-error">{error || refreshError}</p>}
  </Card>;
}
