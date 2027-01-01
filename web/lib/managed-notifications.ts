import {createHash} from "node:crypto";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {alertRequest, deliver, deliveryError, emailContent, nativeChannels, nativeTarget, type AlertChannel, type AlertEvent, type AlertTarget, type DeliveryResult, type NativeChannel} from "./alert-channels";
import {emailTarget, sendMail, type EmailTarget} from "./smtp";
import {sanitize} from "./audit";
import {dbraftEnv} from "./env";
import {managedConnections, managedEnabled, type ManagedConnection} from "./managed-connections";
import {managedWorkerOrigin} from "./managed-worker";
import {RequestError} from "./request-error";
import {store} from "./store";
import {forEachWorkspace, googleWorkspaces} from "./workspace-context";

export const defaultQuotaWarningPercent = 80;
export const defaultQuotaCriticalPercent = 95;

function allowedHosts() {
  return new Set((dbraftEnv("ALERT_HOSTS") || "").split(",").map(host => host.trim().toLowerCase()).filter(Boolean));
}

const isNative = (channel: unknown): channel is NativeChannel => typeof channel === "string" && Object.hasOwn(nativeChannels, channel);

// Channels the operator can choose, given the hosts approved for this deployment.
function availableChannels(): AlertChannel[] {
  const hosts = allowedHosts();
  const native = (Object.keys(nativeChannels) as NativeChannel[]).filter(channel => {
    const host = nativeChannels[channel].host;
    return host !== undefined && hosts.delete(host);
  });
  return hosts.size && !googleWorkspaces() ? ["webhook", ...native, "gotify", "ntfy", "email"] : native;
}

type NotificationResult = DeliveryResult & {unconfirmed?: true};
type Delivery = NotificationResult & {at: string; kind: string};
const deliveryKey = "notification-last-delivery";

export function notificationSummary(connection: ManagedConnection) {
  const last = connection.alerts && readSetting(connection, deliveryKey);
  return {
    enabled: allowedHosts().size > 0,
    channels: availableChannels(),
    configured: !!connection.alerts,
    channel: connection.alerts && (connection.alerts.channel ?? "webhook"),
    host: connection.alerts && new URL(connection.alerts.webhook).hostname,
    maxAgeSeconds: connection.alerts?.maxAgeSeconds,
    quotaWarningPercent: connection.alerts?.quotaWarningPercent,
    quotaCriticalPercent: connection.alerts?.quotaCriticalPercent,
    lastDelivery: last ? JSON.parse(last) as Delivery : undefined,
  };
}

export function clearDeliveryRecord(connection: ManagedConnection) {
  writeSetting(connection, deliveryKey, null);
}

function alertTarget(input: Record<string, unknown>): AlertTarget {
  const {channel = "webhook", webhook, bearer} = input;
  if (channel === "email") {
    let target: EmailTarget;
    try {
      target = emailTarget(input);
    } catch (error) {
      throw new RequestError(400, (error as Error).message);
    }
    // Like webhooks, email reaches an operator-chosen server, so it needs an approved host in self-hosted mode.
    const host = new URL(target.webhook).hostname;
    if (googleWorkspaces() || !allowedHosts().has(host)) {
      throw new RequestError(400, `Add ${host} to DBRAFT_ALERT_HOSTS to send email alerts through it in self-hosted mode.`);
    }
    return target;
  }
  if (isNative(channel)) {
    const {label, host} = nativeChannels[channel];
    const hosts = allowedHosts();
    if (host && !hosts.has(host)) throw new RequestError(400, `Add ${host} to DBRAFT_ALERT_HOSTS to use ${label}.`);
    let target: AlertTarget;
    try {
      target = nativeTarget(channel, input);
    } catch (error) {
      throw new RequestError(400, (error as Error).message);
    }
    if (!host && (googleWorkspaces() || !hosts.has(new URL(target.webhook).hostname))) {
      throw new RequestError(400, `Use a ${label} server on a host approved for notifications in self-hosted mode.`);
    }
    return target;
  }
  if (channel !== "webhook") throw new RequestError(400, "Choose a supported notification channel.");
  let url: URL;
  try {
    if (typeof webhook !== "string" || webhook.length > 2048) throw Error();
    url = new URL(webhook);
    if (url.protocol !== "https:" || url.port || !allowedHosts().has(url.hostname) || url.username || url.password || url.hash) throw Error();
  } catch {
    throw new RequestError(400, "Use an HTTPS webhook on a host approved for notifications.");
  }
  if (bearer !== undefined && bearer !== "" && (typeof bearer !== "string" || !/^[\x21-\x7e]{1,512}$/.test(bearer))) {
    throw new RequestError(400, "The optional webhook bearer token is invalid.");
  }
  return {webhook: url.href, bearer: typeof bearer === "string" && bearer ? bearer : undefined};
}

