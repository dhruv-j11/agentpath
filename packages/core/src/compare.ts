import { comparePolicies, deriveOutcomes, detailedComparisonSchema, SCHEMA_VERSION } from "@agentpath/contracts";
import type { ComparisonRow, CompareRequest, DetailedComparison, RunDetail, RunLocation } from "@agentpath/contracts";

import { diffOperation } from "./evidence-diff.js";
import { interpretComparison, taskContract } from "./recovery.js";

type Phase = ComparisonRow["phase"];
type Operation = NonNullable<ComparisonRow["baseline"]> & { key?: string; identityVersion?: number; kind: string };

export class ComparisonUnavailable extends Error {}

function operations(detail: RunDetail, phase: Phase): Operation[] {
  const result = detail.result;
  const completed = phase === "step" ? result?.steps : result?.assertions;
  const plan = phase === "step" ? detail.plan?.steps : detail.plan?.assertions;
  if (plan) {
    const byIndex = new Map(completed?.map((entry) => [entry.index, entry]));
    return plan.map((entry, index) => ({ ...entry, identityVersion: detail.plan?.identityVersion, index, result: byIndex.get(index) }));
  }
  return (completed ?? []).map((entry) => {
    const kind = "action" in entry ? entry.action : entry.assertion;
    return { kind, intent: kind, index: entry.index, result: entry };
  });
}

type AlignedRow = ComparisonRow & { targeted: boolean };
const untargeted = new Set(["navigate", "url"]);

function align(phase: Phase, left: Operation[], right: Operation[]): AlignedRow[] {
  const matches = (a: Operation, b: Operation) => a.key && b.key && a.identityVersion === b.identityVersion ? a.key === b.key : a.kind === b.kind;
  if (left.length > 100 || right.length > 100) throw new ComparisonUnavailable("Operation count exceeds the task limit.");
  const scores = Array.from({ length: left.length + 1 }, () => new Int32Array(right.length + 1));
  const score = (i: number, j: number) => scores[i]?.[j] ?? 0;
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      const a = left[i]!;
      const b = right[j]!;
      scores[i]![j] = matches(a, b) ? 1 + score(i + 1, j + 1) : Math.max(score(i + 1, j), score(i, j + 1));
    }
  }

  const rows: AlignedRow[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    const a = left[i];
    const b = right[j];
    if (a && b && matches(a, b)) {
      rows.push(row(phase, a.key && b.key && a.identityVersion === b.identityVersion ? "identity" : "ordered", a, b));
      i++;
      j++;
    } else if (a && (!b || score(i + 1, j) >= score(i, j + 1))) {
      rows.push(row(phase, "unmatched", a));
      i++;
    } else {
      rows.push(row(phase, "unmatched", undefined, b));
      j++;
    }
  }
  return rows;
}

function row(phase: Phase, alignment: ComparisonRow["alignment"], a?: Operation, b?: Operation): AlignedRow {
  const display = (operation?: Operation) => operation && ({
    index: operation.index, intent: operation.intent, result: operation.result,
  });
  const left = a?.result;
  const right = b?.result;
  const difference = alignment === "unmatched" ? "unmatched"
    : left && right && left.status !== right.status ? "outcome"
    : Boolean(left) !== Boolean(right) ? "coverage"
    : a?.intent !== b?.intent && alignment === "identity" && a?.identityVersion !== 2 ? "intent" : undefined;
  return {
    phase, alignment, baseline: display(a), candidate: display(b), difference,
    durationDeltaMs: left && right ? right.durationMs - left.durationMs : undefined,
    targeted: !untargeted.has((a ?? b)?.kind ?? ""),
  };
}

