import {spawn} from "node:child_process";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {NextRequest, NextResponse} from "next/server";
import {recordAudit} from "../../../../lib/audit";
import {databaseFor, RequestError} from "../../../../lib/databases";
import {consumeDownloadLink} from "../../../../lib/download-links";
import {workspaceRoute} from "../../../../lib/google-workspace-auth";
import {backupEnv} from "../../../../lib/managed-worker";
import {failure, workerManagement} from "../../../../lib/management-http";
import {BackupInUseError, holdBackup} from "../../../../lib/backup-leases";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxDirectArchiveBytes = 2 * 1024 * 1024 * 1024; // 2 GiB safety cap

async function getWorkspace(req: NextRequest) {
  const databaseParam = req.nextUrl.searchParams.get("database");
  const token = req.nextUrl.searchParams.get("token");
  let db;
  try {
    db = databaseFor(databaseParam);
  } catch (error) {
    return failure(error, "Download unavailable");
  }

  let consumed;
  let release: (() => void) | undefined;
  try {
    consumed = consumeDownloadLink(token, db.id, backupId => {release = holdBackup(db.id, backupId);});
  } catch (error) {
    release?.();
    if (error instanceof BackupInUseError) return failure(new RequestError(409, error.message), "Download link unavailable");
    recordAudit("recovery.link.denied", db.id, error instanceof RequestError ? error.message : "Invalid link");
    return failure(error, "Download link unavailable");
  }

  try {
    const verifyRes = await workerManagement(db, "recovery?id=" + encodeURIComponent(consumed.backupId), "POST");
    if (verifyRes.status === 422) throw new RequestError(422, "Backup could not be verified.");
    if (!verifyRes.ok) throw new RequestError(503, "Backup verification is unavailable.");
    const verified = await verifyRes.json();

    if (consumed.artifact === "manifest") {
      recordAudit("recovery.link.download", db.id, `id=${consumed.backupId} artifact=manifest count=${consumed.downloads}/${consumed.maxDownloads}`);
      return new NextResponse(JSON.stringify(verified.manifest, null, 2), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Disposition": `attachment; filename="${consumed.backupId}.age.json"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-DBRaft-Artifact": "encrypted-manifest",
        },
      });
    }

    const remotePath = typeof verified?.manifest?.Path === "string" ? verified.manifest.Path : "";
    const expectedBytes = typeof verified?.manifest?.Bytes === "number" ? verified.manifest.Bytes : 0;
    if (!remotePath || expectedBytes <= 0 || expectedBytes > maxDirectArchiveBytes) {
      throw new RequestError(422, "Encrypted archive size or location is invalid.");
    }

    const tempDir = db.managed ? await mkdtemp(join(tmpdir(), "dbraft-dl-")) : undefined;
    try {
      const env = db.managed && tempDir ? await backupEnv(db.managed, tempDir) : {...process.env};
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(15 * 60_000)]);
      const child = spawn("rclone", ["cat", "--", remotePath], {
        env,
        signal,
        stdio: ["ignore", "pipe", "ignore"],
      });

      const releaseStream = release;
      child.once("close", () => {
        releaseStream?.();
        if (tempDir) void rm(tempDir, {recursive: true, force: true}).catch(() => {});
      });
      // An abort can emit error before the process exits. Keep the lease until close.
      child.on("error", () => {});
      release = undefined;

      recordAudit("recovery.link.download", db.id, `id=${consumed.backupId} artifact=encrypted-archive count=${consumed.downloads}/${consumed.maxDownloads}`);
      const webStream = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
      return new NextResponse(webStream, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(expectedBytes),
          "Content-Disposition": `attachment; filename="${consumed.backupId}.age"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-DBRaft-Artifact": "encrypted-archive",
        },
      });
    } catch (error) {
      if (tempDir) await rm(tempDir, {recursive: true, force: true}).catch(() => {});
      throw error;
    }
  } catch (error) {
    return failure(error, "Encrypted backup download unavailable");
  } finally {
    release?.();
  }
}

export const GET = workspaceRoute(getWorkspace);
