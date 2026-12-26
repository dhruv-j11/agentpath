import { z } from "zod";
import { SCHEMA_VERSION, taskIdSchema } from "./task.js";
import { runIdSchema } from "./run.js";

const version = z.literal(SCHEMA_VERSION);
const index = z.int().nonnegative();
const time = z.iso.datetime();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const relativePath = z.string().regex(/^(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+$/i).max(512);

/**
 * `liveness.json` is a mutable owner lease, rewritten atomically by the process that executes the run.
 * It is not evidence: integrity sealing excludes it and readers only use it for unfinished recordings.
 */
export const runLivenessRecordSchema = z.strictObject({
  schemaVersion: version,
  runId: runIdSchema,
  state: z.enum(["active", "released"]),
  owner: z.strictObject({
    pid: z.int().positive(),
    // SHA-256 of the owner's hostname, used only for same-host comparison.
    hostDigest: digest,
    processStartedAt: time,
    instance: z.uuid(),
  }),
  heartbeatAt: time,
  intervalMs: z.int().min(10).max(60_000),
  ttlMs: z.int().min(50).max(600_000),
  sequence: index,
});

export const livenessStateSchema = z.enum(["active", "stale", "abandoned", "released", "unknown"]);
export const livenessReasonSchema = z.enum([
  "in-process", "heartbeat-fresh", "heartbeat-expired", "owner-exited", "owner-pid-reused",
  "owner-other-host", "owner-unverifiable", "released-without-verdict", "no-liveness-record", "finalized",
  "liveness-record-invalid",
]);
export const runLivenessSchema = z.strictObject({
  state: livenessStateSchema,
  reason: livenessReasonSchema,
  heartbeatAt: time.optional(),
  expiresAt: time.optional(),
});

export const captureKindSchema = z.enum(["screenshot", "accessibility", "trace"]);
export const captureStateSchema = z.enum([
  "captured", "privacy-suppressed", "not-requested", "not-attempted", "capture-failed", "capture-interrupted",
  // Only derived at read time, when a recorded capture is absent, invalid, or differs from its sealed digest.
  "missing-or-invalid",
]);
export const captureReasonSchema = z.enum([
  "capture-disabled", "failure-only", "post-input-screenshot-policy", "operation-not-run", "browser-unavailable",
  "capture-error", "trace-start-failed", "trace-stop-failed", "run-aborted", "page-closed",
  "file-missing", "file-invalid", "digest-mismatch",
]);
export const captureEntrySchema = z.strictObject({
  phase: z.enum(["step", "assertion", "run"]),
  index: index.optional(),
  point: z.enum(["before", "after"]).optional(),
  kind: captureKindSchema,
  state: captureStateSchema,
  reason: captureReasonSchema.optional(),
  path: relativePath.optional(),
});
/** `capture-state.json` records why each optional capture exists or does not. */
export const captureStateRecordSchema = z.strictObject({
  schemaVersion: version,
  runId: runIdSchema,
  entries: z.array(captureEntrySchema).max(1000),
});

/**
 * `integrity.json` lists SHA-256 digests of finalized files. A pending record is written when the run starts,
 * so its later absence is distinguishable from a legacy recording. It detects differences from the recorded
 * digests only: anyone who can rewrite the run directory can also rewrite this file.
 */
export const integrityRecordSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, runId: runIdSchema, algorithm: z.literal("sha256"), state: z.literal("pending") }),
  z.strictObject({
    schemaVersion: version, runId: runIdSchema, algorithm: z.literal("sha256"), state: z.literal("sealed"),
    sealedAt: time,
    files: z.array(z.strictObject({ path: relativePath, bytes: index, sha256: digest })).max(2000),
    // Digest of events.jsonl before the terminal event was appended.
    events: z.strictObject({ bytes: index, sha256: digest }),
  }),
]);

export const integrityStatusSchema = z.enum([
  "consistent", "mismatch", "legacy", "unsealed", "sidecar-missing", "sidecar-invalid",
]);
export const integrityProblemSchema = z.enum(["missing", "modified", "truncated", "unexpected", "unreadable"]);
export const integrityReportSchema = z.strictObject({
  runId: runIdSchema,
  status: integrityStatusSchema,
  algorithm: z.literal("sha256"),
  checkedFiles: index,
  sealedAt: time.optional(),
  issues: z.array(z.strictObject({ path: z.string(), problem: integrityProblemSchema })),
});

const statusFilter = z.enum([
  "passed", "failed", "cancelled", "running", "stale", "abandoned", "incomplete", "unreadable",
]);
export const runCursorSchema = z.strictObject({ v: z.literal(1), k: z.string().max(64), id: runIdSchema });
export const runListQuerySchema = z.strictObject({
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.int().min(1).max(200)).optional(),
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional(),
  status: z.string().max(200).transform((value) => value.split(",")).pipe(z.array(statusFilter).min(1).max(8)).optional(),
  taskId: taskIdSchema.optional(),
  since: time.optional(),
  until: time.optional(),
});

export type RunLivenessRecord = z.infer<typeof runLivenessRecordSchema>;
export type RunLiveness = z.infer<typeof runLivenessSchema>;
export type CaptureEntry = z.infer<typeof captureEntrySchema>;
export type CaptureStateRecord = z.infer<typeof captureStateRecordSchema>;
export type IntegrityRecord = z.infer<typeof integrityRecordSchema>;
export type IntegrityReport = z.infer<typeof integrityReportSchema>;
export type RunListQuery = z.output<typeof runListQuerySchema>;
export type RunStatusFilter = z.infer<typeof statusFilter>;