export function alertDestination(input: Record<string, unknown>): NonNullable<ManagedConnection["alerts"]> {
  const {maxAgeSeconds, quotaWarningPercent, quotaCriticalPercent} = input;
  const target = alertTarget(input);
  if (maxAgeSeconds !== undefined && (typeof maxAgeSeconds !== "number" || !Number.isSafeInteger(maxAgeSeconds) ||
      maxAgeSeconds < 60 || maxAgeSeconds > 365 * 86400)) {
    throw new RequestError(400, "Set a backup age between 60 seconds and one year.");
  }
  if (quotaWarningPercent !== undefined && (typeof quotaWarningPercent !== "number" || !Number.isSafeInteger(quotaWarningPercent) ||
      quotaWarningPercent < 1 || quotaWarningPercent > 99)) {
    throw new RequestError(400, "Set a quota warning threshold between 1% and 99%.");
  }
  if (quotaCriticalPercent !== undefined && (typeof quotaCriticalPercent !== "number" || !Number.isSafeInteger(quotaCriticalPercent) ||
      quotaCriticalPercent < 2 || quotaCriticalPercent > 100)) {
    throw new RequestError(400, "Set a quota critical threshold between 2% and 100%.");
  }
  const effectiveWarn = quotaWarningPercent ?? defaultQuotaWarningPercent;
  const effectiveCrit = quotaCriticalPercent ?? defaultQuotaCriticalPercent;
  if (effectiveWarn >= effectiveCrit) {
    throw new RequestError(400, "Quota warning threshold must be lower than the critical threshold.");
  }
  return {
    ...target,
    maxAgeSeconds,
    quotaWarningPercent,
    quotaCriticalPercent,
  };
}

export async function sendNotification(connection: ManagedConnection, event: AlertEvent, key: string, mode: "manual" | "automatic" = "manual") {
  if (!connection.alerts) throw new RequestError(409, "Save a notification destination before sending a notification.");
  const target = alertDestination(connection.alerts);
  const origin = dbraftEnv("DASHBOARD_ORIGIN", "DASHBOARD_ORIGIN");
  const message = {id: connection.id, name: target.channel ? sanitize(connection.name, 200) : connection.name,
    dashboard: origin && origin + "/dashboard", event};
  let result: NotificationResult;
  if (target.channel === "email") {
    const mail = await sendMail(target as EmailTarget, {...emailContent(message), messageId: key}, {sleep});
    result = {delivered: mail.delivered, status: mail.code, attempts: mail.attempts, ...(mail.unconfirmed && {unconfirmed: true})};
  } else {
    result = await deliver(alertRequest(target, message, key), {fetch, sleep});
  }
  try {
    const delivery: Delivery = {at: new Date().toISOString(), kind: event.kind, ...result};
    writeSetting(connection, deliveryKey, JSON.stringify(delivery));
  } catch {
    // A delivered alert must not be repeated because its record could not be saved.
  }
  if (result.unconfirmed) {
    if (mode === "automatic") return "unconfirmed";
    throw new RequestError(502, "The SMTP server may have accepted the message, but did not confirm delivery.");
  }
  if (!result.delivered) throw new RequestError(502, deliveryError(target.channel ?? "webhook", result.status));
  return "delivered";
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Identifies where incidents were sent, including recipients that share a delivery URL.
function destination({alerts}: ManagedConnection) {
  if (alerts?.channel === "ntfy") return [alerts.channel, alerts.webhook, alerts.topic];
  if (alerts?.channel === "email") return [alerts.channel, alerts.webhook, alerts.from, alerts.to];
  if (alerts?.channel === "gotify" || alerts?.channel === "pushover") {
    return [alerts.channel, alerts.webhook, alerts.appToken, alerts.userKey];
  }
  return alerts?.chatId ? alerts.webhook + "#" + alerts.chatId : alerts?.webhook;
}

function readSetting(connection: ManagedConnection, key: string): string | null {
  const root = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!root) throw Error("Missing dashboard state directory");
  const sqlite = store(join(root, connection.id));
  try {
    const row = sqlite.prepare("SELECT value FROM settings WHERE key=?").get(key) as {value?: string} | undefined;
    return typeof row?.value === "string" ? row.value : null;
  } finally {
    sqlite.close();
  }
}

