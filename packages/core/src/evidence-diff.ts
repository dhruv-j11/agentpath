import type { ComparisonRow, EvidenceDifference, RunDetail } from "@agentpath/contracts";

type Operation = ComparisonRow["baseline"];

export function diffOperation(phase: ComparisonRow["phase"], a: Operation, b: Operation, baseline: RunDetail, candidate: RunDetail) {
  const differences: EvidenceDifference[] = [];
  function value(detail: RunDetail, entry: Operation) {
    if (!entry) return undefined;
    const result = entry.result;
    const failure = detail.result?.status === "failed" && detail.result.failure.location.phase === phase &&
      detail.result.failure.location.index === entry.index ? detail.result.failure : undefined;
    const planned = phase === "step" ? detail.plan?.steps[entry.index] : detail.plan?.assertions[entry.index];
    const observed = detail.operations?.operations.find((item) => item.phase === phase && item.index === entry.index)?.observation;
    const snapshots = detail.snapshots?.find((item) => item.phase === phase && item.index === entry.index);
    const manifestEvidence = result?.evidence.map((ref) => {
      const issue = detail.evidenceAvailability?.issues.find((item) => item.path === ref.path);
      return `${ref.kind} (${issue?.reason ?? (detail.evidenceAvailability ? "readable" : "unchecked")})`;
    });
    return {
      kind: planned?.kind ?? (result && ("action" in result ? result.action : result.assertion)),
      target: planned?.target, observation: observed ?? failure?.observation,
      failure, snapshots, result, manifestEvidence, expectation: planned?.expectation ?? failure?.expected,
    };
  }
  const left = value(baseline, a);
  const right = value(candidate, b);
  function add(field: EvidenceDifference["field"], l: unknown, r: unknown, file: string, pointer: (entry: NonNullable<Operation>) => string,
    sourceFor?: (detail: RunDetail, entry: NonNullable<Operation>) => { path: string; pointer: string }) {
    const sources = [
      ...(l !== undefined && a ? [{ runId: baseline.summary.runId, ...(sourceFor?.(baseline, a) ?? { path: file, pointer: pointer(a) }) }] : []),
      ...(r !== undefined && b ? [{ runId: candidate.summary.runId, ...(sourceFor?.(candidate, b) ?? { path: file, pointer: pointer(b) }) }] : []),
    ];
    if (!sources.length) return;
    const text = (entry: unknown) => entry === undefined ? undefined : typeof entry === "string" ? entry : JSON.stringify(entry);
    differences.push({ field, baseline: text(l), candidate: text(r), sources, changed: l !== undefined && r !== undefined && text(l) !== text(r) });
  }
  const resultPointer = (entry: NonNullable<Operation>) => `/${phase === "step" ? "steps" : "assertions"}/${entry.index}`;
  const planPointer = resultPointer;
  add("action", left?.kind, right?.kind, "plan.json", planPointer, (detail, entry) => ({
    path: detail.plan ? "plan.json" : "result.json",
    pointer: resultPointer(entry) + (detail.plan ? "/kind" : phase === "step" ? "/action" : "/assertion"),
  }));
  add("targetRole", left?.target?.role, right?.target?.role, "plan.json", (entry) => planPointer(entry) + "/target/role");
  add("targetName", left?.target?.nameState ? undefined : left?.target?.name,
    right?.target?.nameState ? undefined : right?.target?.name, "plan.json", (entry) => planPointer(entry) + "/target/name");
  // Failures in legacy runs use result.json. New samples use operations.json.
  const observationSources = (detail: RunDetail, entry: Operation, count?: number) => count === undefined || !entry ? [] : [{
    runId: detail.summary.runId,
    path: detail.operations ? "operations.json" : "result.json",
    pointer: detail.operations ? `/operations/${detail.operations.operations.findIndex((item) => item.phase === phase && item.index === entry.index)}/observation/matchCount`
      : "/failure/observation/matchCount",
  }];
  const lCount = left?.observation?.matchCount;
  const rCount = right?.observation?.matchCount;
  const countSources = [...observationSources(baseline, a, lCount), ...observationSources(candidate, b, rCount)];
  if (countSources.length) differences.push({
    field: "targetCardinality", baseline: lCount === undefined ? undefined : String(lCount),
    candidate: rCount === undefined ? undefined : String(rCount), sources: countSources,
    changed: lCount !== undefined && rCount !== undefined && lCount !== rCount,
  });
  add("outcome", left?.result?.status, right?.result?.status, "result.json", (entry) => resultPointer(entry) + "/status");
  add("expected", left?.expectation, right?.expectation, "result.json", () => "/failure/expected",
    (detail, entry) => {
      const planned = (phase === "step" ? detail.plan?.steps : detail.plan?.assertions)?.[entry.index];
      return planned?.expectation ? { path: "plan.json", pointer: planPointer(entry) + "/expectation" }
        : { path: "result.json", pointer: "/failure/expected" };
    });
  const observedText = (side: typeof left) => side?.failure?.observed ?? (side?.result?.status === "passed"
    ? phase === "assertion" ? "Independent assertion satisfied." : "Action completed."
    : side?.result?.status === "cancelled" ? "Operation interrupted." : undefined);
  add("observed", observedText(left), observedText(right), "result.json", () => "/failure/observed",
    (detail, entry) => ({
      path: "result.json", pointer: detail.result?.status === "failed" && detail.result.failure.location.phase === phase &&
        detail.result.failure.location.index === entry.index ? "/failure/observed" : resultPointer(entry) + "/status",
    }));
  add("failure", left?.result && (left.failure?.category ?? "No failure recorded"),
    right?.result && (right.failure?.category ?? "No failure recorded"), "result.json", () => "/failure",
    (detail, entry) => ({
      path: "result.json",
      pointer: detail.result?.status === "failed" && detail.result.failure.location.phase === phase &&
        detail.result.failure.location.index === entry.index ? "/failure/category" : resultPointer(entry) + "/status",
    }));
  add("evidence", left?.manifestEvidence, right?.manifestEvidence, "result.json", (entry) => resultPointer(entry) + "/evidence");
  add("timing", left?.result?.durationMs, right?.result?.durationMs, "result.json", (entry) => resultPointer(entry) + "/durationMs");
  const names = (side: typeof left) => side?.snapshots?.nodes
    .filter((node) => !node.nameState).map((node) => node.name);
  const lNames = names(left);
  const rNames = names(right);
  const sources = [baseline, candidate].flatMap((detail, side) => {
    const snapshot = (side === 0 ? left : right)?.snapshots;
    return snapshot ? [{ runId: detail.summary.runId, path: snapshot.path, pointer: "/nodes" }] : [];
  });
  if (sources.length) differences.push({
    field: "accessibleNames", baseline: lNames?.length ? JSON.stringify(lNames) : undefined,
    candidate: rNames?.length ? JSON.stringify(rNames) : undefined, sources,
    changed: Boolean(lNames?.length && rNames?.length && JSON.stringify(lNames) !== JSON.stringify(rNames)),
  });
  return differences;
}
