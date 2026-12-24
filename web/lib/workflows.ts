import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {createInterface} from "node:readline";
import {dbraftEnv} from "./env";
import {engineFamily, getManagedConnection, managedConnections, type ManagedConnection} from "./managed-connections";
import {connectionEnv, serverToolEnv} from "./managed-tools";
import {backupEnv, dbraftBinary} from "./managed-worker";
import {RequestError} from "./request-error";

const stages = {
  backup: ["prepare", "export", "upload", "verify"],
  migration: ["prepare", "export", "verify-source", "mask", "restore", "reconcile"],
  route: ["prepare", "check-route", "switch-route"],
};
type Kind = "backup" | "migration";
type RouteAction = "initialize" | "cutover" | "rollback";
type Action = "start" | "resume" | RouteAction;
type Endpoint = {id: string; revision: number; name: string};
type Job = {
  id: string; kind: Kind; source: Endpoint; target?: Endpoint; scratch?: Endpoint;
  started: string; owner: string; state: "running" | "succeeded" | "failed";
  stage: string; action: Action; reconciled?: boolean; active?: "source" | "target";
  message?: string; backupID?: string; serviceFile?: string;
};
type Output = {ID?: string; committed?: boolean; diff?: {reconciled?: boolean}; active?: "source" | "target"; serviceFile?: string};

const globals = globalThis as typeof globalThis & {dbraftWorkflowOwner?: string};
const owner = globals.dbraftWorkflowOwner ??= randomUUID();
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function root() {
  const configured = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!configured) throw new RequestError(503, "Dashboard workflow storage is unavailable.");
  const dir = resolve(configured, "workflows");
  mkdirSync(dir, {recursive: true, mode: 0o700});
  return dir;
}

function directory(id: string) {
  if (!idPattern.test(id)) throw new RequestError(404, "Workflow run not found.");
  return join(root(), id);
}

function save(dir: string, job: Job) {
  const file = join(dir, ".run-" + randomUUID());
  try {
    writeFileSync(file, JSON.stringify(job), {mode: 0o600, flag: "wx", flush: true});
    renameSync(file, join(dir, "run.json"));
  } finally {
    rmSync(file, {force: true});
  }
}

function read(dir: string): Job {
  const file = join(dir, "run.json");
  if (!existsSync(file)) throw new RequestError(404, "Workflow run not found.");
  const job: Job = JSON.parse(readFileSync(file, "utf8"));
  if (job.state === "running" && job.owner !== owner) {
    return {...job, state: "failed", message: "The dashboard restarted before this action completed."};
  }
  return job;
}

function publicRun(job: Job) {
  const dir = directory(job.id);
  const {owner: _owner, ...visible} = job;
  return {...visible, steps: stages[routeAction(job.action) ? "route" : job.kind],
    canResume: job.kind === "migration" && job.state === "failed" && !job.reconciled &&
      existsSync(join(dir, "checkpoint", "checkpoint.json"))};
}

export function workflowInventory() {
  const connections = managedConnections().map(connection => {
    const {id, name, provider, storage} = connection;
    const metadata = providerMetadata(connection);
    return {id, name, provider, storageReady: !!storage,
      metadata: metadata && {ready: !!metadata.env, project: metadata.project}};
  });
  const runs = readdirSync(root(), {withFileTypes: true})
    .filter(item => item.isDirectory() && idPattern.test(item.name) && existsSync(join(directory(item.name), "run.json")))
    .map(item => read(directory(item.name))).sort((a, b) => b.started.localeCompare(a.started))
    .slice(0, 30).map(publicRun);
  return {connections, runs};
}

