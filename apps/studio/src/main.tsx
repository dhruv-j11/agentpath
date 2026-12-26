import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity, ArrowRight, ClipboardList, GitCompare, LayoutGrid, Play, Plus, RefreshCw, Route, Terminal,
} from "lucide-react";
import { taskSchema } from "@agentpath/contracts";
import type { RunStatusFilter, RunSummary, Task } from "@agentpath/contracts";
import demoBroken from "../../../examples/tasks/broken.json";
import demoFixed from "../../../examples/tasks/fixed.json";
import { api, errorMessage } from "./api";
import { confirmLeave } from "./navigation";
import { TaskEditor } from "./TaskEditor";
import { RunExplorer } from "./RunExplorer";
import { RunCompare } from "./RunCompare";
import { Badge, dateLabel, Empty, Header, milliseconds, Notice, relativeTime, shortId, Status } from "./ui";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./style.css";

type Workspace = {
  tasks: Task[];
  unreadableTasks: number;
  runs: RunSummary[];
  health: Awaited<ReturnType<typeof api.health>>;
};

const pages = [
  { id: "overview", title: "Overview", icon: LayoutGrid },
  { id: "tasks", title: "Tasks", icon: ClipboardList },
  { id: "runs", title: "Runs", icon: Activity },
  { id: "compare", title: "Compare", icon: GitCompare },
];

function useLocation() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    let current = window.location.hash;
    let approved: string | undefined;
    const changed = () => {
      const next = window.location.hash;
      if (next === current) return;
      // Back/forward navigation cannot be prevented, so restore the previous route if the user declines.
      if (next !== approved && !confirmLeave()) { window.location.hash = current; return; }
      approved = undefined;
      current = next;
      setHash(next);
    };
    // In-app links ask before the hash changes, so declining leaves the history untouched.
    const clicked = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.("a[href^='#/']");
      if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const href = link.getAttribute("href") ?? "";
      if (href === current) return;
      if (confirmLeave()) approved = href;
      else event.preventDefault();
    };
    window.addEventListener("hashchange", changed);
    document.addEventListener("click", clicked, true);
    return () => {
      window.removeEventListener("hashchange", changed);
      document.removeEventListener("click", clicked, true);
    };
  }, []);
  const [location = "", query] = hash.replace(/^#\/?/, "").split("?");
  const [page = "overview", id] = location.split("/");
  return { page: page || "overview", id, query };
}

/** The most recent run of each task, from one taskId-filtered query per task. Refreshes when `version` changes. */
function useLastRuns(taskIds: string[], version: string) {
  const [last, setLast] = useState<Record<string, RunSummary | null>>({});
  const key = taskIds.join(",");
  useEffect(() => {
    let stale = false;
    const ids = key ? key.split(",").slice(0, 40) : [];
    void Promise.all(ids.map((taskId) => api.runs({ taskId, limit: 1 }).then(({ runs }) => [taskId, runs[0] ?? null] as const)
      .catch(() => [taskId, undefined] as const)))
      .then((entries) => {
        if (stale) return;
        setLast(Object.fromEntries(entries.filter((entry): entry is readonly [string, RunSummary | null] => entry[1] !== undefined)));
      });
    return () => { stale = true; };
  }, [key, version]);
  return last;
}

function LastResult({ run }: { run: RunSummary | null | undefined }) {
  if (run === undefined) return <span className="muted small">…</span>;
  if (run === null) return <span className="muted small">Never run</span>;
  return <a className="row" href={`#/runs/${run.runId}`} title={dateLabel(run.startedAt)}><Status value={run.status} /><span className="muted small hide-narrow">{relativeTime(run.startedAt)}</span></a>;
}

