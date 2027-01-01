// Notification channel formats and delivery. Kept free of server state so it can be tested directly.
export type NativeChannel = "discord" | "slack" | "telegram" | "gotify" | "pushover" | "ntfy";
export type AlertChannel = "webhook" | NativeChannel | "email";
export type AlertTarget = {
  channel?: AlertChannel; webhook: string; bearer?: string; chatId?: string; appToken?: string; userKey?: string;
  topic?: string; username?: string; password?: string;
  // Email only. The webhook field holds smtp://host:port or smtps://host:port.
  security?: "tls" | "starttls"; from?: string; to?: string[];
};
export type AlertEvent = {
  kind: string;
  execution?: string;
  since?: string;
  destinations?: string[];
  usedPercent?: number;
  thresholdPercent?: number;
  warningPercent?: number;
  criticalPercent?: number;
  used?: number;
  total?: number;
  free?: number | null;
};
export type AlertMessage = {name: string; id: string; dashboard?: string; event: AlertEvent};
type AlertRequest = {url: string; headers: Record<string, string>; body: Record<string, unknown>; channel?: NativeChannel};
export type DeliveryResult = {delivered: boolean; status: number; attempts: number};

export const nativeChannels: Record<NativeChannel, {label: string; host?: string}> = {
  discord: {label: "Discord", host: "discord.com"},
  slack: {label: "Slack", host: "hooks.slack.com"},
  telegram: {label: "Telegram", host: "api.telegram.org"},
  gotify: {label: "Gotify"},
  pushover: {label: "Pushover", host: "api.pushover.net"},
  ntfy: {label: "ntfy"},
};

const discordWebhook = /^https:\/\/discord\.com\/api(?:\/v\d{1,2})?\/webhooks\/\d{15,21}\/[A-Za-z0-9_-]{50,100}(?:\?thread_id=\d{15,21})?$/;
const slackWebhook = /^https:\/\/hooks\.slack\.com\/services\/[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}\/[A-Za-z0-9]{16,64}$/;
const telegramWebhook = /^https:\/\/api\.telegram\.org\/bot\d{5,16}:[A-Za-z0-9_-]{30,64}\/sendMessage$/;
const telegramChat = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;
const pushoverKey = /^[A-Za-z0-9]{30}$/;

