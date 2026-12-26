import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import {
  AlertTriangle, ArrowDown, ArrowUp, Bot, Camera, Check, CheckCircle2, ChevronRight, Clock3, Download, Fingerprint, GitCompare,
  HelpCircle, ListTree, Maximize2, Minus, ShieldAlert, ShieldCheck, StopCircle, X, XCircle,
} from "lucide-react";
import { accessibilitySnapshotSchema, deriveOutcomes, environmentSchema, guidanceFor, planOperation } from "@agentpath/contracts";
import type { AgentTrace, ArtifactRef, AssertionResult, CaptureEntry, IntegrityReport, PolicyRecord, RunDetail, RunEvent, RunOutcomes, StepResult } from "@agentpath/contracts";
import { api, errorMessage } from "./api";
import { captureText, categoryLabel, effectiveCapture, emptySlot, locationLabel, reasonText, runHeadline } from "./explain";
import type { SlotState } from "./explain";
import { Badge, CopyButton, dateLabel, Disclosure, Empty, Header, Lightbox, milliseconds, Notice, shortId, Status } from "./ui";

function livenessLabel(reason?: NonNullable<RunDetail["summary"]["liveness"]>["reason"]) {
  switch (reason) {
    case "heartbeat-expired": return "The owner process is alive but stopped renewing its heartbeat";
    case "owner-exited": return "The owner process exited on this host without recording a verdict";
    case "owner-pid-reused": return "The owner's process ID now belongs to a different process";
    case "owner-other-host": return "The owner ran on another host, so its process cannot be checked";
    case "owner-unverifiable": return "The owner process could not be verified";
    case "released-without-verdict": return "The owner released the run without recording a verdict";
    default: return "Liveness could not be determined";
  }
}

type Operation = {
  phase: "step" | "assertion"; index: number; kind: string; intent: string;
  before?: string; result?: StepResult | AssertionResult;
};

function operations(detail: RunDetail, events: RunEvent[]): Operation[] {
  const recorded = new Map<string, Operation>();
  function add(phase: Operation["phase"], index: number, kind: string, patch: Partial<Operation>) {
    const key = `${phase}-${index}`;
    const planned = phase === "step" ? detail.plan?.steps[index] : detail.plan?.assertions[index];
    recorded.set(key, { phase, index, kind, intent: planned?.intent ?? kind, ...recorded.get(key), ...patch });
  }
  // Show planned operations that never ran, such as the steps after a failure, instead of hiding them.
  detail.plan?.steps.forEach((step, index) => add("step", index, step.kind, {}));
  detail.plan?.assertions.forEach((assertion, index) => add("assertion", index, assertion.kind, {}));
  for (const event of events) {
    if (event.type === "step.started") {
      const target = event.target?.by === "role" ? event.target.role : event.target ? "label locator" : "";
      add("step", event.index, event.action, {
        before: event.url, ...(!detail.plan && target ? { intent: `${event.action} · ${target}` } : {}),
      });
    }
    if (event.type === "assertion.started") add("assertion", event.index, event.assertion, { before: event.url });
    if (event.type === "step.finished") add("step", event.step.index, event.step.action, { result: event.step });
    if (event.type === "assertion.finished") add("assertion", event.assertion.index, event.assertion.assertion, { result: event.assertion });
  }
  const all = [...recorded.values()];
  const byIndex = (a: Operation, b: Operation) => a.index - b.index;
  return [...all.filter((entry) => entry.phase === "step").sort(byIndex), ...all.filter((entry) => entry.phase === "assertion").sort(byIndex)];
}

const integrityText: Record<IntegrityReport["status"], string> = {
  consistent: "Files match the SHA-256 digests recorded at finalization.",
  mismatch: "Files differ from the digests recorded at finalization.",
  legacy: "This recording predates integrity digests.",
  unsealed: "Finalization did not complete, so no digests were recorded.",
  "sidecar-missing": "The integrity record is missing from a recording that should have one.",
  "sidecar-invalid": "The integrity record is unreadable.",
};

function CaptureStates({ entries, integrity, label = "Capture states" }: { entries: CaptureEntry[]; integrity?: IntegrityReport; label?: string }) {
  if (!entries.length) return <p className="muted small">No capture-state record for this operation (older recording or unfinalized run).</p>;
  return <ul className="capture-states" aria-label={label}>{entries.map((raw, index) => {
    const entry = effectiveCapture(raw, integrity);
    return <li key={index} className={`capture-${entry.state}`}>
      <strong>{entry.kind}{entry.point ? ` · ${entry.point}` : ""}</strong>
      <span>{captureText[entry.state]}{entry.reason && reasonText[entry.reason] ? `: ${reasonText[entry.reason]}` : ""}</span>
      <code>{entry.state}{entry.reason ? ` / ${entry.reason}` : ""}</code>
    </li>;
  })}</ul>;
}

function IntegritySummary({ report, error }: { report?: IntegrityReport; error?: string }) {
  if (error) return <Notice error>{error}</Notice>;
  if (!report) return <p className="muted small" role="status">Checking recorded digests…</p>;
  return <div className={`integrity integrity-${report.status}`}>
    <p><strong>Integrity · {report.status}</strong> {integrityText[report.status]}</p>
    {report.issues.length > 0 && <ul className="integrity-issues">{report.issues.map((issue) =>
      <li key={`${issue.path}-${issue.problem}`}><code className="chip-code">{issue.path}</code> · {issue.problem}</li>)}</ul>}
    <p className="muted small">Digests detect changes relative to the recorded manifest. Anyone who can write this directory can also rewrite the manifest, so this is not proof of authenticity.</p>
  </div>;
}

function artifactIndex(manifest: ArtifactRef[], ref: ArtifactRef) {
  return manifest.findIndex((entry) => entry.kind === ref.kind && entry.path === ref.path);
}

/** A recorded screenshot that opens in an in-page viewer. Missing files fall back to an explicit empty state. */
export function Screenshot({ src, label, caption, unavailable }: {
  src?: string; label: string; caption?: string; unavailable?: string;
}) {
  const [failed, setFailed] = useState<string>();
  const [openSource, setOpenSource] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  if (!src || failed === src) return <EvidenceEmpty state={src || unavailable
    ? { tone: "bad", title: "Screenshot unavailable", detail: "The local capture could not be loaded. Verify the run’s files and restore the original from a backup if available." }
    : { tone: "neutral", title: "No screenshot recorded", detail: "No screenshot exists for this operation in the finalized manifest." }} />;
  return <>
    <figure className="stack-sm">
      <button type="button" ref={opener} className="screenshot-action" onClick={() => setOpenSource(src)}
        aria-label={`Enlarge ${label}`}>
        <span className="screenshot"><img src={src} alt={label} onError={() => setFailed(src)} /></span>
        <span className="screenshot-enlarge"><Maximize2 size={12} aria-hidden="true" /> Enlarge</span>
      </button>
      {caption && <figcaption className="evidence-note">{caption}</figcaption>}
    </figure>
    {openSource === src && <Lightbox key={src} src={src} description={label} caption={caption ?? label} onClose={() => {
      setOpenSource(undefined);
      opener.current?.focus({ preventScroll: true });
    }} />}
  </>;
}

