import { z } from "zod";
import { agentTraceSchema } from "./agent.js";
import { assertionKindSchema, SCHEMA_VERSION, stepActionSchema, taskIdSchema, taskSchema } from "./task.js";
import {
  accessibilitySnapshotSchema, assertionResultSchema, comparisonSchema, environmentSchema,
  failureCategorySchema, failureEvidenceSchema, observationSchema,
  runEventSchema, runIdSchema, runResultSchema, stepResultSchema, verdictSchema,
} from "./run.js";
import { captureStateRecordSchema, integrityStatusSchema, runLivenessSchema } from "./platform.js";
import { policyComparisonSchema, policyRecordSchema, runOutcomesSchema } from "./policy.js";

const index = z.int().nonnegative();
export const recordedTargetSchema = z.strictObject({
  by: z.enum(["role", "label"]), role: z.string().optional(), name: z.string(),
  nameState: z.enum(["redacted", "withheld"]).optional(),
});
const identity = z.object({ target: recordedTargetSchema.optional(), expectation: z.string().optional(), key: z.string().min(1), intent: z.string().min(1) });

export const runPlanSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  identityVersion: z.literal(2).optional(),
  mode: z.enum(["deterministic", "autonomous"]).optional(),
  steps: z.array(identity.extend({ kind: stepActionSchema })).max(100),
  assertions: z.array(identity.extend({ kind: assertionKindSchema })).max(100),
});

export const runMetadataSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: runIdSchema, taskId: taskIdSchema,
  fingerprintVersion: z.literal(1), hashAlgorithm: z.literal("sha256"),
  definitionFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  assertionsFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  stepCount: index.max(100), assertionCount: index.max(100),
  privacyPolicy: z.literal("minimal-after-input-v1"),
  /** SHA-256 of the canonical action policy. Absent when the task configured no policy (and in older runs). */
  policyFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

export const operationObservationsSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: runIdSchema,
  operations: z.array(z.strictObject({
    phase: z.enum(["step", "assertion"]), index,
    observation: observationSchema,
  })).max(200),
});
export const evidenceAvailabilitySchema = z.strictObject({
  checked: z.literal(true),
  // "modified" and "unexpected" come from the integrity sidecar.
  issues: z.array(z.strictObject({ path: z.string(), reason: z.enum(["missing", "unreadable", "inconsistent", "modified", "unexpected"]) })),
  integrity: integrityStatusSchema.optional(),
});

export const BLOCKED_HOST_LIMIT = 20;
export const FAILED_REQUEST_LIMIT = 10;
export const FAILED_REQUEST_PATH_LIMIT = 200;
export const browserObservationsSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  pageErrors: index,
  consoleErrors: index,
  cleanup: z.enum(["complete", "forced", "unconfirmed"]).optional(),
  /** hosts outside the allowlist whose requests were blocked, most requested first. */
  blockedHosts: z.array(z.strictObject({ host: z.string().min(1).max(260), requests: z.int().min(1) })).max(BLOCKED_HOST_LIMIT).optional(),
  blockedHostsTruncated: z.literal(true).optional(),
  /**
   * requests to allowed hosts that returned HTTP 400 or above or failed at the network level, in
   * the order first seen. The path excludes the query and follows the evidence privacy policy.
   */
  failedRequests: z.array(z.strictObject({
    host: z.string().min(1).max(260),
    path: z.string().min(1).max(FAILED_REQUEST_PATH_LIMIT),
    method: z.string().min(1).max(16),
    resourceType: z.string().min(1).max(32),
    status: z.int().min(400).max(599).optional(),
    failure: z.literal("network").optional(),
    count: z.int().min(1),
  })).max(FAILED_REQUEST_LIMIT).optional(),
  failedRequestsTruncated: z.literal(true).optional(),
});