function TaskList({ tasks, run, busy, last, compact = false }: {
  tasks: Task[]; run: (id: string) => void; busy: boolean; last: Record<string, RunSummary | null>; compact?: boolean;
}) {
  return <div className="table-scroll" tabIndex={0} role="region" aria-label="Saved task table"><table className="data-table">
    <thead><tr><th scope="col">Task</th>{!compact && <th scope="col" className="hide-narrow">Mode</th>}<th scope="col">Last result</th><th scope="col" className="actions"><span className="visually-hidden">Actions</span></th></tr></thead>
    <tbody>{tasks.map((task) => <tr key={task.id}><td><div className="cell-title">
      <a className="item-link" href={`#/tasks/${task.id}`}>{task.name}</a><small className="id">{task.id}</small></div>
    </td>{!compact && <td className="hide-narrow"><Badge tone={task.mode === "autonomous" ? "accent" : "neutral"}>{task.mode}</Badge></td>}
      <td><LastResult run={last[task.id] === undefined ? undefined : last[task.id]} /></td>
      <td className="actions">
        <button type="button" className="button compact" disabled={busy}
          aria-label={`Run ${task.name}`} onClick={() => run(task.id)}><Play size={12} /> Run</button>
      </td></tr>)}</tbody>
  </table></div>;
}

function Runs({ runs, filtered = false, name }: { runs: RunSummary[]; filtered?: boolean; name: (id?: string) => string | undefined }) {
  if (!runs.length && filtered) return <Empty title="No matching runs">No recorded runs match these filters. Clear them to see the full history.</Empty>;
  if (!runs.length) return <Empty title="No recorded runs" action={<a className="button" href="#/tasks">Browse tasks <ArrowRight size={14} /></a>}>
    Run a task to record a Chromium timeline, independent assertions, and local evidence.
  </Empty>;
  return <div className="table-scroll" tabIndex={0} role="region" aria-label="Recorded run table"><table className="data-table">
    <thead><tr><th scope="col">Run</th><th scope="col">Status</th><th scope="col" className="hide-narrow">Started</th><th scope="col" className="num">Duration</th></tr></thead>
    <tbody>{runs.map((run) => <tr key={run.runId}>
      <td><div className="cell-title"><a className="item-link" href={`#/runs/${run.runId}`}>{name(run.taskId) ?? run.taskId ?? (run.status === "unreadable" ? "Unreadable record" : "Incomplete run")} <ArrowRight size={12} /></a>
        {run.liveness && run.status !== "running" && <small>{livenessLabel(run.liveness.reason)}</small>}
        <small className="id">{shortId(run.runId)}{run.mode ? ` · ${run.mode}` : ""}{name(run.taskId) && run.taskId ? ` · ${run.taskId}` : ""}<span className="show-narrow"> · {relativeTime(run.startedAt)}</span></small></div></td>
      <td><Status value={run.status} /></td><td className="muted hide-narrow when" title={dateLabel(run.startedAt)}>{relativeTime(run.startedAt)}</td>
      <td className="num mono">{run.durationMs === undefined ? "—" : milliseconds(run.durationMs)}</td>
    </tr>)}</tbody>
  </table></div>;
}

function livenessLabel(reason: NonNullable<RunSummary["liveness"]>["reason"]) {
  switch (reason) {
    case "heartbeat-expired": return "Owner is alive but stopped renewing its heartbeat";
    case "owner-exited": return "Owner process exited without a verdict";
    case "owner-pid-reused": return "Owner process ID now belongs to another process";
    case "owner-other-host": return "Owner ran on another host; liveness cannot be checked";
    case "owner-unverifiable": return "Heartbeat expired; owner process could not be verified";
    case "released-without-verdict": return "Owner released the run without recording a verdict";
    case "no-liveness-record": return "No heartbeat record (older recording)";
    case "liveness-record-invalid": return "Heartbeat record is unreadable";
    default: return "";
  }
}

const filters: { label: string; status?: RunStatusFilter[] }[] = [
  { label: "All" }, { label: "Passed", status: ["passed"] }, { label: "Failed", status: ["failed"] },
  { label: "Cancelled", status: ["cancelled"] }, { label: "Running", status: ["running"] },
  { label: "Stale or abandoned", status: ["stale", "abandoned", "incomplete"] }, { label: "Unreadable", status: ["unreadable"] },
];

