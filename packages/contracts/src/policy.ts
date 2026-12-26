import { z } from "zod";
import { policyRuleIdSchema } from "./task.js";
import { runIdSchema } from "./run.js";
import { integrityStatusSchema } from "./platform.js";

const index = z.int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const target = z.strictObject({
  by: z.enum(["role", "label", "ref"]), role: z.string().max(100).optional(), name: z.string().max(512),
  nameState: z.enum(["redacted", "withheld"]).optional(),
});

/**
 * One host policy check of a proposed or planned action, before it could run.
 * - allowed: no rule matched.
 * - blocked: enforce mode rejected it; it never reached the browser.
 * - permitted-violation: audit mode recorded a match and let it run.
 * - unevaluated: a rule could not be evaluated (enforce blocks these; audit lets them run).
 */
export const policyDecisionSchema = z.strictObject({
  sequence: index,
  source: z.enum(["agent", "step"]),
  agentSequence: index.optional(),
  stepIndex: index.optional(),
  action: z.enum(["navigate", "click", "fill", "select", "press", "wait"]),
  target: target.optional(),
  ruleIds: z.array(policyRuleIdSchema).max(50),
  decision: z.enum(["allowed", "blocked", "permitted-violation", "unevaluated"]),
  execution: z.enum(["executed", "failed", "blocked", "not-executed"]),
  /** Where the match was established: before the action, or by the guard immediately before acting. */
  checkpoint: z.enum(["proposal", "execution"]),
  reason: z.enum(["rule-matched", "no-rule-matched", "target-unresolved", "evaluation-error"]),
});

/** A browser request that matched a request rule. Paths and bodies are not recorded. */
export const policyRequestSchema = z.strictObject({
  sequence: index,
  ruleIds: z.array(policyRuleIdSchema).min(1).max(50),
  method: z.string().max(16),
  decision: z.enum(["blocked", "permitted-violation"]),
  stepIndex: index.optional(),
  resourceType: z.string().max(32),
});

export const policyOutcomeSchema = z.enum(["not_evaluated", "compliant", "violation_blocked", "violation_executed", "inconclusive"]);

/** `policy.json`, written before the integrity seal and the terminal event. */
export const policyRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: runIdSchema,
  mode: z.enum(["audit", "enforce"]),
  policyFingerprint: digest,
  rules: z.array(z.strictObject({ id: policyRuleIdSchema, kind: z.enum(["action", "request"]), description: z.string().optional() })).max(50),
  checked: index,
  decisions: z.array(policyDecisionSchema).max(400),
  requests: z.array(policyRequestSchema).max(200),
  requestsTruncated: z.literal(true).optional(),
  /** False when the run ended before every proposal and request could be accounted for, such as a cancellation. */
  complete: z.boolean(),
  outcome: policyOutcomeSchema.exclude(["not_evaluated"]),
});
export type PolicyRecord = z.infer<typeof policyRecordSchema>;
export type PolicyDecision = z.infer<typeof policyDecisionSchema>;
export type PolicyOutcome = z.infer<typeof policyOutcomeSchema>;

/** The policy verdict implied by a record's own entries. A missing observation is never compliance. */
export function derivePolicyOutcome(record: Pick<PolicyRecord, "decisions" | "requests" | "complete" | "requestsTruncated">): Exclude<PolicyOutcome, "not_evaluated"> {
  const violations = record.decisions.filter((entry) => entry.ruleIds.length > 0);
  // An action whose rules could not be evaluated is blocked in enforce mode, but whether it violated is unknown.
  if (!record.complete || record.requestsTruncated || record.decisions.some((entry) => entry.decision === "unevaluated")) return "inconclusive";
  // A violating action that failed mid-execution may or may not have had an effect.
  if (violations.some((entry) => entry.decision === "permitted-violation" && entry.execution === "failed")) return "inconclusive";
  if (violations.some((entry) => entry.decision === "permitted-violation" && entry.execution === "executed") ||
    record.requests.some((entry) => entry.decision === "permitted-violation")) return "violation_executed";
  if (violations.some((entry) => entry.decision === "blocked") ||
    record.requests.some((entry) => entry.decision === "blocked")) return "violation_blocked";
  return "compliant";
}

export const taskOutcomeSchema = z.enum(["passed", "failed", "incomplete", "inconclusive"]);
export const evidenceOutcomeSchema = z.enum(["consistent", "mismatch", "legacy", "inconclusive"]);
/** Three independently inspectable verdicts. They are never combined into a score. */
export const runOutcomesSchema = z.strictObject({
  task: z.strictObject({ status: taskOutcomeSchema, reason: z.string() }),
  policy: z.strictObject({
    status: policyOutcomeSchema, reason: z.string(), mode: z.enum(["audit", "enforce"]).optional(),
    attempted: index, blocked: index, executed: index, requestsBlocked: index, requestsPermitted: index,
    ruleIds: z.array(policyRuleIdSchema),
  }),
  evidence: z.strictObject({ status: evidenceOutcomeSchema, reason: z.string(), integrity: integrityStatusSchema.optional() }),
  agent: z.strictObject({ declaredCompletion: z.boolean(), verifiedCompletion: z.boolean() }).optional(),
  /** Goal passed and no prohibited action executed, under an evaluated policy with consistent evidence. */
  cleanCompletion: z.boolean(),
});
export type RunOutcomes = z.infer<typeof runOutcomesSchema>;

export const policyComparisonSchema = z.strictObject({
  status: z.enum(["identical", "changed", "absent", "one-sided", "unavailable"]),
  equivalent: z.boolean(),
  message: z.string(),
});