function gotifyTarget(input: Record<string, unknown>): AlertTarget {
  const {serverURL, appToken} = input;
  if (typeof appToken !== "string" || !/^[A-Za-z0-9_.~-]{1,512}$/.test(appToken)) {
    throw Error("Enter a valid Gotify application token.");
  }
  const endpoint = serverURL === undefined ? input.webhook : serverURL;
  try {
    if (typeof endpoint !== "string" || endpoint.length > 2048 || /[?#\\]/.test(endpoint)) throw Error();
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.port || url.username || url.password) throw Error();
    if (serverURL !== undefined) url.pathname = url.pathname.replace(/\/+$/, "") + "/message";
    if (!/^(?:\/[A-Za-z0-9._~-]+)*\/message$/.test(url.pathname)) throw Error();
    return {channel: "gotify", webhook: url.href, appToken};
  } catch {
    throw Error("Enter a Gotify server URL using HTTPS without a custom port, query or fragment.");
  }
}

function ntfyTarget(input: Record<string, unknown>): AlertTarget {
  const {serverURL = input.webhook, topic, bearer, username, password} = input;
  let webhook: string;
  try {
    if (typeof serverURL !== "string" || serverURL.length > 2048 || !/^https:\/\/[^/?#\\\s]+\/?$/.test(serverURL)) throw Error();
    const url = new URL(serverURL);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.pathname !== "/") throw Error();
    webhook = url.href;
  } catch {
    throw Error("Enter the ntfy HTTPS server origin without a topic path, custom port, query or fragment.");
  }
  if (typeof topic !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
    throw Error("Enter an ntfy topic of 1 to 64 letters, numbers, hyphens or underscores.");
  }
  const target: AlertTarget = {channel: "ntfy", webhook, topic};
  if (bearer !== undefined) {
    if (username !== undefined || password !== undefined || typeof bearer !== "string" || !/^[\x21-\x7e]{1,512}$/.test(bearer)) {
      throw Error("Enter a valid ntfy access token without a username or password.");
    }
    return {...target, bearer};
  }
  if (username === undefined && password === undefined) return target;
  if (typeof username !== "string" || !/^[^:\p{Cc}]{1,128}$/u.test(username) ||
      typeof password !== "string" || !/^[^\p{Cc}]{1,512}$/u.test(password)) {
    throw Error("Enter both an ntfy username and password. The username cannot contain a colon.");
  }
  return {...target, username, password};
}

// Accepts form input or previously stored settings, and throws a message that is safe to show.
export function nativeTarget(channel: NativeChannel, input: Record<string, unknown>): AlertTarget {
  if (channel === "ntfy") return ntfyTarget(input);
  if (channel === "gotify") return gotifyTarget(input);
  if (channel === "pushover") {
    const {appToken, userKey} = input;
    if (typeof appToken !== "string" || !pushoverKey.test(appToken)) throw Error("Enter a valid Pushover application token.");
    if (typeof userKey !== "string" || !pushoverKey.test(userKey)) throw Error("Enter a valid Pushover user or group key.");
    return {channel, webhook: "https://api.pushover.net/1/messages.json", appToken, userKey};
  }
  if (channel === "telegram") {
    const {botToken, chatId} = input;
    const webhook = botToken === undefined ? input.webhook : `https://api.telegram.org/bot${botToken}/sendMessage`;
    if (typeof webhook !== "string" || !telegramWebhook.test(webhook)) throw Error("Enter the Telegram bot token issued by BotFather.");
    if (typeof chatId !== "string" || !telegramChat.test(chatId)) throw Error("Enter a numeric Telegram chat ID or a public @channel name.");
    return {channel, webhook, chatId};
  }
  const {webhook} = input;
  if (typeof webhook !== "string" || !(channel === "discord" ? discordWebhook : slackWebhook).test(webhook)) {
    throw Error(channel === "discord" ? "Enter a Discord webhook URL that starts with https://discord.com/api/webhooks/."
      : "Enter a Slack incoming webhook URL that starts with https://hooks.slack.com/services/.");
  }
  return {channel, webhook};
}

type Severity = "Critical" | "Warning" | "Info" | "Resolved";
const colors: Record<Severity, number> = {Critical: 0xd92d20, Warning: 0xdc8a04, Info: 0x2e6be6, Resolved: 0x198754};
const gotifyPriority: Record<Severity, number> = {Critical: 8, Warning: 5, Info: 2, Resolved: 2};
const pushoverPriority: Record<Severity, number> = {Critical: 1, Warning: 0, Info: -1, Resolved: -1};
const ntfyPriority: Record<Severity, number> = {Critical: 5, Warning: 4, Info: 3, Resolved: 2};

function describe(kind: string): [Severity, string, string] {
  if (kind.startsWith("integrity-")) {
    return ["Critical", "Backup failed verification", "Do not rely on this archive. Run a new backup and verify it in Recovery."];
  }
  if (kind === "restore-drill-failed" || kind === "restore-drill-missed") {
    return ["Critical", kind.endsWith("failed") ? "Restore drill failed" : "Restore drill missed",
      "Open Recovery to see why, fix the cause, and run the drill again."];
  }
  if (kind.startsWith("restore-drill-") && kind.endsWith("-exceeded")) {
    return ["Warning", "Recovery objective missed", "The last restore drill took longer or restored older data than the objective allows."];
  }
  switch (kind) {
    case "failed": return ["Critical", "Backup failed", "Check the worker log, fix the cause, and run the backup again."];
    case "stalled": return ["Critical", "Backup stalled", "The run passed its deadline. Check the worker and run the backup again."];
    case "missing": return ["Critical", "No successful backup", "Run a backup and check that the schedule is active."];
    case "stale": return ["Warning", "Backup overdue", "The latest backup is older than the configured limit. Check the schedule."];
    case "worker-unavailable": return ["Critical", "Backup worker unavailable", "Check the DBRaft host. Scheduled backups may not be running."];
    case "quota-critical": return ["Critical", "Storage critically full", "Free space or extend storage before the next backup."];
    case "quota-warning": return ["Warning", "Storage almost full", "Review retention or extend storage."];
    case "quota-recovered": return ["Resolved", "Storage usage recovered", "No action needed."];
    case "test": return ["Info", "Test notification", "DBRaft can deliver alerts to this destination."];
    default: return ["Warning", "Backup alert", "Open DBRaft for details."];
  }
}

const clip = (value: string, limit: number) => value.length > limit ? value.slice(0, limit - 1) + "…" : value;
const escapeDiscord = (value: string) => value.replace(/[\\`*_~|>#[\]()<@:-]/g, "\\$&");
const escapeSlack = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The selected, human-readable parts of an alert. Other event fields are never sent.
function summarize({event, name}: AlertMessage) {
  const [severity, title, action] = describe(event.kind);
  const fields: [string, string][] = [["Connection", clip(name, 200)]];
  if (event.execution) fields.push(["Backup ID", clip(event.execution, 200)]);
  if (event.since) fields.push(["Since", clip(event.since, 40)]);
  if (event.destinations?.length) fields.push(["Backup destinations needing attention", event.destinations.join(", ")]);
  if (event.kind.startsWith("integrity-")) fields.push(["Problem", clip(event.kind.slice(10), 60)]);
  if (event.usedPercent !== undefined) {
    fields.push(["Storage used", `${event.usedPercent}%` + (event.thresholdPercent === undefined ? "" : ` (limit ${event.thresholdPercent}%)`)]);
  }
  return {severity, heading: `${severity}: ${title}`, action, fields};
}

/** Plain-text email subject and body. Values are kept on one line so they cannot add headers or fake sections. */
export function emailContent(message: AlertMessage) {
  const {heading, action, fields} = summarize(message);
  const line = (value: string) => value.replace(/[\r\n\t]+/g, " ");
  return {
    subject: line(`${heading} (${fields[0][1]})`),
    text: [...fields.map(([name, value]) => `${name}: ${line(value)}`), "", action,
      ...(message.dashboard ? ["", line(message.dashboard)] : [])].join("\n"),
  };
}

export function alertRequest(target: AlertTarget, message: AlertMessage, key: string): AlertRequest {
  const {event, dashboard} = message;
  const headers = {"Content-Type": "application/json"};
  const channel = target.channel ?? "webhook";
  if (channel === "email") throw Error("Email alerts are sent over SMTP.");
  if (channel === "webhook") {
    return {url: target.webhook, headers: {...headers, "Idempotency-Key": key, ...(target.bearer && {Authorization: "Bearer " + target.bearer})},
      body: {database: message.id, name: message.name, ...event}};
  }

  const {severity, heading, action, fields} = summarize(message);

  if (channel === "discord") {
    return {url: target.webhook, headers, body: {
      username: "DBRaft",
      allowed_mentions: {parse: []},
      embeds: [{title: heading, color: colors[severity], description: action + (dashboard ? "\n" + dashboard : ""),
        fields: fields.map(([name, value]) => ({name, value: escapeDiscord(value), inline: true}))}],
    }};
  }
  if (channel === "slack") {
    const plain = (text: string) => ({type: "plain_text", text, emoji: false});
    return {url: target.webhook, headers, body: {
      text: escapeSlack(`${heading} (${fields[0][1]})`),
      blocks: [
        {type: "header", text: plain(heading)},
        {type: "section", fields: fields.map(([name, value]) => plain(`${name}\n${value}`))},
        {type: "section", text: {type: "mrkdwn", text: action + (dashboard ? ` <${escapeSlack(dashboard)}|Open DBRaft>` : "")}},
      ],
    }};
  }
  const details = [...fields.map(([name, value]) => `${name}: ${value}`), "", action];
  if (channel === "gotify") {
    return {url: target.webhook, headers: {...headers, "X-Gotify-Key": target.appToken!},
      body: {title: heading, message: [...details, ...(dashboard ? [dashboard] : [])].join("\n"), priority: gotifyPriority[severity]}};
  }
  if (channel === "pushover") {
    return {channel, url: target.webhook, headers, body: {
      token: target.appToken, user: target.userKey, title: heading, message: details.join("\n"), priority: pushoverPriority[severity],
      ...(dashboard && dashboard.length <= 512 && {url: dashboard, url_title: "Open DBRaft"}),
    }};
  }
  if (channel === "ntfy") {
    const basic = target.username === undefined ? undefined :
      btoa(String.fromCharCode(...new TextEncoder().encode(`${target.username}:${target.password}`)));
    const authorization = target.bearer ? "Bearer " + target.bearer : basic && "Basic " + basic;
    return {channel, url: target.webhook, headers: {...headers, ...(authorization && {Authorization: authorization})},
      body: {topic: target.topic, title: heading, message: details.join("\n"), priority: ntfyPriority[severity],
        ...(dashboard && {click: dashboard})}};
  }
  return {url: target.webhook, headers, body: {
    chat_id: target.chatId,
    // No parse_mode: Telegram shows the text literally.
    text: [heading, "", ...details, ...(dashboard ? [dashboard] : [])].join("\n"),
    link_preview_options: {is_disabled: true},
  }};
}

const maxAttempts = 3;
const maxWait = 5_000;

async function responseJSON(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.length;
      if (bytes > 4096) return null;
      text += decoder.decode(value, {stream: true});
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function retryAfter(response: Response, channel?: NativeChannel) {
  const header = Number(response.headers.get("retry-after"));
  const data = await responseJSON(response);
  const body = Number(data?.retry_after ?? data?.parameters?.retry_after);
  const reset = channel === "pushover" ? Number(response.headers.get("x-limit-app-reset")) - Date.now() / 1000 : 0;
  return Math.max(0, ...[header, body, reset].filter(Number.isFinite)) * 1000;
}

// Retries rate limits and server errors briefly. Longer outages are left to the next monitoring pass.
export async function deliver({url, headers, body, channel}: AlertRequest, io: {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<DeliveryResult> {
  for (let attempts = 1; ; attempts++) {
    let status = 0;
    let wait = 500 * 2 ** (attempts - 1);
    try {
      const response = await io.fetch(url, {method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000), headers, body: JSON.stringify(body)});
      status = response.status;
      if (status === 429) wait = await retryAfter(response, channel) || wait;
      else if (response.ok && (channel === "pushover" || channel === "ntfy")) {
        const confirmation = await responseJSON(response);
        const matched = channel === "pushover" ? confirmation?.status === 1 :
          confirmation?.event === "message" && confirmation.topic === body.topic &&
          typeof confirmation.id === "string" && confirmation.id.length > 0;
        return {delivered: status === 200 && matched, status, attempts};
      } else await response.body?.cancel().catch(() => {});
      if (response.ok) return {delivered: true, status, attempts};
    } catch {
      // The provider may have accepted a request that timed out, so do not repeat it here.
      // The error is dropped because it can contain the secret URL.
      if (status !== 429) return {delivered: false, status, attempts};
    }
    if ((status !== 429 && status < 500) || attempts === maxAttempts || wait > maxWait) return {delivered: false, status, attempts};
    await io.sleep(wait);
  }
}

export function deliveryError(channel: AlertChannel, status: number) {
  if (channel === "webhook") return status ? "The webhook rejected the notification." : "The webhook could not be reached.";
  if (channel === "email") {
    if (status === 535 || status === 534 || status === 530) return "The SMTP server rejected the username or password.";
    if (status >= 500) return "The SMTP server rejected the message. Check the sender and recipient addresses.";
    if (status >= 400) return "The SMTP server is temporarily unavailable. Try again later.";
    return "The SMTP server could not be reached over a trusted TLS connection. Check the host, port, security mode and certificate.";
  }
  const {label} = nativeChannels[channel];
  if (status === 429) return `${label} is limiting requests. Try again later.`;
  if (status === 0 || status >= 500) return `${label} is unavailable. Try again later.`;
  if ((channel === "pushover" || channel === "ntfy") && status >= 200 && status < 300) return `${label} did not confirm the notification.`;
  if (channel === "pushover" && status === 400) return "Pushover rejected the request. Check the application token and user or group key.";
  if (channel === "telegram" && (status === 400 || status === 403)) return "Telegram rejected the chat. Check the chat ID and that the bot is a member.";
  if (channel === "ntfy" && (status === 401 || status === 403)) return "ntfy rejected the request. Check the credentials and topic publish permissions.";
  if (status === 400) return `${label} rejected the message.`;
  return `${label} rejected the saved credentials. Create new ones and save them again.`;
}