/** Paginated run history. Only the loaded pages are held in memory. */
function RunHistory({ refreshKey, name }: { refreshKey: number; name: (id?: string) => string | undefined }) {
  const [filter, setFilter] = useState(0);
  const [taskId, setTaskId] = useState("");
  const [debouncedTaskId, setDebouncedTaskId] = useState("");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const requestSequence = useRef(0);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedTaskId(taskId.trim()), 300);
    return () => clearTimeout(timer);
  }, [taskId]);
  const timestamp = (value: string) => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : undefined;
  const [pages, setPages] = useState<{ runs: RunSummary[]; nextCursor?: string }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const query = { status: filters[filter]?.status, taskId: /^[a-z0-9][a-z0-9_-]{0,79}$/.test(debouncedTaskId) ? debouncedTaskId : undefined, since: timestamp(since), until: timestamp(until), limit: 50 };
  const key = JSON.stringify(query);
  const load = useCallback(async (cursor?: string) => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    try {
      const page = await api.runs({ ...JSON.parse(key), cursor });
      if (sequence !== requestSequence.current) return;
      setPages((previous) => cursor && previous ? { runs: [...previous.runs, ...page.runs], nextCursor: page.nextCursor } : page);
      setError("");
    } catch (failure) { if (sequence === requestSequence.current) setError(errorMessage(failure)); }
    finally { if (sequence === requestSequence.current) setLoading(false); }
  }, [key]);
  useEffect(() => { void load(); }, [load, refreshKey]);
  const filtered = filter > 0 || Boolean(query.taskId || query.since || query.until);
  return <section className="panel">
    <div className="run-filters" role="group" aria-label="Filter runs">
      <label className="field compact-field"><span>Status</span><select value={filter} onChange={(event) => setFilter(Number(event.target.value))}>
        {filters.map((entry, index) => <option key={entry.label} value={index}>{entry.label}</option>)}</select></label>
      <label className="field compact-field"><span>Task ID</span><input value={taskId} placeholder="Any task" onChange={(event) => setTaskId(event.target.value.trim())} /></label>
      <label className="field compact-field"><span>Started after</span><input type="datetime-local" value={since} onChange={(event) => setSince(event.target.value)} /></label>
      <label className="field compact-field"><span>Started before</span><input type="datetime-local" value={until} onChange={(event) => setUntil(event.target.value)} /></label>
    </div>
    {error && <div className="panel-body"><Notice error>{error} Check that <code>agentpath studio</code> is running on this address. <button className="button" onClick={() => void load()}>Retry</button></Notice></div>}
    {!pages && !error ? <div className="panel-body"><Notice>Loading runs…</Notice></div> : pages && <Runs runs={pages.runs} filtered={filtered} name={name} />}
    {pages && <div className="panel-foot"><span className="pagination-status" role="status">{pages.runs.length} {pages.runs.length === 1 ? "run" : "runs"} shown{pages.nextCursor ? " · more available" : ""}</span>
      <span className="row">{filtered && <button className="button ghost compact" onClick={() => { setFilter(0); setTaskId(""); setSince(""); setUntil(""); }}>Clear filters</button>}
        {pages.nextCursor && <button className="button compact" disabled={loading} onClick={() => void load(pages.nextCursor)}>{loading ? "Loading…" : "Load more runs"}</button>}</span></div>}
  </section>;
}

type GuideRuns = { pass?: RunSummary; broken?: RunSummary; workshopFailed?: RunSummary; workshopPassed?: RunSummary };

/** The demo journey, built from real runs of the bundled demo tasks in this workspace. */
function useDemoGuide(enabled: boolean, version: string) {
  const [runs, setRuns] = useState<GuideRuns>();
  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    const latest = (taskId: string, status: RunStatusFilter) => api.runs({ taskId, status: [status], limit: 1 }).then(({ runs }) => runs[0]).catch(() => undefined);
    void Promise.all([latest("demo-fixed", "passed"), latest("demo-broken", "failed"), latest("workshop-reservation", "failed"), latest("workshop-reservation", "passed")])
      .then(([pass, broken, workshopFailed, workshopPassed]) => { if (!stale) setRuns({ pass, broken, workshopFailed, workshopPassed }); });
    return () => { stale = true; };
  }, [enabled, version]);
  return runs;
}

function GuideStep({ index, title, children, ready, action }: { index: number; title: string; children: ReactNode; ready: boolean; action: ReactNode }) {
  return <li><span className={`guide-index${ready ? " ready" : ""}`} aria-hidden="true">{index}</span>
    <div className="stack-sm" style={{ gap: 2 }}><strong>{title}</strong><p>{children}</p></div>{action}</li>;
}

