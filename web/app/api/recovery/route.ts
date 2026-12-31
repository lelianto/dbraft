import {execFile as execFileCb} from "node:child_process";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {workspaceRoute} from "../../../lib/google-workspace-auth";
import {NextRequest, NextResponse} from "next/server";
import {recordAudit} from "../../../lib/audit";
import {databaseFor, RequestError} from "../../../lib/databases";
import {dbraftBinary} from "../../../lib/managed-worker";
import {checkOrigin, failure, json, readBody, workerManagement} from "../../../lib/management-http";

const execFile = promisify(execFileCb);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function getWorkspace(req: NextRequest) {
  try {
    const db = databaseFor(req.nextUrl.searchParams.get("database"));
    if (req.nextUrl.searchParams.get("view") === "drills") {
      if (db.managed) return json({runs: [], lastSuccess: null});
      const response = await workerManagement(db, "restore-drills");
      if (response.status === 404) return json({runs: [], lastSuccess: null});
      if (!response.ok) return json({error: "Restore drill history unavailable"}, 503);
      return json(await response.json());
    }
    const response = await workerManagement(db, "recovery");
    if (!response.ok) throw Error("Recovery inventory unavailable");
    const {items} = await response.json();
    if (!(Array.isArray(items) && items.every(id => typeof id === "string"))) throw Error("Invalid recovery inventory");
    return json({items});
  } catch (error) {
    return failure(error, "Recovery inventory unavailable");
  }
}

async function postWorkspace(req: NextRequest) {
  try {
    checkOrigin(req, "manage");
    const db = databaseFor(req.nextUrl.searchParams.get("database"));
    const {id, action} = await readBody(req);
    if ((action !== "verify" && action !== "recovery-kit") || typeof id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
      throw new RequestError(400, "Invalid recovery request");
    }
    const response = await workerManagement(db, "recovery?id=" + encodeURIComponent(id), "POST");
    if (response.status === 422) throw new RequestError(422, "Backup could not be verified");
    if (!response.ok) throw Error("Verification unavailable");
    const verified = await response.json();
    if (action === "verify") {
      recordAudit("recovery.verify", db.id, `id=${id}`);
      return json(verified);
    }

    const workDir = await mkdtemp(join(tmpdir(), "dbraft-kit-"));
    try {
      const manifestFile = join(workDir, `${id}.age.json`);
      const kitFile = join(workDir, `dbraft-recovery-kit-${id}.zip`);
      await writeFile(manifestFile, JSON.stringify(verified.manifest, null, 2), {mode: 0o600});
      await execFile(dbraftBinary(), [
        "recovery-kit",
        "-manifest", manifestFile,
        "-output", kitFile,
        "-engine", db.type,
        "-id", id,
      ], {timeout: 15_000});
      const bytes = await readFile(kitFile);
      recordAudit("recovery.kit", db.id, `id=${id}`);
      return new NextResponse(bytes, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="dbraft-recovery-kit-${id}.zip"`,
          "Cache-Control": "no-store",
        },
      });
    } finally {
      await rm(workDir, {recursive: true, force: true});
    }
  } catch (error) {
    return failure(error, "Recovery verification unavailable");
  }
}

export const GET = workspaceRoute(getWorkspace);

export const POST = workspaceRoute(postWorkspace);
