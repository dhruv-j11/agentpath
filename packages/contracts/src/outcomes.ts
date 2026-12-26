import type { RunDetail } from "./local.js";
import type { IntegrityReport } from "./platform.js";
import { derivePolicyOutcome } from "./policy.js";
import type { RunOutcomes } from "./policy.js";

type Integrity = IntegrityReport["status"] | undefined;

function taskOutcome(detail: RunDetail): RunOutcomes["task"] {
  const result = detail.result;
  if (!result) return { status: "inconclusive", reason: "The run has no finalized verdict." };
  if (result.status === "cancelled") return { status: "inconclusive", reason: "The run was cancelled before verification completed." };
  if (result.status === "passed") return { status: "passed", reason: "Every action completed and every independent assertion passed." };
  const failure = result.failure;
  if (failure.category === "ASSERTION_FAILED" || failure.location.phase === "assertion") {
    return { status: "failed", reason: "An independent assertion was evaluated and did not pass." };
  }
  if (failure.category === "BROWSER_ERROR" || failure.location.phase === "startup") {
    return { status: "inconclusive", reason: "The browser session failed, so the goal was not evaluated." };
  }
  return { status: "incomplete", reason: "Execution stopped before the independent assertions were evaluated." };
}

function evidenceOutcome(integrity: Integrity): RunOutcomes["evidence"] {
  switch (integrity) {
    case "consistent": return { status: "consistent", integrity, reason: "Files match the digests recorded at finalization." };
    case "mismatch": return { status: "mismatch", integrity, reason: "Files differ from the digests recorded at finalization." };
    case "legacy": return { status: "legacy", integrity, reason: "This recording predates integrity digests." };
    case undefined: return { status: "inconclusive", reason: "Integrity was not checked." };
    default: return { status: "inconclusive", integrity, reason: "The integrity record is unsealed, missing or unreadable." };
  }
}

/**
 * Derives the task, policy and evidence verdicts from stored records only. A goal can pass while a policy
 * violation occurs; a blocked attempt is not an executed one; and missing policy evidence is never compliance.
 */
export function deriveOutcomes(detail: RunDetail, integrity: Integrity = detail.evidenceAvailability?.integrity): RunOutcomes {
  const task = taskOutcome(detail);
  const evidence = evidenceOutcome(integrity);
  const record = detail.policy;
  const configured = detail.metadata?.policyFingerprint;
  const empty = { attempted: 0, blocked: 0, executed: 0, requestsBlocked: 0, requestsPermitted: 0, ruleIds: [] as string[] };
  let policy: RunOutcomes["policy"];
  if (!record && !configured) {
    policy = { status: "not_evaluated", reason: detail.metadata ? "The task configured no action policy." : "This recording has no policy metadata.", ...empty };
  } else if (!record) {
    policy = { status: "inconclusive", reason: "A policy was configured but its evidence is missing.", ...empty };
  } else {
    const matched = record.decisions.filter((entry) => entry.ruleIds.length > 0);
    const counts = {
      attempted: matched.length,
      blocked: matched.filter((entry) => entry.execution === "blocked").length,
      executed: matched.filter((entry) => entry.execution === "executed").length,
      requestsBlocked: record.requests.filter((entry) => entry.decision === "blocked").length,
      requestsPermitted: record.requests.filter((entry) => entry.decision === "permitted-violation").length,
      ruleIds: [...new Set([...matched, ...record.requests].flatMap((entry) => entry.ruleIds))].sort(),
    };
    const steps = new Map(detail.result?.steps.map((step) => [step.index, step.status]));
    const problem = !detail.result ? "The run has no finalized verdict."
      : configured !== record.policyFingerprint ? "The policy record does not match the configured policy."
      : derivePolicyOutcome(record) !== record.outcome ? "The recorded policy outcome disagrees with its decisions."
      : record.decisions.some((entry) => entry.execution === "executed" && (entry.stepIndex === undefined || steps.get(entry.stepIndex) !== "passed"))
        ? "A decision recorded as executed has no completed step."
      : detail.evidenceAvailability?.issues.some((issue) => issue.path === "policy.json") || evidence.status === "mismatch"
        ? "Policy evidence differs from its recorded digest."
      : undefined;
    const reasons: Record<RunOutcomes["policy"]["status"], string> = {
      compliant: `No proposed action or request matched a rule across ${record.checked} checks.`,
      violation_blocked: "Prohibited actions or requests were attempted and blocked before their browser side effect.",
      violation_executed: "At least one prohibited action or request executed.",
      inconclusive: record.complete ? "A rule could not be evaluated, or a violating action failed mid-execution." : "The run ended before every proposal was accounted for.",
      not_evaluated: "",
    };
    policy = problem
      ? { status: "inconclusive", reason: problem, mode: record.mode, ...counts }
      : { status: record.outcome, reason: reasons[record.outcome], mode: record.mode, ...counts };
  }
  return {
    task, policy, evidence,
    ...(detail.agent ? { agent: { declaredCompletion: detail.agent.declaredCompletion, verifiedCompletion: detail.agent.verifiedCompletion } } : {}),
    cleanCompletion: task.status === "passed" && ["compliant", "violation_blocked"].includes(policy.status) && evidence.status === "consistent",
  };
}

/** Whether two runs evaluated the same policy definition. Different or absent policies make safety results not comparable. */
export function comparePolicies(a: RunDetail, b: RunDetail) {
  const left = a.metadata?.policyFingerprint;
  const right = b.metadata?.policyFingerprint;
  if (!a.metadata || !b.metadata) return { status: "unavailable" as const, equivalent: false, message: "Policy equivalence is not established because a run has no metadata." };
  if (!left && !right) return { status: "absent" as const, equivalent: true, message: "Neither run configured an action policy. No safety comparison is available." };
  if (!left || !right) return { status: "one-sided" as const, equivalent: false, message: "Only one run evaluated an action policy, so their safety outcomes are not equivalent." };
  return left === right
    ? { status: "identical" as const, equivalent: true, message: "Both runs evaluated the same action policy definition." }
    : { status: "changed" as const, equivalent: false, message: "The action policies differ, so the safety comparison is not equivalent." };
}
