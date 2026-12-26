import { cloneElement, createContext, isValidElement, useContext, useEffect, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { ArrowDown, ArrowUp, Bot, CheckCircle2, Download, Globe, ListChecks, MousePointerClick, Play, Plus, Save, ShieldCheck, SlidersHorizontal, Trash2, Upload } from "lucide-react";
import {
  agentSettingsSchema, assertionKindSchema, policyActionSchema, semanticRoleSchema, stepActionSchema, taskSchema,
} from "@agentpath/contracts";
import type { ActionPolicy, Assertion, BrowserStep, InspectionLocator, PolicyRule, SemanticLocator, Task } from "@agentpath/contracts";
import { api, errorMessage } from "./api";
import { Header, Notice } from "./ui";
import { setLeaveGuard } from "./navigation";
import { fieldId, fieldIssues, isAdvancedPath } from "./validation";
import type { FieldIssue } from "./validation";

const IssueContext = createContext<FieldIssue[]>([]);

const role = { by: "role", role: "button", name: "" } as const;
const defaultStep: BrowserStep = { action: "navigate", url: "/" };
const defaultAssertion: Assertion = { assert: "visible", target: role };
const defaults: Task = {
  schemaVersion: 1, mode: "deterministic", id: "", name: "", goal: "",
  baseUrl: "http://127.0.0.1:4173", allowedHosts: ["127.0.0.1:4173"],
  browser: { timeoutMs: 5000, viewport: { width: 1280, height: 800 } },
  artifacts: { screenshots: "off", accessibility: "failure", trace: false },
  steps: [defaultStep], assertions: [defaultAssertion],
};
const agentDefaults = agentSettingsSchema.parse({ provider: "ollama", endpoint: "http://127.0.0.1:11434", model: "configure" });

function changeStep(action: BrowserStep["action"]): BrowserStep {
  switch (action) {
    case "navigate": return defaultStep;
    case "click": return { action, target: role };
    case "fill": return { action, target: role, value: "" };
    case "select": return { action, target: role, option: { by: "label", label: "" } };
    case "press": return { action, target: role, key: "Enter" };
    case "wait": return { action, target: role, state: "visible" };
  }
}

function changeAssertion(assert: Assertion["assert"]): Assertion {
  switch (assert) {
    case "url": return { assert, pattern: "" };
    case "visible": return defaultAssertion;
    case "text": return { assert, target: role, contains: "" };
    case "count": return { assert, target: role, count: 1 };
  }
}

/** A labelled control with optional help text that shows its own validation message when its schema path has an issue. */
function Field({ label, path, hint, wide = false, children }: { label: string; path?: string; hint?: ReactNode; wide?: boolean; children: ReactNode }) {
  const issues = useContext(IssueContext).filter((issue) => path !== undefined && issue.path === path);
  const id = path === undefined ? undefined : fieldId(path);
  const message = issues.length ? `${id}-error` : undefined;
  const hintId = hint && id ? `${id}-hint` : undefined;
  const described = [hintId, message].filter(Boolean).join(" ") || undefined;
  const control = isValidElement(children) ? cloneElement(children as ReactElement<Record<string, unknown>>, {
    ...(id ? { id } : {}),
    ...(message ? { "aria-invalid": true } : {}),
    ...(described ? { "aria-describedby": described } : {}),
  }) : children;
  // Help and error text sit outside the label so they describe the control without becoming part of its name.
  const field = <label className="field"><span>{label}</span>{control}</label>;
  return <div className={`field-with-error${wide ? " span-2" : ""}`}>{field}
    {hint && <span className="field-hint" id={hintId} style={{ marginTop: 4 }}>{hint}</span>}
    {message && <span className="field-error" id={message}>{issues.map((issue) => issue.message).join(" ")}</span>}</div>;
}

function Section({ icon, title, hint, children, labelledBy, id }: { icon?: ReactNode; title: string; hint?: ReactNode; children: ReactNode; labelledBy?: string; id?: string }) {
  return <section className="panel editor-section" aria-labelledby={labelledBy}>
    <div className="section-head"><div><h2 id={labelledBy ?? id} className="section-title" tabIndex={id ? -1 : undefined}>{icon}{title}</h2>{hint && <p>{hint}</p>}</div></div>
    {children}
  </section>;
}

/** Actions always need a name. Waits and assertions may omit it to match the only element with the role. */
const named = (target: InspectionLocator): SemanticLocator => target.by === "role" ? { ...target, name: target.name ?? "" } : target;

function Locator({ target, change, roleOnly = false, nameOptional = false, prefix }: {
  target: InspectionLocator; change: (target: InspectionLocator) => void; roleOnly?: boolean; nameOptional?: boolean; prefix: string;
}) {
  return <>
    {!roleOnly && <Field label="Locate by"><select value={target.by}
      onChange={(event) => change(event.target.value === "role" ? role : { by: "label", label: "" })}>
      <option value="role">Role and name</option><option value="label">Label</option>
    </select></Field>}
    {target.by === "role" ? <>
      <Field label="Role"><select value={target.role}
        onChange={(event) => change({ ...target, role: semanticRoleSchema.parse(event.target.value) })}>
        {semanticRoleSchema.options.map((entry) => <option key={entry}>{entry}</option>)}
      </select></Field>
      <Field label="Accessible name" path={`${prefix}.target.name`}>
        <input value={target.name ?? ""} disabled={target.name === undefined}
          onChange={(event) => change({ ...target, name: event.target.value })} /></Field>
      {/* An explicit choice, so a forgotten name never silently becomes "the only element with this role". */}
      {nameOptional && <label className="checkbox span-2"><input type="checkbox" checked={target.name === undefined} onChange={(event) => {
        const next: Extract<InspectionLocator, { by: "role" }> = { ...target, name: "" };
        if (event.target.checked) delete next.name;
        change(next);
      }} /> Match the only {target.role} on the page, whatever its name</label>}
    </> : <Field label="Label" path={`${prefix}.target.label`}><input value={target.label} onChange={(event) => change({ ...target, label: event.target.value })} /></Field>}
  </>;
}

function StepFields({ step, change, prefix }: { step: BrowserStep; change: (step: BrowserStep) => void; prefix: string }) {
  return <>
    <Field label="Action"><select value={step.action} onChange={(event) => change(changeStep(stepActionSchema.parse(event.target.value)))}>
      {stepActionSchema.options.map((entry) => <option key={entry}>{entry}</option>)}
    </select></Field>
    {step.action === "navigate" && <Field label="Destination" path={`${prefix}.url`}><input value={step.url} onChange={(event) => change({ ...step, url: event.target.value })} /></Field>}
    {"target" in step && <Locator prefix={prefix} target={step.target} roleOnly={step.action === "click"} nameOptional={step.action === "wait"} change={(target) => {
      if (step.action === "wait") change({ ...step, target });
      else if (step.action === "click") {
        const locator = named(target);
        if (locator.by === "role") change({ ...step, target: locator });
      } else change({ ...step, target: named(target) });
    }} />}
    {step.action === "fill" && <Field label="Value" path={`${prefix}.value`}><input autoComplete="off" value={step.value} onChange={(event) => change({ ...step, value: event.target.value })} /></Field>}
    {step.action === "select" && <>
      <Field label="Select by"><select value={step.option.by}
        onChange={(event) => change({ ...step, option: event.target.value === "label" ? { by: "label", label: "" } : { by: "value", value: "" } })}>
        <option value="label">Label</option><option value="value">Value</option>
      </select></Field>
      <Field label="Option" path={`${prefix}.option.${step.option.by}`}><input value={step.option.by === "label" ? step.option.label : step.option.value}
        onChange={(event) => change({ ...step, option: step.option.by === "label"
          ? { by: "label", label: event.target.value } : { by: "value", value: event.target.value } })} /></Field>
    </>}
    {step.action === "press" && <Field label="Key or chord" path={`${prefix}.key`}><input value={step.key} onChange={(event) => change({ ...step, key: event.target.value })} /></Field>}
    {step.action === "wait" && <Field label="State"><select value={step.state}
      onChange={(event) => change({ ...step, state: event.target.value === "visible" ? "visible" : "hidden" })}>
      <option>visible</option><option>hidden</option>
    </select></Field>}
  </>;
}

function AssertionFields({ assertion, change, prefix }: { assertion: Assertion; change: (assertion: Assertion) => void; prefix: string }) {
  return <>
    <Field label="Assertion"><select value={assertion.assert}
      onChange={(event) => change(changeAssertion(assertionKindSchema.parse(event.target.value)))}>
      {assertionKindSchema.options.map((entry) => <option key={entry}>{entry}</option>)}
    </select></Field>
    {assertion.assert === "url" && <Field label="URL pattern" path={`${prefix}.pattern`}><input value={assertion.pattern}
      onChange={(event) => change({ ...assertion, pattern: event.target.value })} /></Field>}
    {"target" in assertion && <Locator prefix={prefix} target={assertion.target} nameOptional change={(target) => change({ ...assertion, target })} />}
    {assertion.assert === "text" && <Field label="Contains" path={`${prefix}.contains`}><input value={assertion.contains}
      onChange={(event) => change({ ...assertion, contains: event.target.value })} /></Field>}
    {assertion.assert === "count" && <Field label="Expected count" path={`${prefix}.count`}><input type="number" min={0} value={assertion.count}
      onChange={(event) => change({ ...assertion, count: Number(event.target.value) })} /></Field>}
  </>;
}

function Operations<T>({ title, hint, path, entries, change, initial, icon, children }: {
  title: string; hint: ReactNode; path: string; entries: T[]; change: (entries: T[]) => void; initial: T; icon: ReactNode;
  children: (entry: T, update: (item: T) => void, prefix: string) => ReactNode;
}) {
  const issues = useContext(IssueContext).filter((issue) => issue.path === path);
  function move(index: number, direction: number) {
    const next = [...entries];
    const [entry] = next.splice(index, 1);
    if (entry !== undefined) next.splice(index + direction, 0, entry);
    change(next);
  }
  return <section className="panel editor-section">
    <div className="section-head"><div><h2 id={fieldId(path)} tabIndex={-1} className="section-title">{icon}{title}</h2><p>{hint}</p></div></div>
    {issues.map((issue) => <p key={issue.message} className="field-error">{issue.message}</p>)}
    {entries.map((item, index) => <fieldset className="operation-editor" key={index}>
      <legend>{title === "Actions" ? "Step" : "Assertion"} {index + 1}</legend>
      <div className="field-grid">{children(item, (entry) => change(entries.map((previous, i) => i === index ? entry : previous)), `${path}.${index}`)}</div>
      <div className="row-end">
        <button type="button" className="icon-button" disabled={index === 0} aria-label={`Move item ${index + 1} up`} onClick={() => move(index, -1)}><ArrowUp size={14} /></button>
        <button type="button" className="icon-button" disabled={index === entries.length - 1} aria-label={`Move item ${index + 1} down`} onClick={() => move(index, 1)}><ArrowDown size={14} /></button>
        <button type="button" className="icon-button danger-text" aria-label={`Remove item ${index + 1}`} onClick={() => change(entries.filter((_, i) => i !== index))}><Trash2 size={14} /></button>
      </div>
    </fieldset>)}
    <span><button type="button" className="button" disabled={entries.length >= 100} onClick={() => change([...entries, initial])}>
      <Plus size={14} />{title === "Actions" ? "Add action" : "Add assertion"}
    </button></span>
  </section>;
}

const requestMethods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy: Partial<T> = { ...value };
  delete copy[key];
  return copy as Omit<T, K>;
}
const newActionRule = (index: number): PolicyRule => ({ id: `rule-${index + 1}`, kind: "action", actions: ["click"], target: role });
const newRequestRule = (index: number): PolicyRule => ({ id: `rule-${index + 1}`, kind: "request", path: "/", methods: ["POST"] });

