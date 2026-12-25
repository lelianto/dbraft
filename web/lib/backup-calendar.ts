export type CalendarView = "day" | "week" | "month";
export type CalendarStatus = "scheduled" | "succeeded" | "failed" | "running" | "missed";
export type CalendarEvent = {database: string; id: string; at: string; status: CalendarStatus; recorded: boolean};
type CalendarConnection = {id: string; name: string; more: boolean; unavailable?: boolean};
type CalendarRange = {first: string; last: string; from: string; to: string};
export type CalendarResponse = CalendarRange & {
  events: CalendarEvent[];
  connections: (CalendarConnection & {unavailable: boolean})[];
  pageCount: number;
};

const day = 86_400_000;
const asDate = (value: Date) => value.toISOString().slice(0, 10);
function parseDate(value: string): Date {
  const date = new Date(value + "T00:00:00Z");
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(date.valueOf()) || asDate(date) !== value ||
      date.getUTCFullYear() < 1970 || date.getUTCFullYear() > 9998) throw new RangeError("Enter a valid calendar date.");
  return date;
}

function dateFormatter(zone: string) {
  if (!zone || zone.length > 100 || /^[+-]/.test(zone)) throw new RangeError("Enter an IANA calendar timezone.");
  try {
    return new Intl.DateTimeFormat("en", {timeZone: zone, calendar: "iso8601", numberingSystem: "latn",
      year: "numeric", month: "2-digit", day: "2-digit"});
  } catch {
    throw new RangeError("Enter an IANA calendar timezone.");
  }
}

function formattedDate(formatter: Intl.DateTimeFormat, instant: Date | number) {
  const parts = formatter.formatToParts(instant);
  const value = (type: string) => parts.find(part => part.type === type)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

export function calendarDate(instant: Date | string, zone: string) {
  return formattedDate(dateFormatter(zone), new Date(instant));
}

function addDays(date: Date, amount: number) {
  return new Date(date.valueOf() + amount * day);
}

function anchored(date: Date, view: CalendarView) {
  if (view === "week") return addDays(date, -((date.getUTCDay() + 6) % 7));
  if (view === "month") return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  return date;
}

export function moveCalendarDate(value: string, view: CalendarView, step: number) {
  const first = anchored(parseDate(value), view);
  if (view === "month") return asDate(new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + step, 1)));
  return asDate(addDays(first, step * (view === "week" ? 7 : 1)));
}

export function calendarRange(value: string, view: string, zone: string): CalendarRange {
  if (view !== "day" && view !== "week" && view !== "month") throw new RangeError("Choose day, week, or month.");
  const formatter = dateFormatter(zone);
  const offsets = new Intl.DateTimeFormat("en", {timeZone: zone, timeZoneName: "longOffset"});
  const start = anchored(parseDate(value), view);
  const end = parseDate(moveCalendarDate(value, view, 1));
  function midnight(date: Date, last = false) {
    const target = asDate(date);
    const wallTime = date.valueOf();
    let low = wallTime - 2 * day;
    let high = wallTime + 2 * day;
    // A skipped midnight may have no exact wall-clock match.
    const probes = [low, high];
    while (high - low > 1) {
      const middle = low + Math.floor((high - low) / 2);
      if (formattedDate(formatter, middle) < target) low = middle;
      else high = middle;
    }
    const candidates = [high];
    // When a rollback crosses into the previous date, both offsets can have a midnight.
    for (const probe of probes) {
      const name = offsets.formatToParts(probe).find(part => part.type === "timeZoneName")?.value;
      const offset = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(name ?? "");
      if (!offset && name !== "GMT") continue;
      const seconds = offset ? (offset[1] === "-" ? -1 : 1) *
        (Number(offset[2]) * 3600 + Number(offset[3]) * 60 + Number(offset[4] ?? 0)) : 0;
      const at = wallTime - seconds * 1000;
      if (formattedDate(formatter, at - 1) < target && formattedDate(formatter, at) >= target) candidates.push(at);
    }
    return new Date(last ? Math.max(...candidates) : Math.min(...candidates)).toISOString();
  }
  return {from: midnight(start), to: midnight(end, true), first: asDate(start), last: asDate(addDays(end, -1))};
}

export const validCalendarID = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);

const statuses = new Set(["scheduled", "succeeded", "failed", "running", "missed"]);

export function calendarResult(range: CalendarRange, sources: (CalendarConnection & {items: unknown[]})[], timezone = "UTC") {
  const from = Date.parse(range.from);
  const to = Date.parse(range.to);
  const formatter = dateFormatter(timezone);
  const events = sources.flatMap(source => source.items.flatMap((value): CalendarEvent[] => {
    if (!value || typeof value !== "object") return [];
    const {ID, At, Status, Recorded} = value as Record<string, unknown>;
    const instant = typeof At === "string" ? Date.parse(At) : NaN;
    if (!validCalendarID(ID) || typeof At !== "string" || !Number.isFinite(instant) || instant < from || instant >= to ||
        typeof Status !== "string" || !statuses.has(Status) || typeof Recorded !== "boolean" ||
        Recorded !== (Status !== "scheduled" && Status !== "missed")) return [];
    const day = formattedDate(formatter, instant);
    if (day < range.first || day > range.last) return [];
    return [{database: source.id, id: ID, at: At, status: Status as CalendarStatus, recorded: Recorded}];
  })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.database.localeCompare(b.database));
  return {events, connections: sources.map(({id, name, more, unavailable}) => ({id, name, more, unavailable: !!unavailable}))};
}
