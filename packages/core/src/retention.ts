import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { runIdSchema } from "@agentpath/contracts";
import type { RunSummary } from "@agentpath/contracts";
import { isMissing, StoredRecordInvalid } from "./local-files.js";
import type { RunRepository } from "./run-repository.js";

/** Detached run directories awaiting removal. Their names are not run IDs, so listings never show them. */
export const TRASH_DIRECTORY = ".trash";
const PLAN_CONCURRENCY = 16;

export interface PruneOptions {
  olderThanMs: number;
  now?: number;
  /** Also remove stale runs and legacy unfinished runs, whose owner may still be alive. */
  includeStale?: boolean;
  /** Also remove unfinished runs whose owner process is confirmed gone on this host. */
  includeAbandoned?: boolean;
  /** Also remove unreadable directories, aged by directory modification time. */
  includeUnreadable?: boolean;
}

export type PruneCandidate = {
  runId: string; status: RunSummary["status"]; startedAt?: string;
  age: "started-at" | "directory-mtime"; bytes: number; files: number;
};
export type PruneExclusion = { runId: string; status: RunSummary["status"]; reason: string };
export type PrunePlan = {
  root: string; cutoff: string; candidates: PruneCandidate[]; excluded: PruneExclusion[];
  totalBytes: number; interruptedDeletions: number;
};
export type PruneOutcome = {
  deleted: string[]; skipped: PruneExclusion[]; failed: string[]; reclaimedBytes: number; completedInterruptedDeletions: number;
  /** Detached directories from an interrupted deletion that still could not be removed; retried next time. */
  remainingInterruptedDeletions: number;
};

const units: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** Parses a retention age such as 90m, 12h, 30d, or 2w. */
export function parseAge(value: string) {
  const match = /^([0-9]{1,5})([mhdw])$/.exec(value.trim());
  if (!match) throw new Error("Use an age such as 90m, 12h, 30d, or 2w.");
  return Number(match[1]) * units[match[2]!]!;
}

function eligibility(status: RunSummary["status"], options: PruneOptions): string | undefined {
  switch (status) {
    case "passed": case "failed": case "cancelled": return undefined;
    case "running": return "active";
    case "stale": case "incomplete": return options.includeStale ? undefined : "liveness-uncertain";
    case "abandoned": return options.includeAbandoned ? undefined : "abandoned-not-approved";
    case "unreadable": return options.includeUnreadable ? undefined : "unreadable-not-approved";
  }
}

/** Measures a directory without following symbolic links. */
async function measure(path: string, depth = 0): Promise<{ bytes: number; files: number }> {
  const info = await lstat(path);
  if (!info.isDirectory() || depth > 8) return { bytes: info.size, files: 1 };
  let bytes = 0;
  let files = 0;
  for (const name of await readdir(path)) {
    const child = await measure(join(path, name), depth + 1);
    bytes += child.bytes;
    files += child.files;
  }
  return { bytes, files };
}

/** Removes a detached tree. Symbolic links are unlinked, never followed. */
async function removeTree(path: string, depth = 0): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory() && !info.isSymbolicLink()) {
    if (depth > 8) throw new Error("Refusing to remove an unexpectedly deep directory.");
    for (const name of await readdir(path)) await removeTree(join(path, name), depth + 1);
    await rmdir(path);
  } else await unlink(path);
}