export const taskPathSchema = z.strictObject({ taskId: taskIdSchema });
export const runPathSchema = z.strictObject({ runId: runIdSchema });
export const runRequestSchema = taskPathSchema;
export const artifactPathSchema = runPathSchema.extend({ index: z.string().regex(/^(0|[1-9][0-9]{0,5})$/).transform(Number) });
export const artifactResponseSchema = z.instanceof(Uint8Array);
export const comparisonModeSchema = z.enum(["same-task", "scenario-variants"]);
export const compareRequestSchema = z.strictObject({
  baseline: runIdSchema, candidate: runIdSchema, mode: comparisonModeSchema.default("same-task"),
});
export const taskListSchema = z.array(taskSchema);
export const healthSchema = z.strictObject({
  status: z.literal("ready"), runtime: z.string(), platform: z.string(),
  chromium: z.enum(["installed", "missing"]), activeRuns: index, concurrency: z.int().positive(),
});
export const errorResponseSchema = z.strictObject({
  error: z.string(),
  issues: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
});
export const runSummarySchema = z.strictObject({
  runId: runIdSchema, taskId: taskIdSchema.optional(), mode: z.enum(["deterministic", "autonomous"]).optional(), startedAt: z.iso.datetime().optional(),
  // "unreadable" marks a run directory whose stored records are malformed or use an unsupported version.
  // "stale" and "abandoned" describe unfinished runs whose owner lease expired; see `liveness`.
  status: z.union([verdictSchema, z.enum(["running", "stale", "abandoned", "incomplete", "unreadable"])]),
  durationMs: z.number().nonnegative().optional(),
  liveness: runLivenessSchema.optional(),
});
export const runListSchema = z.array(runSummarySchema);
export const runDetailSchema = z.strictObject({
  summary: runSummarySchema,
  result: runResultSchema.optional(),
  plan: runPlanSchema.optional(),
  browserObservations: browserObservationsSchema.optional(),
  metadata: runMetadataSchema.optional(),
  agent: agentTraceSchema.optional(),
  policy: policyRecordSchema.optional(),
  operations: operationObservationsSchema.optional(),
  captureStates: captureStateRecordSchema.optional(),
  evidenceAvailability: evidenceAvailabilitySchema.optional(),
  snapshots: z.array(z.strictObject({
    phase: z.enum(["step", "assertion"]), index, path: z.string(),
    nodes: accessibilitySnapshotSchema.shape.nodes,
  })).optional(),
  cancelling: z.boolean(),
});
export const runEventsSchema = z.array(runEventSchema);

export const evidenceSourceSchema = z.strictObject({
  runId: runIdSchema, path: z.string(), pointer: z.string(),
});
export const evidenceDifferenceSchema = z.strictObject({
  field: z.enum(["action", "targetRole", "targetName", "targetCardinality", "accessibleNames", "outcome", "expected", "observed", "failure", "evidence", "timing"]),
  baseline: z.string().optional(), candidate: z.string().optional(),
  sources: z.array(evidenceSourceSchema).min(1),
  changed: z.boolean(),
});

const operation = z.strictObject({
  index, intent: z.string(), result: z.union([stepResultSchema, assertionResultSchema]).optional(),
});
export const comparisonRowSchema = z.strictObject({
  phase: z.enum(["step", "assertion"]),
  alignment: z.enum(["identity", "ordered", "unmatched"]),
  baseline: operation.optional(),
  candidate: operation.optional(),
  durationDeltaMs: z.number().optional(),
  difference: z.enum(["outcome", "coverage", "unmatched", "intent", "evidence"]).optional(),
  evidenceDiff: z.array(evidenceDifferenceSchema).optional(),
});
export const detailedComparisonSchema = z.strictObject({
  summary: comparisonSchema,
  mode: comparisonModeSchema,
  baselineTaskId: taskIdSchema,
  candidateTaskId: taskIdSchema,
  failure: z.strictObject({
    baseline: failureCategorySchema.optional(),
    candidate: failureCategorySchema.optional(),
  }),
  durationDeltaMs: z.number(),
  rows: z.array(comparisonRowSchema),
  firstRow: index.optional(),
  contract: z.strictObject({
    status: z.enum(["identical", "changed", "unavailable"]),
    message: z.string(),
    baselineFingerprint: z.string().optional(), candidateFingerprint: z.string().optional(),
    assertionsEquivalent: z.boolean(),
  }),
  interpretation: z.strictObject({
    status: z.enum(["verified-recovery", "observed-improvement", "unchanged", "regression", "inconclusive", "different-definitions"]),
    label: z.string(), explanation: z.string(),
    missingEvidence: z.array(z.strictObject({ runId: runIdSchema, path: z.string(), reason: z.string() })),
  }),
  /** Goal, policy and evidence verdicts per side, and whether the two policies are the same definition. */
  outcomes: z.strictObject({ baseline: runOutcomesSchema, candidate: runOutcomesSchema, policy: policyComparisonSchema }).optional(),
});
export const artifactPayloadSchemas = {
  agent: agentTraceSchema,
  policy: policyRecordSchema,
  screenshot: artifactResponseSchema.refine((bytes) => [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value), "Invalid PNG signature"),
  trace: artifactResponseSchema.refine((bytes) => [80, 75, 3, 4].every((value, index) => bytes[index] === value), "Invalid ZIP signature"),
  accessibility: accessibilitySnapshotSchema,
  failure: failureEvidenceSchema,
  environment: environmentSchema,
};

export type RunPlan = z.infer<typeof runPlanSchema>;
export type BrowserObservations = z.infer<typeof browserObservationsSchema>;
export type RunSummary = z.infer<typeof runSummarySchema>;
export type RunDetail = z.infer<typeof runDetailSchema>;
export type CompareRequest = z.infer<typeof compareRequestSchema>;
export type ComparisonRow = z.infer<typeof comparisonRowSchema>;
export type DetailedComparison = z.infer<typeof detailedComparisonSchema>;

export type RunMetadata = z.infer<typeof runMetadataSchema>;

export type OperationObservations = z.infer<typeof operationObservationsSchema>;
export type EvidenceDifference = z.infer<typeof evidenceDifferenceSchema>;
