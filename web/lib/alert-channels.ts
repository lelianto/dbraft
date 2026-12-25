// Notification channel formats and delivery. Kept free of server state so it can be tested directly.
export type NativeChannel = "discord" | "slack" | "telegram";
export type AlertChannel = "webhook" | NativeChannel;
export type AlertTarget = {channel?: AlertChannel; webhook: string; bearer?: string; chatId?: string};
export type AlertEvent = {
  kind: string;
  execution?: string;
  since?: string;
  usedPercent?: number;
  thresholdPercent?: number;
  warningPercent?: number;
  criticalPercent?: number;
  used?: number;
  total?: number;
  free?: number | null;
};
export type AlertMessage = {name: string; id: string; dashboard?: string; event: AlertEvent};
type AlertRequest = {url: string; headers: Record<string, string>; body: Record<string, unknown>};
export type DeliveryResult = {delivered: boolean; status: number; attempts: number};

export const nativeChannels: Record<NativeChannel, {label: string; host: string}> = {
  discord: {label: "Discord", host: "discord.com"},
  slack: {label: "Slack", host: "hooks.slack.com"},
  telegram: {label: "Telegram", host: "api.telegram.org"},
};

const discordWebhook = /^https:\/\/discord\.com\/api(?:\/v\d{1,2})?\/webhooks\/\d{15,21}\/[A-Za-z0-9_-]{50,100}(?:\?thread_id=\d{15,21})?$/;
const slackWebhook = /^https:\/\/hooks\.slack\.com\/services\/[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}\/[A-Za-z0-9]{16,64}$/;
const telegramWebhook = /^https:\/\/api\.telegram\.org\/bot\d{5,16}:[A-Za-z0-9_-]{30,64}\/sendMessage$/;
const telegramChat = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

// Accepts form input or previously stored settings, and throws a message that is safe to show.
export function nativeTarget(channel: NativeChannel, input: Record<string, unknown>): AlertTarget {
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

function describe(kind: string): [Severity, string, string] {
  if (kind.startsWith("integrity-")) {
    return ["Critical", "Backup failed verification", "Do not rely on this archive. Run a new backup and verify it in Recovery."];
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

export function alertRequest(target: AlertTarget, message: AlertMessage, key: string): AlertRequest {
  const {event, dashboard} = message;
  const headers = {"Content-Type": "application/json"};
  const channel = target.channel ?? "webhook";
  if (channel === "webhook") {
    return {url: target.webhook, headers: {...headers, "Idempotency-Key": key, ...(target.bearer && {Authorization: "Bearer " + target.bearer})},
      body: {database: message.id, name: message.name, ...event}};
  }

  const [severity, title, action] = describe(event.kind);
  const heading = `${severity}: ${title}`;
  const fields: [string, string][] = [["Connection", clip(message.name, 200)]];
  if (event.execution) fields.push(["Backup ID", clip(event.execution, 200)]);
  if (event.since) fields.push(["Since", clip(event.since, 40)]);
  if (event.kind.startsWith("integrity-")) fields.push(["Problem", clip(event.kind.slice(10), 60)]);
  if (event.usedPercent !== undefined) {
    fields.push(["Storage used", `${event.usedPercent}%` + (event.thresholdPercent === undefined ? "" : ` (limit ${event.thresholdPercent}%)`)]);
  }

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
  return {url: target.webhook, headers, body: {
    chat_id: target.chatId,
    // No parse_mode: Telegram shows the text literally.
    text: [heading, "", ...fields.map(([name, value]) => `${name}: ${value}`), "", action, ...(dashboard ? [dashboard] : [])].join("\n"),
    link_preview_options: {is_disabled: true},
  }};
}

const maxAttempts = 3;
const maxWait = 5_000;

async function retryAfter(response: Response) {
  const header = Number(response.headers.get("retry-after"));
  let body = 0;
  try {
    const data = JSON.parse((await response.text()).slice(0, 4096));
    body = Number(data.retry_after ?? data.parameters?.retry_after);
  } catch {
    // The header or the default backoff applies.
  }
  return Math.max(0, ...[header, body].filter(Number.isFinite)) * 1000;
}

// Retries rate limits and server errors briefly. Longer outages are left to the next monitoring pass.
export async function deliver({url, headers, body}: AlertRequest, io: {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<DeliveryResult> {
  for (let attempts = 1; ; attempts++) {
    let status = 0;
    let wait = 500 * 2 ** (attempts - 1);
    try {
      const response = await io.fetch(url, {method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000), headers, body: JSON.stringify(body)});
      status = response.status;
      if (status === 429) wait = await retryAfter(response) || wait;
      else await response.body?.cancel().catch(() => {});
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
  const {label} = nativeChannels[channel];
  if (status === 429) return `${label} is limiting requests. Try again later.`;
  if (status === 0 || status >= 500) return `${label} is unavailable. Try again later.`;
  if (channel === "telegram" && (status === 400 || status === 403)) return "Telegram rejected the chat. Check the chat ID and that the bot is a member.";
  if (status === 400) return `${label} rejected the message.`;
  return `${label} rejected the saved credentials. Create new ones and save them again.`;
}
