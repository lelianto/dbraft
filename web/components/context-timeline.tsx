"use client";

import {useEffect, useState} from "react";
import {ArrowRight, Copy, GitBranch, History, Search} from "lucide-react";
import {Card} from "./ui/card";
import {Picker} from "./ui/controls";
import {DashboardEmptyState} from "./dashboard-empty-state";
import {dashboardRequest, field, primaryButton, secondaryButton} from "../lib/dashboard-client";

type Agent = "codex" | "claude-code";
type Source = Agent | "local-run";
type RecordedRun = {command: string; directory: string; exit_code: number; workspace: "stable" | "changed" | "unknown"};
type Checkpoint = {checkpoint_id: string; task: string; source: Source; captured_at: string; head: string; branch: string;
  label?: string; goal?: string; next?: string; event_count: number; history_gap?: boolean; partial_tail?: boolean; run?: RecordedRun};
type Evidence = {event_id: string; kind: string; text: string};
type Hit = Evidence & {checkpoint_id: string; task: string; source: Agent};
type Selection = {checkpoint: string; event?: string};
type Result<T> = {data: T} | {error: string};
type TimelinePage = {checkpoints: Checkpoint[]; months: string[]; has_more: boolean};

const endpoint = "/api/context";
const pageSize = 24;
const agentName = (source: Agent) => source === "codex" ? "Codex" : "Claude Code";
const dateLabel = new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "short"});
const monthLabel = new Intl.DateTimeFormat(undefined, {month: "short", year: "numeric", timeZone: "UTC"});
const agentOptions = [{value: "codex", label: "Codex"}, {value: "claude-code", label: "Claude Code"}];
const sourceName = (source: Source) => source === "local-run" ? "Local CLI" : agentName(source);
const sourceOptions = [{value: "all", label: "All sources"}, ...agentOptions, {value: "local-run", label: "Local CLI"}];
const modeOptions = [{value: "continue", label: "Continue task"}, {value: "review", label: "Review changes"}];

function url(params: Record<string, string>) {
  return endpoint + "?" + new URLSearchParams(params);
}

function ErrorNotice({message}: {message: string}) {
  return <p role="alert" className="notice notice-error">{message}</p>;
}

export function ContextTimeline() {
  const [projects, setProjects] = useState<Result<string[]>>();
  const [project, setProject] = useState("");
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let active = true;
    dashboardRequest<{projects: string[]}>(endpoint).then(({projects}) => {
      if (!active) return;
      setProjects({data: projects});
      setProject(current => projects.includes(current) ? current : projects[0] ?? "");
    }).catch(error => {if (active) setProjects({error: error.message});});
    return () => {active = false;};
  }, [refresh]);

  return <div className="dashboard-stack">
    {!projects ? <p role="status" className="notice">Loading context projects…</p> : "error" in projects ?
      <Card className="space-y-4"><ErrorNotice message={projects.error}/><button className={secondaryButton} onClick={() => setRefresh(refresh + 1)}>Retry</button></Card> :
      projects.data.length === 0 ? <Card><DashboardEmptyState title="No saved context yet"
        description="Create a checkpoint or pull a context archive into this dashboard’s context store.">
        <a className={secondaryButton} href="https://github.com/lelianto/dbraft/blob/main/docs/context-quickstart.md" target="_blank" rel="noreferrer">Open context setup</a>
        <button className={secondaryButton} onClick={() => setRefresh(refresh + 1)}>Refresh projects</button>
      </DashboardEmptyState></Card> : <>
        <Card className="flex flex-wrap items-end justify-between gap-4 py-4">
          <div className="grid w-full min-w-0 max-w-sm gap-1.5 text-sm">
            <label htmlFor="context-project">Context project</label>
            <Picker id="context-project" label="Context project" placeholder="Choose a project" value={project} onChange={setProject}
              options={projects.data.map(id => ({value: id, label: id}))}/>
          </div>
          <button className={secondaryButton} onClick={() => setRefresh(refresh + 1)}>Refresh</button>
        </Card>
        {project && <ContextProject key={`${project}:${refresh}`} project={project}/>}
      </>}
  </div>;
}