function providerMetadata(connection: ManagedConnection) {
  if (connection.provider === "mongo") return {kind: "mongodb", env: {}};
  if (connection.provider === "supabase") {
    const url = new URL(connection.url);
    const ref = url.hostname.endsWith(".supabase.co") ? url.hostname.split(".")[1] : decodeURIComponent(url.username).split(".").at(-1);
    const token = dbraftEnv("SUPABASE_API_TOKEN");
    return {kind: "supabase", project: ref, env: ref && /^[a-z0-9]{20}$/.test(ref) && token
      ? {DBRAFT_SUPABASE_PROJECT_REF: ref, DBRAFT_SUPABASE_API_TOKEN: token} : undefined};
  }
  if (connection.provider === "neon") {
    const project = dbraftEnv("NEON_PROJECT_ID");
    const key = dbraftEnv("NEON_API_KEY");
    return {kind: "neon", project, env: project && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(project) && key
      ? {DBRAFT_NEON_PROJECT_ID: project, DBRAFT_NEON_API_KEY: key} : undefined};
  }
}

function endpoint(connection: ManagedConnection) {
  return {id: connection.id, revision: connection.revision, name: connection.name};
}

function loadConnection(value: unknown) {
  if (typeof value !== "string") throw new RequestError(400, "Select a saved connection.");
  return getManagedConnection(value);
}

function migrationConnections(body: Record<string, unknown>, source: ManagedConnection) {
  const target = loadConnection(body.target);
  const scratch = loadConnection(body.scratch);
  const dbIdentity = (connection: ManagedConnection) => {
    const url = new URL(connection.url);
    return [url.hostname.toLowerCase(), url.port || "5432", decodeURIComponent(url.pathname)].join("\0");
  };
  if ([source, target, scratch].some(connection => engineFamily(connection.provider) !== "postgres")) {
    throw new RequestError(400, "Migration requires PostgreSQL connections.");
  }
  if (new Set([source, target, scratch].map(dbIdentity)).size !== 3) {
    throw new RequestError(400, "Select three distinct source, target, and scratch databases.");
  }
  if (!body.policy || typeof body.policy !== "object" || Array.isArray(body.policy)) {
    throw new RequestError(400, "Provide a JSON masking policy.");
  }
  const policy = body.policy as Record<string, unknown>;
  if (!Array.isArray(policy.rules) || !policy.rules.length) {
    throw new RequestError(400, "The masking policy requires at least one rule.");
  }
  return {target, scratch, policy};
}

function backupArgs(body: Record<string, unknown>, connection: ManagedConnection): string[] {
  const source = connection.provider === "neon" ? "postgres" : connection.provider;
  const args = ["backup", "-source", source];
  if (body.metadata === true) {
    const metadata = providerMetadata(connection);
    if (!metadata?.env) throw new RequestError(409, "Provider metadata is unavailable for this connection. Check the host configuration.");
    args.push("-metadata", metadata.kind);
  }
  const mode = body.mode ?? "full";
  if (!["full", "selective", "schema-only", "data-only"].includes(String(mode))) {
    throw new RequestError(400, "Unknown backup mode.");
  }
  const selector = body.selector === "schema" ? "schema" : "table";
  const objects = body.objects ?? [];
  if (!Array.isArray(objects) || objects.length > 100 || objects.some(name =>
    typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/.test(name) ||
    (selector === "schema" && name.includes(".")) ||
    (selector === "table" && body.dependencies === true && !name.includes(".")))) {
    throw new RequestError(400, "Use valid identifiers and schema-qualified tables when including dependencies.");
  }
  if ((mode === "selective" && !objects.length) || (mode === "full" && objects.length) ||
      (body.dependencies === true && !objects.length) || (engineFamily(connection.provider) !== "postgres" && mode !== "full")) {
    throw new RequestError(400, "The selected scope is unavailable for this backup mode.");
  }
  if (engineFamily(connection.provider) === "postgres") args.push("-mode", String(mode));
  for (const object of objects) args.push("-" + selector, object);
  if (body.dependencies === true) args.push("-include-dependencies");
  return args;
}

function routeAction(action: Action) {
  return action === "initialize" || action === "cutover" || action === "rollback";
}

function current(endpoint: Endpoint) {
  const connection = getManagedConnection(endpoint.id);
  if (connection.revision !== endpoint.revision) {
    throw new RequestError(409, "A saved connection changed since this run. Its checkpoint and route require the original settings.");
  }
  return connection;
}