function DemoGuide({ tasks, runs, start, busy }: { tasks: Task[]; runs?: GuideRuns; start: (id: string) => void; busy: boolean }) {
  const has = (id: string) => tasks.some((task) => task.id === id);
  const runButton = (id: string, label: string) => <button className="button compact" disabled={busy} onClick={() => start(id)}><Play size={12} /> {label}</button>;
  const recovery = runs?.workshopFailed && runs.workshopPassed && (runs.workshopFailed.startedAt ?? "") < (runs.workshopPassed.startedAt ?? "")
    ? { before: runs.workshopFailed, after: runs.workshopPassed } : undefined;
  return <section className="panel" aria-labelledby="guide-heading">
    <div className="panel-head"><div><h2 id="guide-heading" className="section-title"><Route size={17} aria-hidden="true" />Guided demo</h2>
      <p>Four steps through the recorded actions, independent assertions and evidence in this workspace.</p></div></div>
    <div role="status" className={runs ? "visually-hidden" : "panel-body secondary"}>
      {runs ? "Demo run lookup complete." : "Looking up recorded demo runs…"}
    </div>
    {runs && <ol className="guide">
      <GuideStep index={1} title="See a verified pass" ready={Boolean(runs?.pass)}
        action={runs?.pass ? <a className="button compact" href={`#/runs/${runs.pass.runId}`}>Open run <ArrowRight size={12} /></a> : runButton("demo-fixed", "Run fixed cart")}>
        The cart task's actions run in Chromium, then independent assertions check the page. Both must pass.
      </GuideStep>
      <GuideStep index={2} title="Find the broken control" ready={Boolean(runs?.broken)}
        action={runs?.broken ? <a className="button compact" href={`#/runs/${runs.broken.runId}`}>Diagnose <ArrowRight size={12} /></a> : runButton("demo-broken", "Run broken cart")}>
        The broken cart's quantity select has no accessible name. Open the failure and read its screenshot and accessibility snapshot.
      </GuideStep>
      <GuideStep index={3} title="Compare the failure with the pass" ready={Boolean(runs?.pass && runs.broken)}
        action={runs?.pass && runs.broken ? <a className="button compact" href={`#/compare?baseline=${runs.broken.runId}&candidate=${runs.pass.runId}&mode=scenario-variants`}>Compare <ArrowRight size={12} /></a>
          : <span className="muted small">Needs steps 1 and 2</span>}>
        The two cart definitions differ. Compare the scenario variants to see where the recorded outcome improved.
      </GuideStep>
      {has("workshop-reservation") && <GuideStep index={4} title="Verify a recovery" ready={Boolean(recovery)}
        action={recovery && <a className="button compact" href={`#/compare?baseline=${recovery.before.runId}&candidate=${recovery.after.runId}`}>Verify <ArrowRight size={12} /></a>}>
        {recovery
          ? "The same workshop task failed an assertion, then passed all assertions after the demo site was repaired."
          : "To see a verified recovery, run agentpath demo. It records the same workshop task before and after a repair."}
      </GuideStep>}
    </ol>}
  </section>;
}

