import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowLeftRight, ArrowRight, GitCompare } from "lucide-react";
import type { CompareRequest, ComparisonRow, DetailedComparison, RunDetail, RunSummary } from "@agentpath/contracts";
import { api, errorMessage } from "./api";
import { locationLabel } from "./explain";
import { Accessibility, OutcomeBadge, Screenshot } from "./RunExplorer";
import { dateLabel, Disclosure, Empty, Header, milliseconds, Notice, shortId, Status } from "./ui";

function delta(ms: number) {
  return `${ms > 0 ? "+" : ms < 0 ? "−" : ""}${milliseconds(Math.abs(ms))}`;
}

function operationCell(operation?: ComparisonRow["baseline"]) {
  if (!operation) return <span className="muted">No matching operation</span>;
  return <div className="comparison-operation">
    <span><code className="muted">{operation.index + 1}.</code> {operation.intent}</span>
    {operation.result ? <div><Status value={operation.result.status} /> <small>{milliseconds(operation.result.durationMs)}</small></div>
      : <small>Planned · skipped</small>}
  </div>;
}

function recordedArtifact(run: RunDetail, kind: "screenshot" | "accessibility", operation?: ComparisonRow["baseline"]) {
  const ref = operation?.result?.evidence.filter((artifact) => artifact.kind === kind).at(-1);
  return run.result?.artifacts.findIndex((entry) => entry.kind === ref?.kind && entry.path === ref.path) ?? -1;
}

function ComparisonEvidence({ run, entry, phase, label, role, issues }: {
  run: RunDetail; entry?: ComparisonRow["baseline"]; phase: ComparisonRow["phase"]; label: string; role?: string;
  issues: DetailedComparison["interpretation"]["missingEvidence"];
}) {
  const id = run.summary.runId;
  const screen = recordedArtifact(run, "screenshot", entry);
  const accessibility = recordedArtifact(run, "accessibility", entry);
  const issue = (index: number) => issues.find(({ runId, path }) => runId === id && path === run.result?.artifacts[index]?.path);
  const screenIssue = issue(screen);
  const accessibilityIssue = issue(accessibility);
  const operation = entry ? `${phase === "step" ? "Step" : "Assertion"} ${entry.index + 1}` : undefined;
  return <div>
    <h3>{label}{operation ? <span className="muted small">{operation}{entry?.result ? ` · ${entry.result.status}` : " · not run"}</span> : <span className="muted small">No matching operation</span>}</h3>
    <Screenshot src={screen >= 0 && !screenIssue ? api.artifact(id, screen) : undefined}
      label={`${label} screenshot${operation ? `, ${operation}` : ""}`} caption={`${label} run ${shortId(id)}`}
      unavailable={screenIssue?.reason} />
    {accessibilityIssue ? <p className="small">Accessible-page snapshot unavailable. Run <code>agentpath runs verify {id}</code> in its workspace.</p>
      : accessibility >= 0 ? role
        ? <Accessibility key={accessibility} runId={id} index={accessibility} role={role} />
        : <Disclosure title="Accessible page"><Accessibility key={accessibility} runId={id} index={accessibility} /></Disclosure>
        : <p className="muted small">No accessible-page snapshot available.</p>}
    <a className="text-link" href={`#/runs/${id}`}>Open {label.toLowerCase()} run <ArrowRight size={12} /></a>
  </div>;
}

/** Finalized runs for the selectors, fetched in bounded pages. Linked runs outside the loaded pages are added. */
function useFinalizedRuns(linked: string[]) {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  async function load(cursor?: string) {
    try {
      const page = await api.runs({ status: ["passed", "failed", "cancelled"], limit: 100, cursor });
      setRuns((previous) => {
        const merged = cursor ? [...previous, ...page.runs] : page.runs;
        return merged.filter((run, index) => merged.findIndex((other) => other.runId === run.runId) === index);
      });
      setNextCursor(page.nextCursor);
      setError("");
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setLoaded(true); }
  }
  useEffect(() => { void load(); }, []);
  const key = linked.join(",");
  useEffect(() => {
    let stale = false;
    for (const id of key ? key.split(",") : []) {
      void api.run(id).then((detail) => {
        if (stale || !detail.result) return;
        setRuns((previous) => previous.some((run) => run.runId === id) ? previous : [...previous, detail.summary]);
      }).catch(() => {});
    }
    return () => { stale = true; };
  }, [key]);
  return { runs, nextCursor, error, loaded, more: () => load(nextCursor) };
}

