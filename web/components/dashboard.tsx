"use client";

import {useCallback, useEffect, useRef, useState} from "react";
import {CalendarDays, Database, GitBranch, LogOut, Menu, Monitor, Moon, PanelLeftClose, PanelLeftOpen, Plus, ScrollText, Sun, X} from "lucide-react";
import {toast, Toaster} from "sonner";
import {useScrolled} from "./landing-header";
import {Management} from "./management";
import {BackupCalendar} from "./backup-calendar";
import {Recovery} from "./recovery";
import {Schedules} from "./schedules";
import {NativeScheduleSettings} from "./native-schedule";
import {Connections} from "./connections";
import {ContextTimeline} from "./context-timeline";
import {PostgresWorkflows} from "./postgres-workflows";
import {DashboardEmptyState} from "./dashboard-empty-state";
import {Card} from "./ui/card";
import {Modal, Picker} from "./ui/controls";
import {dashboardRequest, databaseURL, field, primaryButton, secondaryButton} from "../lib/dashboard-client";

type DatabaseOption = {id: string; name: string; type: string; executionReady?: boolean; managementReady?: boolean; scheduleReady?: boolean};
type AccountProfile = {email: string; name?: string; createdAt?: string; lastSeenAt?: string; signInCount?: number};

const views = {
  overview: {label: "Overview", title: "Backup overview", description: "Review backup activity, storage usage, and worker alerts."},
  connections: {label: "Connections", title: "Database connections", description: "See which databases are supported and where each connection backs up."},
  schedules: {label: "Schedules", title: "Backup schedules", description: "Configure a worker schedule or manage SendMQ deliveries."},
  calendar: {label: "Calendar", title: "Backup calendar", description: "Review projected schedules and recorded runs across connections."},
  context: {label: "Context Timeline", title: "Context Timeline", description: "Browse coding-agent checkpoints and prepare a handoff from saved evidence."},
  recovery: {label: "Recovery", title: "Recovery", description: "Verify encrypted backups and prepare them for offline recovery."},
  backup: {label: "Backup", title: "Database backups", description: "Run encrypted backups with saved connections and track verification."},
  migration: {label: "Migration", title: "PostgreSQL migration", description: "Run a masked migration, review reconciliation, and manage cutover and rollback."},
  retention: {label: "Retention", title: "Retention policy", description: "Set how many verified backups to keep and preview the effect of your policy."},
} as const;
type View = keyof typeof views;
const viewNames = Object.keys(views) as View[];
const navigation: {label?: string; views: View[]}[] = [
  {views: ["overview", "connections"]},
  {label: "Protect", views: ["backup", "schedules", "calendar", "retention"]},
  {label: "Restore", views: ["recovery", "migration"]},
  {label: "Agents", views: ["context"]},
];
const themes = [
  {value: "system", label: "System"},
  {value: "light", label: "Light"},
  {value: "dark", label: "Dark"},
] as const;
type Theme = (typeof themes)[number]["value"];