function GetStarted({ load, busy, tasks }: { load: () => void; busy: boolean; tasks: Task[] }) {
  const hasDemos = ["demo-broken", "demo-fixed"].every((id) => tasks.some((task) => task.id === id));
  return <section className="panel intro" aria-labelledby="intro-heading">
    <div>
      <h2 id="intro-heading">Test a browser task, then see exactly why it passed or failed.</h2>
      <p className="prose">AgentPath drives Chromium through a task, checks the result with <strong>independent assertions</strong>, and keeps screenshots, accessibility snapshots and a timeline on this machine. An action finishing, or an agent saying it is done, never counts as success on its own.</p>
      <ol className="how-it-works" style={{ marginTop: "var(--space-5)" }}>
        <li><strong>Actions run in a real browser.</strong><span>Steps you define, or decisions from a model you configure.</span></li>
        <li><strong>Independent assertions decide the verdict.</strong><span>They inspect the page afterwards and never see the agent's opinion.</span></li>
        <li><strong>Evidence explains the result.</strong><span>Every failure links to what the browser recorded at that step.</span></li>
      </ol>
    </div>
    <div className="stack">
      <div className="stack-sm"><h3 className="section-title"><Terminal size={15} aria-hidden="true" />Fastest start: the demo</h3>
        <p className="small secondary">Opens a separate workspace and records four real runs: a pass, a missing-label failure, and a workshop task before and after a fix.</p>
        <span className="command">agentpath demo</span></div>
      <hr className="divider" />
      <div className="stack-sm"><h3>Or work in this workspace</h3>
        {!hasDemos && <><p className="small secondary">Add the passing and broken cart definitions here. They target the demo site on 127.0.0.1:4173, so start <code className="chip-code">agentpath demo --site-port 4173</code> before running them.</p>
          <span><button className="button" disabled={busy} onClick={load}>Add demo cart tasks</button></span></>}
        <a className="text-link" href="#/tasks?create">Create a task from scratch <ArrowRight size={12} /></a></div>
    </div>
  </section>;
}

function SavedTask({ id, onSaved, onDeleted, onRun }: {
  id: string; onSaved: (task: Task) => void; onDeleted: () => void; onRun: (id: string) => void;
}) {
  const [task, setTask] = useState<Task>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let stale = false;
    void api.task(id).then((value) => { if (!stale) setTask(value); })
      .catch((failure) => { if (!stale) setError(errorMessage(failure)); });
    return () => { stale = true; };
  }, [id, retry]);
  if (!task) return error ? <Notice error>{error} Check that <code>agentpath studio</code> is running on this address. <button className="button" onClick={() => {
    setError(""); setRetry(retry + 1);
  }}>Retry</button></Notice> : <Notice>Loading task…</Notice>;
  return <TaskEditor initial={task} onSaved={(saved) => { setTask(saved); onSaved(saved); }} onDeleted={onDeleted} onRun={onRun} />;
}

