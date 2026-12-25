"use client";

import {ChevronLeft, ChevronRight} from "lucide-react";
import {useEffect, useState, type FormEvent} from "react";
import {calendarDate, moveCalendarDate, type CalendarEvent, type CalendarResponse, type CalendarView} from "../lib/backup-calendar";
import {databaseURL, field, secondaryButton} from "../lib/dashboard-client";
import {Card} from "./ui/card";

const labels = {scheduled: "Scheduled", missed: "Missed", running: "Running", succeeded: "Succeeded", failed: "Failed"};
const statusStyles = {
  scheduled: "text-raft-muted", missed: "text-raft-danger", failed: "text-raft-danger",
  running: "text-raft-muted", succeeded: "text-raft-accent",
};
const modes = ["day", "week", "month"] as const;
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const formatDate = new Intl.DateTimeFormat(undefined, {dateStyle: "full", timeZone: "UTC"});

function eventCursor(events: CalendarEvent[]) {
  const last = events.at(-1);
  return last ? {at: last.at, id: last.id} : undefined;
}

export function BackupCalendar({connections}: {connections: {id: string; name: string}[]}) {
  const [zone, setZone] = useState("UTC");
  const [zoneInput, setZoneInput] = useState("UTC");
  const [date, setDate] = useState("");
  const [view, setView] = useState<CalendarView>("month");
  const [database, setDatabase] = useState("");
  const [page, setPage] = useState(1);
  const [cursors, setCursors] = useState<{at: string; id: string}[]>([]);
  const [result, setResult] = useState<CalendarResponse>();
  const [error, setError] = useState("");
  const [zoneError, setZoneError] = useState("");

  useEffect(() => {
    const local = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    setZone(local);
    setZoneInput(local);
    setDate(calendarDate(new Date(), local));
  }, []);

  const cursor = cursors.at(-1);
  const path = "/api/calendar?" + new URLSearchParams({date, view, timezone: zone, page: String(page),
    ...(database && {database}), ...(cursor && {after: cursor.at, afterId: cursor.id})});
  useEffect(() => {
    if (!date) return;
    const cancel = new AbortController();
    setResult(undefined);
    setError("");
    fetch(path, {cache: "no-store", signal: cancel.signal}).then(async response => {
      const data = await response.json();
      if (!response.ok) throw Error(data.error || "Calendar unavailable.");
      if (!cancel.signal.aborted) setResult(data);
    }).catch(error => {
      if (!cancel.signal.aborted) setError(error.message);
    });
    return () => cancel.abort();
  }, [date, path]);

  function resetPages() {
    setPage(1);
    setCursors([]);
  }

  function selectDay(day: string) {
    if (!day) return;
    setDate(day);
    resetPages();
  }

  function changeTimezone(event: FormEvent) {
    event.preventDefault();
    try {
      const next = zoneInput.trim();
      calendarDate(new Date(), next);
      setZone(next);
      setZoneError("");
      resetPages();
    } catch (error) {
      setZoneError((error as Error).message);
    }
  }

  const days: string[] = [];
  if (result) {
    for (let date = result.first; date <= result.last; date = moveCalendarDate(date, "day", 1)) days.push(date);
  }
  const groups = new Map<string, CalendarEvent[]>();
  for (const event of result?.events ?? []) {
    const date = calendarDate(event.at, zone);
    const items = groups.get(date) ?? [];
    items.push(event);
    groups.set(date, items);
  }
  const names = new Map(result?.connections.map(item => [item.id, item.name]));
  const time = new Intl.DateTimeFormat(undefined, {hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short", timeZone: zone});
  const grid = view !== "day";
  const unavailable = result?.connections.filter(connection => connection.unavailable) ?? [];
  const monthPadding = view === "month" && result ? (new Date(result.first + "T00:00:00Z").getUTCDay() + 6) % 7 : 0;
  const next = result ? eventCursor(result.events) : undefined;
  return <Card className="min-w-0 space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Calendar period">
        {modes.map(mode => <button key={mode} className={secondaryButton} type="button" aria-pressed={view === mode}
          onClick={() => {setView(mode); resetPages();}}>{mode[0].toUpperCase() + mode.slice(1)}</button>)}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <button className={secondaryButton} type="button" aria-label="Previous period" disabled={!date}
          onClick={() => selectDay(moveCalendarDate(date, view, -1))}><ChevronLeft size={16} aria-hidden="true"/></button>
        <label className="grid gap-1">Calendar date
          <input className={field} type="date" min="1971-01-01" max="9997-12-31" value={date} onChange={event => selectDay(event.target.value)}/>
        </label>
        <button className={secondaryButton} type="button" aria-label="Next period" disabled={!date}
          onClick={() => selectDay(moveCalendarDate(date, view, 1))}><ChevronRight size={16} aria-hidden="true"/></button>
        <button className={secondaryButton} type="button" onClick={() => selectDay(calendarDate(new Date(), zone))}>Today</button>
      </div>
    </div>
    <div className="flex flex-wrap items-end gap-3">
      <form className="flex flex-wrap items-end gap-2" onSubmit={changeTimezone}>
        <label className="grid gap-1">Timezone<input className={field} value={zoneInput} maxLength={100}
          onChange={event => setZoneInput(event.target.value)} required/></label>
        <button type="submit" className={secondaryButton}>Apply timezone</button>
      </form>
      <div className="grid min-w-0 gap-1">
        <label htmlFor="calendar-connection">Connection</label>
        <select id="calendar-connection" className={field} value={database}
          onChange={event => {setDatabase(event.target.value); resetPages();}}>
          <option value="">All connections</option>
          {connections.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </div>
    </div>
    {zoneError && <p role="alert" className="notice notice-error">{zoneError}</p>}
    {error ? <p role="alert" className="notice notice-error">{error}</p> : !result ? <p role="status">Loading calendar…</p> : <>
      <h2 className="font-semibold"><time dateTime={result.first}>{formatDate.format(new Date(result.first + "T00:00:00Z"))}</time>
        {result.last !== result.first && <> – <time dateTime={result.last}>{formatDate.format(new Date(result.last + "T00:00:00Z"))}</time></>}</h2>
      {unavailable.length > 0 && <p role="status" className="notice">
        Calendar details unavailable for {unavailable.map(item => item.name).join(", ")}.
      </p>}
      {result.events.length === 0 && (unavailable.length === 0 ? <p>No backup runs in this period.</p> :
        unavailable.length < result.connections.length && <p>No runs reported by available connections.</p>)}
      <ol aria-label="Calendar days" className={grid ? "grid gap-2 sm:grid-cols-7" : "grid gap-2"}>
        {grid && weekdays.map(day => <li key={day} aria-hidden="true" className="hidden text-sm text-raft-muted sm:block">{day}</li>)}
        {Array.from({length: monthPadding}, (_, index) => <li key={"empty-" + index} aria-hidden="true" className="hidden sm:block"/>)}
        {days.map(day => <li key={day} className="min-w-0 rounded-md border border-raft-line p-2">
          <time dateTime={day} className="block font-semibold"><span className={grid ? "sm:hidden" : ""}>
            {formatDate.format(new Date(day + "T00:00:00Z"))}</span>{grid && <span className="hidden sm:inline">{Number(day.slice(-2))}</span>}
          </time>
          <ul className="space-y-2">
            {groups.get(day)?.map(event => <li key={event.database + ":" + event.id} className="border-t border-raft-line pt-2 text-sm">
              <time dateTime={event.at}>{time.format(new Date(event.at))}</time>
              <strong className={"block " + statusStyles[event.status]}>{labels[event.status]}</strong>
              <span className="block break-words">{names.get(event.database)}</span>
              {event.recorded && <div className="flex flex-wrap gap-x-2">
                <a className="underline" aria-label={"Execution details: " + event.id}
                  href={databaseURL("/api/backup", event.database, {id: event.id})}>Details</a>
                {event.status === "succeeded" && <a className="underline" aria-label={"Recovery and manifest: " + event.id}
                  href={"#recovery?" + new URLSearchParams({database: event.database, backup: event.id})}>Recovery</a>}
              </div>}
            </li>)}
          </ul>
        </li>)}
      </ol>
      <div className="flex flex-wrap gap-2">
        {!database && result.pageCount > 1 && <>
          <button type="button" className={secondaryButton} disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous connections</button>
          <button type="button" className={secondaryButton} disabled={page >= result.pageCount} onClick={() => setPage(page + 1)}>Next connections</button>
        </>}
        {!database && result.connections.filter(item => item.more).map(item =>
          <button key={item.id} type="button" className={secondaryButton} onClick={() => {setDatabase(item.id); resetPages();}}>
            More runs for {item.name}</button>)}
        {database && cursors.length > 0 && <button type="button" className={secondaryButton}
          onClick={() => setCursors(cursors.slice(0, -1))}>Previous runs</button>}
        {database && next && result.connections[0]?.more && <button type="button" className={secondaryButton}
          onClick={() => setCursors([...cursors, next])}>Next runs</button>}
      </div>
    </>}
  </Card>;
}