async function realDirectory(path: string) {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function tombstones(root: string) {
  const trash = join(root, TRASH_DIRECTORY);
  if (!(await realDirectory(trash))) return [];
  return (await readdir(trash)).filter((name) => /^[0-9a-f-]{36}\.[0-9a-f-]{36}$/.test(name)).map((name) => join(trash, name));
}

async function currentStatus(repository: RunRepository, id: string): Promise<RunSummary> {
  try {
    return (await repository.detail(id)).summary;
  } catch (error) {
    if (!(error instanceof StoredRecordInvalid)) throw error;
    return { runId: id, status: "unreadable" };
  }
}

async function directoryAge(repository: RunRepository, id: string) {
  return (await lstat(join(repository.root, id))).mtimeMs;
}

/** Selects runs older than the cutoff. Nothing is changed. */
export async function planPrune(repository: RunRepository, options: PruneOptions): Promise<PrunePlan> {
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - options.olderThanMs).toISOString();
  const candidates: PruneCandidate[] = [];
  const excluded: PruneExclusion[] = [];
  if (!(await realDirectory(repository.root))) {
    return { root: repository.root, cutoff, candidates, excluded, totalBytes: 0, interruptedDeletions: 0 };
  }
  type Decision = { candidate: PruneCandidate } | { exclusion: PruneExclusion };
  const consider = async (summary: RunSummary, age: PruneCandidate["age"]): Promise<Decision> => {
    const reason = eligibility(summary.status, options);
    if (reason) return { exclusion: { runId: summary.runId, status: summary.status, reason } };
    if (!(await realDirectory(join(repository.root, summary.runId)))) {
      return { exclusion: { runId: summary.runId, status: summary.status, reason: "not-a-directory" } };
    }
    return { candidate: {
      runId: summary.runId, status: summary.status, age,
      ...(summary.startedAt ? { startedAt: summary.startedAt } : {}),
      ...await measure(join(repository.root, summary.runId)),
    } };
  };
  // Runs in a page are measured a few at a time; decisions are recorded in listing order. Measuring one run at a time
  // made a dry run over 50,000 runs take about 24 seconds on a laptop.
  const decide = async (summaries: RunSummary[], age: PruneCandidate["age"]) => {
    for (let start = 0; start < summaries.length; start += PLAN_CONCURRENCY) {
      for (const decision of await Promise.all(summaries.slice(start, start + PLAN_CONCURRENCY).map((summary) => consider(summary, age)))) {
        if ("candidate" in decision) candidates.push(decision.candidate);
        else excluded.push(decision.exclusion);
      }
    }
  };
  for (let cursor: string | undefined, first = true; first || cursor; first = false) {
    const page = await repository.list({ until: cutoff, limit: 200, cursor });
    await decide(page.runs, "started-at");
    cursor = page.nextCursor;
  }
  // Unreadable runs have no trustworthy start time, so their directory modification time is used instead.
  for (let cursor: string | undefined, first = true; first || cursor; first = false) {
    const page = await repository.list({ status: ["unreadable"], limit: 200, cursor });
    const old: RunSummary[] = [];
    for (const summary of page.runs) {
      if (await directoryAge(repository, summary.runId) < now - options.olderThanMs) old.push(summary);
    }
    await decide(old, "directory-mtime");
    cursor = page.nextCursor;
  }
  return {
    root: repository.root, cutoff, candidates, excluded,
    totalBytes: candidates.reduce((sum, entry) => sum + entry.bytes, 0),
    interruptedDeletions: (await tombstones(repository.root)).length,
  };
}

/**
 * Deletes planned runs. Each run is re-checked immediately before removal, then atomically detached into the
 * trash directory before its files are removed, so an interrupted deletion never leaves a half-deleted run
 * visible. Leftover detached directories are removed on the next execution.
 */
export async function executePrune(repository: RunRepository, plan: PrunePlan, options: PruneOptions): Promise<PruneOutcome> {
  const root = repository.root;
  const outcome: PruneOutcome = { deleted: [], skipped: [], failed: [], reclaimedBytes: 0, completedInterruptedDeletions: 0, remainingInterruptedDeletions: 0 };
  if (!(await realDirectory(root))) throw new Error("The runs directory must be a real directory.");
  for (const path of await tombstones(root)) {
    try {
      await removeTree(path);
      outcome.completedInterruptedDeletions++;
    } catch {
      outcome.remainingInterruptedDeletions++;
    }
  }
  const trash = join(root, TRASH_DIRECTORY);
  await mkdir(trash, { mode: 0o700, recursive: true });
  if (!(await realDirectory(trash))) throw new Error("The trash directory must be a real directory.");
  const cutoff = Date.parse(plan.cutoff);

  for (const candidate of plan.candidates) {
    const id = candidate.runId;
    const skip = (reason: string, status: RunSummary["status"] = candidate.status) => outcome.skipped.push({ runId: id, status, reason });
    if (!runIdSchema.safeParse(id).success) { skip("invalid-run-id"); continue; }
    const directory = join(root, id);
    try {
      if (!(await realDirectory(directory))) { skip("not-a-directory"); continue; }
      // Liveness and status can change between planning and execution.
      const current = await currentStatus(repository, id);
      const reason = eligibility(current.status, options);
      if (reason) { skip(reason, current.status); continue; }
      const time = current.status === "unreadable" ? await directoryAge(repository, id) : Date.parse(current.startedAt ?? "");
      if (!Number.isFinite(time) || time >= cutoff) { skip("not-older-than-cutoff", current.status); continue; }
      const size = await measure(directory);
      const detached = join(trash, `${id}.${randomUUID()}`);
      await rename(directory, detached);
      await repository.forget(id);
      await removeTree(detached);
      outcome.deleted.push(id);
      outcome.reclaimedBytes += size.bytes;
    } catch {
      outcome.failed.push(id);
    }
  }
  return outcome;
}