async function migrationEnv(dir: string, job: Job) {
  const envFile = join(dir, "migration-env.json");
  const source = current(job.source);
  const target = current(job.target!);
  const scratch = current(job.scratch!);
  if (existsSync(envFile)) return {...serverToolEnv(), ...JSON.parse(await readFile(envFile, "utf8"))};
  const env: Record<string, string> = {};
  for (const [role, connection, prefix] of [
    ["source", source, ""],
    ["target", target, "DBRAFT_MIGRATE_TARGET_"],
    ["scratch", scratch, "DBRAFT_MIGRATE_SCRATCH_"],
  ] as const) {
    const auth = join(dir, role);
    await rm(auth, {recursive: true, force: true});
    await mkdir(auth, {mode: 0o700});
    const connectionSettings = await connectionEnv(connection, auth, role === "scratch");
    for (const [key, value] of Object.entries(connectionSettings)) {
      if (key.startsWith("PG") && value !== undefined) env[prefix + key] = value;
    }
  }
  await writeFile(envFile, JSON.stringify(env), {mode: 0o600, flag: "wx"});
  return {...serverToolEnv(), ...env};
}

async function runCLI(args: string[], env: NodeJS.ProcessEnv, onStage: (stage: string) => void): Promise<Output> {
  return new Promise((resolve, reject) => {
    const child = spawn(dbraftBinary(), args, {
      env: {...env, DBRAFT_WORKFLOW_PROGRESS: "1"}, stdio: ["ignore", "pipe", "pipe"],
      signal: AbortSignal.timeout(65 * 60_000),
    });
    let output = "";
    let reason = "";
    const stderr = createInterface({input: child.stderr});
    stderr.on("line", line => {
      const match = /^DBRAFT_STAGE ([a-z-]+)$/.exec(line);
      if (match) onStage(match[1]);
      else if (line.includes("view definitions differ")) reason = "View definitions changed. DBRaft kept the existing route.";
      else if (line.includes("foreign-key ON UPDATE action")) reason = "Masking stopped because a foreign-key action could copy original values.";
      else if (line.includes("reconciliation failed")) reason = "Reconciliation failed. The target transaction was rolled back.";
      else if (line.includes("drift check")) reason = "Database drift was detected. DBRaft kept the existing route.";
      else if (line.includes("not empty") || line.includes("target database must be empty")) reason = "Choose an empty target database.";
      else if (line.includes("metadata requires mongosh")) reason = "DBRaft needs mongosh to collect MongoDB metadata.";
      else if (line.includes("provider request failed")) reason = "DBRaft could not read provider inventory. Check the host credentials and project configuration.";
    });
    child.stdout.on("data", chunk => {
      output += chunk;
      if (output.length > 65536) child.kill();
    });
    child.once("error", () => reject(new Error("DBRaft could not run on this host.")));
    child.once("close", code => {
      if (code !== 0 || output.length > 65536) {
        reject(new Error(reason || "DBRaft stopped at this stage. Check the saved connections, permissions, and host tools."));
        return;
      }
      try { resolve(JSON.parse(output)); }
      catch { reject(new Error("DBRaft did not return a valid result.")); }
    });
  });
}

