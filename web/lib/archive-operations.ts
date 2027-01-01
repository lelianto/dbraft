import {execFile, spawn} from "node:child_process";
import {createReadStream} from "node:fs";
import {mkdir, open, readFile, rm, writeFile} from "node:fs/promises";
import {basename, join} from "node:path";
import {Readable} from "node:stream";
import {promisify} from "node:util";
import {engineFamily, getManagedConnection, type ManagedConnection} from "./managed-connections";
import {connectionEnv, runMysqlClient, testConnection} from "./managed-tools";
import {backupEnv, dbraftBinary} from "./managed-worker";
import {mysqlClientArgs} from "./mysql-client";
import {RequestError} from "./request-error";
import {BackupInUseError, holdBackup} from "./backup-leases";

const exec = promisify(execFile);
const backupID = /^[A-Za-z0-9_-]{1,100}$/;
const activeRestores = new Set<string>();

function source(connection: ManagedConnection) {
  return connection.provider === "neon" ? "postgres" : connection.provider;
}

function archiveExtension(connection: ManagedConnection) {
  if (connection.provider === "mongo") return ".archive";
  if (connection.provider === "sqlite") return ".db";
  if (connection.provider === "mysql" || connection.provider === "mariadb") return ".sql";
  return ".dump";
}

export async function runTool(file: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal, errorMessage: string) {
  try {
    return (await exec(file, args, {env, signal, maxBuffer: 64 * 1024})).stdout.trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RequestError(503, "A required backup or restore tool is missing on the server.");
    throw new RequestError(422, errorMessage);
  }
}

async function manifestFile(dir: string, manifest: unknown) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new RequestError(400, "Select a local signed manifest.");
  const value = JSON.stringify(manifest);
  if (Buffer.byteLength(value) > 65536) throw new RequestError(400, "The manifest exceeds the size limit.");
  const path = join(dir, "archive-manifest.json");
  await writeFile(path, value, {mode: 0o600, flag: "wx"});
  return path;
}

export async function checkManagedBackup(connection: ManagedConnection, dir: string, signal: AbortSignal) {
  await testConnection(connection, signal);
  const env = await backupEnv(connection, dir);
  await runTool(dbraftBinary(), ["check-config", "-source", source(connection)], env, signal, "Encrypted backup configuration check failed.");
}

export async function verifyLocalManifest(connection: ManagedConnection, dir: string, manifest: unknown, signal: AbortSignal) {
  const path = await manifestFile(dir, manifest);
  await runTool(dbraftBinary(), ["verify", "-manifest", path], await backupEnv(connection, dir), signal,
    "The local manifest or its encrypted archive could not be verified.");
}

export async function localExport(connection: ManagedConnection, dir: string, signal: AbortSignal) {
  const file = join(dir, "backup" + archiveExtension(connection));
  await runTool(dbraftBinary(), [source(connection), "-output", file], await connectionEnv(connection, dir), signal,
    "Database export failed. Check backup role permissions and database connectivity.");
  return file;
}

async function archiveSelection(connection: ManagedConnection, dir: string, body: Record<string, unknown>) {
  const {identity, id, manifest} = body;
  if (typeof identity !== "string" || identity.length > 8192 || !identity.split(/\r?\n/).some(line => /^AGE-SECRET-KEY-1[A-Z0-9]{58}$/.test(line))) {
    throw new RequestError(400, "Provide the native age identity file used for this backup.");
  }
  if ((typeof id === "string") === !!manifest || (typeof id === "string" && !backupID.test(id))) {
    throw new RequestError(400, "Select a backup or provide a signed manifest.");
  }
  const selection = typeof id === "string" ? ["-id", id] : ["-manifest", await manifestFile(dir, manifest)];
  const identityPath = join(dir, "age-identity.txt");
  await writeFile(identityPath, identity, {mode: 0o600, flag: "wx"});
  return {args: [...selection, "-identity", identityPath], env: await backupEnv(connection, dir)};
}

async function recoverArchive(connection: ManagedConnection, dir: string, body: Record<string, unknown>, signal: AbortSignal, native = false) {
  const {args, env} = await archiveSelection(connection, dir, body);
  const path = join(dir, "recovered" + archiveExtension(connection));
  const family = engineFamily(connection.provider);
  const format = native && (family === "mongo" || family === "postgres") ? ["-native", family] : [];
  await runTool(dbraftBinary(), ["restore-archive", ...args, ...format, "-output", path], env, signal, "The archive could not be verified and decrypted.");
  return path;
}

