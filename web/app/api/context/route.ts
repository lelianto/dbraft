import {execFile} from "node:child_process";
import {lstat} from "node:fs/promises";
import {homedir} from "node:os";
import {isAbsolute, join} from "node:path";
import {promisify} from "node:util";
import type {NextRequest} from "next/server";
import {dbraftEnv} from "../../../lib/env";
import {workspaceRoute} from "../../../lib/google-workspace-auth";
import {serverToolEnv} from "../../../lib/managed-tools";
import {dbraftBinary} from "../../../lib/managed-worker";
import {checkOrigin, failure, json, readBody} from "../../../lib/management-http";
import {RequestError} from "../../../lib/request-error";
import {googleWorkspaces} from "../../../lib/workspace-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const exec = promisify(execFile);
const opaqueID = /^[a-f0-9]{32}$/;
const pageSize = 24;

function contextRoot() {
  if (googleWorkspaces()) {
    const workspace = dbraftEnv("MANAGEMENT_STATE_DIR");
    if (!workspace || !isAbsolute(workspace)) throw new RequestError(503, "Workspace context storage is unavailable.");
    return join(workspace, "context");
  }
  const home = process.platform === "darwin" ? join(homedir(), "Library", "Application Support") :
    process.platform === "win32" ? process.env.APPDATA : process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const root = dbraftEnv("CONTEXT_DIR") || (home && join(home, "dbraft-context"));
  if (!root || !isAbsolute(root)) throw new RequestError(503, "The dashboard context store needs an absolute directory.");
  return root;
}

function contextID(value: unknown, label: string) {
  if (typeof value !== "string" || !opaqueID.test(value)) throw new RequestError(400, `Invalid ${label}.`);
  return value;
}

async function checkProject(root: string, project: string) {
  const directory = await lstat(join(root, project)).catch(error => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (!directory?.isDirectory()) throw new RequestError(404, "Context project not found.");
}

async function contextCommand(req: NextRequest, root: string, args: string[]) {
  try {
    const {stdout} = await exec(dbraftBinary(), ["context", ...args, "-timeout", "8s"], {
      env: {...serverToolEnv(), DBRAFT_CONTEXT_DIR: root},
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]),
      maxBuffer: 4 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new RequestError(503, "A DBRaft binary with Context Timeline support is required on the dashboard host.");
    }
    throw new RequestError(422, "Could not read the saved context. Check that it exists and the context store is private.");
  }
}

export const GET = workspaceRoute(async (req: NextRequest) => {
  try {
    const root = contextRoot();
    const params = req.nextUrl.searchParams;
    const view = params.get("view") ?? "projects";
    if (view === "projects") return json(await contextCommand(req, root, ["projects"]));
    const project = contextID(params.get("project"), "project ID");
    await checkProject(root, project);
    if (view === "timeline") {
      const args = ["timeline", "-project", project, "-limit", String(pageSize)];
      const page = params.get("offset") ?? "0";
      const source = params.get("source");
      const month = params.get("month");
      if (!/^\d{1,7}$/.test(page)) throw new RequestError(400, "Invalid timeline offset.");
      args.push("-offset", String(Number(page)));
      if (source) {
        if (source !== "codex" && source !== "claude-code" && source !== "local-run") throw new RequestError(400, "Invalid context source.");
        args.push("-source", source);
      }
      if (month) {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new RequestError(400, "Invalid month.");
        args.push("-month", month);
      }
      return json(await contextCommand(req, root, args));
    }
    if (view !== "evidence" && view !== "handoff") throw new RequestError(400, "Unknown context view.");
    const checkpoint = contextID(params.get("checkpoint"), "checkpoint ID");
    if (view === "evidence") {
      const args = ["show", "-project", project, "-checkpoint", checkpoint];
      if (params.has("event")) args.push("-event", contextID(params.get("event"), "event ID"));
      return json(await contextCommand(req, root, args));
    }
    const target = params.get("target");
    const mode = params.get("mode") ?? "continue";
    if ((target !== "codex" && target !== "claude-code") || (mode !== "continue" && mode !== "review")) {
      throw new RequestError(400, "Invalid handoff target or mode.");
    }
    return json(await contextCommand(req, root, ["preview", "-project", project, "-checkpoint", checkpoint, "-target", target, "-mode", mode]));
  } catch (error) {
    return failure(error, "Context Timeline is unavailable.");
  }
});

export const POST = workspaceRoute(async (req: NextRequest) => {
  try {
    checkOrigin(req, "manage");
    const body = await readBody(req);
    const project = contextID(body.project, "project ID");
    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (!query || Buffer.byteLength(query) > 256 || query.includes("\0")) throw new RequestError(400, "Enter up to 256 bytes of search text.");
    const root = contextRoot();
    await checkProject(root, project);
    return json(await contextCommand(req, root, ["search", "-project", project, "-query=" + query, "-limit", "24"]));
  } catch (error) {
    return failure(error, "Context search is unavailable.");
  }
});
