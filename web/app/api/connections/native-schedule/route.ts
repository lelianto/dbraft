import {workspaceRoute} from "../../../../lib/google-workspace-auth";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {NextRequest} from "next/server";
import {getManagedConnection, updateManagedConnection, type ManagedConnection, type NativeSchedule} from "../../../../lib/managed-connections";
import {checkOrigin, failure, json, readBody} from "../../../../lib/management-http";
import {serverToolEnv} from "../../../../lib/managed-tools";
import {changeManagedWorker, dbraftBinary, managedWorkerOrigin} from "../../../../lib/managed-worker";
import {recordAudit} from "../../../../lib/audit";
import {RequestError} from "../../../../lib/request-error";

const exec = promisify(execFile);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Preview = {expression: string; nextRuns: string[]};

function connectionFor(req: NextRequest) {
  return getManagedConnection(req.nextUrl.searchParams.get("database") || "");
}

async function status(connection: ManagedConnection, signal: AbortSignal, preview?: Preview) {
  const result = {schedule: connection.nativeSchedule ?? null, storageReady: !!connection.storage, workerReady: false,
    items: [] as {ID: string; Status: string; Started: string; Trigger?: string}[], nextRuns: preview?.nextRuns ?? []};
  if (!connection.storage) return result;
  const schedule = result.schedule;
  const next = !preview && schedule?.kind === "cron" && schedule.preset
    ? previewSchedule(["-preview", "-cron", schedule.expression, "-timezone", schedule.timezone], signal).catch(() => undefined)
    : undefined;
  try {
    const origin = await managedWorkerOrigin(connection);
    const history = await fetch(origin + "/manage/history", {headers: {Authorization: "Bearer " + connection.managementToken},
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5_000)});
    if (history.ok) {
      result.items = (await history.json() as typeof result.items)
        .filter(item => item.Trigger === "local_schedule")
        .sort((a, b) => Date.parse(b.Started) - Date.parse(a.Started)).slice(0, 6);
      result.workerReady = true;
    } else await history.body?.cancel();
  } catch {
    // The supervisor retries a worker with a saved schedule.
  }
  if (next) result.nextRuns = (await next)?.nextRuns ?? [];
  return result;
}

function validateSchedule(args: string[], signal: AbortSignal) {
  return exec(dbraftBinary(), ["check-schedule", ...args], {env: serverToolEnv(), signal, timeout: 5000, maxBuffer: 8192});
}

async function previewSchedule(args: string[], signal: AbortSignal): Promise<Preview> {
  const {stdout} = await validateSchedule(args, signal);
  const data = JSON.parse(stdout) as Preview;
  if (typeof data.expression !== "string" || !Array.isArray(data.nextRuns) ||
      data.nextRuns.length === 0 || data.nextRuns.length > 3 ||
      data.nextRuns.some(run => typeof run !== "string" || !Number.isFinite(Date.parse(run)))) {
    throw Error("Invalid schedule preview");
  }
  return data;
}

function scheduleTimezone(value: unknown) {
  const timezone = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_+/-]{1,100}$/.test(timezone)) {
    throw new RequestError(400, "Enter an IANA timezone for cron, such as Asia/Jakarta.");
  }
  return timezone;
}

async function parsePreset(body: Record<string, unknown>, signal: AbortSignal) {
  const {preset, time, day, expression} = body;
  if (typeof preset !== "string" || !/^[a-z]{1,16}$/.test(preset) || expression !== undefined ||
      (time !== undefined && (typeof time !== "string" || !/^\d{2}:\d{2}$/.test(time))) ||
      (day !== undefined && (typeof day !== "string" || !/^(?:[A-Za-z]{3}|\d{1,2})$/.test(day)))) {
    throw new RequestError(400, "Select a schedule preset and enter its time in HH:MM format and day where required.");
  }
  const timezone = scheduleTimezone(body.timezone);
  const normalizedDay = day?.toUpperCase();
  const args = ["-preset", preset, "-timezone", timezone];
  if (time) args.push("-at", time);
  if (normalizedDay) args.push("-day", normalizedDay);
  let preview: Preview;
  try {
    preview = await previewSchedule(args, signal);
  } catch (error) {
    if ((error as {code?: unknown}).code !== 1) throw new RequestError(503, "Schedule validation is unavailable on this host.");
    throw new RequestError(400, "Enter a valid time, day, and IANA timezone for the selected schedule preset.");
  }
  const schedule: NativeSchedule = {kind: "cron", expression: preview.expression, timezone,
    preset: {name: preset, ...(time && {time}), ...(normalizedDay && {day: normalizedDay})}};
  return {schedule, preview};
}

async function parseSchedule(body: Record<string, unknown>, signal: AbortSignal): Promise<NativeSchedule | undefined> {
  if (body.kind === "off") return;
  const {kind, expression} = body;
  if (body.preset !== undefined || body.time !== undefined || body.day !== undefined) {
    throw new RequestError(400, "Choose either a schedule preset or a custom cron expression or interval.");
  }
  if ((kind !== "cron" && kind !== "interval") || typeof expression !== "string" ||
      !expression.trim() || expression.length > 200 || /[\p{Cc}]/u.test(expression)) {
    throw new RequestError(400, "Enter a cron expression or an interval.");
  }
  const value = expression.trim();
  const timezone = kind === "cron" ? scheduleTimezone(body.timezone) : "";
  const args = ["-" + kind, value];
  if (kind === "cron") args.push("-timezone", timezone);
  try {
    await validateSchedule(args, signal);
  } catch (error) {
    if ((error as {code?: unknown}).code !== 1) throw new RequestError(503, "Schedule validation is unavailable on this host.");
    throw new RequestError(400, kind === "cron" ? "Enter a valid cron expression and IANA timezone." : "Enter a Go duration of at least 1s, such as 30m.");
  }
  return kind === "cron" ? {kind, expression: value, timezone} : {kind, expression: value};
}

async function getWorkspace(req: NextRequest) {
  try {
    return json(await status(connectionFor(req), req.signal));
  } catch (error) {
    return failure(error, "Native scheduling is unavailable.");
  }
}

async function postWorkspace(req: NextRequest) {
  try {
    checkOrigin(req, "manage");
    const connection = connectionFor(req);
    const body = await readBody(req);
    const {schedule, preview} = body.kind === "preset" ? await parsePreset(body, req.signal) :
      {schedule: await parseSchedule(body, req.signal), preview: undefined};
    if (schedule && !connection.storage) throw new RequestError(409, "Set up a backup destination before enabling a schedule.");
    if (JSON.stringify(schedule) === JSON.stringify(connection.nativeSchedule)) return json(await status(connection, req.signal, preview));
    const saved = await changeManagedWorker(connection, () => updateManagedConnection(connection, {nativeSchedule: schedule}));
    recordAudit("schedule.update", connection.id, schedule ? `${schedule.kind}:${schedule.expression}` : "off");
    return json(await status(saved, req.signal, preview));
  } catch (error) {
    return failure(error, "Native schedule settings could not be saved.");
  }
}

export const GET = workspaceRoute(getWorkspace);

export const POST = workspaceRoute(postWorkspace);