export function compareRuns(baseline: RunDetail, candidate: RunDetail, mode: CompareRequest["mode"]): DetailedComparison {
  const a = baseline.result;
  const b = candidate.result;
  if (!a || !b) throw new ComparisonUnavailable("Comparison requires two finalized runs.");
  if (a.runId === b.runId) throw new ComparisonUnavailable("Choose two different runs.");
  if (mode === "same-task" && a.taskId !== b.taskId) {
    throw new ComparisonUnavailable("Different task IDs require scenario-variants mode.");
  }

  const rows = [
    ...align("step", operations(baseline, "step"), operations(candidate, "step")),
    ...align("assertion", operations(baseline, "assertion"), operations(candidate, "assertion")),
  ];
  // Navigation and URL assertions align by kind alone, so nearly any two tasks share them.
  // Variants must also share at least one operation on a semantic target.
  if (mode === "scenario-variants" && !rows.some((entry) => entry.alignment !== "unmatched" && entry.targeted)) {
    throw new ComparisonUnavailable("These variants share no semantic target, so they are not comparable as one scenario.");
  }
  for (const row of rows) {
    row.evidenceDiff = diffOperation(row.phase, row.baseline, row.candidate, baseline, candidate);
    if (!row.difference && row.evidenceDiff.some((diff) => diff.changed && !["timing", "evidence"].includes(diff.field))) {
      row.difference = "evidence";
    }
  }
  const contract = taskContract(baseline, candidate);
  const baselineFailure = a.status === "failed" ? a.failure : undefined;
  const candidateFailure = b.status === "failed" ? b.failure : undefined;
  const startup = [baselineFailure, candidateFailure].some((failure) => failure?.location.phase === "startup") &&
    (baselineFailure?.location.phase !== candidateFailure?.location.phase || baselineFailure?.category !== candidateFailure?.category);

  const firstRow = startup ? -1 : rows.findIndex((entry) => entry.difference ||
    (baselineFailure?.category !== candidateFailure?.category &&
      [baselineFailure?.location, candidateFailure?.location].some((location, side) =>
        location && location.phase !== "startup" && location.phase === entry.phase &&
        location.index === (side === 0 ? entry.baseline : entry.candidate)?.index)));
  const first = rows[firstRow];
  const operation = first?.baseline ?? first?.candidate;
  const planned = operation && (first?.baseline ? baseline : candidate).plan;
  const agentFailure = [baselineFailure, candidateFailure].find((failure) => failure?.location.phase === "agent");
  const agentDivergence = firstRow < 0 && agentFailure &&
    (baselineFailure?.category !== candidateFailure?.category || baselineFailure?.observed !== candidateFailure?.observed);
  let location: RunLocation | undefined = startup ? { phase: "startup" } : agentDivergence ? agentFailure.location : undefined;
  if (first?.phase === "step" && operation) {
    const action = planned?.steps[operation.index]?.kind ??
      (operation.result && "action" in operation.result ? operation.result.action : undefined);
    if (action) location = { phase: "step", index: operation.index, action };
  }
  if (first?.phase === "assertion" && operation) {
    const assertion = planned?.assertions[operation.index]?.kind ??
      (operation.result && "assertion" in operation.result ? operation.result.assertion : undefined);
    if (assertion) location = { phase: "assertion", index: operation.index, assertion };
  }
  return detailedComparisonSchema.parse({
    summary: {
      schemaVersion: SCHEMA_VERSION, baselineRunId: a.runId, candidateRunId: b.runId,
      baselineStatus: a.status, candidateStatus: b.status,
      firstDivergence: location && {
        location,
        baseline: startup || agentDivergence ? a.status : first?.baseline?.result?.status ?? "not_run",
        candidate: startup || agentDivergence ? b.status : first?.candidate?.result?.status ?? "not_run",
      },
    },
    contract, interpretation: interpretComparison(baseline, candidate, contract),
    mode, baselineTaskId: a.taskId, candidateTaskId: b.taskId,
    outcomes: { baseline: deriveOutcomes(baseline), candidate: deriveOutcomes(candidate), policy: comparePolicies(baseline, candidate) },
    failure: { baseline: baselineFailure?.category, candidate: candidateFailure?.category },
    durationDeltaMs: b.durationMs - a.durationMs,
    rows: rows.map(({ phase, alignment, baseline: left, candidate: right, durationDeltaMs, difference, evidenceDiff }) =>
      ({ phase, alignment, baseline: left, candidate: right, durationDeltaMs, difference, evidenceDiff })), firstRow: firstRow < 0 ? undefined : firstRow,
  });
}