/** The remote backup ID a restore or download reads, from its ID or its signed manifest path. */
function selectedBackup(body: Record<string, unknown>) {
  const {id, manifest} = body;
  if (typeof id === "string") return backupID.test(id) ? id : undefined;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
  // Go matches manifest fields case-insensitively. Reject ambiguous selections before using either spelling.
  const paths = Object.entries(manifest).filter(([field]) => field.toLowerCase() === "path");
  if (paths.length > 1) throw new RequestError(400, "The manifest must contain a single archive path.");
  const path = paths[0]?.[1];
  if (typeof path !== "string" || !path.endsWith(".age")) return undefined;
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf(":")) + 1, -".age".length);
  return backupID.test(name) ? name : undefined;
}

/** Stops retention from deleting the selected backup until the operation finishes. */
function leaseSelection(connection: ManagedConnection, body: Record<string, unknown>) {
  const id = selectedBackup(body);
  if (!id) return () => {};
  try {
    return holdBackup(connection.id, id);
  } catch (error) {
    if (error instanceof BackupInUseError) throw new RequestError(409, error.message);
    throw error;
  }
}

export async function downloadArchive(connection: ManagedConnection, dir: string, body: Record<string, unknown>, signal: AbortSignal) {
  const release = leaseSelection(connection, body);
  try {
    return await recoverArchive(connection, dir, body, signal);
  } finally {
    release();
  }
}

function databaseName(connection: ManagedConnection) {
  const pathname = decodeURIComponent(new URL(connection.url).pathname);
  return connection.provider === "sqlite" ? basename(pathname) : pathname.slice(1);
}

function databaseAddress(connection: ManagedConnection) {
  const url = new URL(connection.url);
  if (connection.provider === "sqlite") return JSON.stringify(["sqlite", decodeURIComponent(url.pathname)]);
  const defaultPort = connection.provider === "mongo" ? "27017" : (connection.provider === "mysql" || connection.provider === "mariadb") ? "3306" : "5432";
  return JSON.stringify([url.hostname, url.port || defaultPort, databaseName(connection)]);
}

/** Backups made with compression turned off hold a plain archive, which mongorestore rejects with --gzip. */
export async function isGzipFile(path: string) {
  const file = await open(path);
  try {
    const header = Buffer.alloc(2);
    const {bytesRead} = await file.read(header, 0, 2, 0);
    return bytesRead === 2 && header[0] === 0x1f && header[1] === 0x8b;
  } finally {
    await file.close();
  }
}

async function pipeFileToMysql(provider: "mysql" | "mariadb", args: string[], filePath: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const order = provider === "mariadb" ? ["mariadb", "mysql"] : ["mysql", "mariadb"];
  for (const bin of order) {
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(bin, args, {env, signal, stdio: ["pipe", "ignore", "ignore"]});
        const stream = createReadStream(filePath);
        stream.on("error", reject);
        child.on("error", reject);
        child.on("close", code => code === 0 ? resolve() : reject(Error("mysql restore failed")));
        stream.pipe(child.stdin);
      });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new RequestError(422, "MySQL/MariaDB restore failed. The isolated destination may contain partially restored data.");
    }
  }
  throw new RequestError(503, "A required MySQL/MariaDB client tool is missing on the server.");
}

const postgresEmpty = `SELECT CASE WHEN
  EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_') OR
  EXISTS (SELECT FROM pg_class WHERE relnamespace = to_regnamespace('public')) OR
  EXISTS (SELECT FROM pg_proc WHERE pronamespace = to_regnamespace('public')) OR
  EXISTS (SELECT FROM pg_type WHERE typnamespace = to_regnamespace('public')) OR
  EXISTS (SELECT FROM pg_extension WHERE extname <> 'plpgsql')
  THEN 0 ELSE 1 END`;

