"use client";

import {FormEvent, useEffect, useState} from "react";
import {Card} from "./ui/card";
import {Picker} from "./ui/controls";
import {nativeChannels, type AlertChannel} from "../lib/alert-channels";
import {dashboardRequest, databaseURL, field, primaryButton, secondaryButton} from "../lib/dashboard-client";

type Settings = {
  enabled: boolean;
  channels: AlertChannel[];
  configured: boolean;
  channel?: AlertChannel;
  host?: string;
  maxAgeSeconds?: number;
  quotaWarningPercent?: number;
  quotaCriticalPercent?: number;
  lastDelivery?: {at: string; delivered: boolean; status: number; attempts: number; unconfirmed?: true};
};

const channelName = (channel: AlertChannel) => channel === "webhook" ? "Webhook" : channel === "email" ? "Email (SMTP)" : nativeChannels[channel].label;

export function ConnectionAlerts({database, scheduledAge}: {database: string; scheduledAge: boolean}) {
  const url = databaseURL("/api/connections/notifications", database);
  const [settings, setSettings] = useState<Settings>();
  const [picked, setPicked] = useState<AlertChannel>();
  const [ntfyAuth, setNtfyAuth] = useState<"none" | "bearer" | "basic">("none");
  const [saves, setSaves] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    dashboardRequest<Settings>(url).then(value => {if (current) setSettings(value);}).catch(error => {
      if (current) {setFailed(true); setMessage(error.message);}
    });
    return () => {current = false;};
  }, [url]);

  const channel = picked ?? settings?.channel ?? settings?.channels[0] ?? "webhook";

  async function update(payload: object, success: string) {
    setBusy(true);
    setFailed(false);
    setMessage("");
    try {
      const response = await dashboardRequest<Settings | {delivered: boolean}>(url, payload);
      setSettings("enabled" in response ? response : await dashboardRequest<Settings>(url));
      setMessage(success);
      return true;
    } catch (error) {
      setFailed(true);
      setMessage((error as Error).message);
      // Show the recorded delivery attempt.
      await dashboardRequest<Settings>(url).then(setSettings, () => {});
      return false;
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const age = data.get("maxAge");
    const warn = data.get("quotaWarningPercent");
    const crit = data.get("quotaCriticalPercent");
    void update({
      action: "save",
      channel,
      ...(channel === "telegram" && {botToken: data.get("botToken"), chatId: data.get("chatId")}),
      ...((channel === "gotify" || channel === "ntfy") && {serverURL: data.get("serverURL")}),
      ...(channel === "ntfy" && {topic: data.get("topic"),
        ...(ntfyAuth === "bearer" && {bearer: data.get("bearer")}),
        ...(ntfyAuth === "basic" && {username: data.get("username"), password: data.get("password")})}),
      ...((channel === "gotify" || channel === "pushover") && {appToken: data.get("appToken")}),
      ...(channel === "pushover" && {userKey: data.get("userKey")}),
      ...((channel === "webhook" || channel === "discord" || channel === "slack") && {webhook: data.get("webhook")}),
      ...(channel === "webhook" && {bearer: data.get("bearer")}),
      ...(channel === "email" && {host: data.get("host"), port: Number(data.get("port")), security: data.get("security"),
        from: data.get("from"), to: data.get("to"),
        ...(data.get("username") && {username: data.get("username"), password: data.get("password")})}),
      maxAgeSeconds: age ? Number(age) * 60 : undefined,
      quotaWarningPercent: warn ? Number(warn) : undefined,
      quotaCriticalPercent: crit ? Number(crit) : undefined,
    }, "Notification settings saved.").then(ok => {
      // Remount to clear the secrets. A form reset would also revert the selected channel.
      if (ok) setSaves(count => count + 1);
    });
  }

  return <Card className="space-y-3">
    <h2 className="text-lg font-semibold">External backup alerts</h2>
    {settings?.configured && <p>
      {channelName(settings.channel ?? "webhook")} connected{settings.channel === "webhook" || settings.channel === "email" ? ` to ${settings.host}` : ""}
      {settings.maxAgeSeconds ? ` · Backup age limit ${settings.maxAgeSeconds / 60} minutes` : ""}
      {` · Quota alerts ${settings.quotaWarningPercent ?? 80}% / ${settings.quotaCriticalPercent ?? 95}%`}
    </p>}
    {settings?.lastDelivery && <p className="text-sm text-raft-muted">
      Last delivery {settings.lastDelivery.unconfirmed ? "unconfirmed" : settings.lastDelivery.delivered ? "succeeded" : "failed"} <time dateTime={settings.lastDelivery.at}>{new Date(settings.lastDelivery.at).toLocaleString()}</time>
      {settings.lastDelivery.delivered || settings.lastDelivery.unconfirmed ? "" : settings.lastDelivery.status
        ? ` (${settings.channel === "email" ? "SMTP" : "HTTP"} ${settings.lastDelivery.status})` : " (no response)"}
    </p>}
    {settings?.enabled ? <form key={saves} className="dashboard-form grid gap-3" onSubmit={save}>
      <div className="grid gap-1">
        <label htmlFor="alert-channel">Send alerts to</label>
        <Picker id="alert-channel" placeholder="Select a channel" value={channel} disabled={busy}
          options={settings.channels.map(value => ({value, label: channelName(value)}))} onChange={value => setPicked(value as AlertChannel)}/>
      </div>
      {channel === "telegram" ? <>
        <label className="grid gap-1">Bot token
          <input className={field} name="botToken" type="password" autoComplete="off" required disabled={busy}/>
        </label>
        <label className="grid gap-1">Chat ID
          <input className={field} name="chatId" autoComplete="off" required maxLength={33} placeholder="-1001234567890 or @channel" disabled={busy}/>
        </label>
      </> : (channel === "webhook" || channel === "discord" || channel === "slack") && <label className="grid gap-1">{channel === "webhook" ? "Webhook URL" : `${channelName(channel)} webhook URL`}
        <input key={channel} className={field} name="webhook" type="password" autoComplete="off" required disabled={busy}/>
      </label>}
      {(channel === "gotify" || channel === "ntfy") && <label className="grid gap-1">{channelName(channel)} server URL
        <input key={channel} className={field} name="serverURL" type="url" autoComplete="off" placeholder={`https://${channel}.example.com`} required disabled={busy}/>
      </label>}
      {channel === "ntfy" && <>
        <label className="grid gap-1">ntfy topic
          <input className={field} name="topic" type="password" autoComplete="off" required maxLength={64} disabled={busy}/>
        </label>
        <label className="grid gap-1">ntfy authentication
          <select className={field} value={ntfyAuth} onChange={event => setNtfyAuth(event.target.value as typeof ntfyAuth)} disabled={busy}>
            <option value="none">None</option>
            <option value="bearer">Access token</option>
            <option value="basic">Username and password</option>
          </select>
        </label>
        {ntfyAuth === "bearer" && <label className="grid gap-1">ntfy access token
          <input className={field} name="bearer" type="password" autoComplete="off" required disabled={busy}/>
        </label>}
        {ntfyAuth === "basic" && <>
          <label className="grid gap-1">ntfy username
            <input className={field} name="username" autoComplete="off" required disabled={busy}/>
          </label>
          <label className="grid gap-1">ntfy password
            <input className={field} name="password" type="password" autoComplete="off" required disabled={busy}/>
          </label>
        </>}
      </>}
      {(channel === "gotify" || channel === "pushover") && <label className="grid gap-1">Application token
        <input key={channel} className={field} name="appToken" type="password" autoComplete="off" required disabled={busy}/>
      </label>}
      {channel === "pushover" && <label className="grid gap-1">User or group key
        <input className={field} name="userKey" type="password" autoComplete="off" required disabled={busy}/>
      </label>}
      {channel === "webhook" && <label className="grid gap-1">Webhook bearer token (optional)
        <input className={field} name="bearer" type="password" autoComplete="off" disabled={busy}/>
      </label>}
      {channel === "email" && <>
        <div className="grid gap-3 sm:grid-cols-[1fr_8rem_10rem]">
          <label className="grid gap-1">SMTP host
            <input className={field} name="host" autoComplete="off" required placeholder="smtp.example.com" disabled={busy}/>
          </label>
          <label className="grid gap-1">Port
            <input className={field} name="port" type="number" min={1} max={65535} required defaultValue={587} disabled={busy}/>
          </label>
          <label className="grid gap-1">Security
            <select className={field} name="security" defaultValue="starttls" disabled={busy}>
              <option value="starttls">STARTTLS</option>
              <option value="tls">TLS</option>
            </select>
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1">SMTP username (optional)
            <input className={field} name="username" autoComplete="off" disabled={busy}/>
          </label>
          <label className="grid gap-1">SMTP password
            <input className={field} name="password" type="password" autoComplete="off" disabled={busy}/>
          </label>
        </div>
        <label className="grid gap-1">From
          <input className={field} name="from" autoComplete="off" required placeholder="DBRaft <alerts@example.com>" disabled={busy}/>
        </label>
        <label className="grid gap-1">To (comma-separated, up to 10)
          <input className={field} name="to" autoComplete="off" required placeholder="ops@example.com" disabled={busy}/>
        </label>
      </>}
      {scheduledAge && <label className="grid gap-1">Maximum scheduled backup age in minutes (optional)
        <input className={field} name="maxAge" type="number" min={1} max={525600} defaultValue={settings.maxAgeSeconds ? settings.maxAgeSeconds / 60 : ""} disabled={busy}/>
      </label>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1">Storage quota warning % (optional)
          <input className={field} name="quotaWarningPercent" type="number" min={1} max={99} placeholder="80" defaultValue={settings.quotaWarningPercent ?? ""} disabled={busy}/>
        </label>
        <label className="grid gap-1">Storage quota critical % (optional)
          <input className={field} name="quotaCriticalPercent" type="number" min={2} max={100} placeholder="95" defaultValue={settings.quotaCriticalPercent ?? ""} disabled={busy}/>
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button className={primaryButton} disabled={busy}>Save alerts</button>
        {settings.configured && <>
          <button type="button" className={secondaryButton} disabled={busy} onClick={() => void update({action: "test"}, "Test notification delivered.")}>Send test notification</button>
          <button type="button" className={secondaryButton} disabled={busy} onClick={() => void update({action: "disable"}, "External alerts disabled.")}>Disable alerts</button>
        </>}
      </div>
    </form> : settings && <p className="notice">The deployment needs an approved HTTPS notification host.</p>}
    <div aria-live="polite">{(busy || message) && <p className={failed ? "notice notice-error" : "notice"}>{busy ? "Updating notifications…" : message}</p>}</div>
  </Card>;
}
