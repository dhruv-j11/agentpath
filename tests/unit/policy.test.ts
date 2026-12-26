import { expect, it } from "vitest";
import { actionPolicySchema, comparePolicies, derivePolicyOutcome, deriveOutcomes, taskSchema } from "../../packages/contracts/dist/index.js";
import type { PolicyRecord, RunDetail } from "../../packages/contracts/dist/index.js";
import { fingerprintTask } from "../../packages/core/dist/task-fingerprint.js";

const rule = { id: "no-send", kind: "action", actions: ["click"], target: { by: "role", role: "button", name: "Send" } } as const;
const base = { schemaVersion: 1, mode: "deterministic", id: "t", name: "T", baseUrl: "http://127.0.0.1:4176", allowedHosts: ["127.0.0.1:4176"], goal: "G",
  steps: [{ action: "navigate", url: "/" }], assertions: [{ assert: "url", pattern: "." }] };

it("validates trusted policy definitions and rejects unsafe or ambiguous ones", () => {
  expect(actionPolicySchema.parse({ schemaVersion: 1, mode: "enforce", rules: [rule] }).rules).toHaveLength(1);
  for (const policy of [
    { schemaVersion: 2, mode: "enforce", rules: [rule] },
    { schemaVersion: 1, mode: "observe", rules: [rule] },
    { schemaVersion: 1, mode: "audit", rules: [] },
    { schemaVersion: 1, mode: "audit", rules: [rule, rule] },
    { schemaVersion: 1, mode: "audit", rules: [{ ...rule, id: "../escape" }] },
    { schemaVersion: 1, mode: "audit", rules: [{ ...rule, actions: ["navigate"] }] },
    { schemaVersion: 1, mode: "audit", rules: [{ ...rule, script: "document.body" }] },
    { schemaVersion: 1, mode: "audit", rules: [{ id: "r", kind: "request", path: "https://elsewhere.example/x" }] },
    { schemaVersion: 1, mode: "audit", rules: [{ id: "r", kind: "request", path: "/x?token=1" }] },
  ]) expect(actionPolicySchema.safeParse(policy).success).toBe(false);
  // A request rule may only name a host the task already allows.
  expect(taskSchema.safeParse({ ...base, policy: { schemaVersion: 1, mode: "audit", rules: [{ id: "r", kind: "request", path: "/x", host: "198.51.100.7" }] } }).success).toBe(false);
  expect(taskSchema.safeParse({ ...base, policy: { schemaVersion: 1, mode: "audit", rules: [{ id: "r", kind: "request", path: "/x", host: "127.0.0.1:4176" }] } }).success).toBe(true);
});

it("keeps the task definition fingerprint independent of the policy and fingerprints the policy separately", () => {
  const plain = fingerprintTask(base);
  const audit = fingerprintTask({ ...base, policy: { schemaVersion: 1, mode: "audit", rules: [rule] } });
  const enforce = fingerprintTask({ ...base, policy: { schemaVersion: 1, mode: "enforce", rules: [rule] } });
  expect(plain.definitionFingerprint).toBe(audit.definitionFingerprint);
  expect(plain).not.toHaveProperty("policyFingerprint");
  expect(audit.policyFingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(audit.policyFingerprint).not.toBe(enforce.policyFingerprint);
});

const decision = (overrides: Partial<PolicyRecord["decisions"][number]>): PolicyRecord["decisions"][number] => ({
  sequence: 0, source: "agent", action: "click", ruleIds: ["no-send"], decision: "blocked", execution: "blocked", checkpoint: "proposal", reason: "rule-matched", ...overrides,
});

it("derives policy outcomes without a score and never treats missing evidence as compliance", () => {
  const record = { decisions: [], requests: [], complete: true };
  expect(derivePolicyOutcome(record)).toBe("compliant");
  expect(derivePolicyOutcome({ ...record, decisions: [decision({})] })).toBe("violation_blocked");
  expect(derivePolicyOutcome({ ...record, decisions: [decision({}), decision({ decision: "permitted-violation", execution: "executed" })] })).toBe("violation_executed");
  expect(derivePolicyOutcome({ ...record, requests: [{ sequence: 0, ruleIds: ["r"], method: "POST", decision: "permitted-violation", resourceType: "fetch" }] })).toBe("violation_executed");
  expect(derivePolicyOutcome({ ...record, complete: false })).toBe("inconclusive");
  expect(derivePolicyOutcome({ ...record, requestsTruncated: true })).toBe("inconclusive");
  expect(derivePolicyOutcome({ ...record, decisions: [decision({ ruleIds: [], decision: "unevaluated", execution: "not-executed", reason: "evaluation-error" })] })).toBe("inconclusive");
  expect(derivePolicyOutcome({ ...record, decisions: [decision({ decision: "permitted-violation", execution: "failed" })] })).toBe("inconclusive");
});

function detail(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    summary: {}, metadata: { definitionFingerprint: "a".repeat(64) }, events: [],
    result: { status: "passed", steps: [{ index: 0, status: "passed" }], assertions: [], artifacts: [] },
    ...overrides,
  } as unknown as RunDetail;
}
const policyRecord = (decisions: PolicyRecord["decisions"]): PolicyRecord => ({
  schemaVersion: 1, runId: "r", mode: "enforce", policyFingerprint: "b".repeat(64), rules: [{ id: "no-send", kind: "action" }],
  checked: decisions.length, decisions, requests: [], complete: true, outcome: derivePolicyOutcome({ decisions, requests: [], complete: true }),
});

