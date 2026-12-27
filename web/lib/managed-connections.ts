import {createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, X509Certificate} from "node:crypto";
import {closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {basename, join} from "node:path";
import type {AlertTarget} from "./alert-channels";
import {dbraftEnv} from "./env";
import {RequestError} from "./request-error";
import {store} from "./store";
import {currentWorkspace, googleWorkspaces} from "./workspace-context";

export type ConnectionProvider = "postgres" | "supabase" | "neon" | "mongo" | "mysql" | "mariadb" | "sqlite";
export function engineFamily(provider: ConnectionProvider): "postgres" | "mongo" | "mysql" | "sqlite" {
  if (provider === "mongo" || provider === "sqlite") return provider;
  if (provider === "mysql" || provider === "mariadb") return "mysql";
  return "postgres";
}
export type ConnectionSettings = {name: string; provider: ConnectionProvider; url: string; ca?: string};
export type SchedulePreset = {name: string; time?: string; day?: string};
export type NativeSchedule = {kind: "cron"; expression: string; timezone: string; preset?: SchedulePreset} | {kind: "interval"; expression: string};
export type ManifestKeyring = {active: string; keys: Record<string, string>};
export type ManagedConnection = ConnectionSettings & {
  id: string;
  workerToken: string;
  managementToken: string;
  manifestKey: string;
  manifestKeyring?: ManifestKeyring;
  revision: number;
  storage?: ManagedStorage;
  sendmqKey?: string;
  nativeSchedule?: NativeSchedule;
  alerts?: AlertTarget & {maxAgeSeconds?: number; quotaWarningPercent?: number; quotaCriticalPercent?: number};
};
export type ManagedStorage = {destination: string; recipient: string; google?: {token: string; account: string};
  s3?: {region: string; endpoint?: string; key: string; secret: string; session?: string}};

const connectionID = /^managed-[a-f0-9-]{36}$/;

export function managedEnabled() {
  return !!dbraftEnv("MANAGED_KEY_FILE");
}

export function dashboardCapabilities() {
  const workspaceMode = googleWorkspaces();
  return {
    googleWorkspaces: workspaceMode,
    sendmq: !!dbraftEnv("MANAGED_TRIGGER_ORIGIN"),
    alerts: !!dbraftEnv("ALERT_HOSTS"),
    sqlite: !workspaceMode,
    mysql: !workspaceMode,
  };
}

export function managedTrigger(id: string) {
  const configured = dbraftEnv("MANAGED_TRIGGER_ORIGIN");
  if (!configured) return undefined;
  const url = new URL(configured);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.port || url.username || url.password || url.search || url.hash) {
    throw Error("Invalid managed trigger origin");
  }
  return url.origin + "/api/delivery/" + id;
}

function managedStore() {
  const keyFile = dbraftEnv("MANAGED_KEY_FILE");
  const state = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!keyFile || !state) throw new RequestError(503, "Connection management is unavailable. Set the managed key file and state directory on the server.");
  const workspace = currentWorkspace();
  if (googleWorkspaces() && !workspace) throw new RequestError(401, "Workspace authentication required.");
  const fd = openSync(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let key: Buffer;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o077) || info.size !== 32) throw Error("Invalid managed key file");
    key = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  const dir = join(state, "managed");
  mkdirSync(dir, {recursive: true, mode: 0o700});
  return {key: workspace ? createHmac("sha256", key).update("dbraft-managed:" + workspace).digest() : key, dir};
}

function decode(id: string, dir: string, key: Buffer): ManagedConnection {
  return unseal(readFileSync(join(dir, id + ".json"), "utf8"), id, key);
}

function unseal<T>(value: string, id: string, key: Buffer): T {
  const {iv, tag, data} = JSON.parse(value);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]);
  return JSON.parse(plaintext.toString());
}

export function getManagedConnection(id: string) {
  if (!connectionID.test(id)) throw new RequestError(404, "Unknown managed connection");
  const {key, dir} = managedStore();
  try {
    return decode(id, dir, key);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RequestError(404, "Unknown managed connection");
    throw error;
  }
}

