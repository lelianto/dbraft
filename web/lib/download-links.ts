import {createHash, randomBytes} from "node:crypto";
import {mkdirSync} from "node:fs";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {dbraftEnv} from "./env";
import {RequestError} from "./request-error";
import {currentWorkspace} from "./workspace-context";

export type DownloadArtifact = "manifest" | "encrypted-archive";

export type IssuedDownloadLink = {
  token: string;
  databaseId: string;
  backupId: string;
  artifact: DownloadArtifact;
  expiresAt: string;
  maxDownloads: number;
};

export type ConsumedDownloadLink = {
  databaseId: string;
  backupId: string;
  artifact: DownloadArtifact;
  downloads: number;
  maxDownloads: number;
};

const backupIdPattern = /^[A-Za-z0-9_-]{1,100}$/;
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;

function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function openLinkStore() {
  const dir = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!dir) throw new RequestError(503, "Download link storage is unavailable.");
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const db = new DatabaseSync(join(dir, "download-links.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS download_links (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        database_id TEXT NOT NULL,
        backup_id TEXT NOT NULL,
        artifact TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        max_downloads INTEGER NOT NULL,
        downloads INTEGER NOT NULL DEFAULT 0
      )`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function issueDownloadLink(input: {
  databaseId: string;
  backupId: string;
  artifact: unknown;
  ttlSeconds?: unknown;
  maxDownloads?: unknown;
}): IssuedDownloadLink {
  if (!backupIdPattern.test(input.backupId)) {
    throw new RequestError(400, "Invalid backup ID.");
  }
  if (input.artifact !== "manifest" && input.artifact !== "encrypted-archive") {
    throw new RequestError(400, "Download links support only encrypted manifests or encrypted archives.");
  }
  const ttl = input.ttlSeconds === undefined ? 300 : Number(input.ttlSeconds);
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 900) {
    throw new RequestError(400, "Set a link expiry between 1 and 900 seconds.");
  }
  const maxDownloads = input.maxDownloads === undefined ? 1 : Number(input.maxDownloads);
  if (!Number.isSafeInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 5) {
    throw new RequestError(400, "Set a maximum download count between 1 and 5.");
  }

  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  const expiresAtMs = now + ttl * 1000;
  const workspaceId = currentWorkspace() ?? "default";

  const db = openLinkStore();
  try {
    // Prune expired links opportunistically.
    db.prepare("DELETE FROM download_links WHERE expires_at <= ?").run(now);
    db.prepare(`INSERT INTO download_links(token_hash,workspace_id,database_id,backup_id,artifact,created_at,expires_at,max_downloads,downloads)
      VALUES(?,?,?,?,?,?,?,?,0)`)
      .run(tokenHash(token), workspaceId, input.databaseId, input.backupId, input.artifact, new Date(now).toISOString(), expiresAtMs, maxDownloads);
  } finally {
    db.close();
  }

  return {
    token,
    databaseId: input.databaseId,
    backupId: input.backupId,
    artifact: input.artifact,
    expiresAt: new Date(expiresAtMs).toISOString(),
    maxDownloads,
  };
}

export function consumeDownloadLink(token: string | null, expectedDatabaseId: string, beforeConsume: (backupId: string) => void): ConsumedDownloadLink {
  if (!token || !tokenPattern.test(token)) {
    throw new RequestError(404, "Download link is invalid or unavailable.");
  }
  const workspaceId = currentWorkspace() ?? "default";
  const hash = tokenHash(token);
  const now = Date.now();

  const db = openLinkStore();
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare(`SELECT workspace_id,database_id,backup_id,artifact,expires_at,max_downloads,downloads
        FROM download_links WHERE token_hash=?`).get(hash) as {
          workspace_id: string;
          database_id: string;
          backup_id: string;
          artifact: string;
          expires_at: number;
          max_downloads: number;
          downloads: number;
        } | undefined;

      if (!row || row.workspace_id !== workspaceId || row.database_id !== expectedDatabaseId) {
        db.exec("ROLLBACK");
        throw new RequestError(404, "Download link is invalid or unavailable.");
      }
      if (row.expires_at <= now) {
        db.prepare("DELETE FROM download_links WHERE token_hash=?").run(hash);
        db.exec("COMMIT");
        throw new RequestError(410, "Download link has expired.");
      }
      if (row.downloads >= row.max_downloads) {
        db.exec("ROLLBACK");
        throw new RequestError(410, "Download link has reached its download limit.");
      }
      if (row.artifact !== "manifest" && row.artifact !== "encrypted-archive") {
        throw new RequestError(400, "Unsupported download artifact.");
      }
      beforeConsume(row.backup_id);
      const nextDownloads = row.downloads + 1;
      db.prepare("UPDATE download_links SET downloads=? WHERE token_hash=?").run(nextDownloads, hash);
      db.exec("COMMIT");
      return {
        databaseId: row.database_id,
        backupId: row.backup_id,
        artifact: row.artifact,
        downloads: nextDownloads,
        maxDownloads: row.max_downloads,
      };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  } finally {
    db.close();
  }
}
