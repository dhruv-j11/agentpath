import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  agentTraceSchema, accessibilitySnapshotSchema, artifactPayloadSchemas, browserObservationsSchema, captureStateRecordSchema, runCursorSchema,
  runDetailSchema, runEventsSchema, operationObservationsSchema, runIdSchema, runLivenessRecordSchema, runMetadataSchema,
  policyRecordSchema, runPlanSchema, runResultSchema, runSummarySchema,
} from "@agentpath/contracts";
import type { IntegrityReport, RunDetail, RunEvent, RunLiveness, RunStatusFilter, RunSummary } from "@agentpath/contracts";
import { artifactMatchesSeal, readIntegrity, verifyRunIntegrity } from "./integrity.js";
import { evaluateLiveness, LIVENESS_FILE } from "./liveness.js";
import type { LivenessOptions } from "./liveness.js";
import { isMissing, LocalFileUnavailable, parseRecord, readLocalFile, StoredRecordInvalid } from "./local-files.js";
import { isIndexCorruption, RunIndex } from "./run-index.js";
import type { IndexRecord, IndexRow } from "./run-index.js";

export type RunState = { active: boolean; cancelling: boolean };
export type RunListOptions = {
  limit?: number;
  cursor?: string;
  status?: RunStatusFilter[];
  taskId?: string;
  since?: string;
  until?: string;
  /** In-process ownership known to the caller, such as runs started by this Studio server. */
  state?: (id: string) => RunState | undefined;
};
export type RunListPage = { runs: RunSummary[]; nextCursor?: string; source: "index" | "scan" };

/** A malformed or foreign pagination cursor. */
export class InvalidCursor extends Error {}

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
const unfinishedStatuses = new Set<RunStatusFilter>(["running", "stale", "abandoned", "incomplete"]);

function encodeCursor(summary: Pick<RunSummary, "runId" | "startedAt">) {
  return Buffer.from(JSON.stringify({ v: 1, k: summary.startedAt ?? "", id: summary.runId })).toString("base64url");
}

function decodeCursor(cursor: string) {
  try {
    return runCursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
  } catch {
    throw new InvalidCursor("The pagination cursor is invalid.");
  }
}

const timestamp = (value?: string) => value === undefined ? undefined : new Date(value).toISOString();

async function pool<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]!);
    }
  }));
  return results;
}

export class RunRepository {
  readonly root: string;

  constructor(root = ".agentpath/runs", private readonly livenessOptions: LivenessOptions = {}) {
    this.root = resolve(root);
  }

