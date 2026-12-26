import { z } from "zod";
import { failureCategorySchema, runIdSchema } from "./run.js";
import { taskIdSchema } from "./task.js";

/** A verdict `agentpath watch` compares between rounds. A cancelled run is not one. */
export const watchVerdictSchema = z.enum(["passed", "failed"]);

/**
 * The local watch state file: each task's latest verdict and the run that produced it. It is derived from run
 * directories, which stay the source of truth, and is rebuilt from them when it is missing or unreadable.
 */
export const watchStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  tasks: z.record(taskIdSchema, z.strictObject({ verdict: watchVerdictSchema, runId: runIdSchema, at: z.iso.datetime() })),
});

/**
 * Where a failed run's recorded evidence points, from its failure guidance: "site" when any finding points to the
 * site, otherwise "task" when any points to the task, otherwise "unclear". Never a cause beyond those facts.
 */
export const watchEvidenceSchema = z.enum(["task", "site", "unclear"]);

export const watchAlertSchema = z.strictObject({
  taskId: taskIdSchema,
  from: watchVerdictSchema,
  to: watchVerdictSchema,
  runId: runIdSchema,
  previousRunId: runIdSchema,
  category: failureCategorySchema.optional(),
  /** Set on a passed-to-failed alert. */
  evidence: watchEvidenceSchema.optional(),
});

/** One line of `agentpath watch --json`: one round of every task. */
export const watchRoundSchema = z.strictObject({
  schemaVersion: z.literal(1),
  round: z.int().positive(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  /** How the previous verdicts were obtained: the state file, rebuilt from run directories, or neither (first round). */
  state: z.enum(["read", "rebuilt", "rebuilt-unreadable", "new"]).optional(),
  tasks: z.array(z.strictObject({
    file: z.string().optional(),
    taskId: taskIdSchema,
    runId: runIdSchema,
    status: z.enum(["passed", "failed", "cancelled"]),
    category: failureCategorySchema.optional(),
    /** Set on a failed run: where its recorded evidence points. */
    evidence: watchEvidenceSchema.optional(),
    /**
     * The browser could not start on this machine (a startup BROWSER_ERROR). It is an infrastructure fact, not a
     * verdict on the site: like a cancelled run, it leaves the watch state unchanged and never alerts.
     */
    infrastructure: z.literal(true).optional(),
  })),
  /** Verdict transitions only. A first verdict sets a baseline and is never an alert. */
  alerts: z.array(watchAlertSchema),
  /** Tasks whose run could not be recorded at all this round (for example a full disk). Not verdicts; retried next round. */
  notRun: z.array(z.strictObject({ file: z.string().optional(), taskId: taskIdSchema, reason: z.string().max(200) })).optional(),
  /** Set when the state file could not be written after this round; `watch` then stops. */
  stateNotSaved: z.literal(true).optional(),
});

export type WatchVerdict = z.infer<typeof watchVerdictSchema>;
export type WatchEvidence = z.infer<typeof watchEvidenceSchema>;
export type WatchState = z.infer<typeof watchStateSchema>;
export type WatchAlert = z.infer<typeof watchAlertSchema>;
export type WatchRound = z.infer<typeof watchRoundSchema>;