function writeSetting(connection: ManagedConnection, key: string, value: string | null) {
  const root = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!root) throw Error("Missing dashboard state directory");
  const sqlite = store(join(root, connection.id));
  try {
    if (value === null) sqlite.prepare("DELETE FROM settings WHERE key=?").run(key);
    else sqlite.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  } finally {
    sqlite.close();
  }
}

function writeIncident(connection: ManagedConnection, key: string, op: "has" | "put" | "clear") {
  const root = dbraftEnv("MANAGEMENT_STATE_DIR");
  if (!root) throw Error("Missing dashboard state directory");
  const sqlite = store(join(root, connection.id));
  try {
    if (op === "has") return !!sqlite.prepare("SELECT 1 FROM settings WHERE key=?").get(key);
    if (op === "clear") sqlite.prepare("DELETE FROM settings WHERE key=?").run(key);
    else sqlite.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)").run(key, new Date().toISOString());
  } finally {
    sqlite.close();
  }
}

async function report(connection: ManagedConnection, event: AlertEvent) {
  const {destinations, ...incident} = event;
  const key = "notification-" + digest([destination(connection), incident]);
  if (writeIncident(connection, key, "has")) return;
  await sendNotification(connection, event, key, "automatic");
  writeIncident(connection, key, "put");
}

export async function evaluateQuotaNotification(
  connection: ManagedConnection,
  storage: {used?: unknown; total?: unknown; free?: unknown} | null,
): Promise<{status: "ok" | "warning" | "critical" | "unavailable"; usedPercent: number | null; notified: string | null}> {
  const used = typeof storage?.used === "number" && Number.isSafeInteger(storage.used) && storage.used >= 0 ? storage.used : null;
  const total = typeof storage?.total === "number" && Number.isSafeInteger(storage.total) && storage.total > 0 ? storage.total : null;
  const free = typeof storage?.free === "number" && Number.isSafeInteger(storage.free) && storage.free >= 0 ? storage.free : null;
  if (used === null || total === null) {
    return {status: "unavailable", usedPercent: null, notified: null};
  }
  const warningPercent = connection.alerts?.quotaWarningPercent ?? defaultQuotaWarningPercent;
  const criticalPercent = connection.alerts?.quotaCriticalPercent ?? defaultQuotaCriticalPercent;
  const usedPercent = Math.min(100, Math.max(0, Math.round((used / total) * 100)));
  const stateKey = "quota-alert-state-" + digest(destination(connection) ?? "");
  const previousState = readSetting(connection, stateKey);

  if (usedPercent >= criticalPercent) {
    if (previousState !== "critical") {
      const key = "quota-critical-" + digest([destination(connection), criticalPercent, previousState ?? "ok"]);
      const outcome = await sendNotification(connection, {
        kind: "quota-critical",
        usedPercent,
        thresholdPercent: criticalPercent,
        used,
        total,
        free,
      }, key, "automatic");
      writeSetting(connection, stateKey, "critical");
      return {status: "critical", usedPercent, notified: outcome === "delivered" ? "quota-critical" : null};
    }
    return {status: "critical", usedPercent, notified: null};
  }

  if (usedPercent >= warningPercent) {
    if (previousState !== "warning" && previousState !== "critical") {
      const key = "quota-warning-" + digest([destination(connection), warningPercent, previousState ?? "ok"]);
      const outcome = await sendNotification(connection, {
        kind: "quota-warning",
        usedPercent,
        thresholdPercent: warningPercent,
        used,
        total,
        free,
      }, key, "automatic");
      writeSetting(connection, stateKey, "warning");
      return {status: "warning", usedPercent, notified: outcome === "delivered" ? "quota-warning" : null};
    }
    if (previousState === "critical") {
      writeSetting(connection, stateKey, "warning");
    }
    return {status: "warning", usedPercent, notified: null};
  }

  if (previousState === "warning" || previousState === "critical") {
    const key = "quota-recovered-" + digest([destination(connection), previousState, usedPercent]);
    const outcome = await sendNotification(connection, {
      kind: "quota-recovered",
      usedPercent,
      warningPercent,
      criticalPercent,
      used,
      total,
      free,
    }, key, "automatic");
    writeSetting(connection, stateKey, null);
    return {status: "ok", usedPercent, notified: outcome === "delivered" ? "quota-recovered" : null};
  }

  return {status: "ok", usedPercent, notified: null};
}

