import {dbraftEnv} from "./env";
import {NextRequest, NextResponse} from "next/server";
import {recordAudit} from "./audit";
import {Database, RequestError} from "./databases";
import {managedWorkerOrigin} from "./managed-worker";

export function json(value: unknown, status = 200) {
  return NextResponse.json(value, {status, headers: {"Cache-Control": "no-store"}});
}

export function failure(error: unknown, message: string, status = 503) {
  return error instanceof RequestError ? json({error: error.message}, error.status) : json({error: message}, status);
}

export function checkOrigin(req: NextRequest, action: "manage" | "run") {
  const origin = dbraftEnv("DASHBOARD_ORIGIN", "DASHBOARD_ORIGIN");
  if (!origin || req.headers.get("origin") !== origin || req.headers.get("x-backup-action") !== action) {
    recordAudit("auth.origin_denied", req.nextUrl.pathname, `expectedAction=${action}`, "denied");
    throw new RequestError(403, "Invalid origin");
  }
}

export async function readBody(req: NextRequest): Promise<Record<string, unknown>> {
  const maximum = 96 * 1024;
  if (Number(req.headers.get("content-length")) > maximum) throw new RequestError(413, "Request body exceeds the size limit");
  const reader = req.body?.getReader();
  if (!reader) throw new RequestError(400, "Invalid request body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maximum) {
        void reader.cancel().catch(() => {});
        throw new RequestError(413, "Request body exceeds the size limit");
      }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw Error();
    return body;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "Invalid request body");
  } finally {
    reader.releaseLock();
  }
}

export async function workerManagement(db: Database, path: string, method = "GET", body?: object, signal?: AbortSignal) {
  if (!db.managementToken) throw new RequestError(503, "Worker management is unavailable");
  const origin = db.managed ? await managedWorkerOrigin(db.managed) : db.workerOrigin;
  const deadline = AbortSignal.timeout(method !== "POST" ? 20_000 : path.startsWith("integrity/scan") ? 1_805_000 : 305_000);
  return fetch(origin + "/manage/" + path, {
    method,
    headers: {Authorization: "Bearer " + db.managementToken, ...(body && {"Content-Type": "application/json"})},
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
}

export async function workerExecution(db: Database, method: string, id: string, timeoutSeconds?: number, signal?: AbortSignal) {
  if (!db.workerToken) throw new RequestError(503, "Worker not configured");
  const origin = db.managed ? await managedWorkerOrigin(db.managed) : db.workerOrigin;
  const deadline = AbortSignal.timeout(method === "POST" ? ((timeoutSeconds ?? 1800) + 60) * 1000 : 15_000);
  return fetch(origin + "/backup", {
    method,
    headers: {Authorization: "Bearer " + db.workerToken, "Idempotency-Key": id,
      ...(timeoutSeconds !== undefined ? {"X-DBRaft-Timeout-Seconds": String(timeoutSeconds)} : {})},
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
}