export async function restoreDatabase(connection: ManagedConnection, dir: string, body: Record<string, unknown>, signal: AbortSignal) {
  if (typeof body.target !== "string" || body.target === connection.id) throw new RequestError(400, "Select a separate restore database.");
  const target = getManagedConnection(body.target);
  if (databaseAddress(target) === databaseAddress(connection) || engineFamily(target.provider) !== engineFamily(connection.provider)) {
    throw new RequestError(400, "Select a different database using the same database engine.");
  }
  const targetName = databaseName(target);
  if (body.confirmation !== targetName) throw new RequestError(400, "Type the restore database name to continue.");
  const address = databaseAddress(target);
  if (activeRestores.has(address)) throw new RequestError(409, "A restore is already running for this database.");
  const release = leaseSelection(connection, body);
  activeRestores.add(address);
  try {
    const targetDir = join(dir, "target");
    await mkdir(targetDir, {mode: 0o700});
    const env = await connectionEnv(target, targetDir);
    if (target.provider === "sqlite") {
      const targetPath = env.DBRAFT_SQLITE_PATH!;
      const checkEmpty = async () => {
        const count = await runTool("sqlite3", ["-batch", "-bail", "-readonly", "-cmd", ".timeout 5000", targetPath,
          "SELECT count(*) FROM sqlite_master WHERE type IN ('table','view','index','trigger') AND name NOT LIKE 'sqlite_%';"],
          env, signal, "SQLite restore destination could not be inspected.");
        if (count !== "0") throw new RequestError(409, "The restore database must be empty.");
      };
      await checkEmpty();
      const path = await recoverArchive(connection, dir, body, signal, false);
      await checkEmpty();
      await runTool("sqlite3", ["-batch", "-bail", targetPath, `.restore ${path}`], env, signal, "SQLite restore failed.");
      const check = await runTool("sqlite3", ["-batch", "-bail", "-readonly", targetPath, "PRAGMA integrity_check;"], env, signal, "SQLite restore integrity check failed.");
      if (check !== "ok") throw new RequestError(422, "SQLite restore integrity check failed.");
    } else if (target.provider === "mysql" || target.provider === "mariadb") {
      const cnf = env.DBRAFT_MYSQL_CONFIG!;
      const checkEmpty = async () => {
        const sql = `SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema='${targetName}') + (SELECT count(*) FROM information_schema.routines WHERE routine_schema='${targetName}');`;
        let stdout: string;
        try {
          stdout = (await runMysqlClient(target.provider as "mysql" | "mariadb",
            mysqlClientArgs(cnf, "--batch", "--skip-column-names", `--execute=${sql}`, targetName),
            {env, signal, maxBuffer: 32_768})).stdout.trim();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RequestError(503, "A required MySQL/MariaDB client tool is missing on the server.");
          throw new RequestError(422, "MySQL/MariaDB restore destination could not be inspected.");
        }
        if (stdout !== "0") throw new RequestError(409, "The restore database must be empty.");
      };
      await checkEmpty();
      const path = await recoverArchive(connection, dir, body, signal, false);
      await checkEmpty();
      await pipeFileToMysql(target.provider, mysqlClientArgs(cnf, targetName), path, env, signal);
    } else if (target.provider === "mongo") {
      const configuration = join(targetDir, "mongo.yml");
      const {uri} = JSON.parse(await readFile(configuration, "utf8"));
      const probe = join(targetDir, "empty.js");
      await writeFile(probe, `if (new Mongo(${JSON.stringify(uri)}).getDB(${JSON.stringify(targetName)}).getCollectionNames().length) quit(1);`, {mode: 0o600});
      const checkEmpty = () => runTool("mongosh", ["--nodb", "--norc", "--quiet", "--file", probe], env, signal,
        "MongoDB restore destination must be reachable and empty.");
      await checkEmpty();
      const path = await recoverArchive(connection, dir, body, signal, true);
      await checkEmpty();
      const from = databaseName(connection) + ".*";
      await runTool("mongorestore", ["--config", configuration, "--archive=" + path, ...(await isGzipFile(path) ? ["--gzip"] : []), "--stopOnError", "--nsInclude", from,
        "--nsFrom", from, "--nsTo", targetName + ".*"], env, signal,
        "MongoDB restore failed. The isolated destination may contain partially restored data.");
    } else {
      const checkEmpty = async () => {
        if (await runTool("psql", ["-XAtw", "-v", "ON_ERROR_STOP=1", "-c", postgresEmpty], env, signal,
          "Restore destination could not be inspected.") !== "1") throw new RequestError(409, "The restore database must be empty.");
      };
      await checkEmpty();
      const {args, env: archiveEnv} = await archiveSelection(connection, dir, body);
      // The CLI rechecks that the target is empty inside the restore transaction.
      await runTool(dbraftBinary(), ["restore", ...args, "-target-db", targetName], {...archiveEnv, ...env}, signal,
        "The archive could not be verified, or the PostgreSQL restore failed and its transaction was rolled back.");
    }
  } finally {
    activeRestores.delete(address);
    release();
  }
}

export async function streamLocalArchive(path: string, dir: string) {
  const file = await open(path);
  const header = Buffer.alloc(4);
  let size: number;
  try {
    await file.read(header, 0, header.length, 0);
    size = (await file.stat()).size;
  } finally {
    await file.close();
  }
  const filename = header.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ? "database-with-metadata.zip" :
    path.endsWith(".archive") ? "database.archive" :
    path.endsWith(".db") ? "database.db" :
    path.endsWith(".sql") ? "database.sql" : "database.dump";
  const suffix = header[0] === 0x1f && header[1] === 0x8b ? ".gz" : "";
  const stream = createReadStream(path);
  stream.once("close", () => {void rm(dir, {recursive: true, force: true}).catch(() => {});});
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {headers: {"Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${filename}${suffix}"`,
    "Content-Length": String(size), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}});
}