  async ids() {
    try {
      if (!(await lstat(this.root)).isDirectory()) return [];
      return (await readdir(this.root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && runIdSchema.safeParse(entry.name).success)
        .map((entry) => entry.name);
    } catch (error) {
      if (!isMissing(error)) throw error;
      return [];
    }
  }

  async events(id: string) {
    const bytes = await this.read(id, "events.jsonl");
    if (!bytes) return [];
    // Ignore the last partial line while an append is in progress or after interruption.
    const lines = bytes.toString().split("\n").slice(0, -1);
    const events = parseRecord(() => runEventsSchema.parse(lines.map((line) => JSON.parse(line))));
    if (events.some((event, index) => event.runId !== id || event.sequence !== index)) {
      throw new StoredRecordInvalid("The stored event sequence is invalid.");
    }
    return events;
  }

  /** Reads the owner lease of an unfinished run. A malformed lease never makes the run unreadable. */
  async liveness(id: string): Promise<RunLiveness> {
    let record;
    try {
      record = await this.json(id, LIVENESS_FILE, runLivenessRecordSchema);
    } catch (error) {
      if (!(error instanceof StoredRecordInvalid)) throw error;
      return { state: "unknown", reason: "liveness-record-invalid" };
    }
    if (record && record.runId !== id) return { state: "unknown", reason: "liveness-record-invalid" };
    return evaluateLiveness(record, this.livenessOptions);
  }

  private async unfinished(id: string, state?: RunState): Promise<{ status: RunSummary["status"]; liveness: RunLiveness }> {
    if (state?.active) return { status: "running", liveness: { state: "active", reason: "in-process" } };
    const liveness = await this.liveness(id);
    const status = liveness.state === "active" ? "running" : liveness.state === "stale" ? "stale"
      : liveness.state === "abandoned" ? "abandoned" : "incomplete";
    return { status, liveness };
  }

  async detail(id: string, state?: RunState, recorded?: RunEvent[]): Promise<RunDetail> {
    const events = recorded ?? await this.events(id);
    const first = events[0];
    const last = events.at(-1);
    const result = last?.type === "run.finished" ? await this.json(id, "result.json", runResultSchema) : undefined;
    if (last?.type === "run.finished" && (!result || result.runId !== id || result.status !== last.status)) {
      throw new StoredRecordInvalid("The stored result does not agree with its terminal event.");
    }
    const [plan, browserObservations, metadata, operations, captureStates] = await Promise.all([
      this.json(id, "plan.json", runPlanSchema),
      result ? this.json(id, "browser-observations.json", browserObservationsSchema) : undefined,
      this.json(id, "metadata.json", runMetadataSchema),
      result ? this.json(id, "operations.json", operationObservationsSchema) : undefined,
      result ? this.json(id, "capture-state.json", captureStateRecordSchema) : undefined,
    ]);
    if (metadata && (metadata.runId !== id || (result && metadata.taskId !== result.taskId))) {
      throw new StoredRecordInvalid("Run metadata identity does not agree with its result.");
    }
    if (operations && operations.runId !== id) throw new StoredRecordInvalid("Operation evidence belongs to a different run.");
    if (captureStates && captureStates.runId !== id) throw new StoredRecordInvalid("Capture states belong to a different run.");
    const live = result ? undefined : await this.unfinished(id, state);
    const agent = await this.json(id, "agent.json", agentTraceSchema);
    // Policy evidence is read only for finalized runs, so a partial record is never reported as a verdict.
    const policy = result ? await this.json(id, "policy.json", policyRecordSchema) : undefined;
    if (policy && policy.runId !== id) throw new StoredRecordInvalid("Policy evidence belongs to a different run.");
    if (agent && (agent.runId !== id || (result &&
      (result.mode !== "autonomous" || agent.verifiedCompletion !== (result.status === "passed") || agent.actionCount !== result.steps.length)))) {
      throw new StoredRecordInvalid("Agent evidence does not agree with its run result.");
    }
    return runDetailSchema.parse({
      summary: {
        runId: id, mode: result?.mode ?? plan?.mode,
        taskId: result?.taskId ?? (first?.type === "run.started" ? first.taskId : undefined),
        startedAt: result?.startedAt ?? first?.at,
        status: result?.status ?? live!.status,
        durationMs: result?.durationMs,
        ...(live ? { liveness: live.liveness } : {}),
      },
      result, plan, browserObservations, metadata, operations, agent, policy, captureStates, cancelling: state?.cancelling ?? false,
    });
  }

  /** Explicit integrity verification against the sealed digest sidecar. */
  integrity(id: string): Promise<IntegrityReport> {
    return verifyRunIntegrity(this.root, id);
  }

  async comparisonDetail(id: string) {
    const detail = await this.detail(id);
    const issues: NonNullable<RunDetail["evidenceAvailability"]>["issues"] = [];
    const result = detail.result;
    const snapshots: NonNullable<RunDetail["snapshots"]> = [];
    let integrityStatus: NonNullable<RunDetail["evidenceAvailability"]>["integrity"];
    const missing = (path: string) => issues.push({ path, reason: "missing" });
    if (!result) missing("result.json");
    if (!detail.metadata) missing("metadata.json");
    if (!detail.plan) missing("plan.json");
    if (!detail.operations) missing("operations.json");
    if (!detail.browserObservations) missing("browser-observations.json");
    if (result && detail.metadata?.policyFingerprint && !detail.policy) missing("policy.json");
    if (detail.browserObservations?.cleanup === "unconfirmed") issues.push({ path: "browser-observations.json", reason: "inconsistent" });
    if (result) {
      // Any difference from the sealed digests prevents strict recovery verification. Legacy runs have no seal.
      const integrity = await this.integrity(id);
      integrityStatus = integrity.status;
      if (integrity.status === "unsealed") issues.push({ path: "integrity.json", reason: "inconsistent" });
      for (const issue of integrity.issues) {
        issues.push({ path: issue.path, reason: issue.problem === "truncated" ? "modified" : issue.problem });
      }
      for (const [index, ref] of result.artifacts.entries()) {
        try { await this.readArtifact(id, result, index); }
        catch (error) {
          if (!isMissing(error) && !(error instanceof StoredRecordInvalid)) throw error;
          issues.push({ path: ref.path, reason: isMissing(error) ? "missing" : "unreadable" });
        }
      }
      if (!result.artifacts.some((ref) => ref.kind === "environment")) missing("environment.json");
      if (result.status === "failed" && !result.artifacts.some((ref) => ref.kind === "failure")) missing("evidence/failure.json");
      const executed = [...result.steps.map((entry) => ({ phase: "step", ...entry })),
        ...result.assertions.map((entry) => ({ phase: "assertion", ...entry }))];
      for (const entry of executed) {
        const phase = entry.phase === "step" ? "step" : "assertion";
        const target = (phase === "step" ? detail.plan?.steps : detail.plan?.assertions)?.[entry.index]?.target;
        const ref = entry.evidence.filter((item) => item.kind === "accessibility").at(-1);
        if (!ref || !target?.role) continue;
        const index = result.artifacts.findIndex((item) => item.kind === ref.kind && item.path === ref.path);
        if (index < 0) { issues.push({ path: ref.path, reason: "inconsistent" }); continue; }
        try {
          const snapshot = accessibilitySnapshotSchema.parse((await this.readArtifact(id, result, index)).data);
          snapshots.push({ phase, index: entry.index, path: ref.path, nodes: snapshot.nodes.filter((node) => node.role === target.role) });
        } catch (error) {
          if (!isMissing(error) && !(error instanceof StoredRecordInvalid)) throw error;
        }
      }
      for (const ref of executed.flatMap((entry) => entry.evidence)) {
        if (!result.artifacts.some((item) => item.path === ref.path && item.kind === ref.kind)) {
          issues.push({ path: ref.path, reason: "inconsistent" });
        }
      }
      const events = await this.events(id);
      const finished = events.flatMap((event) => event.type === "step.finished" ? [{ phase: "step", encoded: JSON.stringify(event.step) }]
        : event.type === "assertion.finished" ? [{ phase: "assertion", encoded: JSON.stringify(event.assertion) }] : []);
      if (finished.length !== executed.length || finished.some((entry, index) => {
        const actual = executed[index];
        if (!actual || actual.phase !== entry.phase) return true;
        const { phase, ...operation } = actual;
        return phase !== entry.phase || JSON.stringify(operation) !== entry.encoded;
      })) issues.push({ path: "events.jsonl", reason: "inconsistent" });
      const observations = detail.operations?.operations;
      if (observations && (observations.length !== executed.length ||
        executed.some((entry) => observations.filter((item) => item.phase === entry.phase && item.index === entry.index).length !== 1))) {
        issues.push({ path: "operations.json", reason: "inconsistent" });
      }
      for (const phase of ["step", "assertion"] as const) {
        const recorded = phase === "step" ? result.steps : result.assertions;
        const planned = phase === "step" ? detail.plan?.steps : detail.plan?.assertions;
        const required = phase === "step" ? detail.metadata?.stepCount : detail.metadata?.assertionCount;
        if (planned && required !== undefined && (planned.length !== required ||
          (result.status === "passed" && recorded.length !== required))) {
          issues.push({ path: "plan.json", reason: "inconsistent" });
        }
        if (recorded.some((entry, position) => entry.index !== position ||
          (planned && ("action" in entry ? entry.action : entry.assertion) !== planned[position]?.kind))) {
          issues.push({ path: "result.json", reason: "inconsistent" });
        }
      }
    }
    const unique = issues.filter((issue, index) =>
      issues.findIndex((other) => other.path === issue.path && other.reason === issue.reason) === index);
    return runDetailSchema.parse({ ...detail, snapshots, evidenceAvailability: { checked: true, issues: unique, ...(integrityStatus ? { integrity: integrityStatus } : {}) } });
  }

  async artifact(id: string, index: number) {
    const { result } = await this.detail(id);
    if (!result) throw new LocalFileUnavailable();
    return this.readArtifact(id, result, index);
  }

  private async readArtifact(id: string, result: NonNullable<RunDetail["result"]>, index: number) {
    const ref = result.artifacts[index];
    if (!ref) throw new LocalFileUnavailable();
    const extension = ref.kind === "screenshot" ? ".png" : ref.kind === "trace" ? ".zip" : ".json";
    if (!ref.path.endsWith(extension)) throw new LocalFileUnavailable();
    const bytes = await this.read(id, ref.path, 80 * 1024 * 1024);
    if (!bytes) throw new LocalFileUnavailable();
    // Validation on read: a sealed artifact must still match its recorded digest.
    if (!artifactMatchesSeal(await readIntegrity(this.root, id), ref.path, bytes)) {
      throw new StoredRecordInvalid("The artifact differs from its recorded integrity digest.");
    }
    return {
      ref,
      data: parseRecord(() => artifactPayloadSchemas[ref.kind].parse(extension === ".json" ? JSON.parse(bytes.toString()) : bytes)),
    };
  }

  // ---- Listing ---------------------------------------------------------------------------------------

  /** Cheap change detector for canonical files, used to decide when an indexed row must be derived again. */
  async signature(id: string) {
    const part = async (file: string) => {
      try {
        const info = await lstat(join(this.root, id, file));
        return `${info.size}:${Math.trunc(info.mtimeMs * 1000)}`;
      } catch (error) {
        if (!isMissing(error)) throw error;
        return "-";
      }
    };
    return `${await part("events.jsonl")}/${await part("result.json")}`;
  }

  /** Derives one index row from canonical run files. */
  async indexRow(id: string): Promise<IndexRow> {
    const signature = await this.signature(id);
    try {
      const { summary, result } = await this.detail(id, undefined);
      return {
        runId: id, signature, record: result?.status ?? "unfinished",
        ...(summary.taskId ? { taskId: summary.taskId } : {}),
        ...(summary.startedAt ? { startedAt: summary.startedAt } : {}),
        ...(summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {}),
      };
    } catch (error) {
      if (!(error instanceof StoredRecordInvalid)) throw error;
      return { runId: id, signature, record: "unreadable" };
    }
  }

  private async summary(row: IndexRow, state?: RunState): Promise<RunSummary> {
    if (row.record === "unreadable") return { runId: row.runId, status: "unreadable" };
    let mode: RunSummary["mode"];
    try { mode = (await this.json(row.runId, "plan.json", runPlanSchema))?.mode; }
    catch (error) {
      if (!(error instanceof StoredRecordInvalid)) throw error;
      return { runId: row.runId, status: "unreadable" };
    }
    const base = {
      runId: row.runId, mode,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    };
    if (row.record !== "unfinished") {
      return runSummarySchema.parse({ ...base, status: row.record, ...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {}) });
    }
    return runSummarySchema.parse({ ...base, ...await this.unfinished(row.runId, state) });
  }