function ContextProject({project}: {project: string}) {
  const [source, setSource] = useState("");
  const [month, setMonth] = useState("");
  const [offset, setOffset] = useState(0);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [timeline, setTimeline] = useState<Result<TimelinePage>>();
  const [months, setMonths] = useState<string[]>([]);
  const [search, setSearch] = useState<Result<Hit[]>>();
  const [selection, setSelection] = useState<Selection>();

  useEffect(() => {
    if (query) return;
    let active = true;
    dashboardRequest<TimelinePage>(url({view: "timeline", project, source, month, offset: String(offset)})).then(data => {
      if (!active) return;
      setTimeline({data});
      setMonths(data.months ?? []);
      const first = data.checkpoints[0];
      setSelection(current => current ?? (first ? {checkpoint: first.checkpoint_id} : undefined));
    }).catch(error => {if (active) setTimeline({error: error.message});});
    return () => {active = false;};
  }, [project, source, month, offset, query]);

  useEffect(() => {
    if (!query) return;
    let active = true;
    dashboardRequest<{hits: Hit[]}>(endpoint, {project, query}).then(({hits}) => {
      if (!active) return;
      setSearch({data: hits});
      if (hits[0]) setSelection({checkpoint: hits[0].checkpoint_id, event: hits[0].event_id});
    }).catch(error => {if (active) setSearch({error: error.message});});
    return () => {active = false;};
  }, [project, query]);

  function changePage(next: number) {
    setOffset(next);
    setTimeline(undefined);
    setSelection(undefined);
  }

  return <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
    <Card className="min-w-0 space-y-5">
      <div className="flex items-center gap-2.5"><History size={19} className="text-raft-accent" aria-hidden="true"/>
        <h2 className="text-lg font-semibold">Checkpoints</h2>
      </div>
      <form className="flex gap-2" onSubmit={event => {
        event.preventDefault();
        const text = draft.trim();
        if (!text || text === query) return;
        setSearch(undefined);
        setSelection(undefined);
        setQuery(text);
      }}>
        <input aria-label="Search saved evidence" className={`${field} min-w-0 flex-1`} value={draft} maxLength={256}
          placeholder="Search saved evidence" onChange={event => setDraft(event.target.value)}/>
        <button className={secondaryButton} disabled={!draft.trim() || draft.trim() === query}><Search size={16} aria-hidden="true"/>Search</button>
      </form>
      {query ? <>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Evidence matches</h3>
          <button className={secondaryButton} onClick={() => {setQuery(""); setDraft(""); changePage(0);}}>Back to timeline</button>
        </div>
        {!search ? <p role="status" className="notice">Searching evidence…</p> : "error" in search ? <ErrorNotice message={search.error}/> :
          search.data.length === 0 ? <p className="notice">No evidence matched this search.</p> :
            <ul className="space-y-2">{search.data.map(hit => <li key={`${hit.checkpoint_id}:${hit.event_id}`}>
              <RecordButton selected={selection?.checkpoint === hit.checkpoint_id && selection.event === hit.event_id} onClick={() => setSelection({checkpoint: hit.checkpoint_id, event: hit.event_id})}
                title={`${hit.task} · ${sourceName(hit.source)}`} detail={hit.text}/>
            </li>)}</ul>}
      </> : <>
        <div className="grid grid-cols-2 gap-3 sm:gap-4">
          <div className="grid min-w-0 gap-1.5 text-sm">
            <label htmlFor="context-source">Source</label>
            <Picker id="context-source" label="Source" placeholder="All sources" value={source || "all"} options={sourceOptions}
              onChange={value => {setSource(value === "all" ? "" : value); changePage(0);}}/>
          </div>
          <div className="grid min-w-0 gap-1.5 text-sm">
            <label htmlFor="context-month">Month (UTC)</label>
            <Picker id="context-month" label="Month (UTC)" placeholder="All months" value={month || "all"}
              options={[{value: "all", label: "All months"}, ...months.map(value => ({value, label: monthLabel.format(new Date(value + "-01T00:00:00Z"))}))]}
              onChange={value => {setMonth(value === "all" ? "" : value); changePage(0);}}/>
          </div>
        </div>
        {!timeline ? <p role="status" className="notice">Loading checkpoints…</p> : "error" in timeline ? <ErrorNotice message={timeline.error}/> :
          timeline.data.checkpoints.length === 0 ? <p className="notice">No checkpoints match these filters.</p> :
            <ul className="space-y-2">{timeline.data.checkpoints.map(row => <li key={row.checkpoint_id}>
              <RecordButton selected={selection?.checkpoint === row.checkpoint_id} title={row.run?.command || row.label || row.task}
                detail={`${row.label ? row.task + " · " : ""}${sourceName(row.source)} · ${dateLabel.format(new Date(row.captured_at))}${row.run ? ` · Exit ${row.run.exit_code}` : ""}`}
                onClick={() => setSelection({checkpoint: row.checkpoint_id})}/>
            </li>)}</ul>}
        {timeline && "data" in timeline && (timeline.data.has_more || offset > 0) && <div className="flex items-center justify-between gap-2">
          <button className={secondaryButton} disabled={offset === 0} onClick={() => changePage(Math.max(0, offset - pageSize))}>Previous</button>
          <span className="text-xs text-raft-muted">Page {offset / pageSize + 1}</span>
          <button className={secondaryButton} disabled={!timeline.data.has_more} onClick={() => changePage(offset + pageSize)}>Next</button>
        </div>}
      </>}
    </Card>
    {selection && <ContextEvidence key={`${selection.checkpoint}:${selection.event ?? ""}`} project={project} selection={selection}/>}
  </div>;
}