function App() {
  const { page, id, query } = useLocation();
  const creating = page === "tasks" && !id && new URLSearchParams(query).has("create");
  const [data, setData] = useState<Workspace>();
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshKey, setRefresh] = useState(0);
  const refresh = () => setRefresh((key) => key + 1);
  useEffect(() => {
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        // Overview shows the newest runs only; full history is paginated on the Runs page.
        const [listing, { runs }, health] = await Promise.all([api.taskListing(), api.runs({ limit: 8 }), api.health()]);
        if (stale) return;
        setData({ tasks: listing.tasks, unreadableTasks: listing.unreadable, runs, health });
        setError("");
        timer = setTimeout(() => void load(), health.activeRuns ? 1200 : 5000);
      } catch (failure) {
        if (stale) return;
        setError(errorMessage(failure));
        timer = setTimeout(() => void load(), 5000);
      }
    }
    void load();
    return () => { stale = true; clearTimeout(timer); };
  }, [refreshKey]);

  const mainRef = useRef<HTMLElement>(null);
  const firstRoute = useRef(true);
  const current = pages.find((entry) => entry.id === page);
  useEffect(() => {
    document.title = `${current?.title ?? "Workspace"} · AgentPath Studio`;
    window.scrollTo(0, 0);
    // Move focus to the new view so keyboard and screen reader users start at its content.
    if (firstRoute.current) firstRoute.current = false;
    else mainRef.current?.focus({ preventScroll: true });
  }, [page, id, query, current?.title]);

  const route = (path: string) => { setActionError(""); window.location.hash = path; };
  const onRun = (runId: string) => { refresh(); route(`/runs/${runId}`); };

  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setActionError("");
    try { await fn(); }
    catch (failure) { setActionError(errorMessage(failure)); }
    finally { setBusy(false); refresh(); }
  }

  const start = (taskId: string) => void action(async () => onRun((await api.start(taskId)).runId));
  const demos = () => void action(async () => {
    const saved = new Set((await api.tasks()).map((task) => task.id));
    for (const demo of [demoBroken, demoFixed]) {
      const task = taskSchema.parse(demo);
      if (!saved.has(task.id)) await api.save(task, false);
    }
  });
  const onSaved = (task: Task) => {
    refresh();
    if (creating) route(`/tasks/${task.id}`);
  };
  const onDeleted = () => { refresh(); route("/tasks"); };
  const enabled = Boolean(data && data.health.activeRuns < data.health.concurrency && !busy);
  const newTask = <a className="button primary" href="#/tasks?create"><Plus size={15} /> New task</a>;
  const taskName = (taskId?: string) => data?.tasks.find((task) => task.id === taskId)?.name;
  const version = `${data?.runs[0]?.runId}-${data?.runs[0]?.status}-${data?.health.activeRuns}-${data?.tasks.length}-${refreshKey}`;
  const showLastRuns = page === "overview" || (page === "tasks" && !id && !creating);
  const lastRuns = useLastRuns(showLastRuns ? data?.tasks.map((task) => task.id) ?? [] : [], version);
  const demoWorkspace = Boolean(data?.tasks.some((task) => task.id === "demo-fixed") && data.tasks.some((task) => task.id === "demo-broken"));
  const guide = useDemoGuide(page === "overview" && demoWorkspace, version);
  const crumb = page === "runs" && id ? `Run ${shortId(id)}` : page === "tasks" && id ? id : creating ? "New task" : undefined;

  return <div className="shell">
    <a className="skip-link" href="#main" onClick={(event) => { event.preventDefault(); mainRef.current?.focus(); }}>Skip to content</a>
    <aside className="sidebar">
      <a className="brand" href="#/overview" aria-label="AgentPath Local Studio overview"><span className="brand-mark"><Route size={17} aria-hidden="true" /></span><span>AgentPath <small>Local Studio</small></span></a>
      <nav className="nav" aria-label="Workspace"><span className="nav-label">Workspace</span>
        {pages.map((entry) => <a key={entry.id} href={`#/${entry.id}`} aria-current={page === entry.id ? "page" : undefined}>
          <entry.icon size={16} aria-hidden="true" />{entry.title}</a>)}
      </nav>
      <div className="sidebar-status" role="group" aria-label="Environment status">
        <div><span className={`dot ${data && !error ? "ok" : error ? "bad" : ""}`} aria-hidden="true" />{data && !error ? "Local API connected" : error ? "API unavailable" : "Connecting…"}</div>
        {data && <div><span className={`dot ${data.health.chromium === "installed" ? "ok" : "bad"}`} aria-hidden="true" />Chromium {data.health.chromium}</div>}
        {data && <div><span className={`dot ${data.health.activeRuns ? "busy" : ""}`} aria-hidden="true" />{data.health.activeRuns} of {data.health.concurrency} browser {data.health.concurrency === 1 ? "slot" : "slots"} busy</div>}
      </div>
    </aside>
    <div className="workspace">
      <div className="topbar">
        <nav className="breadcrumbs" aria-label="Breadcrumb"><span>Workspace</span><span aria-hidden="true">/</span>
          {crumb ? <><a href={`#/${page}`}>{current?.title ?? "Workspace"}</a><span aria-hidden="true">/</span><span aria-current="page">{crumb}</span></>
            : <span aria-current="page">{current?.title ?? "Workspace"}</span>}</nav>
        <div className="topbar-actions">
          {data && data.health.activeRuns > 0 && <span className="activity" role="status"><span className="dot busy" aria-hidden="true" />{data.health.activeRuns} running</span>}
          <button className="icon-button" onClick={refresh} aria-label="Refresh workspace" title="Refresh workspace"><RefreshCw size={15} /></button>
        </div>
      </div>
      <main id="main" ref={mainRef} tabIndex={-1} aria-label={current?.title ?? "Workspace"}>
        {error && <Notice error>{error} Check that <code>agentpath studio</code> is running on this address. <button className="button" onClick={refresh}>Retry connection</button></Notice>}
        {actionError && <Notice error>{actionError}</Notice>}
        {!data && !error && <Notice>Connecting to the local API…</Notice>}
        {data && data.unreadableTasks > 0 && (page === "overview" || page === "tasks") && <Notice error>
          {data.unreadableTasks} saved task {data.unreadableTasks === 1 ? "file is" : "files are"} unreadable or use an unsupported
          format. Inspect <code>.agentpath/tasks</code> in the workspace.</Notice>}
        {page === "overview" && data && <>
          <Header eyebrow="Local workspace" title="Overview" description="Run browser tasks, read why they passed or failed, and verify fixes with the same evidence." actions={newTask} />
          <section className="panel readiness" aria-label="Execution environment">
            <span><span className={`dot ${error ? "bad" : "ok"}`} aria-hidden="true" />Local API <strong>{error ? "Disconnected" : "Connected"}</strong></span>
            <span><span className={`dot ${data.health.chromium === "installed" ? "ok" : "bad"}`} aria-hidden="true" />Chromium <strong>{data.health.chromium === "installed" ? "Installed" : "Missing"}</strong></span>
            <span>Node {data.health.runtime} <span className="muted">· {data.health.platform}</span></span>
            <span>{data.health.activeRuns} of {data.health.concurrency} browser {data.health.concurrency === 1 ? "slot" : "slots"} busy</span>
          </section>
          {data.health.chromium === "missing" && <Notice tone="warning">Runs need Chromium. Run <code>agentpath browser install</code> or use <code>pnpm install:chromium</code> from a source checkout, then refresh.</Notice>}
          {demoWorkspace ? <DemoGuide tasks={data.tasks} runs={guide} start={start} busy={!enabled} />
            : data.runs.length === 0 && <GetStarted load={demos} busy={busy} tasks={data.tasks} />}
          <div className="overview-grid">
            <section className="panel" aria-labelledby="recent-heading"><div className="panel-head"><div><h2 id="recent-heading">Recent runs</h2><p>The eight newest recordings in this workspace.</p></div>
              <a className="text-link" href="#/runs">All runs <ArrowRight size={13} /></a></div>
              <Runs runs={data.runs.slice(0, 8)} name={taskName} /></section>
            <section className="panel" aria-labelledby="tasks-heading"><div className="panel-head"><div><h2 id="tasks-heading">Tasks</h2><p>Saved definitions with their latest recorded result.</p></div>
              <a className="text-link" href="#/tasks">All tasks <ArrowRight size={13} /></a></div>
              {data.tasks.length > 0 ? <TaskList tasks={data.tasks.slice(0, 8)} run={start} busy={!enabled} last={lastRuns} compact />
                : <Empty title="No saved tasks">Create a task, import a JSON definition, or start the bundled demo.</Empty>}
            </section>
          </div>
        </>}
        {page === "tasks" && !id && !creating && data && <>
          <Header eyebrow="Workspace" title="Tasks" description="A task names a site, the browser actions to take, and the independent assertions that decide whether it worked." actions={newTask} />
          <section className="panel"><div className="panel-head"><div><h2>Saved tasks</h2><p>{data.tasks.length} {data.tasks.length === 1 ? "definition" : "definitions"} in <code className="chip-code">.agentpath/tasks</code></p></div></div>
            {data.tasks.length ? <TaskList tasks={data.tasks} run={start} busy={!enabled} last={lastRuns} />
              : <Empty title="No saved tasks" action={newTask}>Use New task to define a scenario or import existing JSON. The bundled demo opens in its own workspace.</Empty>}
          </section>
        </>}
        {creating && <TaskEditor key="new" onSaved={onSaved} onDeleted={onDeleted} onRun={onRun} />}
        {page === "tasks" && id && <SavedTask key={id} id={id} onSaved={onSaved} onDeleted={onDeleted} onRun={onRun} />}
        {page === "runs" && id && <RunExplorer key={id} id={id} onRefresh={refresh} taskName={taskName} />}
        {page === "runs" && !id && data && <>
          <Header eyebrow="Workspace" title="Runs" description="Every recorded execution, newest first. Open one to see its timeline, verdicts and evidence." />
          <RunHistory refreshKey={refreshKey} name={taskName} />
        </>}
        {page === "compare" && data && <RunCompare key={query ?? ""} parameters={new URLSearchParams(query)} taskName={taskName} />}
        {!current && <Empty title="Page unavailable" action={<a className="button" href="#/overview">Return to overview</a>}>
          Open a view from the workspace navigation.
        </Empty>}
      </main>
    </div>
  </div>;
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