  /**
   * Brings the index up to date with the run directories: new directories are derived, removed ones are
   * deleted, and unfinished runs are re-derived when their files changed. Finalized rows are not reparsed.
   */
  private async reconcile(index: RunIndex, ids: string[]) {
    const known = index.signatures();
    const present = new Set(ids);
    const deletes = [...known.keys()].filter((id) => !present.has(id));
    const candidates = await pool(ids, 32, async (id) => {
      const entry = known.get(id);
      if (!entry) return id;
      if (entry.record !== "unfinished") return undefined;
      return entry.signature === await this.signature(id) ? undefined : id;
    });
    const stale = candidates.filter((id): id is string => id !== undefined);
    const upserts = await pool(stale, 16, (id) => this.indexRow(id));
    if (upserts.length || deletes.length) index.apply(upserts, deletes);
    return { derived: upserts.length, removed: deletes.length };
  }

  /** Opens and reconciles the index, discarding and rebuilding it once if it is corrupt. */
  private async withIndex<T>(use: (index: RunIndex) => Promise<T>, reconcile = true): Promise<T | undefined> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let index: RunIndex | undefined;
      try {
        try {
          index = await RunIndex.open(this.root);
          if (!index) return undefined;
          if (reconcile) await this.reconcile(index, await this.ids());
        } catch (error) {
          // The index is derived: one that cannot be opened or brought up to date (read-only, locked) means a
          // scan, never a failed listing. Errors from the listing itself still propagate below.
          if (!isIndexCorruption(error)) return undefined;
          throw error;
        }
        return await use(index);
      } catch (error) {
        if (!isIndexCorruption(error)) throw error;
        index?.close();
        index = undefined;
        await RunIndex.destroy(this.root);
      } finally {
        index?.close();
      }
    }
    return undefined;
  }

  /** Paginated listing, newest first. Uses the derived index and falls back to a full scan without one. */
  async list(options: RunListOptions = {}): Promise<RunListPage> {
    const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE);
    const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    const statuses = options.status ? new Set(options.status) : undefined;
    const since = timestamp(options.since);
    const until = timestamp(options.until);
    const records = statuses && [...new Set([...statuses].map((status): IndexRecord =>
      unfinishedStatuses.has(status) ? "unfinished" : status as IndexRecord))];
    const matches = (summary: RunSummary) => !statuses || statuses.has(summary.status);

    const indexed = await this.withIndex(async (index) => {
      const runs: RunSummary[] = [];
      let position: { k: string; id: string } | undefined = after;
      // Liveness-derived statuses are filtered after evaluation, so read in bounded batches until full.
      for (let batch = 0; batch < 50 && runs.length <= limit; batch++) {
        const size = limit + 1 - runs.length;
        const rows = index.page({ records, taskId: options.taskId, since, until, after: position, limit: size });
        const refreshed: IndexRow[] = [];
        for (const row of rows) {
          // Finalized rows are revalidated against the files with a cheap stat before they are returned.
          const current = row.record === "unfinished" || row.signature === await this.signature(row.runId)
            ? row : await this.indexRow(row.runId).catch((error) => {
              if (isMissing(error)) return undefined;
              throw error;
            });
          if (current && current !== row) refreshed.push(current);
          if (current) {
            const summary = await this.summary(current, options.state?.(current.runId));
            if (matches(summary) && (!options.taskId || summary.taskId === options.taskId)) runs.push(summary);
          }
          position = { k: row.startedAt ?? "", id: row.runId };
          if (runs.length > limit) break;
        }
        if (refreshed.length) index.apply(refreshed);
        if (rows.length < size) break;
      }
      return runs;
    // A follow-up page continues a listing that was reconciled on its first page; reconciling every page made a
    // full walk of many runs quadratic. Removed runs are still caught by the per-row signature check above.
    }, after === undefined);
    const source = indexed ? "index" : "scan";
    let runs = indexed;
    if (!runs) {
      runs = (await this.scan(options.state)).filter((summary) => matches(summary) &&
        (!options.taskId || summary.taskId === options.taskId) &&
        (!since || (summary.startedAt !== undefined && summary.startedAt >= since)) &&
        (!until || (summary.startedAt !== undefined && summary.startedAt < until)) &&
        (!after || (summary.startedAt ?? "") < after.k || ((summary.startedAt ?? "") === after.k && summary.runId < after.id)))
        .slice(0, limit + 1);
    }
    const page = runs.slice(0, limit);
    const last = page.at(-1);
    return { runs: page, source, ...(runs.length > limit && last ? { nextCursor: encodeCursor(last) } : {}) };
  }

  /** The pre-index implementation: derive every run from its files, newest first. */
  async scan(state?: (id: string) => RunState | undefined): Promise<RunSummary[]> {
    const list = await pool(await this.ids(), 16, async (id) => {
      try {
        return (await this.detail(id, state?.(id))).summary;
      } catch (error) {
        // One malformed record must not hide every other run.
        if (!(error instanceof StoredRecordInvalid)) throw error;
        return { runId: id, status: "unreadable" as const };
      }
    });
    return list.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.runId.localeCompare(a.runId));
  }

  /** Discards the index and derives every row again from the run directories. */
  async reindex() {
    await RunIndex.destroy(this.root);
    const index = await RunIndex.open(this.root);
    if (!index) return { indexed: 0, unreadable: 0, available: false };
    try {
      const rows = await pool(await this.ids(), 16, (id) => this.indexRow(id));
      index.apply(rows, [], true);
      return { indexed: rows.length, unreadable: rows.filter((row) => row.record === "unreadable").length, available: true };
    } finally {
      index.close();
    }
  }

  /** Best-effort incremental update by a writer. The index is derived, so failures are ignored. */
  async recordInIndex(id: string) {
    try {
      const index = await RunIndex.open(this.root);
      if (!index) return;
      try { index.apply([await this.indexRow(id)]); }
      finally { index.close(); }
    } catch {
      // Readers reconcile missing or outdated rows from the run directories.
    }
  }

  /** Removes a row after its directory was deleted. */
  async forget(id: string) {
    try {
      const index = await RunIndex.open(this.root);
      if (!index) return;
      try { index.apply([], [id]); }
      finally { index.close(); }
    } catch {
      // Reconciliation removes rows whose directories are gone.
    }
  }

  private async json<T>(id: string, filename: string, schema: { parse(value: unknown): T }) {
    const bytes = await this.read(id, filename);
    return bytes ? parseRecord(() => schema.parse(JSON.parse(bytes.toString()))) : undefined;
  }

  private async read(id: string, filename: string, limit = 8 * 1024 * 1024) {
    try {
      return await readLocalFile(this.root, `${runIdSchema.parse(id)}/${filename}`, limit);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
}