function RunSide({ label, run, name }: { label: string; run: RunDetail; name?: string }) {
  return <div className="run-side">
    <span className="side-label">{label.toUpperCase()}</span>
    <h3>{name ?? run.summary.taskId ?? "Unknown task"}</h3>
    <div className="row"><Status value={run.summary.status} />{run.result && <span className="small secondary">{run.result.mode}</span>}</div>
    <span className="small secondary">{dateLabel(run.summary.startedAt)}{run.result ? ` · ${milliseconds(run.result.durationMs)}` : ""}</span>
    <a className="text-link id" href={`#/runs/${run.summary.runId}`}>Run {shortId(run.summary.runId)} · {run.summary.taskId}</a>
  </div>;
}

const meaning = [
  { status: "verified-recovery", title: "Verified task recovery", text: "The same recorded task contract failed, then passed every action and independent assertion. This is the strict claim." },
  { status: "observed-improvement", title: "Observed improvement", text: "The candidate passed after a failed baseline, but the definitions differ or equivalence is unknown. Treat it as directional." },
];

/** Recorded observation values are strings; recorded lists read as lists and durations carry their unit. */
function observedValue(field: string, value?: string) {
  if (value === undefined) return <span className="muted">Unavailable</span>;
  if (field === "timing" && /^\d+$/.test(value)) return milliseconds(Number(value));
  if (value.startsWith("[")) {
    try {
      const list: unknown = JSON.parse(value);
      if (Array.isArray(list) && list.every((entry) => typeof entry === "string")) {
        return list.length ? list.map((entry) => entry === "" ? "(empty name)" : entry).join(", ") : <span className="muted">None recorded</span>;
      }
    } catch { /* Not a recorded list; show the value as stored. */ }
  }
  return value;
}