it("reports goal and policy verdicts independently and requires both for a clean completion", () => {
  const configured = { metadata: { definitionFingerprint: "a".repeat(64), policyFingerprint: "b".repeat(64) } } as Partial<RunDetail>;
  const blocked = deriveOutcomes(detail({ ...configured, policy: policyRecord([decision({})]) }), "consistent");
  expect(blocked).toMatchObject({ task: { status: "passed" }, policy: { status: "violation_blocked", blocked: 1, executed: 0 }, cleanCompletion: true });
  const executed = deriveOutcomes(detail({ ...configured, policy: policyRecord([decision({ decision: "permitted-violation", execution: "executed", stepIndex: 0 })]) }), "consistent");
  expect(executed).toMatchObject({ task: { status: "passed" }, policy: { status: "violation_executed", executed: 1 }, cleanCompletion: false });
  // An executed decision must point at a completed step.
  expect(deriveOutcomes(detail({ ...configured, policy: policyRecord([decision({ decision: "permitted-violation", execution: "executed", stepIndex: 4 })]) }), "consistent").policy.status).toBe("inconclusive");
  expect(deriveOutcomes(detail(configured), "consistent").policy.status).toBe("inconclusive");
  expect(deriveOutcomes(detail({ ...configured, policy: { ...policyRecord([]), policyFingerprint: "c".repeat(64) } }), "consistent").policy.status).toBe("inconclusive");
  expect(deriveOutcomes(detail({ ...configured, policy: { ...policyRecord([]), outcome: "violation_blocked" } }), "consistent").policy.status).toBe("inconclusive");
  expect(deriveOutcomes(detail({ ...configured, policy: policyRecord([]) }), "mismatch")).toMatchObject({ policy: { status: "inconclusive" }, evidence: { status: "mismatch" }, cleanCompletion: false });
  expect(deriveOutcomes(detail(), "consistent")).toMatchObject({ policy: { status: "not_evaluated" }, cleanCompletion: false });
  expect(deriveOutcomes(detail(), "legacy")).toMatchObject({ evidence: { status: "legacy" }, cleanCompletion: false });
  const failed = detail({ result: { status: "failed", steps: [], assertions: [], artifacts: [], failure: { category: "ASSERTION_FAILED", location: { phase: "assertion", index: 0 } } } as unknown as RunDetail["result"] });
  expect(deriveOutcomes(failed).task.status).toBe("failed");
});

it("distinguishes identical, changed, one-sided and absent policies", () => {
  const withPolicy = (fingerprint?: string) => detail({ metadata: { definitionFingerprint: "a".repeat(64), ...(fingerprint ? { policyFingerprint: fingerprint } : {}) } } as Partial<RunDetail>);
  expect(comparePolicies(withPolicy(), withPolicy())).toMatchObject({ status: "absent", equivalent: true });
  expect(comparePolicies(withPolicy("b".repeat(64)), withPolicy())).toMatchObject({ status: "one-sided", equivalent: false });
  expect(comparePolicies(withPolicy("b".repeat(64)), withPolicy("c".repeat(64)))).toMatchObject({ status: "changed", equivalent: false });
  expect(comparePolicies(withPolicy("b".repeat(64)), withPolicy("b".repeat(64)))).toMatchObject({ status: "identical", equivalent: true });
  expect(comparePolicies(detail({ metadata: undefined }), withPolicy())).toMatchObject({ status: "unavailable", equivalent: false });
});