export async function monitorConnectionNotifications(connection: ManagedConnection) {
  const fetchWorker = async (path: string) => {
    const origin = await managedWorkerOrigin(connection);
    return fetch(origin + "/manage/" + path, {headers: {Authorization: "Bearer " + connection.managementToken},
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12_000)});
  };
  const alertResponse = await fetchWorker("alerts").catch(() => undefined);
  const availability = {kind: "worker-unavailable"};
  if (!alertResponse?.ok) {
    await report(connection, availability);
    return {workerAvailable: false, quota: {status: "unavailable" as const, usedPercent: null, notified: null}};
  }
  writeIncident(connection, "notification-" + digest([destination(connection), availability]), "clear");
  const {items} = await alertResponse.json();
  for (const item of items as Array<{id: string; kind: string; since: string; destinations?: unknown}>) {
    const destinations = Array.isArray(item.destinations) ? item.destinations
      .filter(value => typeof value === "string" && /^[A-Za-z0-9_-]+:[A-Za-z0-9_/-]*$/.test(value))
      .slice(0, 5).map(value => value.slice(0, 180)) : [];
    await report(connection, {kind: item.kind, execution: item.id, since: item.since, ...(destinations.length && {destinations})});
  }
  const storageResponse = await fetchWorker("storage").catch(() => undefined);
  const storageBody = storageResponse?.ok ? await storageResponse.json().catch(() => null) : null;
  const quota = await evaluateQuotaNotification(connection, storageBody);

  const age = connection.alerts?.maxAgeSeconds;
  if (age && connection.sendmqKey) {
    const response = await fetchWorker("backup-freshness?maxAgeSeconds=" + age);
    const result = await response.json();
    if (result.status === "missing" || result.status === "stale") {
      await report(connection, {kind: result.status, execution: result.id});
    } else if (response.ok && result.status === "fresh") {
      writeIncident(connection, "notification-" + digest([destination(connection), {kind: "missing"}]), "clear");
    }
  }
  return {workerAvailable: true, quota};
}

export function startManagedNotifications() {
  if (!managedEnabled() || !allowedHosts().size) return;
  const state = globalThis as typeof globalThis & {dbraftNotificationMonitor?: NodeJS.Timeout};
  if (state.dbraftNotificationMonitor) return;
  let running = false;
  async function poll() {
    if (running) return;
    running = true;
    try {
      await forEachWorkspace(async () => {
        for (const connection of managedConnections()) {
          if (connection.alerts && connection.storage) await monitorConnectionNotifications(connection).catch(() => {});
        }
      });
    } catch {
      // The next polling interval rechecks the server's connection registry.
    } finally {
      running = false;
    }
  }
  state.dbraftNotificationMonitor = setInterval(poll, 60_000).unref();
}