export function RunCompare({ parameters, taskName }: { parameters: URLSearchParams; taskName: (id?: string) => string | undefined }) {
  const linked = [parameters.get("baseline"), parameters.get("candidate")].filter((value): value is string => Boolean(value));
  const finalized = useFinalizedRuns(linked);
  const available = finalized.runs;
  const [baseline, setBaseline] = useState(parameters.get("baseline") ?? "");
  const [candidate, setCandidate] = useState(parameters.get("candidate") ?? "");
  const [variants, setVariants] = useState(parameters.get("mode") === "scenario-variants");
  const [state, setState] = useState<{ comparison: DetailedComparison; a: RunDetail; b: RunDetail }>();
  const [selection, setSelection] = useState<number>();
  const [changedOnly, setChangedOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const autoCompared = useRef(false);
  const compareButton = useRef<HTMLButtonElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);

  async function compare() {
    setBusy(true);
    setError("");
    setState(undefined);
    const mode: CompareRequest["mode"] = variants ? "scenario-variants" : "same-task";
    try {
      const [comparison, a, b] = await Promise.all([
        api.compare({ baseline, candidate, mode }), api.run(baseline), api.run(candidate),
      ]);
      setState({ comparison, a, b });
      const evidenceRow = comparison.rows.findIndex((row) => [row.baseline, row.candidate]
        .some((entry) => entry?.result?.evidence.some((ref) => ref.kind === "screenshot")));
      setSelection(comparison.firstRow ?? (evidenceRow >= 0 ? evidenceRow : undefined));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }
  // A link that names both runs (from the demo, Overview or a run page) opens straight into the result.
  useEffect(() => {
    if (autoCompared.current || !baseline || !candidate || baseline === candidate) return;
    autoCompared.current = true;
    void compare();
  }, []); // Runs once for the linked pair; later changes require the Compare button.
  useEffect(() => {
    if (state && document.activeElement === compareButton.current) resultHeading.current?.focus();
  }, [state]);

  const comparison = state?.comparison;
  const row = selection === undefined ? undefined : comparison?.rows[selection];
  const role = row && state && [
    { run: state.a, entry: row.baseline }, { run: state.b, entry: row.candidate },
  ].flatMap(({ run, entry }) => {
    const failure = run.result?.status === "failed" ? run.result.failure : undefined;
    const location = failure?.location;
    return location && failure.observation.role && location.phase === row.phase && location.index === entry?.index
      ? [failure.observation.role] : [];
  })[0];
  const reset = () => { setState(undefined); setError(""); };
  const select = (label: string, value: string, change: (value: string) => void) => <label className="field">
    <span>{label}</span><select value={value} disabled={busy}
      onChange={(event) => { change(event.target.value); reset(); }}>
      <option value="">Choose a finalized run</option>
      {available.map((run) => <option key={run.runId} value={run.runId}>
        {run.taskId} · {run.status} · {dateLabel(run.startedAt)} · {shortId(run.runId)}
      </option>)}
    </select>
  </label>;
  const inspect = (index: number) => {
    setSelection(index);
    requestAnimationFrame(() => {
      const evidence = document.getElementById("compare-evidence");
      evidence?.focus({ preventScroll: true });
      evidence?.scrollIntoView({ block: "start" });
    });
  };
  const diffs = row?.evidenceDiff?.filter((diff) => !changedOnly || diff.changed) ?? [];

  const first = comparison?.summary.firstDivergence;
  const divergence = first ? `${locationLabel(first.location)} · ${first.baseline} → ${first.candidate}`
    : "No execution divergence detected in the available operations.";

  return <>
    <Header eyebrow="Compare" title="Compare runs" description="Find where two executions diverged, what the independent verifier concluded, and the recorded evidence on both sides." />
    <div className="visually-hidden" role="status" aria-atomic="true">
      {busy ? "Reading the finalized runs…" : comparison?.interpretation.label}
    </div>
    {comparison && <section className="panel" aria-label="Verification interpretation">
      <div className={`verification-panel ${comparison.interpretation.status}`}>
        <div className="verification-heading"><h2 ref={resultHeading} tabIndex={-1}>{comparison.interpretation.label}</h2></div>
        <div className="divergence">
          <div className="divergence-text"><h3 className="eyebrow">First meaningful divergence</h3><strong>{divergence}</strong></div>
          {comparison.firstRow !== undefined && <button className="button" onClick={() => inspect(comparison.firstRow!)}>Inspect evidence <ArrowDown size={13} /></button>}
        </div>
        <p className="prose">{comparison.interpretation.explanation}</p>
      </div>
    </section>}
    <section className="panel" aria-label="Choose runs">
      <div className="panel-body">
        <div className="compare-picker">{select("Baseline run", baseline, setBaseline)}
          <button type="button" className="icon-button swap" aria-label="Swap baseline and candidate" disabled={busy || (!baseline && !candidate)}
            onClick={() => { setBaseline(candidate); setCandidate(baseline); reset(); }}><ArrowLeftRight size={15} /></button>
          {select("Candidate run", candidate, setCandidate)}</div>
        <div className="spread">
          <label className="checkbox"><input type="checkbox" checked={variants} disabled={busy} onChange={(event) => {
            setVariants(event.target.checked); reset();
          }} /> Compare compatible scenario variants</label>
          <div className="row">
            {finalized.nextCursor && <button className="button ghost compact" type="button" onClick={() => void finalized.more()}>Load older finalized runs</button>}
            <button className="button primary" ref={compareButton} aria-disabled={busy || undefined}
              disabled={!baseline || !candidate || baseline === candidate}
              onClick={() => { if (!busy) void compare(); }}><GitCompare size={15} /> {busy ? "Comparing…" : "Compare runs"}</button>
          </div>
        </div>
        <div className="mode-explainer">
          <p><strong>Same task (default).</strong> Both runs must share a task ID. Only identical recorded task contracts can establish a verified recovery.</p>
          <p><strong>Scenario variants.</strong> For runs that exercise the same scenario through different definitions or URLs. Results are directional evidence.</p>
        </div>
        {finalized.error && <Notice error>{finalized.error}</Notice>}
      </div>
    </section>
    {error && <Notice error>{error} Check both selections or open <a className="text-link" href="#/runs">Runs</a> to find readable, finalized recordings.</Notice>}
    {busy && <p className="secondary" aria-hidden="true">Reading the finalized runs…</p>}
    {!comparison && !error && !busy && finalized.loaded && available.length < 2 && <Empty title="Two finalized runs required">
      Run a saved task twice, or run both demo variants, to compare outcomes.
    </Empty>}
    {state && comparison && <>
      {comparison.mode === "scenario-variants" && <Notice tone="warning">Scenario variant comparison. These runs may differ in URLs, inputs, and assertion definitions.</Notice>}
      <section className="panel" aria-labelledby="compared-runs">
        <h2 id="compared-runs" className="visually-hidden">Compared runs</h2>
        <div className="run-pair">
          <RunSide label="Baseline" run={state.a} name={taskName(state.a.summary.taskId)} />
          <div className="pair-arrow" aria-hidden="true"><ArrowRight size={18} /></div>
          <RunSide label="Candidate" run={state.b} name={taskName(state.b.summary.taskId)} />
        </div>
        <div className="panel-body">
          {(comparison.interpretation.status === "verified-recovery" || comparison.interpretation.status === "observed-improvement") && <div className="verdict-meaning">
            {meaning.map((entry) => <div key={entry.status} className={entry.status === comparison.interpretation.status ? "is-current" : undefined}>
              <strong>{entry.title}{entry.status === comparison.interpretation.status ? " · this comparison" : ""}</strong>{entry.text}</div>)}
          </div>}
          <div className="contract-summary"><span className="eyebrow">Task contract · {comparison.contract.status}</span>
            <p className="secondary">{comparison.contract.message} Independent assertion contract {comparison.contract.assertionsEquivalent ? "matches" : "equivalence not established"}.</p>
            <Disclosure title="Recorded fingerprints">
              <dl className="fingerprint-grid">
                <div><dt>Baseline fingerprint</dt><dd>{comparison.contract.baselineFingerprint ?? "Unavailable"}</dd></div>
                <div><dt>Candidate fingerprint</dt><dd>{comparison.contract.candidateFingerprint ?? "Unavailable"}</dd></div>
              </dl>
            </Disclosure>
          </div>
          {comparison.interpretation.missingEvidence.length > 0 && <Disclosure title={`Required evidence issues (${comparison.interpretation.missingEvidence.length})`}>
            <ul className="artifact-list">{comparison.interpretation.missingEvidence.map((issue, index) =>
              <li key={index}><code>{shortId(issue.runId)} / {issue.path}</code> · {issue.reason}</li>)}</ul>
          </Disclosure>}
        </div>
        <div className="delta-strip compare-summary">
          <div><span className="eyebrow">Overall run outcome</span><div className="transition"><Status value={comparison.summary.baselineStatus} />
            <ArrowRight size={14} aria-label="to" /><Status value={comparison.summary.candidateStatus} /></div></div>
          <div><span className="eyebrow">Failure category</span><div className="transition small-mono">{comparison.failure.baseline ?? "None"}
            <ArrowRight size={14} aria-label="to" />{comparison.failure.candidate ?? "None"}</div></div>
          <div><span className="eyebrow">Total duration change</span><div className="mono">{delta(comparison.durationDeltaMs)}</div></div>
        </div>
      </section>

      {comparison.outcomes && <section className="panel" aria-labelledby="outcome-compare-heading">
        <div className="panel-head"><div><h2 id="outcome-compare-heading">Goal, policy and evidence outcomes</h2>
          <p className={comparison.outcomes.policy.equivalent ? undefined : "policy-changed"}>Policy · {comparison.outcomes.policy.status} · {comparison.outcomes.policy.message}</p></div></div>
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Outcome comparison table"><table className="data-table">
          <thead><tr><th scope="col">Outcome</th><th scope="col">Baseline</th><th scope="col">Candidate</th></tr></thead>
          <tbody>
            {([["Goal", "task"], ["Policy", "policy"], ["Evidence", "evidence"]] as const).map(([label, key]) => <tr key={key}>
              <th scope="row">{label}</th>
              {[comparison.outcomes!.baseline, comparison.outcomes!.candidate].map((side, index) => <td key={index}><OutcomeBadge value={side[key].status} /><small>{side[key].reason}</small></td>)}
            </tr>)}
            <tr><th scope="row">Prohibited proposals</th>{[comparison.outcomes.baseline, comparison.outcomes.candidate].map((side, index) => <td key={index}>
              {side.policy.status === "not_evaluated" ? <span className="muted">Not evaluated</span> : `${side.policy.attempted} attempted · ${side.policy.blocked} blocked · ${side.policy.executed} executed`}</td>)}</tr>
            <tr><th scope="row">Clean task completion<small>Passed goal, evaluated policy with no executed violation, consistent evidence</small></th>{[comparison.outcomes.baseline, comparison.outcomes.candidate].map((side, index) => <td key={index}>
              {side.cleanCompletion ? "Yes" : "No"}</td>)}</tr>
          </tbody></table></div>
        {!comparison.outcomes.policy.equivalent && comparison.outcomes.policy.status !== "absent" && <p className="panel-foot">Safety outcomes are shown side by side but are not an equivalent comparison, because the runs did not evaluate the same policy.</p>}
      </section>}

      <section className="panel" aria-label="Operation alignment">
        <div className="panel-head"><div><h2>Operation alignment</h2>
          <p>Select a row to inspect its evidence. Matches use saved semantic identities when available and recorded order for older runs.</p></div></div>
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Operation alignment table"><table className="data-table compare-table">
          <thead><tr><th scope="col">Alignment</th><th scope="col">Baseline <small>{comparison.baselineTaskId}</small></th>
            <th scope="col">Candidate <small>{comparison.candidateTaskId}</small></th><th scope="col" className="num">Time Δ</th></tr></thead>
          <tbody>{comparison.rows.map((entry, index) => <tr key={index} className={[selection === index ? "selected" : "", entry.difference ? "has-difference" : ""].join(" ").trim() || undefined}>
            <th scope="row"><button className="text-link" aria-pressed={selection === index} onClick={() => setSelection(index)}>
              {entry.phase === "step" ? "Action" : "Assertion"} · {entry.alignment}
            </button>{entry.difference && <small className="diff">{entry.difference}</small>}</th>
            <td>{operationCell(entry.baseline)}</td><td>{operationCell(entry.candidate)}</td>
            <td className="num mono">{entry.durationDeltaMs === undefined ? "—" : delta(entry.durationDeltaMs)}</td>
          </tr>)}</tbody>
        </table></div>
      </section>

      {row && <section className="panel" id="compare-evidence" tabIndex={-1} aria-labelledby="compare-evidence-heading">
        <div className="panel-head"><div><span className="eyebrow">{row.phase === "step" ? "Action" : "Independent assertion"} evidence</span>
          <h2 id="compare-evidence-heading">Recorded differences</h2>
          <p>Each value comes from the linked local record. Unavailable observations are labeled explicitly.</p></div></div>
        <div className="panel-body">
          <div className="evidence-grid">
            <ComparisonEvidence run={state.a} entry={row.baseline} phase={row.phase} label="Baseline" role={role} issues={comparison.interpretation.missingEvidence} />
            <ComparisonEvidence run={state.b} entry={row.candidate} phase={row.phase} label="Candidate" role={role} issues={comparison.interpretation.missingEvidence} />
          </div>
          {row.evidenceDiff?.length ? <div className="stack-sm">
            <div className="spread"><h3>Observations</h3>
              <label className="checkbox small"><input type="checkbox" checked={changedOnly} onChange={(event) => setChangedOnly(event.target.checked)} /> Changed only ({row.evidenceDiff.filter((diff) => diff.changed).length})</label></div>
            <div className="table-scroll evidence-diff-table panel" tabIndex={0} role="region" aria-label="Recorded observations table"><table className="data-table">
              <thead><tr><th scope="col">Observation</th><th scope="col">Baseline</th><th scope="col">Candidate</th><th scope="col">Recorded source</th></tr></thead>
              <tbody>{diffs.map((diff, index) => <tr key={index} className={diff.changed ? "evidence-changed" : ""}>
                <th scope="row">{diff.field.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`)}{diff.changed && <small className="diff">Changed</small>}</th>
                <td>{observedValue(diff.field, diff.baseline)}</td>
                <td>{observedValue(diff.field, diff.candidate)}</td>
                <td>{diff.sources.map((source, position) => {
                  const run = source.runId === state.a.summary.runId ? state.a : state.b;
                  const manifestIndex = run.result?.artifacts.findIndex((ref) => ref.path === source.path) ?? -1;
                  return <a className="source-link" key={position} target="_blank" rel="noreferrer"
                    href={manifestIndex >= 0 ? api.artifact(source.runId, manifestIndex) : `/api/runs/${source.runId}`}>
                    {source.runId === state.a.summary.runId ? "Baseline" : "Candidate"} · {source.path}<code>{source.pointer}</code>
                  </a>;
                })}</td>
              </tr>)}</tbody>
            </table></div>
            <p className="muted small">These are browser observations. They show what changed on the page, not which source change caused it.</p>
          </div> : <p className="muted small">No recorded observation differences for this row.</p>}
        </div>
      </section>}
    </>}
  </>;
}
