import type {NextRequest} from "next/server";
import {sanitize} from "../../../lib/audit";
import {calendarDate, calendarRange, calendarResult, validCalendarID} from "../../../lib/backup-calendar";
import {databases, RequestError} from "../../../lib/databases";
import {workspaceRoute} from "../../../lib/google-workspace-auth";
import {failure, json, workerManagement} from "../../../lib/management-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const connectionsPerPage = 6;

export const GET = workspaceRoute(async (req: NextRequest) => {
  try {
    const query = req.nextUrl.searchParams;
    const zone = query.get("timezone") ?? "UTC";
    const date = query.get("date") ?? calendarDate(new Date(), zone);
    const range = calendarRange(date, query.get("view") ?? "month", zone);
    const id = query.get("database");
    const after = query.get("after");
    const afterID = query.get("afterId");
    const page = Number(query.get("page") ?? "1");
    if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) throw new RequestError(400, "Invalid connection page.");
    if ((after !== null || afterID !== null) &&
        (!id || !after || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(after) ||
        !Number.isFinite(Date.parse(after)) || Date.parse(after) < Date.parse(range.from) ||
        Date.parse(after) >= Date.parse(range.to) || !validCalendarID(afterID))) {
      throw new RequestError(400, "Invalid calendar cursor.");
    }
    const all = databases().sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const scoped = id === null ? all : all.filter(db => db.id === id);
    if (id !== null && scoped.length === 0) throw new RequestError(404, "Unknown database.");
    const pageCount = Math.max(1, Math.ceil(scoped.length / connectionsPerPage));
    const timezone = new Intl.DateTimeFormat("en", {timeZone: zone}).resolvedOptions().timeZone;
    const workerQuery = new URLSearchParams({from: range.from, to: range.to, first: range.first, last: range.last, timezone});
    if (after && afterID) {
      workerQuery.set("after", after);
      workerQuery.set("afterId", afterID);
    }
    const sources = await Promise.all(scoped.slice((page - 1) * connectionsPerPage, page * connectionsPerPage).map(async db => {
      const reference = {id: db.id, name: sanitize(db.name, 100), items: [], more: false};
      if (range.from === range.to || (db.managed && !db.managed.storage)) return reference;
      try {
        const response = await workerManagement(db, "calendar?" + workerQuery, "GET", undefined, req.signal);
        if (!response.ok) {
          await response.body?.cancel();
          return {...reference, unavailable: true};
        }
        const {items, more} = await response.json();
        if (!Array.isArray(items) || items.length > 25 || typeof more !== "boolean") throw Error("Invalid worker calendar");
        return {...reference, items, more};
      } catch {
        return {...reference, unavailable: true};
      }
    }));
    return json({...range, ...calendarResult(range, sources, timezone), pageCount});
  } catch (error) {
    if (error instanceof RangeError) return json({error: error.message}, 400);
    return failure(error, "Calendar is unavailable.");
  }
});
