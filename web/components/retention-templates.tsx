"use client";

import {FormEvent, useEffect, useState} from "react";
import {dashboardRequest, dangerButton, field, primaryButton, secondaryButton} from "../lib/dashboard-client";
import type {Policy, RetentionTemplate, RetentionValues} from "../lib/retention-state";

const endpoint = "/api/manage";
const tierNames = ["daily", "weekly", "monthly", "yearly"] as const;
const tierLimits = {daily: 366, weekly: 260, monthly: 120, yearly: 50};
const tierLabels = {daily: "Daily", weekly: "Weekly", monthly: "Monthly", yearly: "Yearly"};
const defaultTiers = () => ({daily: 7, weekly: 4, monthly: 12, yearly: 3, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"});

export function RetentionFields({value, onChange, disabled, prefix = "", savedTiers}: {
  value: RetentionValues; onChange: (value: RetentionValues) => void; disabled: boolean; prefix?: string; savedTiers?: RetentionValues["gfs"];
}) {
  const {days, minKeep, gfs} = value;
  return <>
    <label className="grid gap-1">Days to keep
      <input className={field + " w-36"} type="number" min={1} max={3650} required
        value={days || ""} disabled={disabled} onChange={event => onChange({...value, days: event.target.valueAsNumber})}/>
    </label>
    <label className="grid gap-1">Minimum verified copies
      <input className={field + " w-36"} type="number" min={2} max={1000} required
        value={minKeep || ""} disabled={disabled} onChange={event => onChange({...value, minKeep: event.target.valueAsNumber})}/>
    </label>
    <label className="inline-flex w-full items-center gap-2">
      <input type="checkbox" checked={!!gfs} disabled={disabled}
        onChange={event => onChange({...value, gfs: event.target.checked ? savedTiers ?? defaultTiers() : undefined})}/>
      Keep daily, weekly, monthly, and yearly copies
    </label>
    {gfs && <>
      <p id={prefix + "gfs-help"} className="w-full text-sm text-raft-muted">Each count keeps the newest verified backup from that many recent periods, even past the age limit.</p>
      {tierNames.map(name => <label className="grid gap-1" key={name}>{tierLabels[name]} copies
        <input className={field + " w-28"} name={prefix + "gfs-" + name} type="number" min={0} max={tierLimits[name]} required
          aria-describedby={prefix + "gfs-help"} value={Number.isNaN(gfs[name]) ? "" : gfs[name]} disabled={disabled}
          onChange={event => onChange({...value, gfs: {...gfs, [name]: event.target.valueAsNumber}})}/>
      </label>)}
      <label className="grid gap-1">Tier timezone
        <input className={field + " w-52"} name={prefix + "gfs-timezone"} required maxLength={100} placeholder="Asia/Jakarta"
          value={gfs.timezone} disabled={disabled} onChange={event => onChange({...value, gfs: {...gfs, timezone: event.target.value.trim()}})}/>
      </label>
    </>}
  </>;
}

export function retentionDescription({days, minKeep, gfs}: RetentionValues) {
  return `${days} days, at least ${minKeep} verified copies` +
    (gfs ? `, ${gfs.daily} daily, ${gfs.weekly} weekly, ${gfs.monthly} monthly, ${gfs.yearly} yearly (${gfs.timezone})` : "");
}

export function RetentionTemplates({url, policy, disabled, setBusy, onApply}: {
  url: string; policy?: Policy; disabled: boolean; setBusy: (message: string) => void; onApply: (policy: Policy) => void;
}) {
  const [templates, setTemplates] = useState<RetentionTemplate[]>();
  const [selected, setSelected] = useState("");
  const [replace, setReplace] = useState(false);
  const [editor, setEditor] = useState<(RetentionValues & {name: string; id?: string; version?: number})>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const template = templates?.find(item => item.id === selected);
  const alreadyApplied = !!template && policy?.template?.id === template.id && policy.template.version === template.version;

  useEffect(() => {
    let active = true;
    dashboardRequest<{items: RetentionTemplate[]}>(endpoint + "?view=retention-templates").then(({items}) => {
      if (active) setTemplates(items);
    }).catch(error => {if (active) setError(error.message);});
    return () => {active = false;};
  }, [refresh]);

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    setMessage("");
    setError("");
    try {
      await action();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy("");
    }
  }

  function saveTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    void run("Saving retention template…", async () => {
      const saved = await dashboardRequest<RetentionTemplate>(endpoint, {
        ...editor, action: editor.id ? "retention-template-update" : "retention-template-create", gfs: editor.gfs ?? null,
      });
      setEditor(undefined);
      setSelected(saved.id);
      setReplace(false);
      setTemplates(items => [...(items ?? []).filter(item => item.id !== saved.id), saved]
        .sort((a, b) => a.name.localeCompare(b.name)));
      setMessage("Template saved.");
    });
  }

  function applyTemplate() {
    if (!template) return;
    void run("Applying retention template…", async () => {
      const saved = await dashboardRequest<Policy>(url, {
        action: "retention-template-apply", id: template.id, version: template.version, replace,
      });
      onApply(saved);
      setReplace(false);
      setMessage("Template applied. Preview retention before selecting backups for deletion.");
    });
  }

  function deleteTemplate() {
    if (!template || !window.confirm(`Delete template “${template.name}”? Connections will keep their applied policies.`)) return;
    void run("Deleting retention template…", async () => {
      await dashboardRequest(endpoint, {action: "retention-template-delete", id: template.id, version: template.version});
      setSelected("");
      setReplace(false);
      setTemplates(items => items?.filter(item => item.id !== template.id));
      setMessage("Template deleted.");
    });
  }

  return <section className="space-y-3 border-t border-raft-line pt-4">
    <h3 className="font-semibold">Retention templates</h3>
    {templates && <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1">Workspace template
        <select className={field} value={selected} disabled={disabled || !!editor}
          onChange={event => {setSelected(event.target.value); setReplace(false);}}>
          <option value="">Select a template</option>
          {templates.map(item => <option value={item.id} key={item.id}>{item.name} (v{item.version})</option>)}
        </select>
      </label>
      <button type="button" className={secondaryButton} disabled={disabled || !!editor}
        onClick={() => setEditor({name: "", days: policy?.days ?? 30, minKeep: policy?.minKeep ?? 2, gfs: policy?.gfs})}>New template</button>
    </div>}
    {template && !editor && <>
      <p className="text-sm text-raft-muted">{retentionDescription(template)}</p>
      {policy?.configured && !alreadyApplied && <label className="inline-flex items-center gap-2">
        <input type="checkbox" checked={replace} disabled={disabled} onChange={event => setReplace(event.target.checked)}/>
        Replace the current connection policy
      </label>}
      <div className="flex flex-wrap gap-3">
        <button type="button" className={primaryButton} disabled={disabled || !policy || alreadyApplied || (policy.configured && !replace)}
          onClick={applyTemplate}>Apply template</button>
        <button type="button" className={secondaryButton} disabled={disabled} onClick={() => setEditor(template)}>Edit template</button>
        <button type="button" className={dangerButton} disabled={disabled} onClick={deleteTemplate}>Delete template</button>
      </div>
    </>}
    {editor && <form className="flex flex-wrap items-end gap-3" onSubmit={saveTemplate}>
      <label className="grid w-full gap-1">Template name
        <input className={field + " max-w-sm"} value={editor.name} disabled={disabled} required maxLength={80}
          onChange={event => setEditor({...editor, name: event.target.value})}/>
      </label>
      <RetentionFields value={editor} disabled={disabled} prefix="template-" onChange={value => setEditor({...editor, ...value})}/>
      <button className={primaryButton} disabled={disabled}>{editor.id ? "Save template version" : "Create template"}</button>
      <button type="button" className={secondaryButton} disabled={disabled} onClick={() => setEditor(undefined)}>Cancel</button>
    </form>}
    <div aria-live="polite">{message && <p className="text-sm">{message}</p>}</div>
    {error && <div className="space-y-2">
      <p className="notice notice-error" role="alert">{error}</p>
      <button type="button" className={secondaryButton} disabled={disabled}
        onClick={() => {setError(""); setEditor(undefined); setReplace(false); setRefresh(value => value + 1);}}>Reload templates</button>
    </div>}
  </section>;
}