async function execute(dir: string, job: Job, backup?: string[]) {
  let temp: string | undefined;
  const steps = stages[routeAction(job.action) ? "route" : job.kind];
  try {
    let env: NodeJS.ProcessEnv;
    let args: string[];
    if (backup) {
      temp = await mkdtemp(join(tmpdir(), "dbraft-workflow-"));
      const source = current(job.source);
      env = await backupEnv(source, temp);
      if (backup.includes("-metadata")) {
        const metadata = providerMetadata(source);
        if (!metadata?.env) throw new RequestError(409, "Provider metadata configuration is unavailable.");
        env = {...env, ...metadata.env};
      }
      args = backup;
    } else {
      env = await migrationEnv(dir, job);
      const action = job.action === "initialize" ? "migrate-route" :
        job.action === "cutover" ? "migrate-cutover" :
        job.action === "rollback" ? "migrate-rollback" : "migrate";
      args = [action, "-target-db", env.DBRAFT_MIGRATE_TARGET_PGDATABASE!,
        "-mask-policy", join(dir, "policy.json"), "-checkpoint-dir", join(dir, "checkpoint")];
      if (job.action === "resume") args.push("-resume");
      if (job.action === "cutover" || job.action === "rollback") args.push("-confirm-quiesced");
    }
    let persistenceFailed = false;
    const result = await runCLI(args, env, stage => {
      if (!steps.includes(stage)) return;
      try {
        job.stage = stage;
        save(dir, job);
      } catch {
        persistenceFailed = true;
      }
    });
    if (backup) {
      if (typeof result.ID !== "string") throw Error("DBRaft did not report a verified backup ID.");
      job.backupID = result.ID;
    } else if (routeAction(job.action)) {
      if (result.active !== "source" && result.active !== "target") throw Error("DBRaft did not report a route.");
      job.active = result.active;
      job.serviceFile = result.serviceFile;
    } else {
      if (result.committed !== true || result.diff?.reconciled !== true) throw Error("DBRaft did not confirm reconciliation.");
      job.reconciled = true;
    }
    job.stage = steps[steps.length - 1];
    job.state = "succeeded";
    job.message = persistenceFailed ? "Intermediate progress could not be saved." : undefined;
  } catch (error) {
    job.state = "failed";
    job.message = error instanceof RequestError || error instanceof Error && /^DBRaft |^Choose |^Masking |^Reconciliation |^View definitions |^Database drift /.test(error.message)
      ? error.message : "The workflow could not complete. Check the dashboard host and saved connections.";
  } finally {
    if (temp) await rm(temp, {recursive: true, force: true}).catch(() => {});
    save(dir, job);
  }
}

export function startWorkflow(body: Record<string, unknown>) {
  if (body.kind !== "backup" && body.kind !== "migration") throw new RequestError(400, "Unknown workflow.");
  const source = loadConnection(body.source);
  const backup = body.kind === "backup" ? backupArgs(body, source) : undefined;
  if (backup && !source.storage) throw new RequestError(409, "Set up backup storage for this connection first.");
  const migration = body.kind === "migration" ? migrationConnections(body, source) : undefined;
  const id = randomUUID();
  const dir = directory(id);
  mkdirSync(dir, {mode: 0o700});
  if (migration) writeFileSync(join(dir, "policy.json"), JSON.stringify(migration.policy), {mode: 0o600, flag: "wx"});
  const job: Job = {id, kind: body.kind, source: endpoint(source), target: migration && endpoint(migration.target),
    scratch: migration && endpoint(migration.scratch), started: new Date().toISOString(), owner, state: "running", stage: "prepare", action: "start"};
  save(dir, job);
  void execute(dir, job, backup).catch(() => console.error("Could not persist DBRaft workflow", id));
  return publicRun(job);
}

export function continueWorkflow(body: Record<string, unknown>) {
  const dir = directory(typeof body.id === "string" ? body.id : "");
  const job = read(dir);
  const action = body.action;
  if (job.kind !== "migration" || job.state === "running") throw new RequestError(409, "This run cannot accept a new action.");
  if (action === "resume") {
    if (!publicRun(job).canResume) throw new RequestError(409, "No resumable checkpoint exists.");
  } else if (action === "initialize" || action === "cutover" || action === "rollback") {
    if (!job.reconciled) throw new RequestError(409, "Migration must commit and reconcile before routing.");
    const allowed = action === "initialize" ? !job.active : action === "cutover" ? job.active === "source" : job.active === "target";
    if (!allowed) throw new RequestError(409, "The current route does not support this action.");
    if (action !== "initialize" && body.confirmation !== action.toUpperCase()) {
      throw new RequestError(400, "Confirm writers and pools are stopped before switching the route.");
    }
  } else throw new RequestError(400, "Unknown workflow action.");
  job.action = action;
  job.owner = owner;
  job.state = "running";
  job.stage = "prepare";
  delete job.message;
  save(dir, job);
  void execute(dir, job).catch(() => console.error("Could not persist DBRaft workflow", job.id));
  return publicRun(job);
}
