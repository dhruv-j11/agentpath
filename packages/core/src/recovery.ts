import { comparePolicies } from "@agentpath/contracts";
import type { DetailedComparison, RunDetail } from "@agentpath/contracts";

export function taskContract(a: RunDetail, b: RunDetail): DetailedComparison["contract"] {
  const left = a.metadata;
  const right = b.metadata;
  const assertionsEquivalent = Boolean(left && right && left.assertionsFingerprint === right.assertionsFingerprint);
  const status = !left || !right ? "unavailable"
    : left.definitionFingerprint === right.definitionFingerprint && assertionsEquivalent ? "identical" : "changed";
  return {
    status, assertionsEquivalent,
    message: status === "unavailable" ? "Task definition equivalence not established."
      : status === "changed" ? "The task definition changed. Verification applies to each recorded definition individually."
      : "The execution-relevant task definitions and independent assertions are identical.",
    baselineFingerprint: left?.definitionFingerprint, candidateFingerprint: right?.definitionFingerprint,
  };
}

export function interpretComparison(a: RunDetail, b: RunDetail, contract: DetailedComparison["contract"]): DetailedComparison["interpretation"] {
  const missingEvidence = [a, b].flatMap((detail) => detail.evidenceAvailability
    ? detail.evidenceAvailability.issues.map((issue) => ({ ...issue, runId: detail.summary.runId }))
    : [{ runId: detail.summary.runId, path: "local artifact store", reason: "Evidence integrity was not checked." }]);
  const baseline = a.result;
  const candidate = b.result;
  if (!baseline || !candidate || baseline.status === "cancelled" || candidate.status === "cancelled") {
    return { status: "inconclusive", label: "Inconclusive comparison", explanation: "Both runs require completed verification.", missingEvidence };
  }
  if (missingEvidence.length) {
    return { status: "inconclusive", label: "Inconclusive comparison", explanation: "Required records are missing, unreadable, inconsistent, or unchecked.", missingEvidence };
  }
  const policy = comparePolicies(a, b);
  if (contract.status === "identical" && baseline.taskId === candidate.taskId && !policy.equivalent &&
      baseline.status === "failed" && candidate.status === "passed") {
    return { status: "observed-improvement", label: "Observed improvement",
      explanation: `The candidate passed the same goal contract after a failed baseline, but strict recovery also requires the same action policy. ${policy.message}`, missingEvidence };
  }
  if (contract.status === "identical" && baseline.taskId === candidate.taskId &&
      baseline.status === "failed" && candidate.status === "passed") {
    return { status: "verified-recovery", label: "Verified task recovery",
      explanation: "The failed baseline and passing candidate use the same task contract. The candidate completed every action and independent assertion. Recovery is verified for this recorded task contract.", missingEvidence };
  }
  if (baseline.status === "failed" && candidate.status === "passed") {
    return { status: "observed-improvement", label: "Observed improvement",
      explanation: "The candidate passed after a failed baseline. Task contract equivalence is required for strict recovery verification.", missingEvidence };
  }
  if (contract.status === "changed") {
    return { status: "different-definitions", label: "Different task definitions", explanation: contract.message, missingEvidence };
  }
  if (contract.status === "unavailable" || baseline.taskId !== candidate.taskId) {
    return { status: "inconclusive", label: "Inconclusive comparison", explanation: contract.message, missingEvidence };
  }
  if (baseline.status === "passed" && candidate.status === "failed") {
    return { status: "regression", label: "Regression detected", explanation: "The unchanged task passed in the baseline and failed in the candidate.", missingEvidence };
  }
  return { status: "unchanged", label: "Verification unchanged",
    explanation: "Both completed runs have the same overall verification outcome. Recorded operation evidence may still differ.", missingEvidence };
}