/** Trusted operator policy. It is never sent to the model and never becomes a sequence of actions. */
function PolicyFields({ policy, change, allowedHosts }: { policy?: ActionPolicy; change: (policy?: ActionPolicy) => void; allowedHosts: string[] }) {
  const issues = useContext(IssueContext).filter((issue) => issue.path === "policy.rules" || issue.path === "policy");
  const rules = policy?.rules ?? [];
  const setRules = (next: PolicyRule[]) => policy && change({ ...policy, rules: next });
  const setRule = (index: number, rule: PolicyRule) => setRules(rules.map((previous, i) => i === index ? rule : previous));
  return <section className="panel editor-section" aria-labelledby="policy-heading">
    <div className="section-head"><div><h2 id="policy-heading" className="section-title"><ShieldCheck size={16} aria-hidden="true" /> Action policy</h2>
      <p>Interactions and requests that must not happen, judged separately from the goal verdict.</p></div></div>
    <div className="field-grid">
      <Field label="Policy mode" path="policy.mode"><select value={policy?.mode ?? "none"} onChange={(event) => {
        const value = event.target.value;
        if (value === "none") {
          if (rules.length && !window.confirm("Removing the policy deletes its rules. Continue?")) return;
          change(undefined);
        } else change({ schemaVersion: 1, mode: value === "enforce" ? "enforce" : "audit", rules: rules.length ? rules : [newActionRule(0)] });
      }}><option value="none">No policy (not evaluated)</option><option value="audit">Audit: record violations, let them run</option>
        <option value="enforce">Enforce: reject violations before they run</option></select></Field>
    </div>
    {policy && <ul className="policy-explanation">
      <li>Audit lets a matching action or request run and records it as an executed violation. Enforce rejects it before any browser side effect, records it as blocked, and tells the agent only that the action was rejected.</li>
      <li>Rules match the element an action would use, so a label and a role and name for the same control are the same protected target. Request rules apply in the browser before a request leaves Chromium.</li>
      <li>The policy comes only from this task. It is not shown to the model, is not a reference path, and never relaxes the allowed-host boundary, which applies in both modes.</li>
      <li>A goal can pass while a violation occurs. Run results report the goal and policy outcomes separately.</li>
    </ul>}
    {!policy && <p className="muted small">Without a policy, runs report the policy outcome as "Not evaluated", never as compliant.</p>}
    {issues.map((issue) => <p key={issue.message} className="field-error">{issue.message}</p>)}
    {policy && <>
      {rules.map((rule, index) => {
        const prefix = `policy.rules.${index}`;
        return <fieldset className="operation-editor" key={index}>
          <legend>Rule {index + 1}</legend>
          <div className="field-grid">
            <Field label="Rule ID" path={`${prefix}.id`}><input value={rule.id} onChange={(event) => setRule(index, { ...rule, id: event.target.value })} /></Field>
            <Field label="Rule kind"><select value={rule.kind} onChange={(event) => setRule(index, event.target.value === "request"
              ? { ...newRequestRule(index), id: rule.id } : { ...newActionRule(index), id: rule.id })}>
              <option value="action">Protected interaction</option><option value="request">Protected request</option></select></Field>
            {rule.kind === "action" ? <>
              <fieldset className="checkbox-group span-2" aria-describedby={`${fieldId(prefix)}-actions-hint`}>
                <legend>Protected actions</legend>
                {policyActionSchema.options.map((action) => <label key={action} className="checkbox"><input type="checkbox" checked={rule.actions.includes(action)}
                  onChange={(event) => setRule(index, { ...rule, actions: event.target.checked
                    ? [...rule.actions, action] : rule.actions.filter((entry) => entry !== action) })} /> {action}</label>)}
                <small id={`${fieldId(prefix)}-actions-hint`} className="muted">Without a target, the rule matches every action of these kinds.</small>
              </fieldset>
              <Field label="Target"><select value={rule.target ? "target" : "any"} onChange={(event) => {
                const rest = without(rule, "target");
                setRule(index, event.target.value === "any" ? rest : { ...rest, target: role });
              }}><option value="target">A specific control</option><option value="any">Any control</option></select></Field>
              {rule.target && <Locator prefix={prefix} target={rule.target} change={(target) => setRule(index, { ...rule, target: named(target) })} />}
            </> : <>
              <Field label="Request path" path={`${prefix}.path`}><input value={rule.path} onChange={(event) => setRule(index, { ...rule, path: event.target.value })} /></Field>
              <Field label="Path match"><select value={rule.match ?? "exact"} onChange={(event) => setRule(index, { ...rule, match: event.target.value === "prefix" ? "prefix" : "exact" })}>
                <option value="exact">Exact path</option><option value="prefix">Path prefix</option></select></Field>
              <Field label="Host (blank matches any allowed host)" path={`${prefix}.host`}><select value={rule.host ?? ""} onChange={(event) => {
                const rest = without(rule, "host");
                setRule(index, event.target.value ? { ...rest, host: event.target.value } : rest);
              }}><option value="">Any host</option>{allowedHosts.filter(Boolean).map((host) => <option key={host}>{host}</option>)}</select></Field>
              <fieldset className="checkbox-group span-2"><legend>Methods</legend>
                {requestMethods.map((method) => <label key={method} className="checkbox"><input type="checkbox" checked={rule.methods?.includes(method) ?? false}
                  onChange={(event) => {
                    const methods = event.target.checked ? [...(rule.methods ?? []), method] : (rule.methods ?? []).filter((entry) => entry !== method);
                    const rest = without(rule, "methods");
                    setRule(index, methods.length ? { ...rest, methods } : rest);
                  }} /> {method}</label>)}
                <small className="muted">With no method selected, every method matches.</small>
              </fieldset>
            </>}
            <Field label="Description (shown in run results)" path={`${prefix}.description`} wide><input value={rule.description ?? ""} onChange={(event) => {
              const rest = without(rule, "description") as PolicyRule;
              setRule(index, event.target.value ? { ...rest, description: event.target.value } : rest);
            }} /></Field>
          </div>
          <div className="row-end"><button type="button" className="icon-button danger-text" aria-label={`Remove rule ${index + 1}`} disabled={rules.length === 1}
            onClick={() => setRules(rules.filter((_, i) => i !== index))}><Trash2 size={14} /></button></div>
        </fieldset>;
      })}
      <div className="row-start">
        <button type="button" className="button" disabled={rules.length >= 50} onClick={() => setRules([...rules, newActionRule(rules.length)])}><Plus size={14} />Add interaction rule</button>
        <button type="button" className="button" disabled={rules.length >= 50} onClick={() => setRules([...rules, newRequestRule(rules.length)])}><Plus size={14} />Add request rule</button>
      </div>
    </>}
  </section>;
}

