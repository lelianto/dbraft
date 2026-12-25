"use client";

import {FormEvent, useEffect, useState} from "react";
import {Card} from "./ui/card";
import {Modal, Picker} from "./ui/controls";
import {dangerButton, dashboardRequest, field, primaryButton, secondaryButton} from "../lib/dashboard-client";
import {ConnectionSetup, type ManagedConnectionSummary} from "./connection-setup";
import {ConnectionTools} from "./connection-tools";
import {ConnectionAlerts} from "./connection-alerts";
import {BackupSetupGuide} from "./backup-setup-guide";
import {ConnectionDirectory, databaseProviders, SupportedDatabases, type WorkerConnection} from "./connection-directory";

type Connection = ManagedConnectionSummary;
type Capabilities = {googleWorkspaces: boolean; sendmq: boolean; alerts: boolean; sqlite: boolean; mysql: boolean};
type Inventory = {enabled: boolean; connections: Connection[]; workers?: WorkerConnection[]; backends?: Record<string, string>; capabilities?: Capabilities};

export function Connections({database, onConnect}: {database: string; onConnect: (id: string) => void}) {
  const [inventory, setInventory] = useState<Inventory>();
  const [provider, setProvider] = useState("neon");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<Connection>();
  const [duplicate, setDuplicate] = useState<Connection>();
  const [formOpen, setFormOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Connection>();
  const [deleteConfirm, setDeleteConfirm] = useState("");

  function openForm(value: string, edit?: Connection, copy?: Connection) {
    setProvider(value);
    setEditing(edit);
    setDuplicate(copy);
    setMessage("");
    setFormOpen(true);
    requestAnimationFrame(() => document.getElementById("database-form")?.focus());
  }

  function update(connection: Connection) {
    setInventory(previous => previous && {...previous, connections: previous.connections.some(item => item.id === connection.id) ?
      previous.connections.map(item => item.id === connection.id ? connection : item) : [...previous.connections, connection]});
  }

  useEffect(() => {
    let current = true;
    dashboardRequest<Inventory>("/api/connections").then(result => {
      if (!current) return;
      setInventory(result);
      const url = new URL(window.location.href);
      if (url.searchParams.has("google")) {
        const connected = url.searchParams.get("google") === "connected";
        const selected = url.searchParams.get("database");
        if (connected && selected) onConnect(selected);
        setFailed(!connected);
        setMessage(connected ? "Google Drive connected." : "Google Drive authorization could not be completed.");
        url.searchParams.delete("google");
        url.searchParams.delete("database");
        window.history.replaceState(null, "", url);
      }
    }).catch(error => {
      if (current) {
        setFailed(true);
        setMessage(error.message);
      }
    });
    return () => {current = false;};
  }, [onConnect]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") || "test";
    const fields = new FormData(form);
    setBusy(true);
    setMessage("");
    setFailed(false);
    try {
      const result = await dashboardRequest<{connection?: Connection}>("/api/connections", {
        action, id: editing?.id || duplicate?.id, provider: editing?.provider || provider, name: fields.get("name"),
        connectionURL: fields.get("connectionURL"), ca: fields.get("ca"),
      });
      if (result.connection) {
        const connection = result.connection;
        form.reset();
        update(connection);
        setEditing(undefined);
        setDuplicate(undefined);
        setFormOpen(false);
        setMessage("Connection saved.");
        onConnect(connection.id);
      } else {
        setMessage("Connection test passed.");
      }
    } catch (error) {
      setFailed(true);
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!deleteTarget) return;
    setBusy(true);
    setMessage("");
    setFailed(false);
    try {
      await dashboardRequest("/api/connections", {action: "delete", id: deleteTarget.id, confirmation: deleteConfirm});
      setInventory(previous => previous && {...previous, connections: previous.connections.filter(item => item.id !== deleteTarget.id)});
      setDeleteTarget(undefined);
      setDeleteConfirm("");
      setMessage("Connection deleted.");
      onConnect("");
    } catch (error) {
      setFailed(true);
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const selectedProvider = editing?.provider || provider;
  const providerHelp = databaseProviders.find(item => item.value === selectedProvider)?.help;
  const hint = selectedProvider === "neon" ? "In Neon, choose Connect, select the database and role, then copy the URL with pooling disabled." :
    selectedProvider === "supabase" ? "In Supabase, choose Connect and copy the direct URL or Session pooler URL on port 5432. Use the database password and add the Supabase CA if needed." :
    selectedProvider === "mongo" ? "In Atlas, choose Connect → Drivers. Use a database user, add the database name to the path, and allow the DBRaft server to reach the cluster." :
    selectedProvider === "mysql" ? "Use a MySQL URL (mysql://user:pass@host:3306/database). DBRaft connects with verified TLS (VERIFY_IDENTITY)." :
    selectedProvider === "mariadb" ? "Use a MariaDB URL (mariadb://user:pass@host:3306/database). DBRaft connects with verified server TLS." :
    selectedProvider === "sqlite" ? "Enter the absolute file path on the DBRaft host (for example sqlite:///var/lib/app/data.db). Uses SQLite online backup." :
      "Use the PostgreSQL URL for a dedicated backup role. The server needs network access and the CA for the database certificate.";
  const sqliteAllowed = inventory?.capabilities?.sqlite !== false;
  const mysqlAllowed = inventory?.capabilities?.mysql !== false;
  const availableProviders = databaseProviders.filter(item => (sqliteAllowed || item.value !== "sqlite") &&
    (mysqlAllowed || (item.value !== "mysql" && item.value !== "mariadb")));

  const managed = inventory?.connections.find(connection => connection.id === database);
  const workers = inventory?.workers ?? [];

  return <div className="dashboard-stack">
    {inventory?.enabled && <BackupSetupGuide connection={managed} onOpenDatabase={() => openForm(provider)}/>}
    {inventory && <>
      <SupportedDatabases connections={inventory.connections} enabled={inventory.enabled} sqliteEnabled={sqliteAllowed} mysqlEnabled={mysqlAllowed} onConnect={openForm}/>
      <ConnectionDirectory connections={inventory.connections} workers={workers} backends={inventory.backends ?? {}} active={database}
        onManage={id => {onConnect(id); requestAnimationFrame(() => document.getElementById("managed-connection")?.focus());}}
        onView={onConnect}/>
    </>}
    {!inventory && !message && <p className="notice" role="status">Loading connections…</p>}
    <div aria-live="polite" className="empty:hidden">
      {(busy || message) && <p className={failed ? "notice notice-error" : "notice"}>{busy ? "Testing the database connection…" : message}</p>}
    </div>
    {inventory?.enabled && formOpen && <Card className="space-y-4 setup-section" id="database-form" tabIndex={-1}>
      <h2 className="text-lg font-semibold">{duplicate ? `Add a destination for ${duplicate.name}` : editing ? "Update database credentials" : "Add a database"}</h2>
      <form key={duplicate ? duplicate.id + "-copy" : editing?.id || "new"} className="dashboard-form grid gap-3" onSubmit={submit}>
        {!editing && !duplicate && <div className="grid gap-1">
          <label htmlFor="connection-provider">Provider</label>
          <Picker id="connection-provider" value={provider} onChange={setProvider} options={availableProviders} placeholder="Select a provider" disabled={busy}/>
        </div>}
        <label className="grid gap-1">Connection name
          <input className={field} name="name" defaultValue={editing?.name} maxLength={100} required disabled={busy}/>
        </label>
        {!duplicate && <><label className="grid gap-1">{selectedProvider === "sqlite" ? "SQLite file path" : "Database connection URL"}
          <input className={field} name="connectionURL" type={selectedProvider === "sqlite" ? "text" : "password"} required maxLength={4096} autoComplete="off"
            placeholder={selectedProvider === "sqlite" ? "sqlite:///var/lib/app/data.db" : undefined}
            spellCheck={false} aria-describedby="connection-hint" disabled={busy}/>
        </label>
        <p id="connection-hint" className="text-sm text-raft-muted">{hint}</p>
        {providerHelp && <a href={providerHelp} target="_blank" rel="noopener noreferrer" className="text-sm underline">
          Find the connection URL in the provider guide
        </a>}
        {selectedProvider !== "sqlite" && <label className="grid gap-1">CA certificate (optional)
          <textarea className={field + " min-h-24 font-mono"} name="ca" maxLength={24000} spellCheck={false} disabled={busy}/>
        </label>}</>}
        <div className="flex flex-wrap gap-2">
          {!duplicate && <button className={secondaryButton} value="test" disabled={busy}>Test connection</button>}
          <button className={primaryButton} value={duplicate ? "duplicate" : editing ? "update" : "create"} disabled={busy}>
            {duplicate ? "Create destination connection" : editing ? "Save changes" : "Save connection"}
          </button>
          <button type="button" className={secondaryButton} onClick={() => setFormOpen(false)} disabled={busy}>Cancel</button>
        </div>
      </form>
    </Card>}
    {managed && inventory && <section id="managed-connection" tabIndex={-1} aria-labelledby="managed-connection-title" className="dashboard-stack setup-section" key={managed.id}>
      <div className="managed-connection-heading">
        <h2 id="managed-connection-title" className="text-lg font-semibold">Manage {managed.name}</h2>
        <div className="flex flex-wrap gap-2">
          <button className={secondaryButton} disabled={busy} onClick={() => openForm(managed.provider, managed)}>Edit credentials</button>
          <button className={secondaryButton} disabled={busy} onClick={() => openForm(managed.provider, undefined, managed)}>Add another destination</button>
          <button type="button" className={dangerButton} disabled={busy} onClick={() => {setDeleteTarget(managed); setDeleteConfirm("");}}>Delete connection</button>
        </div>
      </div>
      <ConnectionSetup connection={managed} showSendMQ={!inventory.capabilities?.googleWorkspaces || inventory.capabilities.sendmq}
        onUpdate={connection => {update(connection); onConnect(connection.id);}}/>
      <ConnectionTools connection={managed} connections={inventory.connections}/>
      {(!inventory.capabilities?.googleWorkspaces || inventory.capabilities.alerts) && <ConnectionAlerts database={managed.id}
        scheduledAge={!inventory.capabilities?.googleWorkspaces || inventory.capabilities.sendmq}/>}
    </section>}
    <Modal open={!!deleteTarget} onOpenChange={open => {if (!open) {setDeleteTarget(undefined); setDeleteConfirm("");}}}
      title={deleteTarget ? `Delete ${deleteTarget.name}` : "Delete connection"}
      description="This stops the connection's local worker, disables its worker schedule, and removes saved connection credentials from DBRaft. Existing remote backups stay in your storage.">
      {deleteTarget && <form className="space-y-4" onSubmit={confirmDelete}>
        <label className="grid gap-1.5">Type <strong>{deleteTarget.name}</strong> to confirm
          <input className={field} value={deleteConfirm} onChange={event => setDeleteConfirm(event.target.value)} required autoComplete="off" disabled={busy}/>
        </label>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={secondaryButton} disabled={busy} onClick={() => {setDeleteTarget(undefined); setDeleteConfirm("");}}>Cancel</button>
          <button className={dangerButton} disabled={busy || deleteConfirm !== deleteTarget.name}>Delete connection</button>
        </div>
      </form>}
    </Modal>
  </div>;
}