export function managedConnections() {
  if (!managedEnabled()) return [];
  const {key, dir} = managedStore();
  return readdirSync(dir).filter(name => name.endsWith(".json") && connectionID.test(name.slice(0, -5)))
    .map(name => decode(name.slice(0, -5), dir, key));
}

function writeConnection(connection: ManagedConnection, dir: string, key: Buffer, create: boolean) {
  const {id} = connection;
  const tmp = join(dir, "." + randomUUID());
  try {
    writeFileSync(tmp, seal(connection, id, key), {flag: "wx", mode: 0o600, flush: true});
    const path = join(dir, id + ".json");
    if (create) linkSync(tmp, path);
    else renameSync(tmp, path);
  } finally {
    rmSync(tmp, {force: true});
  }
}

function seal(value: unknown, id: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(id));
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return JSON.stringify({iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64")});
}

export function sealGoogleState(value: unknown) {
  return Buffer.from(seal(value, "google-drive-oauth", managedStore().key)).toString("base64url");
}

export function openGoogleState<T>(value: string): T {
  return unseal(Buffer.from(value, "base64url").toString(), "google-drive-oauth", managedStore().key);
}

export function addManagedConnection(settings: ConnectionSettings) {
  const {key, dir} = managedStore();
  const id = "managed-" + randomUUID();
  const connection: ManagedConnection = {...settings, id, workerToken: randomBytes(32).toString("hex"),
    managementToken: randomBytes(32).toString("hex"), manifestKey: randomBytes(32).toString("base64"), revision: 1};
  writeConnection(connection, dir, key, true);
  return connection;
}

export function updateManagedConnection(previous: ManagedConnection, updates: Partial<Pick<ManagedConnection, "name" | "url" | "ca" | "storage" | "sendmqKey" | "nativeSchedule" | "alerts" | "manifestKeyring">>) {
  const {key, dir} = managedStore();
  const sqlite = store(dir);
  try {
    sqlite.exec("BEGIN IMMEDIATE");
    const current = decode(previous.id, dir, key);
    if (current.revision !== previous.revision) throw new RequestError(409, "The connection changed. Refresh and retry.");
    const next = {...current, ...updates, revision: (current.revision || 0) + 1};
    writeConnection(next, dir, key, false);
    sqlite.exec("COMMIT");
    return next;
  } finally {
    sqlite.close();
  }
}

export function deleteManagedConnection(previous: ManagedConnection) {
  const {key, dir} = managedStore();
  const state = dbraftEnv("MANAGEMENT_STATE_DIR")!;
  const sqlite = store(dir);
  try {
    sqlite.exec("BEGIN IMMEDIATE");
    const current = decode(previous.id, dir, key);
    if (current.revision !== previous.revision) throw new RequestError(409, "The connection changed. Refresh and retry.");
    rmSync(join(dir, current.id + ".json"), {force: false});
    sqlite.exec("COMMIT");
  } catch (error) {
    try {sqlite.exec("ROLLBACK");} catch {}
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RequestError(404, "Unknown managed connection");
    throw error;
  } finally {
    sqlite.close();
  }
  rmSync(join(state, previous.id), {recursive: true, force: true});
}

export function rotateManifestKeyring(connection: ManagedConnection): ManifestKeyring {
  const existing = connection.manifestKeyring?.keys ?? {k1: connection.manifestKey};
  const ids = Object.keys(existing);
  if (ids.length >= 64) throw new RequestError(409, "Manifest keyring limit reached. Retire old keys before rotating again.");
  const maxNum = ids.reduce((max, id) => {
    const match = /^k(\d+)$/.exec(id);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 1);
  const nextID = "k" + (maxNum + 1);
  return {active: nextID, keys: {...existing, [nextID]: randomBytes(32).toString("base64")}};
}

export function retireManifestKey(connection: ManagedConnection, keyId: string): ManifestKeyring {
  if (typeof keyId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyId)) {
    throw new RequestError(400, "Invalid manifest key ID.");
  }
  const active = connection.manifestKeyring?.active ?? "k1";
  const existing = connection.manifestKeyring?.keys ?? {k1: connection.manifestKey};
  if (!(keyId in existing)) {
    throw new RequestError(404, `Manifest key ${keyId} was not found in this keyring.`);
  }
  if (keyId === active) {
    throw new RequestError(409, "Cannot retire the active manifest signing key. Rotate to a new key first.");
  }
  const nextKeys = {...existing};
  delete nextKeys[keyId];
  return {active, keys: nextKeys};
}

export function connectionSummary(connection: ManagedConnection) {
  const {id, name, provider} = connection;
  const url = new URL(connection.url);
  const storage = connection.storage && {destination: connection.storage.destination, recipient: connection.storage.recipient,
    google: !!connection.storage.google, s3: !!connection.storage.s3};
  const keyIds = connection.manifestKeyring ? Object.keys(connection.manifestKeyring.keys) : ["k1"];
  const manifestKey = connection.manifestKeyring
    ? {active: connection.manifestKeyring.active, keyCount: keyIds.length, keyIds}
    : {active: "k1", keyCount: 1, keyIds};
  const host = provider === "sqlite" ? "local" : url.hostname;
  const database = provider === "sqlite" ? basename(decodeURIComponent(url.pathname)) : decodeURIComponent(url.pathname.slice(1));
  return {id, name, provider, host, database, storage,
    manifestKey, scheduling: !!connection.sendmqKey};
}

export function parseConnection(input: Record<string, unknown>): ConnectionSettings {
  const {provider, connectionURL, ca} = input;
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const validProviders: ConnectionProvider[] = ["postgres", "supabase", "neon", "mongo", "mysql", "mariadb", "sqlite"];
  if (!name || name.length > 100 || /[\p{Cc}]/u.test(name) ||
      typeof provider !== "string" || !validProviders.includes(provider as ConnectionProvider)) {
    throw new RequestError(400, "Enter a name and select a database provider.");
  }
  const typedProvider = provider as ConnectionProvider;
  if (typeof connectionURL !== "string" || connectionURL.length > 4096 || /[\r\n\0]/.test(connectionURL)) {
    throw new RequestError(400, "Enter a valid database connection URL.");
  }
  if (googleWorkspaces() && engineFamily(typedProvider) === "mysql") {
    throw new RequestError(400, "MySQL and MariaDB are unavailable in personal Google workspaces.");
  }
  if (typedProvider === "sqlite") {
    if (googleWorkspaces()) throw new RequestError(400, "SQLite host files are unavailable in personal Google workspaces.");
    let url: URL;
    let filePath: string;
    try {
      const normalized = connectionURL.startsWith("/") ? "sqlite://" + connectionURL : connectionURL;
      const rawPath = normalized.replace(/^(?:sqlite|file):\/\//, "");
      if (rawPath.split("/").some(seg => seg === ".." || decodeURIComponent(seg) === "..")) throw Error();
      url = new URL(normalized);
      if ((url.protocol !== "sqlite:" && url.protocol !== "file:") || url.hostname || url.username || url.password || url.search || url.hash) {
        throw Error();
      }
      filePath = decodeURIComponent(url.pathname);
      if (!filePath.startsWith("/") || filePath.endsWith("/") || /[\r\n\0\p{Cc}]/u.test(filePath) ||
          filePath.split("/").some(seg => seg === "..")) {
        throw Error();
      }
    } catch {
      throw new RequestError(400, "Enter an absolute SQLite file path such as sqlite:///var/lib/app/data.db.");
    }
    return {name, provider: typedProvider, url: "sqlite://" + encodeURI(filePath), ca: undefined};
  }
  let url: URL;
  let dbName: string;
  try {
    url = new URL(connectionURL);
    const fields = [url.username, url.password, url.pathname.slice(1)].map(decodeURIComponent);
    if (fields.some(field => !field || /[\r\n\0]/.test(field)) || !/^[A-Za-z0-9_.-]+$/.test(fields[2])) throw Error();
    dbName = fields[2];
  } catch {
    throw new RequestError(400, "The URL must include a username, password, and database name.");
  }
  const host = url.hostname.toLowerCase();
  if (!/^(?:[a-z0-9][a-z0-9.-]*|\[[a-f0-9:]+\])$/.test(host) || url.hash ||
      (url.port && (Number(url.port) < 1 || Number(url.port) > 65535))) {
    throw new RequestError(400, "The connection URL needs a TCP database host and a valid port.");
  }
  url.hostname = host;
  if (typedProvider === "mongo") {
    if (!(["mongodb:", "mongodb+srv:"].includes(url.protocol)) || (url.protocol === "mongodb+srv:" && url.port)) {
      throw new RequestError(400, "Use a MongoDB connection URL.");
    }
    for (const [key, value] of url.searchParams) {
      if (!(key === "tls" && value === "true") &&
          !(["authSource", "replicaSet", "appName", "retryWrites", "w", "readPreference"].includes(key) && /^[A-Za-z0-9_.-]{1,120}$/.test(value))) {
        throw new RequestError(400, "Use a MongoDB URL with TLS and supported connection options.");
      }
    }
    url.searchParams.set("tls", "true");
  } else if (typedProvider === "mysql" || typedProvider === "mariadb") {
    const allowedProtocols = typedProvider === "mariadb" ? ["mariadb:", "mysql:"] : ["mysql:"];
    if (!allowedProtocols.includes(url.protocol)) {
      throw new RequestError(400, typedProvider === "mariadb" ? "Use a MariaDB or MySQL connection URL." : "Use a MySQL connection URL.");
    }
    if (!/^[A-Za-z0-9_]{1,64}$/.test(dbName)) {
      throw new RequestError(400, "MySQL and MariaDB database names may contain only letters, digits, and underscores.");
    }
    if ([...url.searchParams.keys()].length > 0) {
      throw new RequestError(400, "Remove URL query parameters. DBRaft enforces verified TLS automatically.");
    }
  } else {
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new RequestError(400, "Use a PostgreSQL connection URL.");
    if (typedProvider === "neon" && (!host.endsWith(".neon.tech") || host.split(".")[0].endsWith("-pooler"))) {
      throw new RequestError(400, "Use the direct Neon endpoint with connection pooling disabled.");
    }
    if (typedProvider === "supabase" && ((!host.endsWith(".supabase.co") && !host.endsWith(".pooler.supabase.com")) ||
        (url.port && url.port !== "5432"))) {
      throw new RequestError(400, "Use a Supabase direct endpoint or session pooler on port 5432.");
    }
    for (const [key, value] of url.searchParams) {
      if ((key !== "sslmode" || !["require", "verify-ca", "verify-full"].includes(value)) &&
          (key !== "channel_binding" || !["require", "prefer"].includes(value))) {
        throw new RequestError(400, "Remove unsupported PostgreSQL URL options. DBRaft verifies TLS for every connection.");
      }
    }
    url.searchParams.delete("sslmode");
  }
  if (ca !== undefined && ca !== "") {
    if (typeof ca !== "string" || ca.length > 24000 || !/^-----BEGIN CERTIFICATE-----\r?\n[\s\S]+-----END CERTIFICATE-----\s*$/.test(ca)) {
      throw new RequestError(400, "Provide a PEM-encoded CA certificate.");
    }
    try {
      for (const cert of ca.trim().split(/(?<=-----END CERTIFICATE-----)\s+(?=-----BEGIN CERTIFICATE-----)/)) new X509Certificate(cert);
    } catch {
      throw new RequestError(400, "The CA certificate could not be parsed.");
    }
  }
  return {name, provider: typedProvider, url: url.href, ca: typeof ca === "string" && ca ? ca : undefined};
}