function BackupExecution({database, open, onOpenChange, onRun}: {
  database: string; open: boolean; onOpenChange: (open: boolean) => void; onRun: () => void;
}) {
  const [id, setID] = useState("");
  const [timeout, setTimeoutSeconds] = useState("");
  const [result, setResult] = useState<{text: string; failed: boolean; completed?: boolean}>();
  const [busy, setBusy] = useState<"POST" | "GET">();
  const valid = /^[a-zA-Z0-9_-]{1,100}$/.test(id);

  useEffect(() => {
    if (!open && result?.completed) {
      setID("");
      setResult(undefined);
    }
  }, [open, result]);

  async function action(method: "POST" | "GET") {
    const executionID = id || "manual-" + crypto.randomUUID();
    setID(executionID);
    setBusy(method);
    setResult(undefined);
    try {
      const params = {id: executionID, ...(method === "POST" && timeout ? {timeoutSeconds: timeout} : {})};
      const response = await fetch(databaseURL("/api/backup", database, params), {method, headers: {"x-backup-action": "run"}});
      const text = await response.text();
      let detail = text.trim();
      try {
        const payload = JSON.parse(text);
        detail = payload.Status ? "Status: " + payload.Status : payload.error || detail;
      } catch {
        // Some worker errors are plain text.
      }
      setResult({
        text: detail || (response.ok ? "Request completed." : "Request failed."),
        failed: !response.ok,
        completed: response.ok && method === "POST",
      });
      if (method === "POST") {
        onRun();
        if (response.ok) toast.success("Backup completed");
        else toast.error("Backup request failed");
      }
    } catch {
      setResult({text: "Request interrupted. Check this execution before retrying.", failed: true});
      toast.error("Could not reach the backup worker");
    } finally {
      setBusy(undefined);
    }
  }

  return <Modal open={open} onOpenChange={onOpenChange} title="Run a backup"
    description="Start an encrypted backup for the selected database or check an existing execution.">
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault();
      void action("POST");
    }}>
      <label className="grid gap-1.5">Execution ID
        <input className={field} disabled={!!busy} value={id} onChange={event => {
          setID(event.target.value);
          setResult(undefined);
        }} placeholder="Generated automatically" maxLength={100} autoComplete="off"/>
      </label>
      <label className="grid gap-1.5">Backup timeout in seconds (optional)
        <input className={field} type="number" min={1} max={7200} value={timeout} onChange={event => setTimeoutSeconds(event.target.value)}
          placeholder="1800" disabled={!!busy}/>
      </label>
      <div aria-live="polite">
        {busy && <p className="notice">{busy === "POST" ? "Running encrypted backup…" : "Checking execution…"}</p>}
        {result && <p className={result.failed ? "notice notice-error" : "notice"}>{result.text}</p>}
      </div>
      <div className="flex flex-wrap justify-end gap-2.5">
        {result?.completed && <a className={secondaryButton} href="#recovery">Open Recovery</a>}
        <button type="button" disabled={!!busy || !valid} onClick={() => void action("GET")} className={secondaryButton}>Check execution</button>
        <button disabled={!!busy || (!!id && (!valid || /^smq-[a-f0-9]{64}$/.test(id)))} className={primaryButton}>Run backup</button>
      </div>
    </form>
  </Modal>;
}