function RecordButton({selected, title, detail, onClick}: {selected: boolean; title: string; detail: string; onClick: () => void}) {
  return <button type="button" aria-pressed={selected} onClick={onClick}
    className={`flex w-full items-center justify-between gap-3 rounded-lg border px-3.5 py-3 text-left ${selected ? "border-raft-accent/65 bg-raft-accent/10" : "border-raft-line hover:bg-raft-panel"}`}>
    <span className="min-w-0"><span className="block truncate text-sm font-semibold">{title}</span>
      <span className="mt-1 block truncate text-xs text-raft-muted">{detail}</span></span>
    <ArrowRight size={16} className={selected ? "shrink-0 text-raft-accent" : "shrink-0 text-raft-muted"} aria-hidden="true"/>
  </button>;
}

function ContextEvidence({project, selection}: {project: string; selection: Selection}) {
  const [detail, setDetail] = useState<Result<Checkpoint & {events?: Evidence[]}>>();
  const [target, setTarget] = useState("");
  const [mode, setMode] = useState("continue");
  const [preview, setPreview] = useState<Result<string>>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState("");
  const [visible, setVisible] = useState(8);

  useEffect(() => {
    let active = true;
    const params: Record<string, string> = {view: "evidence", project, checkpoint: selection.checkpoint};
    if (selection.event) params.event = selection.event;
    dashboardRequest<Checkpoint & {events?: Evidence[]}>(url(params)).then(data => {
      if (!active) return;
      setDetail({data});
      setTarget(data.source === "codex" ? "claude-code" : "codex");
    }).catch(error => {if (active) setDetail({error: error.message});});
    return () => {active = false;};
  }, [project, selection]);

  async function createPreview() {
    setBusy(true);
    setPreview(undefined);
    setCopied("");
    try {
      const {markdown} = await dashboardRequest<{markdown: string}>(url({view: "handoff", project, checkpoint: selection.checkpoint, target, mode}));
      setPreview({data: markdown});
    } catch (error) {
      setPreview({error: error instanceof Error ? error.message : "Handoff preview is unavailable."});
    } finally {
      setBusy(false);
    }
  }

  if (!detail) return <Card><p role="status">Loading checkpoint…</p></Card>;
  if ("error" in detail) return <Card><ErrorNotice message={detail.error}/></Card>;
  const item = detail.data;
  const events = item.events ?? [];

  return <div className="dashboard-stack min-w-0">
    <Card className="min-w-0 space-y-5">
      <header>
        <p className="text-xs font-medium text-raft-muted">{item.task} · {sourceName(item.source)}</p>
        <h2 className="mt-1.5 break-words text-xl font-semibold">{item.label || "Checkpoint evidence"}</h2>
        <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-raft-muted"><GitBranch size={15} aria-hidden="true"/>
          <span className="break-all font-mono" title={item.head}>{item.branch} · {item.head.slice(0, 12)}</span>
          <time dateTime={item.captured_at}>{dateLabel.format(new Date(item.captured_at))}</time>
        </p>
      </header>
      {(item.goal || item.next) && <dl className="grid gap-3 rounded-lg border border-raft-line p-3.5 text-sm">
        {item.goal && <div><dt className="font-semibold">Goal</dt><dd className="mt-1 break-words text-raft-muted">{item.goal}</dd></div>}
        {item.next && <div><dt className="font-semibold">Next recorded action</dt><dd className="mt-1 break-words text-raft-muted">{item.next}</dd></div>}
      </dl>}
      {(item.history_gap || item.partial_tail) && <p className="notice">This checkpoint has incomplete evidence.</p>}
      <section className="space-y-3" aria-label="Saved evidence">
        <h3 className="text-sm font-semibold">Saved evidence</h3>
        {item.run && <article className="min-w-0 rounded-lg border border-raft-line p-3.5 text-sm">
          <code className="whitespace-pre-wrap break-words">{item.run.command}</code>
          {item.run.directory !== "." && <p className="mt-2 break-words">Directory <code>{item.run.directory}</code></p>}
          <p className="mt-2">Exit code {item.run.exit_code}</p>
          <p className="mt-1 text-raft-muted">{{
            stable: "Files matched at the start and end of the run. Current files were not checked.",
            changed: "Files changed during the run.",
            unknown: "File state at completion was unavailable.",
          }[item.run.workspace]}</p>
        </article>}
        {events.length === 0 && !item.run && <p className="text-sm text-raft-muted">This checkpoint has no new evidence.</p>}
        {events.slice(0, visible).map(event =>
          <article key={event.event_id} className="min-w-0 rounded-lg border border-raft-line p-3.5">
            <h4 className="text-xs font-medium capitalize text-raft-muted">{event.kind}</h4>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">{event.text}</pre>
          </article>)}
        {events.length > visible && <button className={secondaryButton} onClick={() => setVisible(visible + 8)}>Show more evidence</button>}
      </section>
    </Card>
    <Card className="min-w-0 space-y-4">
      <h2 className="text-lg font-semibold">Agent handoff</h2>
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid min-w-40 gap-1.5 text-sm">
          <label htmlFor="context-target">Target agent</label>
          <Picker id="context-target" label="Target agent" placeholder="Choose an agent" value={target} options={agentOptions}
            disabled={busy} onChange={value => {setTarget(value); setPreview(undefined); setCopied("");}}/>
        </div>
        <div className="grid min-w-44 gap-1.5 text-sm">
          <label htmlFor="context-mode">Mode</label>
          <Picker id="context-mode" label="Mode" placeholder="Choose a mode" value={mode} options={modeOptions}
            disabled={busy} onChange={value => {setMode(value); setPreview(undefined); setCopied("");}}/>
        </div>
        <button className={primaryButton} disabled={busy || !target} onClick={() => void createPreview()}>{busy ? "Preparing…" : "Preview handoff"}</button>
      </div>
      {preview && ("error" in preview ? <ErrorNotice message={preview.error}/> : <>
        <pre aria-label="Handoff Markdown" className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-raft-line p-4 text-sm">{preview.data}</pre>
        <div className="flex flex-wrap items-center gap-3">
          <button className={secondaryButton} onClick={async () => {
            try {await navigator.clipboard.writeText(preview.data); setCopied("Copied Markdown.");}
            catch {setCopied("Clipboard unavailable. Select and copy the Markdown above.");}
          }}><Copy size={16} aria-hidden="true"/>Copy Markdown</button>
          <span role="status" className="text-sm text-raft-muted">{copied}</span>
        </div>
      </>)}
    </Card>
  </div>;
}
