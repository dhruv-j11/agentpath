import { z } from "zod";
import {
  artifactSettingsSchema, browserSettingsSchema, stepActionSchema, assertionKindSchema,
  SCHEMA_VERSION, semanticRoleSchema, taskIdSchema,
} from "./task.js";

const version = z.literal(SCHEMA_VERSION);
const time = z.iso.datetime();
const ms = z.number().finite().nonnegative();
const index = z.int().nonnegative();
export const runIdSchema = z.uuid();
const text = z.string().min(1);
const stepAction = stepActionSchema;
const assertionKind = assertionKindSchema;

export const artifactKindSchema = z.enum(["screenshot", "accessibility", "failure", "trace", "environment", "agent", "policy"]);
export const artifactRefSchema = z.strictObject({
  kind: artifactKindSchema,
  path: z.string().regex(/^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:json|png|zip)$/),
});

const stepLocation = z.strictObject({ phase: z.literal("step"), index, action: stepAction });
const assertionLocation = z.strictObject({ phase: z.literal("assertion"), index, assertion: assertionKind });
const agentLocation = z.strictObject({ phase: z.literal("agent"), index });
const startupLocation = z.strictObject({ phase: z.literal("startup") });
export const locationSchema = z.discriminatedUnion("phase", [stepLocation, assertionLocation, startupLocation, agentLocation]);

export const failureCategorySchema = z.enum([
  "TARGET_NOT_FOUND", "TARGET_AMBIGUOUS", "TARGET_NOT_INTERACTABLE",
  "NAVIGATION_FAILURE", "ASSERTION_FAILED", "TIMEOUT", "BROWSER_ERROR", "UNKNOWN",
  "AGENT_RESPONSE_INVALID", "AGENT_BUDGET_EXHAUSTED", "AGENT_STOPPED", "PROVIDER_ERROR",
  // control grounding and action policy.
  "OPTION_NOT_FOUND", "TARGET_STALE", "UNSUPPORTED_CONTROL", "POLICY_BLOCKED",
]);

export const NEAR_MATCH_LIMIT = 5;
export const PAGE_MESSAGE_LIMIT = 5;
export const PAGE_TEXT_LIMIT = 300;
export const nearMatchSchema = z.strictObject({
  role: semanticRoleSchema,
  name: z.string().min(1).max(160),
  /** Why it resembles the missing target. A resemblance, never a claim that it is the intended element. */
  relation: z.enum(["same-name-other-role", "case-or-spacing", "similar-name", "accessible-name-matches-label", "visible-text-matches"]),
  // role "option" entries are similar option labels inside the targeted select control, and
  // "visible-text-matches" marks an element whose visible text is the requested name but whose accessible name differs.
});

export const observationSchema = z.strictObject({
  matchCount: index.optional(),
  role: semanticRoleSchema.optional(),
  roleCandidateCount: index.optional(),
  unnamedRoleCandidateCount: index.optional(),
  visible: z.boolean().optional(),
  enabled: z.boolean().optional(),
  editable: z.boolean().optional(),
  httpStatus: z.int().min(100).max(599).optional(),
  errorKind: z.enum(["timeout", "strict", "unsupported_target", "browser_closed", "navigation", "unclassified", "renderer_crash", "browser_disconnected", "run_timeout",
    "wrong_control_type", "control_disabled", "option_not_found", "option_disabled", "stale_reference", "unsupported_control", "policy_blocked"]).optional(),
  referenceState: z.enum(["never-issued", "expired", "node-changed"]).optional(),
  disallowedHost: z.string().optional(),
  timeoutScope: z.enum(["operation", "run"]).optional(),
  // the operation timeout in effect, and bounded targets on the page that resemble a missing one.
  timeoutMs: z.int().min(0).max(600_000).optional(),
  nearMatches: z.array(nearMatchSchema).max(NEAR_MATCH_LIMIT).optional(),
  /**
   * near matches observed but left out because the privacy policy withheld their names (after
   * input, a name the task does not itself name can echo typed values). A count only; no name is recorded.
   */
  nearMatchesWithheld: z.int().min(1).max(NEAR_MATCH_LIMIT).optional(),
  /**
   * near matches left out because their name contains a value the task types. Text capture
   * does not record them either. A count only; no name is recorded.
   */
  nearMatchesRedacted: z.int().min(1).max(NEAR_MATCH_LIMIT).optional(),
  /** Embedded frames on the page when a target or assertion failed. Targets inside frames are not searched. */
  embeddedFrames: z.int().min(1).max(10_000).optional(),
  // evidence gathered after a failure, by observation only. None of it changes the verdict.
  /**
   * After the operation failed, the same check was repeated, without acting, for a bounded window.
   * "passed-later": it would have succeeded `afterMs` after the operation started. "still-failing": it did not
   * succeed within `windowMs`.
   */
  lateCheck: z.strictObject({
    outcome: z.enum(["passed-later", "still-failing"]),
    afterMs: z.int().min(0).max(600_000).optional(),
    windowMs: z.int().min(0).max(600_000),
  }).optional(),
  /** For a missing label target: a <label> with exactly this text exists but labels no control. */
  labelState: z.enum(["detached"]).optional(),
  /** Visible alert and status messages at failure. Text is present only when the operator enabled text capture. */
  pageMessages: z.array(z.strictObject({
    role: z.enum(["alert", "status"]),
    text: z.string().max(PAGE_TEXT_LIMIT).optional(),
    textState: z.enum(["not-captured", "withheld", "empty"]).optional(),
  })).max(PAGE_MESSAGE_LIMIT).optional(),
  /** The visible text of a failed text assertion's element. Only with operator-enabled text capture. */
  observedText: z.string().max(PAGE_TEXT_LIMIT).optional(),
  observedTextTruncated: z.literal(true).optional(),
});