export default function Dashboard({googleSignOut = false, personalWorkspace = false}: {googleSignOut?: boolean; personalWorkspace?: boolean}) {
  const [theme, setTheme] = useState<Theme>("system");
  const [collapsed, setCollapsed] = useState(false);
  const [connections, setConnections] = useState<DatabaseOption[]>([]);
  const [account, setAccount] = useState<AccountProfile>();
  const [database, setDatabase] = useState("");
  const [view, setView] = useState<View>("overview");
  const [recoveryLink, setRecoveryLink] = useState<{database: string; backup: string}>();
  const [status, setStatus] = useState("Loading databases…");
  const [inventoryLoaded, setInventoryLoaded] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [inventoryVersion, setInventoryVersion] = useState(0);
  const backupButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const scrolled = useScrolled();
  const selectConnection = useCallback((id: string) => {
    setDatabase(id);
    setInventoryVersion(version => version + 1);
  }, []);

  useEffect(() => {
    const {theme: savedTheme, sidebar} = document.documentElement.dataset;
    if (savedTheme === "light" || savedTheme === "dark") setTheme(savedTheme);
    setCollapsed(sidebar === "collapsed");
  }, []);

  function changeTheme(value: string) {
    const choice = themes.find(option => option.value === value);
    if (!choice) return;
    setTheme(choice.value);
    if (choice.value === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = choice.value;
    try { localStorage.setItem("dbraft-theme", choice.value); } catch {}
  }

  function toggleSidebar() {
    const next = !collapsed;
    setCollapsed(next);
    if (next) document.documentElement.dataset.sidebar = "collapsed";
    else delete document.documentElement.dataset.sidebar;
    try { localStorage.setItem("dbraft-sidebar", next ? "collapsed" : "expanded"); } catch {}
  }

  useEffect(() => {
    function syncView() {
      setMenuOpen(false);
      const [hash, search] = window.location.hash.slice(1).split("?", 2);
      if (hash === "main-content") return;
      setView(hash === "workflows" ? "backup" : viewNames.find(name => name === hash) ?? "overview");
      if (hash === "recovery" && search) {
        const params = new URLSearchParams(search);
        const database = params.get("database");
        const backup = params.get("backup");
        setRecoveryLink(database && backup && /^[a-zA-Z0-9_-]{1,100}$/.test(backup) ? {database, backup} : undefined);
      } else {
        setRecoveryLink(undefined);
      }
      setBackupOpen(false);
    }
    syncView();
    window.addEventListener("hashchange", syncView);
    return () => window.removeEventListener("hashchange", syncView);
  }, []);

  useEffect(() => {
    if (recoveryLink && connections.some(connection => connection.id === recoveryLink.database)) setDatabase(recoveryLink.database);
  }, [connections, recoveryLink]);

  function closeMenu() {
    menuButton.current?.focus({preventScroll: true});
    setMenuOpen(false);
  }

  useEffect(() => {
    if (!menuOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      // An open theme picker handles Escape first.
      if (event.key === "Escape" && !event.defaultPrevented) closeMenu();
    }
    const desktop = window.matchMedia("(min-width: 761px)");
    const onResize = () => {if (desktop.matches) setMenuOpen(false);};
    onResize();
    window.addEventListener("keydown", onKeyDown);
    desktop.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      desktop.removeEventListener("change", onResize);
    };
  }, [menuOpen]);

  function followMenuLink() {
    if (!menuOpen) return;
    closeMenu();
    window.scrollTo(0, 0);
  }

  useEffect(() => {
    let current = true;
    dashboardRequest<{connections: DatabaseOption[]; account?: AccountProfile}>("/api/manage?view=inventory").then(data => {
      if (!current) return;
      setConnections(data.connections);
      setAccount(data.account);
      setDatabase(previous => data.connections.some(connection => connection.id === previous) ? previous :
        data.connections.length === 1 ? data.connections[0].id : "");
      setStatus("");
      setInventoryLoaded(true);
    }).catch(error => {if (current) {setStatus(error.message); setInventoryLoaded(false);}});
    return () => {current = false;};
  }, [inventoryVersion]);

  const currentView = views[view];
  const workflow = view === "backup" || view === "migration";
  const usesDatabasePicker = !workflow && view !== "calendar" && view !== "context";
  const selected = connections.find(item => item.id === database);
  const canRunBackup = view === "overview" && database && selected?.executionReady !== false;
  const nativeScheduling = /^managed-[a-f0-9-]{36}$/.test(database);
  const setup = view === "schedules" && !nativeScheduling && selected?.scheduleReady === false ? "Scheduling" :
    (view === "overview" || view === "retention" || view === "recovery") && selected?.managementReady === false ? "Backup worker" : "";
  const ThemeIcon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;
  const SidebarIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const themePicker = (compact: boolean) => <Picker value={theme} onChange={changeTheme} label="Color theme" placeholder="Color theme"
    options={[...themes]} icon={<ThemeIcon size={16} aria-hidden="true" className="shrink-0 text-raft-muted"/>} compact={compact}/>;
  return <div className="dashboard-shell" data-menu-open={menuOpen}>
    <a className="skip-link" href="#main-content">Skip to content</a>
    <aside id="dashboard-sidebar" className="dashboard-sidebar" data-scrolled={scrolled}>
      <a href="#overview" className="brand-link" aria-label="DBRaft overview" onClick={followMenuLink}>
        <img className="brand-light" alt="" src="/brand/dbraft-logo.svg" width={139} height={43}/>
        <img className="brand-dark" alt="" src="/brand/dbraft-logo-dark.svg" width={139} height={43}/>
      </a>
      <button ref={menuButton} type="button" className="icon-button menu-toggle" aria-controls="dashboard-menu" aria-expanded={menuOpen}
        aria-label={menuOpen ? "Close menu" : "Open menu"} onClick={() => setMenuOpen(!menuOpen)}>
        {menuOpen ? <X size={22} aria-hidden="true"/> : <Menu size={22} aria-hidden="true"/>}
      </button>
      <div id="dashboard-menu" className="dashboard-menu">
        <nav aria-label="Dashboard" className="dashboard-nav">
          {navigation.map(group => <div key={group.views[0]} className="dashboard-nav-group">
            {group.label && <p className="dashboard-nav-label">{group.label}</p>}
            {group.views.map(name => {
              const {label} = views[name];
              return <a key={name} href={"#" + name} aria-current={view === name ? "page" : undefined} aria-label={label} title={label}
                onClick={followMenuLink}>
                {name === "calendar" ? <CalendarDays size={17} aria-hidden="true"/> :
                  name === "context" ? <GitBranch size={17} aria-hidden="true"/> :
                  <svg width="17" height="17" aria-hidden="true" focusable="false"><use href={"/icons/dashboard.svg#" + name}/></svg>}
                <span>{label}</span>
              </a>;
            })}
          </div>)}
        </nav>
        <a href="/changelog" className="sidebar-changelog" aria-label="Changelog" title="Changelog">
          <ScrollText size={17} strokeWidth={1.75} aria-hidden="true"/><span>Changelog</span>
        </a>
        <div className="menu-settings">
          {themePicker(false)}
          {googleSignOut && <a href="/oauth2/sign_out?rd=/" className={secondaryButton}><LogOut size={17} aria-hidden="true"/>Log out</a>}
        </div>
      </div>
    </aside>
    {menuOpen && <div className="menu-backdrop" aria-hidden="true" onClick={closeMenu}/>}

    <div className="dashboard-body" inert={menuOpen}>
      <header className="dashboard-topbar">
        <div className="topbar-start">
          <button type="button" className="icon-button sidebar-toggle" aria-controls="dashboard-sidebar"
            aria-expanded={!collapsed} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={toggleSidebar}>
            <SidebarIcon size={19} aria-hidden="true"/>
          </button>
          <span className="topbar-current">{currentView.label}</span>
        </div>
        <div className="topbar-actions">
          {connections.length > 0 && usesDatabasePicker && <div className="database-picker">
            <label htmlFor="database-choice"><Database size={16} aria-hidden="true"/><span>Database</span></label>
            <Picker id="database-choice" value={database} onChange={setDatabase} placeholder="Select a database"
              options={connections.map(item => ({value: item.id, label: item.name + " · " + item.type}))}/>
          </div>}
          {themePicker(true)}
          {googleSignOut && <a href="/oauth2/sign_out?rd=/" aria-label="Log out" title="Log out"
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-md px-2 text-sm text-raft-muted hover:bg-raft-panel">
            <LogOut size={17} aria-hidden="true"/><span className="hidden sm:inline">Log out</span>
          </a>}
        </div>
      </header>
      <main id="main-content" className="dashboard-main" tabIndex={-1}>
        <header className="page-heading">
          <div>
            {personalWorkspace && <p className="page-workspace">{account?.email ? `Personal workspace · ${account.email}` : "Personal workspace"}</p>}
            <h1>{currentView.title}</h1>
            <p>{currentView.description}</p>
          </div>
          {canRunBackup && <button ref={backupButton} className={primaryButton} onClick={() => setBackupOpen(true)}>
            <Plus size={17} aria-hidden="true"/>Run backup
          </button>}
        </header>
        {view === "connections" && <Connections database={database} onConnect={selectConnection}/>}
        {view === "calendar" && <BackupCalendar connections={connections}/>}
        {view === "context" && <ContextTimeline/>}
        {workflow && <PostgresWorkflows key={view} kind={view} database={database} onDatabaseChange={setDatabase}/>}
        {view !== "connections" && usesDatabasePicker && !database && (inventoryLoaded && connections.length === 0 ?
          <Card><DashboardEmptyState title="Connect your first database"
            description="Test a database connection, choose where to keep encrypted backups, and verify your first recovery point.">
            <a className={primaryButton} href="#connections">Start setup</a>
          </DashboardEmptyState></Card> : <p className="notice" role="status">{status || "Select a database to continue."}</p>)}
        {database && setup && <Card><DashboardEmptyState title={setup + " needs setup"}
          description={setup === "Scheduling" ? "Set up the connection’s backup destination and SendMQ credentials to manage schedules." :
            "Set up encrypted backup storage for the saved connection, or configure the management token for a host-managed worker."}>
          <a className={primaryButton} href="#connections">Open Connections</a>
        </DashboardEmptyState></Card>}
        {view !== "connections" && usesDatabasePicker && database && !setup && <div key={"view-" + database}>
          {view === "overview" && <Management database={database} view="overview" historyVersion={historyVersion}/>}
          {view === "schedules" && <div className="dashboard-stack">
            {nativeScheduling && <NativeScheduleSettings database={database}/>}
            {selected?.scheduleReady !== false && <Schedules database={database}/>}
          </div>}
          {view === "recovery" && <Recovery key={recoveryLink?.backup} database={database}
            initialID={recoveryLink?.database === database ? recoveryLink.backup : undefined}/>}
          {view === "retention" && <Management database={database} view="retention" historyVersion={0}/>}
        </div>}
        {canRunBackup && <BackupExecution key={"backup-" + database} database={database} open={backupOpen} onOpenChange={open => {
          setBackupOpen(open);
          if (!open) requestAnimationFrame(() => backupButton.current?.focus());
        }} onRun={() => setHistoryVersion(version => version + 1)}/>}
      </main>
    </div>
    <Toaster position="top-right" theme={theme} closeButton toastOptions={{className: "dashboard-toast"}}/>
  </div>;
}