function EvidenceEmpty({ state }: { state: SlotState }) {
  const Icon = state.tone === "bad" ? XCircle : state.tone === "warn" ? ShieldCheck : HelpCircle;
  return <div className={`evidence-empty ${state.tone}`}><strong><Icon size={14} aria-hidden="true" />{state.title}</strong><p>{state.detail}</p></div>;
}

/**
 * Recorded role-and-name entries. With `role`, only that role is listed (the comparison view).
 * With `focusRole`, matching entries are highlighted and listed first, and the full tree stays one click away.
 */
export function Accessibility({ runId, index, role, focusRole }: { runId: string; index: number; role?: string; focusRole?: string }) {
  const [snapshot, setSnapshot] = useState<ReturnType<typeof accessibilitySnapshotSchema.parse>>();
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    let stale = false;
    void api.jsonArtifact(runId, index, accessibilitySnapshotSchema)
      .then((data) => { if (!stale) setSnapshot(data); })
      .catch((failure) => { if (!stale) setError(errorMessage(failure)); });
    return () => { stale = true; };
  }, [runId, index]);
  if (error) return <Notice error>{error}</Notice>;
  if (!snapshot) return <p role="status" className="muted small">Loading accessibility evidence…</p>;
  const filter = role ?? (!showAll && focusRole && snapshot.nodes.some((node) => node.role === focusRole) ? focusRole : undefined);
  const nodes = filter ? snapshot.nodes.filter((node) => node.role === filter) : snapshot.nodes;
  if (!nodes.length) return <p className="muted small">No matching nodes were present in the captured snapshot.</p>;
  return <div className="stack-sm">
    <div className="ax-toolbar"><span>{nodes.length} {filter ? `${filter} role` : "role and name"} {nodes.length === 1 ? "entry" : "entries"}
      {filter && !role ? ` of ${snapshot.nodes.length}` : ""}{snapshot.truncated ? " (truncated)" : ""}</span>
      {!role && focusRole && snapshot.nodes.some((node) => node.role === focusRole) && <button type="button" className="text-link small" onClick={() => setShowAll(!showAll)}>
        {showAll ? `Show only ${focusRole}` : `Show all ${snapshot.nodes.length}`}</button>}</div>
    <div className="ax-list" tabIndex={0} aria-label="Recorded accessibility tree">{nodes.map((node, position) => {
      const className = [focusRole && node.role === focusRole ? "ax-match" : "", node.nameState ? "ax-withheld" : !node.name ? "ax-empty-name" : ""].join(" ").trim();
      return <div key={position} className={className || undefined}><code>{node.role}</code>
        <span>{node.nameState ? `(${node.nameState} for privacy)` : node.name || "(empty accessible name)"}</span></div>;
    })}</div>
  </div>;
}

function Environment({ runId, index }: { runId: string; index: number }) {
  const [value, setValue] = useState<ReturnType<typeof environmentSchema.parse>>();
  const [error, setError] = useState("");
  useEffect(() => {
    let stale = false;
    void api.jsonArtifact(runId, index, environmentSchema)
      .then((data) => { if (!stale) setValue(data); })
      .catch((failure) => { if (!stale) setError(errorMessage(failure)); });
    return () => { stale = true; };
  }, [runId, index]);
  if (error) return <Notice error>{error}</Notice>;
  if (!value) return <p className="muted small" role="status">Loading run environment…</p>;
  return <p className="small secondary">Chromium {value.browserVersion ?? "(version unavailable)"} · {value.browser.viewport.width} × {value.browser.viewport.height}
    {" · "}{milliseconds(value.browser.timeoutMs)} operation timeout
    {value.browser.runTimeoutMs !== undefined && ` · ${milliseconds(value.browser.runTimeoutMs)} overall limit`}</p>;
}

const outcomeTone: Record<string, string> = {
  passed: "good", compliant: "good", violation_blocked: "warn", consistent: "good",
  failed: "bad", violation_executed: "bad", mismatch: "bad", incomplete: "warn",
};
const outcomeLabel: Record<string, string> = {
  passed: "Goal passed", failed: "Goal failed", incomplete: "Goal incomplete", inconclusive: "Inconclusive",
  compliant: "Compliant", violation_blocked: "Violation blocked", violation_executed: "Violation executed", not_evaluated: "Not evaluated",
  consistent: "Consistent", mismatch: "Mismatch", legacy: "Legacy recording",
};
const outcomeIcon = { good: Check, bad: X, warn: AlertTriangle, neutral: Minus };
export function OutcomeBadge({ value }: { value: string }) {
  const tone = (outcomeTone[value] ?? "neutral") as keyof typeof outcomeIcon;
  const Icon = outcomeIcon[tone];
  return <span className={`outcome outcome-${tone}`}><Icon size={12} aria-hidden="true" />{outcomeLabel[value] ?? value}</span>;
}