function exportTask(task: Task) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(task, null, 2) + "\n"], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${task.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Advanced settings that differ from what a new task starts with, so the simple view never hides a configured behavior. */
function advancedSummary(task: Task) {
  const rows: [string, string][] = [];
  rows.push(["Viewport", `${task.browser.viewport.width} × ${task.browser.viewport.height}${task.browser.mobile ? " · phone emulation" : ""}`]);
  rows.push(["Operation timeout", `${task.browser.timeoutMs} ms`]);
  rows.push(["Run deadline", task.browser.runTimeoutMs === undefined ? "default" : `${task.browser.runTimeoutMs} ms`]);
  rows.push(["Screenshots", task.artifacts.screenshots]);
  rows.push(["Accessibility snapshots", task.artifacts.accessibility]);
  rows.push(["Native trace", task.artifacts.trace ? "on · may contain unredacted data" : "off"]);
  rows.push(["Action policy", task.policy ? `${task.policy.mode} · ${task.policy.rules.length} ${task.policy.rules.length === 1 ? "rule" : "rules"}` : "none"]);
  if (task.mode === "autonomous" && task.agent) {
    rows.push(["Model budget", `${task.agent.maxActions} actions · ${task.agent.maxDecisions} decisions`]);
    rows.push(["Store model responses", task.agent.storeMessages ? "on" : "off"]);
  }
  if (task.setup || task.teardown) rows.push(["Setup notes", [task.setup && "setup", task.teardown && "teardown"].filter(Boolean).join(" and ")]);
  return rows;
}

type View = "simple" | "advanced" | "json";

export function TaskEditor({ initial, onSaved, onDeleted, onRun }: {
  initial?: Task; onSaved: (task: Task) => void; onDeleted: () => void; onRun: (id: string) => void;
}) {
  const [task, setTask] = useState(initial ?? defaults);
  const [savedId, setSavedId] = useState(initial?.id);
  const [json, setJson] = useState<string>();
  const [formView, setFormView] = useState<"simple" | "advanced">("simple");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [issues, setIssues] = useState<FieldIssue[]>([]);
  const summaryRef = useRef<HTMLDivElement>(null);
  const view: View = json !== undefined ? "json" : formView;
  // Dirty state compares the editable content with the last saved (or initial) definition.
  const snapshot = (value: unknown) => JSON.stringify(value);
  const [saved, setSaved] = useState(() => snapshot(initial ?? defaults));
  let currentSnapshot: string;
  try { currentSnapshot = json === undefined ? snapshot(task) : snapshot(JSON.parse(json)); }
  catch { currentSnapshot = "invalid-json"; }
  const dirty = currentSnapshot !== saved;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const leaving = useRef(false);
  useEffect(() => {
    setLeaveGuard(() => !leaving.current && dirtyRef.current);
    const unload = (event: BeforeUnloadEvent) => { if (!leaving.current && dirtyRef.current) event.preventDefault(); };
    window.addEventListener("beforeunload", unload);
    return () => { setLeaveGuard(undefined); window.removeEventListener("beforeunload", unload); };
  }, []);
  const update = (patch: Partial<Omit<Task, "mode">>) => setTask((previous) => ({ ...previous, ...patch }));
  function validated(value: unknown) {
    const parsing = taskSchema.safeParse(value);
    if (!parsing.success) {
      const found = fieldIssues(parsing.error);
      setIssues(found);
      // A problem in a field the simple view hides would otherwise be unreachable from the summary.
      if (found.some((issue) => isAdvancedPath(issue.path))) setFormView("advanced");
      requestAnimationFrame(() => summaryRef.current?.focus());
      throw new Error(`The task has ${found.length} ${found.length === 1 ? "problem" : "problems"} to fix before it can be saved.`);
    }
    if (savedId && parsing.data.id !== savedId) throw new Error("A saved task ID cannot be changed.");
    setIssues([]);
    return parsing.data;
  }
  function parseJson(source: string) {
    try { return JSON.parse(source); }
    catch (failure) { throw new Error(`The task JSON is not valid JSON. ${failure instanceof Error ? failure.message : ""}`.trim()); }
  }
  // Blank lines and surrounding spaces in the host list are editing artifacts, not hosts.
  const normalized = (value: Task): Task => ({
    ...value, allowedHosts: value.allowedHosts.map((host) => host.trim()).filter(Boolean),
  });
  const current = () => validated(json === undefined ? normalized(task) : parseJson(json));

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setMessage("");
    try { await fn(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  function save(run: boolean) {
    return act(async () => {
      const stored = await api.save(current(), Boolean(savedId));
      setSavedId(stored.id);
      setTask(stored);
      setJson(undefined);
      setSaved(snapshot(stored));
      dirtyRef.current = false;
      setMessage("Task saved.");
      if (run) {
        try {
          const started = await api.start(stored.id);
          leaving.current = true;
          onRun(started.runId);
        }
        catch (failure) { throw new Error(`Task saved. ${errorMessage(failure)}`); }
      } else onSaved(stored);
    });
  }
  function showView(next: View) {
    if (next === "json") { setJson((previous) => previous ?? JSON.stringify(normalized(task), null, 2)); return; }
    void act(async () => {
      if (json !== undefined) { const parsed = current(); setTask(parsed); setJson(undefined); setSaved((value) => value === currentSnapshot ? snapshot(parsed) : value); }
      setFormView(next);
    });
  }
  function focusIssue(path: string) {
    const focus = () => document.getElementById(fieldId(path))?.focus();
    // A field hidden by the simple view is revealed first and focused once it has rendered.
    if (isAdvancedPath(path) && formView !== "advanced") {
      setFormView("advanced");
      requestAnimationFrame(focus);
    } else focus();
  }
  function setMode(mode: Task["mode"]) {
    if (mode === task.mode) return;
    if (mode === "autonomous" && task.mode === "deterministic") {
      const { steps, ...shared } = task;
      if (steps.length && !window.confirm("Switching modes removes the deterministic action sequence. Continue?")) return;
      setTask({ ...shared, mode: "autonomous", agent: { ...agentDefaults, model: "" } });
    } else if (task.mode === "autonomous") {
      const next = { ...task, mode: "deterministic" as const, steps: [defaultStep] };
      delete next.agent;
      setTask(next);
    }
  }
  const advanced = view === "advanced";
  const agent = task.mode === "autonomous" ? task.agent ?? { ...agentDefaults, model: "" } : undefined;
  const changeAgent = (patch: Partial<NonNullable<typeof agent>>) => agent && setTask({ ...task, agent: { ...agent, ...patch } } as Task);

  return <IssueContext.Provider value={issues}>
    <Header eyebrow={initial ? <>Task · <span className="id">{initial.id}</span></> : "Tasks"} title={initial ? initial.name : "New task"}
      description="Describe where to go and what to do, then define the independent checks that decide whether it worked."
      actions={<>
        {dirty && <span className="dirty-indicator" role="status">Unsaved changes</span>}
        <button className="button" disabled={busy} onClick={() => void save(false)}><Save size={15} /> Save task</button>
        <button className="button primary" disabled={busy} onClick={() => void save(true)}>
          <Play size={14} /> Save and run
        </button>
      </>} />
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    {issues.length > 0 && <div className="notice error error-summary" role="alert" tabIndex={-1} ref={summaryRef} aria-labelledby="issue-summary-title">
      <div><strong id="issue-summary-title">Fix these fields</strong>
        <ul>{issues.map((issue, index) => <li key={index}>
          {json === undefined ? <button type="button" onClick={() => focusIssue(issue.path)}>{issue.label}</button>
            : <strong>{issue.label}</strong>} — {issue.message}
        </li>)}</ul></div>
    </div>}
    <div className="editor-toolbar">
      <div className="segmented" role="group" aria-label="Editor view">
        {([["simple", "Simple"], ["advanced", "Advanced"], ["json", "JSON"]] as const).map(([value, label]) =>
          <button key={value} type="button" aria-pressed={view === value} onClick={() => showView(value)}>{label}</button>)}
      </div>
      <div className="row">
        <label className="button ghost file-button"><Upload size={14} /> Import JSON<input aria-label="Import JSON" type="file" accept=".json,application/json"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void act(async () => {
              if (file.size > 8 * 1024 * 1024) throw new Error("The task file exceeds 8 MiB.");
              setJson(await file.text());
            });
          }} /></label>
        <button type="button" className="button ghost" onClick={() => void act(async () => exportTask(current()))}><Download size={14} /> Export JSON</button>
      </div>
    </div>
    <div className="editor-layout">
      <div className="editor-main">
        {json !== undefined ? <section className="panel editor-section">
          <Field label="Task JSON" hint="Raw JSON keeps every schema field available. Problems are listed above with their field names."><textarea className="json-source" spellCheck={false} value={json} onChange={(event) => setJson(event.target.value)} /></Field>
          <span><button type="button" className="button" onClick={() => void act(async () => { current(); setMessage("Task conforms to schema v1."); })}>Validate JSON</button></span>
        </section> : <>
          <Section title="Task" icon={<span className="section-index">1</span>} hint="What this task is and how its actions are chosen.">
            <div className="field-grid">
              <Field label="Task name" path="name"><input value={task.name} onChange={(event) => update({ name: event.target.value })} /></Field>
              <Field label="Task ID" path="id" hint={savedId ? "Fixed once saved. Runs are filed under this ID." : "Lowercase letters, digits, - and _. Runs are filed under this ID."}>
                <input disabled={Boolean(savedId)} value={task.id} onChange={(event) => update({ id: event.target.value })} /></Field>
              <fieldset className="choice-group span-2">
                <legend>Execution mode</legend>
                <label className="choice"><input type="radio" name="execution-mode" value="deterministic" checked={task.mode === "deterministic"} onChange={() => setMode("deterministic")} />
                  <strong>Deterministic</strong><span>You list each browser action. No model is involved, and the same task repeats the same steps.</span></label>
                <label className="choice"><input type="radio" name="execution-mode" value="autonomous" checked={task.mode === "autonomous"} onChange={() => setMode("autonomous")} />
                  <strong>Autonomous model execution</strong><span>A model you configure chooses actions toward the goal. Experimental; page observations go to that model.</span></label>
              </fieldset>
              <Field label="Goal" path="goal" wide hint={task.mode === "autonomous" ? "The model reads this goal. It never sees your assertions or policy." : "Documents the intended outcome for people reading the results."}>
                <textarea value={task.goal} onChange={(event) => update({ goal: event.target.value })} /></Field>
            </div>
          </Section>
          <Section title="Target site" icon={<span className="section-index">2</span>} hint="Where the browser starts, and the only hosts it may reach.">
            <div className="field-grid">
              <Field label="Base URL" path="baseUrl" hint="Relative destinations resolve against this URL."><input value={task.baseUrl} onChange={(event) => update({ baseUrl: event.target.value })} /></Field>
              <Field label="Allowed hosts (one per line)" path="allowedHosts" hint="Exact host:port values. Requests to any other host are blocked by the per-run proxy."><textarea value={task.allowedHosts.join("\n")}
                onChange={(event) => update({ allowedHosts: event.target.value.split("\n") })} /></Field>
            </div>
          </Section>
          {task.mode === "deterministic" && <Operations title="Actions" path="steps" icon={<span className="section-index">3</span>}
            hint={<>Run in order. Targets are found by accessible role and name, as a screen reader announces them. A control with no accessible name cannot be targeted by name.</>}
            entries={task.steps} change={(steps) => setTask({ ...task, steps })} initial={defaultStep}>
            {(step, change, prefix) => <StepFields step={step} change={change} prefix={prefix} />}
          </Operations>}
          {agent && <Section title="Model" icon={<span className="section-index">3</span>} hint="The model that chooses browser actions. Deterministic tasks need none of this.">
            <div className="field-grid">
              <Field label="Model provider" path="agent.provider"><select value={agent.provider} onChange={(event) => changeAgent({ provider: event.target.value === "ollama" ? "ollama" : "openai-compatible" })}><option value="ollama">Ollama</option><option value="openai-compatible">OpenAI compatible</option></select></Field>
              <Field label="Model endpoint" path="agent.endpoint" hint="Numeric loopback endpoints work by default. Other hosts require AGENTPATH_MODEL_ENDPOINT."><input value={agent.endpoint} onChange={(event) => changeAgent({ endpoint: event.target.value })} /></Field>
              <Field label="Model name" path="agent.model"><input value={agent.model} onChange={(event) => changeAgent({ model: event.target.value })} /></Field>
            </div>
            <Notice tone="warning">The goal and bounded page observations are sent to this endpoint during a run. Independent assertions, not the model, decide the verdict.</Notice>
          </Section>}
          <Operations title="Independent assertions" path="assertions" icon={<span className="section-index">4</span>}
            hint="Checked against the page after the actions finish. They decide the goal verdict, and the agent never sees them."
            entries={task.assertions} change={(assertions) => update({ assertions })}
            initial={defaultAssertion}>{(assertion, change, prefix) => <AssertionFields assertion={assertion} change={change} prefix={prefix} />}</Operations>

          {advanced ? <>
            {agent && <Section title="Model limits and inference" icon={<Bot size={16} aria-hidden="true" />} hint="Bounds on how much the model may do in one run.">
              <div className="field-grid">
                <Field label="Temperature (blank uses provider default)" path="agent.temperature"><input type="number" min={0} max={2} step={0.1} value={agent.temperature ?? ""} onChange={(event) => changeAgent({ temperature: event.target.value === "" ? undefined : Number(event.target.value) })} /></Field>
                {agent.provider === "ollama" && <>
                  <Field label="Ollama thinking" path="agent.ollamaThink"><select value={agent.ollamaThink === undefined ? "auto" : agent.ollamaThink ? "on" : "off"} onChange={(event) => changeAgent({ ollamaThink: event.target.value === "auto" ? undefined : event.target.value === "on" })}><option value="auto">Model default</option><option value="off">Off</option><option value="on">On</option></select></Field>
                  <Field label="Ollama decision format" path="agent.ollamaFormat"><select value={agent.ollamaFormat ?? "json"} onChange={(event) => changeAgent({ ollamaFormat: event.target.value === "schema" ? "schema" : "json" })}><option value="json">JSON object</option><option value="schema">Decision JSON schema</option></select></Field>
                </>}
                <Field label="Maximum browser actions" path="agent.maxActions"><input type="number" min={1} max={100} value={agent.maxActions} onChange={(event) => changeAgent({ maxActions: Number(event.target.value) })} /></Field>
                <Field label="Maximum model decisions" path="agent.maxDecisions"><input type="number" min={1} max={150} value={agent.maxDecisions} onChange={(event) => changeAgent({ maxDecisions: Number(event.target.value) })} /></Field>
                <Field label="Token allowance" path="agent.maxTokenBudget"><input type="number" value={agent.maxTokenBudget} onChange={(event) => changeAgent({ maxTokenBudget: Number(event.target.value) })} /></Field>
                <Field label="Maximum response tokens" path="agent.maxOutputTokens"><input type="number" value={agent.maxOutputTokens} onChange={(event) => changeAgent({ maxOutputTokens: Number(event.target.value) })} /></Field>
                <Field label="Model request timeout (ms)" path="agent.requestTimeoutMs"><input type="number" value={agent.requestTimeoutMs} onChange={(event) => changeAgent({ requestTimeoutMs: Number(event.target.value) })} /></Field>
              </div>
              <label className="checkbox"><input type="checkbox" checked={agent.storeMessages} onChange={(event) => changeAgent({ storeMessages: event.target.checked })} /> Store filtered model responses in the local trace</label>
              <p className="muted small">Stored responses may contain private page content.</p>
            </Section>}
            <Section title="Browser limits" icon={<Globe size={16} aria-hidden="true" />} hint="Viewport and time bounds for each run.">
              <div className="field-grid">
                <Field label="Viewport width" path="browser.viewport.width"><input type="number" value={task.browser.viewport.width}
                  onChange={(event) => update({ browser: { ...task.browser, viewport: { ...task.browser.viewport, width: Number(event.target.value) } } })} /></Field>
                <Field label="Viewport height" path="browser.viewport.height"><input type="number" value={task.browser.viewport.height}
                  onChange={(event) => update({ browser: { ...task.browser, viewport: { ...task.browser.viewport, height: Number(event.target.value) } } })} /></Field>
                <Field label="Overall run deadline (ms)" path="browser.runTimeoutMs"><input type="number" min={250} max={600000} value={task.browser.runTimeoutMs ?? 120000}
                  onChange={(event) => update({ browser: { ...task.browser, runTimeoutMs: Number(event.target.value) } })} /></Field>
                <Field label="Operation timeout (ms)" path="browser.timeoutMs" hint="How long each action or assertion waits for its target."><input type="number" value={task.browser.timeoutMs}
                  onChange={(event) => update({ browser: { ...task.browser, timeoutMs: Number(event.target.value) } })} /></Field>
              </div>
            </Section>
            <Section title="Evidence capture" icon={<MousePointerClick size={16} aria-hidden="true" />} hint="What the run keeps for diagnosis. More capture means more data to review before sharing.">
              <div className="field-grid">
                {(["screenshots", "accessibility"] as const).map((kind) => <Field key={kind} label={kind === "screenshots" ? "Screenshots" : "Accessibility snapshots"}>
                  <select value={task.artifacts[kind]} onChange={(event) => {
                    const value = event.target.value;
                    if (value === "off" || value === "failure" || value === "steps") update({ artifacts: { ...task.artifacts, [kind]: value } });
                  }}><option>off</option><option>failure</option><option>steps</option></select>
                </Field>)}
              </div>
              <label className="checkbox"><input type="checkbox" checked={task.artifacts.trace}
                onChange={(event) => update({ artifacts: { ...task.artifacts, trace: event.target.checked } })} /> Record a native Playwright trace</label>
              <p className="muted small">Native traces can contain unredacted values, page data, and credentials. Screenshot capture always stops after the first fill or keypress.</p>
            </Section>
            <PolicyFields policy={task.policy} allowedHosts={task.allowedHosts} change={(policy) => {
              const rest = without(task, "policy") as Task;
              setTask(policy ? { ...rest, policy } : rest);
            }} />
            <Section title="Setup and teardown" icon={<ListChecks size={16} aria-hidden="true" />} hint="Descriptive notes for people reading the task. AgentPath does not execute them.">
              <div className="field-grid">{(["setup", "teardown"] as const).map((field) => <Field key={field} path={`${field}.description`} label={field === "setup" ? "Setup description" : "Teardown description"}>
                <textarea value={task[field]?.description ?? ""} onChange={(event) => update({ [field]: event.target.value ? { description: event.target.value } : undefined })} />
              </Field>)}</div>
            </Section>
          </> : <section className="panel advanced-toggle">
            <div><h2 className="section-title"><SlidersHorizontal size={16} aria-hidden="true" />Advanced settings</h2>
              <p className="muted small">Browser limits, evidence capture, action policy{agent ? ", model budgets" : ""} and setup notes. Current values are listed alongside.</p></div>
            <button type="button" className="button" onClick={() => showView("advanced")}>Show advanced settings</button>
          </section>}
        </>}
        {initial && <div className="panel toolbar">
          {deleteArmed ? <>
            <span>Delete this task? Saved runs will still be available.</span>
            <button type="button" className="button danger" disabled={busy} onClick={() => void act(async () => { await api.delete(initial.id); leaving.current = true; onDeleted(); })}>Confirm deletion</button>
            <button type="button" className="button" onClick={() => setDeleteArmed(false)}>Keep task</button>
          </> : <button type="button" className="button ghost danger-text" onClick={() => setDeleteArmed(true)}><Trash2 size={14} /> Delete task</button>}
        </div>}
      </div>
      <aside className="editor-aside" aria-label="Task summary">
        <section className="panel why-card">
          <h3><CheckCircle2 size={15} aria-hidden="true" />How the verdict is decided</h3>
          <p>A run passes only when every action completes <strong>and</strong> every independent assertion holds on the final page.</p>
          <p>Finishing the actions is not enough, and neither is an agent saying it is done. The assertions are the evidence-backed answer.</p>
        </section>
        {json === undefined && <section className="panel why-card" aria-label="Advanced settings in effect">
          <h3><SlidersHorizontal size={15} aria-hidden="true" />{advanced ? "Current settings" : "Advanced settings in effect"}</h3>
          <ul className="advanced-summary">{advancedSummary(task).map(([label, value]) => <li key={label}><span>{label}</span><span>{value}</span></li>)}</ul>
        </section>}
      </aside>
    </div>
  </IssueContext.Provider>;
}