export const failureSchema = z.strictObject({
  category: failureCategorySchema,
  location: locationSchema,
  expected: text,
  observed: text,
  investigation: text.optional(),
  observation: observationSchema,
  evidence: z.array(artifactRefSchema).min(1),
});

export const verdictSchema = z.enum(["passed", "failed", "cancelled"]);
const operationResultShape = {
  startedAt: time,
  durationMs: ms,
  status: verdictSchema,
  url: text,
  evidence: z.array(artifactRefSchema),
};

export const stepResultSchema = z.strictObject({ index, action: stepAction, ...operationResultShape });
export const assertionResultSchema = z.strictObject({ index, assertion: assertionKind, ...operationResultShape });

export const environmentSchema = z.strictObject({
  schemaVersion: version,
  engine: z.literal("chromium"),
  browserVersion: text.optional(),
  nodeVersion: text,
  platform: text,
  arch: text,
  browser: browserSettingsSchema.required({ viewport: true, timeoutMs: true }),
  artifacts: artifactSettingsSchema.required(),
});

const resultShape = {
  schemaVersion: version,
  runId: runIdSchema,
  taskId: taskIdSchema,
  mode: z.enum(["deterministic", "autonomous"]),
  startedAt: time,
  finishedAt: time,
  durationMs: ms,
  steps: z.array(stepResultSchema),
  assertions: z.array(assertionResultSchema),
  artifacts: z.array(artifactRefSchema),
};

export const runResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...resultShape, status: z.literal("passed") }),
  z.strictObject({ ...resultShape, status: z.literal("failed"), failure: failureSchema }),
  z.strictObject({ ...resultShape, status: z.literal("cancelled") }),
]).superRefine((result, ctx) => {
  if (result.status === "passed" && (
    (result.mode === "deterministic" && !result.steps.length) || !result.assertions.length ||
    [...result.steps, ...result.assertions].some(({ status }) => status !== "passed")
  )) {
    ctx.addIssue({ code: "custom", path: ["status"], message: "A passed run needs passing steps and assertions." });
  }
});

const locatorIntent = z.discriminatedUnion("by", [
  z.strictObject({ by: z.literal("role"), role: semanticRoleSchema }),
  z.strictObject({ by: z.literal("label") }),
]);

const eventShape = { schemaVersion: version, runId: runIdSchema, sequence: index, at: time };
export const runEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...eventShape, type: z.literal("run.started"), taskId: taskIdSchema }),
  z.strictObject({ ...eventShape, type: z.literal("step.started"), index, action: stepAction, url: text, target: locatorIntent.optional() }),
  z.strictObject({ ...eventShape, type: z.literal("assertion.started"), index, assertion: assertionKind, url: text }),
  z.strictObject({ ...eventShape, type: z.literal("step.finished"), step: stepResultSchema }),
  z.strictObject({ ...eventShape, type: z.literal("assertion.finished"), assertion: assertionResultSchema }),
  z.strictObject({ ...eventShape, type: z.literal("artifact.warning"), kind: artifactKindSchema }),
  z.strictObject({ ...eventShape, type: z.literal("run.finished"), status: verdictSchema, durationMs: ms, failure: failureSchema.optional() })
    .refine(({ status, failure }) => (status === "failed") === (failure !== undefined),
      { path: ["failure"], message: "Only failed runs carry failure details." }),
]);

export const comparisonSchema = z.strictObject({
  schemaVersion: version,
  baselineRunId: runIdSchema,
  candidateRunId: runIdSchema,
  baselineStatus: verdictSchema,
  candidateStatus: verdictSchema,
  firstDivergence: z.strictObject({
    location: locationSchema,
    baseline: z.union([verdictSchema, z.literal("not_run")]),
    candidate: z.union([verdictSchema, z.literal("not_run")]),
  }).optional(),
});

export type ArtifactRef = z.infer<typeof artifactRefSchema>;
export type Environment = z.output<typeof environmentSchema>;
export type RunLocation = z.infer<typeof locationSchema>;
export type Failure = z.infer<typeof failureSchema>;
export type FailureCategory = z.infer<typeof failureCategorySchema>;
export type Observation = z.infer<typeof observationSchema>;
export type StepResult = z.infer<typeof stepResultSchema>;
export type AssertionResult = z.infer<typeof assertionResultSchema>;
export type RunResult = z.infer<typeof runResultSchema>;
export type RunEvent = z.infer<typeof runEventSchema>;
export type RunComparison = z.infer<typeof comparisonSchema>;

export const failureEvidenceSchema = failureSchema.omit({ evidence: true }).extend({
  schemaVersion: version,
  url: text,
});

export const accessibilitySnapshotSchema = z.strictObject({
  schemaVersion: version,
  url: text,
  nodes: z.array(z.strictObject({ role: text, name: z.string(), nameState: z.enum(["withheld", "redacted"]).optional() })),
  truncated: z.boolean(),
});
export type NearMatch = z.infer<typeof nearMatchSchema>;