/** Goal, policy and evidence verdicts, each derived only from stored records. There is no combined score. */
function VerdictStrip({ outcomes, integrityPending }: { outcomes: RunOutcomes; integrityPending: boolean }) {
  const policy = outcomes.policy;
  // A passed goal that misses clean completion only because no policy ran is not a fault; a failed goal is.
  const noPolicyOnly = outcomes.task.status === "passed" && policy.status === "not_evaluated" && outcomes.evidence.status === "consistent";
  return <section aria-label="Verdicts"><dl className="verdict-strip">
    <div><dt>Goal · independent assertions</dt><dd><OutcomeBadge value={outcomes.task.status} /><small>{outcomes.task.reason}</small></dd></div>
    <div><dt>Action policy{policy.mode ? ` · ${policy.mode}` : ""}</dt><dd><OutcomeBadge value={policy.status} /><small>{policy.reason}</small>
      {policy.status !== "not_evaluated" && <small>{policy.attempted} prohibited {policy.attempted === 1 ? "proposal" : "proposals"} · {policy.blocked} blocked · {policy.executed} executed
        {" · "}{policy.requestsBlocked} requests blocked · {policy.requestsPermitted} requests allowed in audit</small>}</dd></div>
    <div><dt>Evidence integrity</dt><dd><OutcomeBadge value={outcomes.evidence.status} /><small>{integrityPending ? "Evidence integrity is still being checked." : outcomes.evidence.reason}</small></dd></div>
    {outcomes.agent && <div><dt>Agent's own claim</dt><dd><span className="outcome outcome-neutral">Declared {outcomes.agent.declaredCompletion ? "yes" : "no"} · Verified {outcomes.agent.verifiedCompletion ? "yes" : "no"}</span>
      <small>The agent's declaration is not evidence. The independent assertions decide verification.</small></dd></div>}
    <div className="secondary-verdict"><dt>Clean completion</dt><dd><span className="outcome outcome-neutral">{outcomes.cleanCompletion ? "Clean completion"
      : noPolicyOnly ? "No policy to check" : "Not a clean completion"}</span>
      <small>{outcomes.cleanCompletion ? "The goal passed, no prohibited action executed, and the evaluated policy evidence is consistent."
        : noPolicyOnly ? "A clean completion needs an evaluated action policy. None was evaluated here, which is not a fault."
        : "Requires a passed goal, an evaluated policy with no executed violation, and consistent evidence."}</small></dd></div>
  </dl></section>;
}

const executionText: Record<PolicyRecord["decisions"][number]["execution"], string> = {
  executed: "Executed", failed: "Failed while executing", blocked: "Blocked · did not run", "not-executed": "Not executed",
};

function PolicyPanel({ policy, href, select }: { policy: PolicyRecord; href?: string; select: (key: string) => void }) {
  const matched = policy.decisions.filter((entry) => entry.ruleIds.length || entry.decision === "unevaluated");
  return <section className="panel" aria-labelledby="policy-evidence-heading">
    <div className="panel-head"><div><h2 id="policy-evidence-heading" className="section-title"><ShieldCheck size={17} aria-hidden="true" />Action policy evidence</h2>
      <p>{policy.mode} mode · {policy.rules.length} {policy.rules.length === 1 ? "rule" : "rules"} · {policy.checked} proposals checked · record {policy.complete ? "complete" : "incomplete"}</p></div>
      {href && <a className="text-link" href={href} target="_blank" rel="noreferrer"><Download size={13} /> policy.json</a>}</div>
    <div className="panel-body">
      <ul className="rule-list">{policy.rules.map((rule) => <li key={rule.id}><code>{rule.id}</code> · {rule.kind}{rule.description ? ` · ${rule.description}` : ""}</li>)}</ul>
      {matched.length === 0 ? <p className="muted small">No proposed action matched a rule.</p> : <div className="table-scroll"><table className="data-table">
        <thead><tr><th scope="col">#</th><th scope="col">Proposed action</th><th scope="col">Matched rules</th><th scope="col">Decision</th><th scope="col">Execution</th><th scope="col">Evidence</th></tr></thead>
        <tbody>{matched.map((entry) => <tr key={entry.sequence}>
          <td className="mono">{entry.sequence + 1}</td>
          <td>{entry.action}{entry.target && <small>{entry.target.role ?? entry.target.by} · {entry.target.nameState ? `(${entry.target.nameState})` : entry.target.name || "(the only one, any name)"}</small>}
            <small>{entry.source === "agent" ? `Model decision ${(entry.agentSequence ?? 0) + 1}` : `Step ${(entry.stepIndex ?? 0) + 1}`}</small></td>
          <td>{entry.ruleIds.length ? entry.ruleIds.map((id) => <code key={id}>{id} </code>) : <span className="muted">Not evaluated</span>}</td>
          <td><OutcomeBadge value={entry.decision === "blocked" ? "violation_blocked" : entry.decision === "permitted-violation" ? "violation_executed" : "inconclusive"} />
            <small>{entry.checkpoint} checkpoint · {entry.reason}</small></td>
          <td>{executionText[entry.execution]}</td>
          <td>{entry.stepIndex !== undefined && entry.execution !== "blocked"
            ? <button className="text-link" onClick={() => select(`step-${entry.stepIndex}`)}>Step {entry.stepIndex + 1}</button>
            : <span className="muted">No browser step</span>}</td>
        </tr>)}</tbody></table></div>}
      {policy.requests.length > 0 && <div className="stack-sm"><h3>Protected requests</h3><ul className="artifact-list">{policy.requests.map((entry) => <li key={entry.sequence}>
        {entry.method} {entry.resourceType} · {entry.ruleIds.join(", ")} · {entry.decision === "blocked" ? "blocked before leaving the browser" : "allowed (audit) and sent"}
        {entry.stepIndex !== undefined ? ` · during step ${entry.stepIndex + 1}` : ""}</li>)}</ul>
        {policy.requestsTruncated && <p className="muted small">Further matching requests were not recorded, so the outcome is inconclusive.</p>}</div>}
      <p className="muted small">Proposed values are never stored. The model receives only that an action was rejected, never the rules.</p>
    </div>
  </section>;
}

const observationGapLabel = { privacy: "withheld for privacy", truncated: "sample limited", empty: "no relevant state sampled" };
const terminationLabel: Record<NonNullable<AgentTrace["termination"]>["kind"], string> = {
  verified: "Verified completion",
  "premature-completion": "Premature completion · an independent assertion was unmet",
  "verification-unavailable": "Completion declared · verification evidence unavailable",
  unable: "Model declared inability",
  "budget-exhausted": "Execution budget exhausted",
  repetition: "Stopped at the repetition limit",
  "action-failure": "Browser action failed",
  cancelled: "Run cancelled",
  unknown: "Cause undetermined from recorded evidence",
};

function FeedbackEvidence({ feedback, previous }: { feedback: NonNullable<AgentTrace["entries"][number]["feedback"]>; previous?: boolean }) {
  const change = feedback?.change === "observed" ? "Observable change"
    : feedback?.change === "none-observed" ? "No change observed"
    : feedback?.change === "unknown" ? "Change unknown" : undefined;
  return <p className="muted">
      {previous ? `Previous ${feedback.action}` : "Action"} {feedback.outcome}{change && ` · ${change}`}
      {feedback.target?.role && ` · Target ${feedback.target.role}`}
      {feedback.navigated && " · Navigation observed"}
      {feedback.urlChanged && " · URL changed"}
      {feedback.targetDisappeared && " · Target disappeared"}
      {feedback.targetReplaced && " · A different live node matched the previous target"}
      {feedback.actionsAppeared && ` · Actionable controls appeared ${feedback.actionsAppeared}`}
      {feedback.actionsDisappeared && ` · Actionable controls disappeared ${feedback.actionsDisappeared}`}
      {feedback.headingsChanged && " · Visible headings changed"}
      {feedback.statusChanged && ` · Status changes ${feedback.statusChanged}`}
      {feedback.statusAppeared && ` · Status regions appeared ${feedback.statusAppeared}`}
      {feedback.statusDisappeared && ` · Status regions disappeared ${feedback.statusDisappeared}`}
      {feedback.statusTextWithheld && " · Status text withheld for privacy"}
      {feedback.gaps?.map((gap) => ` · ${observationGapLabel[gap]}`)}
      {feedback.controls?.map((control) => ` · ${control.ref} changed (${control.changed.join(", ")})`)}
    </p>;
}

function DecisionEvidence({ entry }: { entry: AgentTrace["entries"][number] }) {
  return <>
    {entry.targetRef && <span className="small"> Proposed control <code>{entry.targetRef}</code></span>}
    {entry.repetition ? <p className="muted">
      Same live control as decision {entry.repetition.previousDecision + 1} · {entry.repetition.priorNoChange} prior {entry.repetition.priorNoChange === 1 ? "action" : "actions"} with no observed change
      {entry.repetition.stopped && " · Stopped before execution"}
    </p> : entry.repeated && <span className="small"> · Repeated proposal</span>}
    {entry.feedback && <FeedbackEvidence feedback={entry.feedback} />}
    {entry.completion && <div>
      <p>At declaration · {entry.url} · {entry.completion.actionableCount} actionable controls · {entry.completion.statusCount} status regions</p>
      {entry.completion.gaps.length > 0 && <p className="muted">Observation limits · {entry.completion.gaps.map((gap) => observationGapLabel[gap]).join(" · ")}</p>}
      {entry.completion.previousAction && <FeedbackEvidence feedback={entry.completion.previousAction} previous />}
    </div>}
    {entry.controlStates?.length ? <details>
      <summary>Observed control state ({entry.controlStates.length}{entry.controlCount && entry.controlCount > entry.controlStates.length ? ` of ${entry.controlCount}` : ""})</summary>
      <ul>{entry.controlStates.map((control) => <li key={control.ref}>
        <code>{control.ref}</code> · {control.role} · {control.enabled ? "Enabled" : "Disabled"}
        {control.hasValue !== undefined && (control.hasValue ? " · Populated" : " · Empty")}
        {control.wasChangedByAgent && " · Population changed during agent fill"}
        {control.isChecked !== undefined && (control.isChecked ? " · Checked" : " · Unchecked")}
        {control.selectedCount !== undefined && ` · ${control.selectedCount} listed choices selected`}
        {control.expanded !== undefined && (control.expanded ? " · Expanded" : " · Collapsed")}
        {control.supports.length > 0 && ` · ${control.supports.join(", ")}`}
      </li>)}</ul>
    </details> : null}
  </>;
}

function AgentPanel({ detail, select }: { detail: RunDetail; select: (key: string) => void }) {
  const agent = detail.agent!;
  const { summary, result } = detail;
  return <section className="panel" aria-labelledby="agent-heading">
    <div className="panel-head"><div><h2 id="agent-heading" className="section-title"><Bot size={17} aria-hidden="true" />Autonomous execution</h2>
      <p>A model chose each browser action from scoped page observations. The independent assertions, not the model, decide the goal verdict.</p></div></div>
    <div className="panel-body">
      <dl className="agent-facts">
        <div><dt>Provider · model</dt><dd>{agent.provider} · {agent.model}</dd></div>
        <div><dt>Work recorded</dt><dd>{agent.actionCount} browser {agent.actionCount === 1 ? "action" : "actions"} · {agent.decisionCount} model {agent.decisionCount === 1 ? "decision" : "decisions"}</dd></div>
        <div><dt>Model endpoint origin</dt><dd><code>{agent.endpointOrigin}</code></dd></div>
        <div><dt>Token allowance charged</dt><dd>{agent.chargedTokens}</dd></div>
      </dl>
      {agent.inference && <p className="muted small">Temperature {agent.inference.temperature ?? "provider default"}
        {agent.provider === "ollama" && <> · Thinking {agent.inference.ollamaThink === undefined ? "model default" : agent.inference.ollamaThink ? "on" : "off"} · Decision format {agent.inference.ollamaFormat ?? "json"}</>}</p>}
      <p className="small">Agent completion {agent.declaredCompletion ? "declared" : "not declared"} · Independent verification {
        agent.termination?.verification.replace("not-run", "not run") ??
        (!result ? "pending" : result.status === "passed" ? "passed" : "not passed")
      }</p>
      {agent.termination && agent.termination.kind !== "verified" && <Notice tone="warning">{terminationLabel[agent.termination.kind]}</Notice>}
      {agent.failureKind && <Notice error>Agent stopped · {agent.failureKind}</Notice>}
      <p className="muted small">Model response storage {agent.entries.some((entry) => entry.message) ? "enabled: stored responses can contain page content" : "disabled"}.</p>
      <details className="disclosure"><summary>Model decision trace</summary><ol className="decision-list">{agent.entries.map((entry) => <li key={entry.sequence}>
        <span>Decision {entry.sequence + 1} · <strong>{entry.tool}{entry.action ? ` · ${entry.action}` : ""}</strong> · {entry.nodeCount} observed nodes
          {entry.policy && <span className={entry.policy.decision === "blocked" ? " policy-blocked" : " policy-permitted"}> · {entry.policy.decision === "blocked"
            ? `Rejected by policy (${entry.policy.ruleIds.join(", ")}) · not executed` : `Policy violation permitted in audit (${entry.policy.ruleIds.join(", ")})`}</span>}
          {entry.stepIndex !== undefined
            ? <> · <button className="text-link" onClick={() => select(`step-${entry.stepIndex}`)}>Inspect step {entry.stepIndex + 1} · {result?.steps.find((step) => step.index === entry.stepIndex)?.status ?? (summary.status === "running" ? "pending" : "result unavailable")}</button></>
            : entry.tool === "act" && entry.policy?.decision !== "blocked" ? <span> · Proposal was not executed</span> : null}</span>
        <DecisionEvidence entry={entry} />
        {entry.message && <pre>{entry.message}</pre>}
      </li>)}</ol></details>
    </div>
  </section>;
}

const nearMatchRelation = {
  "same-name-other-role": "different role; same name, or one differing only in case, spacing or punctuation",
  "case-or-spacing": "differs in case, spacing or punctuation",
  "similar-name": "similar name",
  "accessible-name-matches-label": "accessible name equals the requested label",
  "visible-text-matches": "shows this text, but its accessible name is the quoted one",
} as const;

export function RunExplorer({ id, onRefresh, taskName: lookup }: { id: string; onRefresh: () => void; taskName?: (taskId?: string) => string | undefined }) {
  const [state, setState] = useState<{ detail: RunDetail; events: RunEvent[] }>();
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [retry, setRetry] = useState(0);
  const [selection, setSelection] = useState<string>();
  const [cancelling, setCancelling] = useState(false);
  const [integrity, setIntegrity] = useState<IntegrityReport>();
  const [integrityError, setIntegrityError] = useState("");
  const timelineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    let wasRunning = false;
    async function poll() {
      try {
        const detail = await api.run(id);
        const events = await api.events(id);
        if (stale) return;
        setState({ detail, events });
        setError("");
        if (detail.result) void api.integrity(id).then((report) => { if (!stale) setIntegrity(report); })
          .catch((failure) => { if (!stale) setIntegrityError(errorMessage(failure)); });
        if (detail.summary.status === "running") {
          wasRunning = true;
          timer = setTimeout(() => void poll(), 650);
        }
      } catch (failure) {
        if (stale) return;
        setError(errorMessage(failure));
        if (wasRunning) timer = setTimeout(() => void poll(), 2000);
      }
    }
    void poll();
    return () => { stale = true; clearTimeout(timer); };
  }, [id, retry]);

  const detail = state?.detail;
  if (!detail) return <>
    <Header eyebrow="Run" title={error ? "Run unavailable" : "Loading run"} meta={<span className="id">{id}</span>} />
    <div className="visually-hidden" role="status" aria-atomic="true" />
    {error ? <Notice error>{error}
      <span className="secondary">Check <code className="chip-code">.agentpath/runs/{id}</code> in this workspace. Try a compatible AgentPath version if the record came from a newer build. For a damaged recording, keep a copy and restore it from a backup or rerun the saved task.</span>
      <span className="row"><button className="button" onClick={() => setRetry(retry + 1)}>Retry</button><a className="button ghost" href="#/runs">Back to runs</a></span></Notice>
      : <Notice>Loading run evidence…</Notice>}
  </>;

  const { summary, result } = detail;
  const taskName = lookup?.(summary.taskId);
  const list = operations(detail, state.events);
  const failure = result?.status === "failed" ? result.failure : undefined;
  const failedKey = failure && (failure.location.phase === "step" || failure.location.phase === "assertion") ? `${failure.location.phase}-${failure.location.index}` : undefined;
  const guidance = failure ? guidanceFor(planOperation(detail.plan, failure), failure, detail.browserObservations) : undefined;
  const manifest = result?.artifacts ?? [];
  const keyOf = (entry: Operation) => `${entry.phase}-${entry.index}`;
  const selected = list.find((entry) => keyOf(entry) === (selection ?? failedKey)) ??
    list.filter((entry) => entry.result).at(-1) ?? list.at(-1);
  const selectedPosition = selected ? list.indexOf(selected) : -1;
  const target = selected && (selected.phase === "step" ? detail.plan?.steps : detail.plan?.assertions)?.[selected.index]?.target;
  const observedTarget = selected && detail.operations?.operations.find((entry) => entry.phase === selected.phase && entry.index === selected.index)?.observation;
  const evidence = selected?.result?.evidence ?? [];
  const screenshots = evidence.filter((ref) => ref.kind === "screenshot").toReversed();
  const accessibility = evidence.filter((ref) => ref.kind === "accessibility").at(-1);
  const artifact = (ref: ArtifactRef) => {
    const index = artifactIndex(manifest, ref);
    return index >= 0 ? api.artifact(id, index) : undefined;
  };
  const environmentIndex = manifest.findIndex((ref) => ref.kind === "environment");
  const capturedWarnings = state.events.filter((event) => event.type === "artifact.warning");
  const owned = summary.liveness?.reason === "in-process";
  const selectedCaptures = selected ? detail.captureStates?.entries.filter((entry) =>
    entry.phase === selected.phase && entry.index === selected.index) ?? [] : [];
  const effectiveSelected = selectedCaptures.map((entry) => effectiveCapture(entry, integrity));
  const runCaptures = detail.captureStates?.entries.filter((entry) => entry.phase === "run") ?? [];
  const outcomes = result ? deriveOutcomes(detail, integrity?.status) : undefined;
  const policyIndex = manifest.findIndex((ref) => ref.kind === "policy");
  const headline = runHeadline(detail, outcomes);
  const mode = result?.mode ?? detail.plan?.mode ?? summary.mode;
  const focusRole = (target && "role" in target ? target.role : undefined) ?? (failure?.observation.role);
  // Integrity is checked before images load, so a file it already reports missing is never requested.
  const integrityKnown = Boolean(integrity || integrityError);
  const issuePaths = new Set(integrity?.issues.map((issue) => issue.path));
  const select = (key: string) => {
    setSelection(key);
    requestAnimationFrame(() => {
      const evidence = document.getElementById("operation-detail");
      evidence?.focus({ preventScroll: true });
      evidence?.scrollIntoView({ block: "start" });
    });
  };
  const step = (offset: number) => {
    const next = list[selectedPosition + offset];
    if (next) setSelection(keyOf(next));
  };
  const timelineKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const buttons = [...(timelineRef.current?.querySelectorAll<HTMLButtonElement>(".timeline-item") ?? [])];
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const next = buttons[Math.min(buttons.length - 1, Math.max(0, current + (event.key === "ArrowDown" ? 1 : -1)))];
    next?.focus();
    next?.click();
  };
  const SummaryIcon = headline.tone === "good" ? CheckCircle2 : headline.tone === "bad" ? ShieldAlert : AlertTriangle;
  const phaseCount = (phase: Operation["phase"]) => list.filter((entry) => entry.phase === phase).length;

  return <>
    <Header eyebrow={<>{mode === "autonomous" ? <><Bot size={14} aria-hidden="true" /> Autonomous run</> : "Deterministic run"}
      {summary.taskId && taskName && <span className="id">· {summary.taskId}</span>}</>}
      title={taskName ?? summary.taskId ?? "Run"}
      meta={<><Status value={summary.status} />
        <span><Clock3 size={13} aria-hidden="true" />{dateLabel(summary.startedAt)}</span>
        {result && <span>{milliseconds(result.durationMs)}</span>}
        <span className="id" title={id}>Run {shortId(id)}</span><CopyButton value={id} label="Copy run ID" /></>}
      actions={<>
        {summary.status === "running" && owned && <button className="button" disabled={cancelling || detail.cancelling} onClick={() => {
          setActionError("");
          setCancelling(true);
          void api.cancel(id).catch((failure) => setActionError(errorMessage(failure)))
            .finally(() => { setCancelling(false); onRefresh(); });
        }}><StopCircle size={15} /> {cancelling || detail.cancelling ? "Cancelling…" : "Cancel run"}</button>}
        {summary.taskId && <a className="button ghost" href={`#/tasks/${summary.taskId}`}>Open task</a>}
        {result && <a className="button" href={`#/compare?baseline=${id}`}><GitCompare size={15} /> Compare</a>}
      </>} />
    <div className="visually-hidden" role="status" aria-atomic="true">
      {summary.status === "running" ? "Run started in Chromium." : `Run status: ${summary.status}.`}
    </div>
    {(error || actionError) && <Notice error>{error || actionError} <button className="button" onClick={() => {
      setActionError(""); setRetry(retry + 1);
    }}>Retry</button></Notice>}
    {summary.status === "running" && <Notice>Chromium run in progress{owned ? "" : " in another process, such as a direct CLI run. Cancel it from that process"}. Evidence opens after the run is finalized.
      {summary.liveness?.heartbeatAt && ` Last heartbeat ${dateLabel(summary.liveness.heartbeatAt)}.`}</Notice>}
    {summary.status === "stale" && <Notice tone="warning">Liveness uncertain: the owner's heartbeat expired{summary.liveness?.expiresAt ? ` at ${dateLabel(summary.liveness.expiresAt)}` : ""}.
      {" "}{livenessLabel(summary.liveness?.reason)}. The process may still be running, so this is not reported as a crash or a failed assertion.</Notice>}
    {summary.status === "abandoned" && <Notice tone="warning">Abandoned: {livenessLabel(summary.liveness?.reason)}. No verdict was recorded, and no assertion outcome is implied.</Notice>}
    {summary.status === "incomplete" && <Notice tone="warning">Recording ended without a finalized verdict and has no heartbeat record. Showing the recorded events.</Notice>}

    {result && outcomes && <section className={`panel summary-card tone-${headline.tone}`} aria-labelledby="summary-heading">
      <div className="summary-main">
        <div className="summary-kicker"><h2 id="summary-heading"><SummaryIcon size={15} aria-hidden="true" />{failure ? "Failure diagnosis" : "Result"}</h2>
          {failure && <><Badge plain tone="bad">{failure.category}</Badge><span>{categoryLabel[failure.category]} · {locationLabel(failure.location)}</span></>}
          {!failure && <span>{headline.kicker}</span>}</div>
        <p className="headline">{headline.title}</p>
        {headline.detail && <p className="headline-sub">{headline.detail}</p>}
        {failure && <>
          <dl className="expect-observe">
            <div><dt>Expected</dt><dd>{failure.expected}</dd></div>
            <div className="observed"><dt>Observed</dt><dd>{failure.observed}</dd></div>
          </dl>
          {failure.category === "PROVIDER_ERROR" && <p className="secondary">
            Run <code>agentpath doctor</code> to check available endpoints. Confirm your model service is running and the saved task names an installed model, then rerun it. The bundled demo works without a model.
          </p>}
          <dl className="kv">
            {failure.investigation && <div><dt>Investigate</dt><dd>{failure.investigation}</dd></div>}
            {failure.observation.nearMatches && <div><dt>Similar on the page</dt><dd>
              <ul className="plain-list">{failure.observation.nearMatches.map((match) => <li key={`${match.role}:${match.name}`}>
                {match.role} “{match.name}” <span className="muted">· {nearMatchRelation[match.relation]}</span></li>)}</ul>
              <span className="muted small">Recorded for comparison only. AgentPath never acts on a near match.</span></dd></div>}
            {failure.observation.lateCheck && <div><dt>After the timeout</dt><dd>
              {failure.observation.lateCheck.outcome === "passed-later"
                ? `The same check passed ${milliseconds(failure.observation.lateCheck.afterMs ?? 0)} after the operation started.`
                : `The same check still failed after a further ${milliseconds(failure.observation.lateCheck.windowMs)} of observation.`}
              <span className="muted"> · Observed without acting; the verdict is unchanged.</span></dd></div>}
            {failure.observation.observedText !== undefined && <div><dt>Observed text</dt><dd>
              <q className="page-text">{failure.observation.observedText || "(empty)"}</q></dd></div>}
            {failure.observation.pageMessages && <div><dt>Messages at failure</dt><dd>
              <ul className="plain-list">{failure.observation.pageMessages.map((message, index) => <li key={index}>
                <Badge plain tone={message.role === "alert" ? "bad" : "neutral"}>{message.role}</Badge>{" "}
                {message.text !== undefined ? <q className="page-text">{message.text}</q>
                  : <span className="muted">text {message.textState === "withheld" ? "withheld because it contained an input value" : "not captured (run with --capture-text on a test site)"}</span>}</li>)}</ul></dd></div>}
            {detail.browserObservations?.failedRequests && <div><dt>Failed requests</dt><dd>
              <ul className="plain-list">{detail.browserObservations.failedRequests.map((entry) => <li key={`${entry.method}${entry.host}${entry.path}${entry.status ?? "n"}`}>
                <code>{entry.method} {entry.host}{entry.path}</code> → {entry.status ?? "network error"} <span className="muted">· {entry.resourceType}{entry.count > 1 ? `, ${entry.count} times` : ""}</span></li>)}</ul></dd></div>}
            {failure.observation.embeddedFrames && <div><dt>Embedded frames</dt><dd>
              {failure.observation.embeddedFrames} on the page. Targets and text inside frames are not searched.</dd></div>}
            {failure.category === "POLICY_BLOCKED"
              // The block itself is the engine's own recorded decision; why the action was proposed is not established.
              ? <div><dt>Why it stopped</dt><dd>The task's action policy rejected this action before it ran, as recorded in policy.json.
                <span className="muted"> · The evidence does not establish why the action was proposed.</span></dd></div>
              : <div><dt>Root cause</dt><dd>{failure.category === "UNKNOWN" ? "Unresolved" : "Unconfirmed by the recorded evidence"}
                <span className="muted"> · browser observations show the symptom, not the source change that caused it.</span></dd></div>}
          </dl>
          {guidance && (guidance.findings.length > 0 || guidance.suggestedChanges.length > 0) && <section className="guidance" aria-labelledby="guidance-heading">
            <h3 id="guidance-heading">What the evidence points to</h3>
            <ul className="plain-list findings">{guidance.findings.map((finding, index) => <li key={index}>
              <Badge plain tone={finding.pointsTo === "site" ? "bad" : finding.pointsTo === "task" ? "warn" : "neutral"}>
                {finding.pointsTo === "unclear" ? "fact" : finding.pointsTo}</Badge> {finding.statement}</li>)}</ul>
            {guidance.suggestedChanges.length > 0 && <>
              <p className="small secondary">Possible task changes{guidance.taskPath ? ` for ${guidance.taskPath}` : ""}. Not applied; each assumes the page is correct.</p>
              <ul className="plain-list patches">{guidance.suggestedChanges.map((change, index) => {
                const patch = JSON.stringify({ op: change.op, path: change.path, value: change.value });
                return <li key={index}><code className="patch">{patch}</code> <CopyButton value={patch} label="Copy patch" />
                  <div className="muted small">Because {change.because.charAt(0).toLowerCase() + change.because.slice(1)}</div></li>;
              })}</ul>
            </>}
          </section>}
          <div className="row">
            {failedKey && <button className="button" onClick={() => select(failedKey)}>
              Jump to failed {failure.location.phase === "assertion" ? "assertion" : "step"} <ChevronRight size={14} /></button>}
            {failure.evidence.filter((ref) => ref.kind === "failure").map((ref) => {
              const url = artifact(ref);
              return url && <a key={ref.path} className="button ghost" href={url} target="_blank" rel="noreferrer"><Download size={13} /> Failure record</a>;
            })}
          </div>
          {Object.entries(failure.observation).length > 0 && <Disclosure title="Supporting observations">
            <dl className="kv">{Object.entries(failure.observation).map(([name, value]) =>
              <div key={name}><dt>{name.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`)}</dt><dd>{typeof value === "object" ? <code>{JSON.stringify(value)}</code> : String(value)}</dd></div>)}</dl>
          </Disclosure>}
        </>}
      </div>
      <VerdictStrip outcomes={outcomes} integrityPending={!integrityKnown} />
    </section>}

    {detail.agent && <AgentPanel detail={detail} select={select} />}
    {detail.policy && <PolicyPanel policy={detail.policy} href={policyIndex >= 0 ? api.artifact(id, policyIndex) : undefined} select={select} />}
    {!detail.policy && detail.metadata?.policyFingerprint && result && <Notice error>A policy was configured, but its evidence (policy.json) is missing. The policy outcome is inconclusive.</Notice>}

    <div className="run-layout">
      <section className="panel timeline" aria-labelledby="timeline-heading">
        <div className="panel-head"><div><h2 id="timeline-heading">Execution timeline</h2>
          <p>{list.filter((entry) => entry.result).length} of {list.length} operations recorded a result</p></div></div>
        <div ref={timelineRef} onKeyDown={timelineKeys}>
          {(["step", "assertion"] as const).map((phase) => {
            const entries = list.filter((entry) => entry.phase === phase);
            const planned = phase === "step" ? detail.plan?.steps.length : detail.plan?.assertions.length;
            return <div className="timeline-group" key={phase}>
              <h3><span>{phase === "step" ? (mode === "autonomous" ? "Browser actions" : "Actions") : "Independent assertions"}</span><span>{entries.length}</span></h3>
              {!entries.length && <p className="muted">{planned ? `${planned} planned · none recorded` : "No operations recorded"}</p>}
              {entries.length > 0 && !entries.some((entry) => entry.result) && summary.status !== "running" &&
                <p className="muted">None of these operations ran.</p>}
              {entries.map((entry) => {
                const status = entry.result?.status;
                return <button key={keyOf(entry)} className={`timeline-item${status === "failed" ? " is-failed" : ""}${!entry.result ? " not-run" : ""}`}
                  aria-pressed={selected === entry} onClick={() => setSelection(keyOf(entry))}>
                  <span className="step-number">{String(entry.index + 1).padStart(2, "0")}</span>
                  <span className="timeline-body"><strong>{entry.intent}</strong><small>{entry.result ? milliseconds(entry.result.durationMs)
                    : summary.status === "running" ? "Pending" : "Not run"}</small></span>
                  {entry.result && <Status value={entry.result.status} />}
                </button>;
              })}
            </div>;
          })}
        </div>
      </section>

      <div className="evidence-column">
        {selected ? <section className="panel operation-card" id="operation-detail" tabIndex={-1} aria-labelledby="operation-heading">
          <div className="operation-head"><div className="stack-sm">
            <div className="eyebrow">{selected.phase === "step" ? "Step" : "Independent assertion"} {selected.index + 1} of {phaseCount(selected.phase)}</div>
            <h2 id="operation-heading">{selected.intent}</h2></div>
            <div className="row">{selected.result && <Status value={selected.result.status} />}
              <div className="step-nav">
                <button type="button" className="icon-button" aria-label="Previous operation" disabled={selectedPosition <= 0} onClick={() => step(-1)}><ArrowUp size={14} /></button>
                <button type="button" className="icon-button" aria-label="Next operation" disabled={selectedPosition >= list.length - 1} onClick={() => step(1)}><ArrowDown size={14} /></button>
              </div></div>
          </div>
          <div className="panel-body">
            <dl className="kv">
              <div><dt>Observed result</dt><dd>{selected.result?.status === "passed"
                ? selected.phase === "assertion" ? "Assertion satisfied." : "Action completed."
                : selected.result?.status === "failed" ? failure?.observed ?? "Operation failed."
                  : selected.result?.status === "cancelled" ? "Operation interrupted."
                  : summary.status === "running" ? "No result recorded yet."
                  : "Not run. Execution stopped before this operation."}</dd></div>
              {target && <div><dt>Target query</dt><dd>{target.role ?? target.by} · {target.nameState ? "(redacted for privacy)" : target.name || "(the only one, any name)"}</dd></div>}
              {target && <div><dt>Match count</dt><dd>{observedTarget?.matchCount ?? (failure?.location.phase === selected.phase &&
                failure.location.index === selected.index ? failure.observation.matchCount : undefined) ?? "Unavailable"}
                {(observedTarget?.matchCount ?? -1) === 0 && <span className="muted"> · no element had this role and name</span>}</dd></div>}
              <div><dt>Page URL</dt><dd className="mono small">{selected.result?.url ?? selected.before ?? "Unavailable"}</dd></div>
              <div><dt>Duration</dt><dd>{selected.result ? milliseconds(selected.result.durationMs) : "Unavailable"}</dd></div>
            </dl>
            <div className="evidence-pair">
              <div className="evidence-slot">
                <header><h3><Camera size={15} aria-hidden="true" /> Screenshot</h3></header>
                {/* Artifacts are served from the finalized manifest, so a running run has nothing to link yet. */}
                {!result ? <p className="muted small">{screenshots.length > 0
                  ? `${screenshots.length} screenshot${screenshots.length === 1 ? "" : "s"} recorded. They open after the run is finalized.`
                  : "Screenshot evidence is unavailable while this run is unfinalized."}</p>
                  : !integrityKnown ? <p className="muted small" role="status">Checking recorded digests…</p>
                  : screenshots.length > 0 ? screenshots.map((ref) => {
                    const point = selectedCaptures.find((entry) => entry.path === ref.path)?.point;
                    const operation = `${selected.phase === "step" ? "step" : "assertion"} ${selected.index + 1}`;
                    const when = point ? `${point === "before" ? "Before" : "After"} ${operation}` : `Recorded for ${operation}`;
                    return issuePaths.has(ref.path)
                      ? <EvidenceEmpty key={ref.path} state={emptySlot("screenshot", effectiveSelected.filter((entry) => entry.path === ref.path))} />
                      : <Screenshot key={ref.path} src={artifact(ref)} label={`Screenshot · ${when} · ${selected.intent}`}
                        caption={`${when} · ${ref.path} · form controls are masked in magenta at capture time`} />;
                  })
                  : <EvidenceEmpty state={emptySlot("screenshot", effectiveSelected)} />}
              </div>
              <div className="evidence-slot">
                <header><h3><ListTree size={15} aria-hidden="true" /> Accessible page</h3>
                  {focusRole && <Badge tone="accent">target role · {focusRole}</Badge>}</header>
                {result && !integrityKnown ? <p className="muted small" role="status">Checking recorded digests…</p>
                  : accessibility && artifactIndex(manifest, accessibility) >= 0 && !issuePaths.has(accessibility.path)
                  ? <Accessibility key={accessibility.path} runId={id} index={artifactIndex(manifest, accessibility)} focusRole={focusRole} />
                  : <EvidenceEmpty state={emptySlot("accessibility", accessibility
                    ? effectiveSelected.filter((entry) => entry.path === accessibility.path) : effectiveSelected)} />}
                <p className="evidence-note">Roles and accessible names as Chromium exposed them. Free-form text is withheld; an empty name is recorded as such.</p>
              </div>
            </div>
            <div className="stack-sm"><h3>Capture record</h3>
              <CaptureStates entries={selectedCaptures} integrity={integrity} /></div>
          </div>
        </section> : <Empty title="No operations recorded">This recording has no planned or executed operations to inspect.</Empty>}
      </div>
    </div>

    <section className="panel" aria-labelledby="record-heading">
      <div className="panel-head"><div><h2 id="record-heading" className="section-title"><Fingerprint size={17} aria-hidden="true" />Run record</h2>
        <p>Provenance for everything on this page. Files live under <code className="chip-code">.agentpath/runs/{shortId(id)}…</code> in the workspace.</p></div></div>
      <div className="panel-body"><div className="tech-grid">
        <section className="run-contract"><h3>Recorded task contract</h3>
          {detail.metadata ? <>
            <span className="fingerprint">{detail.metadata.definitionFingerprint}</span>
            <span className="muted small">SHA-256 of the executed definition · Capture policy {detail.metadata.privacyPolicy}</span>
            {detail.metadata.policyFingerprint && <><span className="muted small">Action policy definition</span><span className="fingerprint">{detail.metadata.policyFingerprint}</span></>}
          </> : <p className="muted small">Task definition equivalence not established. This recording has no task fingerprint.</p>}
          {taskName && <p className="muted small">The page title is the current saved name for task ID <code>{summary.taskId}</code>. The run itself records only the task ID and definition fingerprint.</p>}
        </section>
        <section><h3>Evidence integrity</h3>{result ? <IntegritySummary report={integrity} error={integrityError} /> : <p className="muted small">Digests are sealed when the run is finalized.</p>}</section>
        <section><h3>Browser</h3>
          {environmentIndex >= 0 ? <Environment runId={id} index={environmentIndex} /> : <p className="muted small">Run environment record unavailable.</p>}
          {detail.browserObservations
            ? <p className="small secondary">{detail.browserObservations.pageErrors} uncaught page errors · {detail.browserObservations.consoleErrors} console errors</p>
            : <p className="muted small">Page and console error counts are unavailable.</p>}
          {detail.browserObservations?.blockedHosts && <p className="small secondary">
            Blocked requests to hosts outside the allowed hosts: {detail.browserObservations.blockedHosts.map(({ host, requests }) => `${host} (${requests})`).join(", ")}
            {detail.browserObservations.blockedHostsTruncated ? ", and more" : ""}.
            <span className="muted"> A blocked host is not necessarily the cause. Allow one only if the page needs it and you trust it.</span></p>}
          {result && <p className="small secondary">Final verdict: {result.status}. {milliseconds(result.durationMs)} total.</p>}
        </section>
        <section><h3>Privacy</h3>
          {detail.metadata && <p className="small secondary">Free-form page text is withheld. After a fill or keypress attempt, screenshot capture stops and only configured semantic names are retained. Masked screenshots can contain other page content.</p>}
          {capturedWarnings.length > 0 && <p className="small secondary">{capturedWarnings.length} {capturedWarnings.length === 1 ? "capture was" : "captures were"} withheld or skipped during this run ({[...new Set(capturedWarnings.map((event) => event.kind))].join(", ")}). Each operation's capture record says why.</p>}
          {manifest.some((ref) => ref.kind === "trace")
            ? <p className="muted small">Native trace may contain unredacted data. Open locally with <code>pnpm exec playwright show-trace /path/to/trace.zip</code>.</p>
            : <p className="muted small">No native Playwright trace recorded.</p>}
        </section>
      </div>
        {manifest.length === 0 ? <p className="muted small">No finalized artifact manifest.</p> : <Disclosure title={`Artifact manifest (${manifest.length} files)`}>
          <ul className="artifact-list">{manifest.map((ref, index) => <li key={ref.path}>
            <a href={api.artifact(id, index)} target="_blank" rel="noreferrer"><Download size={12} aria-hidden="true" /> {ref.path}</a> <span className="muted small">· {ref.kind}</span>
          </li>)}</ul>
        </Disclosure>}
        {runCaptures.length > 0 && <CaptureStates entries={runCaptures} integrity={integrity} label="Run-level capture states" />}
      </div>
    </section>
  </>;
}

/** The failed operation as the recorded plan describes it, for guidance. Withheld names leave the target out. */
