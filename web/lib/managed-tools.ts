import {execFile} from "node:child_process";
import {existsSync} from "node:fs";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {dbraftEnv} from "./env";
import type {ConnectionSettings} from "./managed-connections";
import {mysqlClientArgs} from "./mysql-client";
import {RequestError} from "./request-error";
import {googleWorkspaces} from "./workspace-context";
import {workspacePostgresAddress} from "./workspace-network";

const exec = promisify(execFile);

export function serverToolEnv(): NodeJS.ProcessEnv {
  const {PATH, TMPDIR, HOME, LANG, NODE_ENV} = process.env;
  return {PATH, TMPDIR, HOME, LANG, NODE_ENV};
}

function mysqlIniValue(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// The mysql command can be MariaDB's client, which rejects MySQL's ssl-mode option.
async function usesMariaDBClient(provider: "mysql" | "mariadb", env: NodeJS.ProcessEnv) {
  try {
    const {stdout} = await runMysqlClient(provider, ["--version"], {env, signal: AbortSignal.timeout(5_000), maxBuffer: 32_768});
    return /mariadb/i.test(stdout);
  } catch {
    return provider === "mariadb";
  }
}

export async function connectionEnv(connection: ConnectionSettings, dir: string, scratch = false): Promise<NodeJS.ProcessEnv> {
  const url = new URL(connection.url);
  const env = {...serverToolEnv(), DBRAFT_COMPRESSION: dbraftEnv("COMPRESSION"),
    DBRAFT_COMPRESSION_LEVEL: dbraftEnv("COMPRESSION_LEVEL")};
  if (connection.provider === "sqlite") {
    if (googleWorkspaces()) throw new RequestError(400, "SQLite host files are unavailable in personal Google workspaces.");
    return {...env, DBRAFT_SQLITE_PATH: decodeURIComponent(url.pathname)};
  }
  if (googleWorkspaces() && (connection.provider === "mysql" || connection.provider === "mariadb")) {
    // Also covers connections saved before this restriction, including scheduled workers.
    throw new RequestError(400, "MySQL and MariaDB are unavailable in personal Google workspaces.");
  }
  const caFile = join(dir, "db-ca.pem");
  if (googleWorkspaces() && connection.provider === "mongo" &&
      (url.protocol !== "mongodb+srv:" || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.mongodb\.net$/.test(url.hostname) || connection.ca)) {
    throw new RequestError(400, "Use a MongoDB Atlas SRV URL with its public certificate chain.");
  }
  if (connection.ca) await writeFile(caFile, connection.ca, {mode: 0o600, flag: "wx"});
  if (connection.provider === "mongo") {
    if (connection.ca) url.searchParams.set("tlsCAFile", caFile);
    const mongoConfig = join(dir, "mongo.yml");
    await writeFile(mongoConfig, JSON.stringify({uri: url.href}), {mode: 0o600, flag: "wx"});
    return {...env, DBRAFT_MONGO_CONFIG: mongoConfig};
  }
  const root = connection.ca ? caFile : dbraftEnv("POSTGRES_CA_FILE") ||
    ["/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem"].find(path => existsSync(path));
  if (!root) throw new RequestError(503, "The worker has no TLS trust store. Upload the database CA certificate.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const hostAddress = googleWorkspaces() ? await workspacePostgresAddress(host) : undefined;
  if (connection.provider === "mysql" || connection.provider === "mariadb") {
    const port = url.port || "3306";
    const database = decodeURIComponent(url.pathname.slice(1));
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const cnfPath = join(dir, "mysql.cnf");
    const tlsLines = await usesMariaDBClient(connection.provider, env)
      ? ["ssl=1", "ssl-verify-server-cert=1", `ssl-ca=${mysqlIniValue(root)}`]
      : ["ssl-mode=VERIFY_IDENTITY", `ssl-ca=${mysqlIniValue(root)}`];
    const lines = [
      "[client]",
      `host=${mysqlIniValue(host)}`,
      `port=${port}`,
      `user=${mysqlIniValue(user)}`,
      `password=${mysqlIniValue(password)}`,
      // The dump tools read this group too and reject connect-timeout without "loose-".
      "loose-connect-timeout=10",
      ...tlsLines,
    ];
    await writeFile(cnfPath, lines.join("\n") + "\n", {mode: 0o600, flag: "wx"});
    return {...env, DBRAFT_MYSQL_CONFIG: cnfPath, DBRAFT_MYSQL_DATABASE: database};
  }
  const port = url.port || "5432";
  const database = decodeURIComponent(url.pathname.slice(1));
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if ([host, database, user].includes("*")) throw new RequestError(400, "Wildcards are unavailable in database credentials.");
  const passFile = join(dir, "pgpass");
  const line = [host, port, scratch ? "*" : database, user, password].map(value => value.replace(/[\\:]/g, "\\$&")).join(":");
  await writeFile(passFile, line + "\n", {mode: 0o600, flag: "wx"});
  return {...env, PGHOST: host, PGHOSTADDR: hostAddress, PGPORT: port, PGUSER: user, PGDATABASE: database, PGPASSFILE: passFile,
    PGSSLROOTCERT: root, PGSSLMODE: "verify-full", PGCONNECT_TIMEOUT: "10", PGGSSENCMODE: "disable",
    PGCHANNELBINDING: url.searchParams.get("channel_binding") || undefined};
}

export async function runMysqlClient(provider: "mysql" | "mariadb", args: string[], opts: {env: NodeJS.ProcessEnv; signal: AbortSignal; maxBuffer: number}) {
  const order = provider === "mariadb" ? ["mariadb", "mysql"] : ["mysql", "mariadb"];
  let lastMissing: unknown;
  for (const bin of order) {
    try {
      return await exec(bin, args, opts);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        lastMissing = error;
        continue;
      }
      throw error;
    }
  }
  throw lastMissing;
}

export async function testConnection(connection: ConnectionSettings, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "dbraft-check-"));
  try {
    const env = await connectionEnv(connection, dir);
    const opts = {env, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), maxBuffer: 32_768};
    if (connection.provider === "sqlite") {
      const {stdout} = await exec("sqlite3", ["-batch", "-bail", "-readonly", "-cmd", ".timeout 5000", env.DBRAFT_SQLITE_PATH!, "PRAGMA integrity_check;"], opts);
      if (stdout.trim() !== "ok") throw Error("SQLite integrity check failed");
    } else if (connection.provider === "mysql" || connection.provider === "mariadb") {
      await runMysqlClient(connection.provider, mysqlClientArgs(env.DBRAFT_MYSQL_CONFIG!,
        "--batch", "--skip-column-names", "--execute=SELECT 1", env.DBRAFT_MYSQL_DATABASE!), opts);
    } else if (connection.provider === "mongo") {
      const script = join(dir, "ping.js");
      const {uri} = JSON.parse(await readFile(join(dir, "mongo.yml"), "utf8"));
      await writeFile(script, `if (new Mongo(${JSON.stringify(uri)}).getDB('admin').runCommand({ping: 1}).ok !== 1) quit(1);`, {mode: 0o600});
      await exec("mongosh", ["--nodb", "--norc", "--quiet", "--file", script], opts);
    } else {
      await exec("psql", ["-XAtw", "-v", "ON_ERROR_STOP=1", "-c", "SELECT 1"], opts);
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RequestError(503, "The database connection tool is missing on the worker.");
    throw new RequestError(422, "Connection test failed. Check the worker network, database credentials, and trusted CA.");
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}
