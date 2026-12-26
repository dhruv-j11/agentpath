import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { browserObservationsSchema, evidenceDirection, failureGuidance, watchStateSchema } from "@agentpath/contracts";
import type { BrowserObservations, RunResult, Task, WatchAlert, WatchEvidence, WatchRound, WatchState } from "@agentpath/contracts";
import { RunRepository } from "./run-repository.js";
import { runTask } from "./runner.js";
import type { StoredRun } from "./runner.js";

const MAX_STATE_BYTES = 1024 * 1024;
/** How many of a task's newest finished runs a rebuild looks through for a verdict. */
const REBUILD_SCAN = 20;

export type WatchStateSource = NonNullable<WatchRound["state"]>;

/**
 * Reads the watch state file. Run directories stay the source of truth: a missing, unreadable or unknown-version
 * state file is rebuilt from each task's latest passed or failed run, and an unreadable one is reported, never fatal.
 */
export async function loadWatchState(path: string, taskIds: readonly string[], runs: RunRepository): Promise<{ state: WatchState; source: WatchStateSource }> {
  let unreadable = false;
  try {
    const raw = await readFile(path);
    if (raw.byteLength > MAX_STATE_BYTES) throw new Error("too large");
    const parsed = watchStateSchema.safeParse(JSON.parse(raw.toString("utf8")));
    if (parsed.success) return { state: parsed.data, source: "read" };
    unreadable = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable = true;
  }
  const state: WatchState = { schemaVersion: 1, tasks: {} };
  for (const taskId of new Set(taskIds)) {
    // Newest first; a startup browser failure is not a verdict, so it is skipped as it was when recorded.
    for (const summary of (await runs.list({ taskId, status: ["passed", "failed"], limit: REBUILD_SCAN })).runs) {
      if ((summary.status !== "passed" && summary.status !== "failed") || !summary.startedAt) continue;
      if (summary.status === "failed") {
        const result = await runs.detail(summary.runId).then((detail) => detail.result, () => undefined);
        if (!result || isInfrastructureFailure(result)) continue;
      }
      state.tasks[taskId] = { verdict: summary.status, runId: summary.runId, at: summary.startedAt };
      break;
    }
  }
  if (unreadable) return { state, source: "rebuilt-unreadable" };
  return { state, source: Object.keys(state.tasks).length ? "rebuilt" : "new" };
}

/** Writes the state file atomically, readable only by its owner. */
export async function saveWatchState(path: string, state: WatchState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/** A run that never reached the site because the browser could not start here: an infrastructure fact, not a verdict. */
export function isInfrastructureFailure(result: RunResult): boolean {
  return result.status === "failed" && result.failure.category === "BROWSER_ERROR" && result.failure.location.phase === "startup";
}

/** Where a failed run's recorded evidence points, from the same failure guidance the CLI prints. */
export function watchEvidence(task: Task, result: RunResult, browser?: BrowserObservations): WatchEvidence | undefined {
  if (result.status !== "failed") return undefined;
  return evidenceDirection(failureGuidance(task, result.failure, browser).findings);
}

/** A short reason without paths or raw messages: the error code when there is one. */
function unrecordedReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z_]{2,32}$/.test(code) ? `The run could not be recorded (${code}).` : "The run could not be recorded.";
}

async function readBrowserObservations(directory: string): Promise<BrowserObservations | undefined> {
  try {
    const parsed = browserObservationsSchema.safeParse(JSON.parse(await readFile(join(directory, "browser-observations.json"), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Applies one round of results to the state. An alert is a verdict transition only: a first verdict sets a baseline,
 * a cancelled run or a startup browser failure changes nothing, and a new failure category while a task keeps
 * failing is not an alert.
 */
export function applyRound(
  state: WatchState, results: readonly (RunResult | { result: RunResult; evidence?: WatchEvidence })[], at: string,
): { state: WatchState; alerts: WatchAlert[] } {
  const next: WatchState = { schemaVersion: 1, tasks: { ...state.tasks } };
  const alerts: WatchAlert[] = [];
  for (const entry of results) {
    const { result, evidence } = "result" in entry ? entry : { result: entry, evidence: undefined };
    if (result.status === "cancelled" || isInfrastructureFailure(result)) continue;
    const previous = next.tasks[result.taskId];
    if (previous && previous.verdict !== result.status) {
      alerts.push({
        taskId: result.taskId, from: previous.verdict, to: result.status, runId: result.runId, previousRunId: previous.runId,
        ...(result.status === "failed" ? { category: result.failure.category, ...(evidence ? { evidence } : {}) } : {}),
      });
    }
    next.tasks[result.taskId] = { verdict: result.status, runId: result.runId, at };
  }
  return { state: next, alerts };
}

export type WatchOptions = {
  statePath: string;
  everyMs: number;
  /** Stop after this many rounds; run until cancelled when absent. */
  rounds?: number;
  runsDirectory?: string;
  captureText?: boolean;
  signal?: AbortSignal;
  /** Called after each task's run, before the round ends. */
  onRun?: (file: string, run: StoredRun) => void | Promise<void>;
  onRound: (round: WatchRound) => void | Promise<void>;
};

/**
 * Runs every task once per round, one after another, and starts the next round `everyMs` after the previous one
 * finished, so rounds never overlap. The state file is written after each round, before `onRound`.
 */
export async function watchTasks(tasks: readonly { file: string; task: Task }[], options: WatchOptions): Promise<number> {
  const runs = new RunRepository(options.runsDirectory);
  const loaded = await loadWatchState(options.statePath, tasks.map(({ task }) => task.id), runs);
  let state = loaded.state;
  let round = 0;
  while (!options.signal?.aborted && (options.rounds === undefined || round < options.rounds)) {
    if (round > 0) {
      try {
        await sleep(options.everyMs, undefined, { signal: options.signal });
      } catch {
        break;
      }
    }
    round += 1;
    const startedAt = new Date().toISOString();
    const entries: WatchRound["tasks"] = [];
    const results: { result: RunResult; evidence?: WatchEvidence }[] = [];
    const notRun: NonNullable<WatchRound["notRun"]> = [];
    for (const { file, task } of tasks) {
      if (options.signal?.aborted) break;
      let run: StoredRun;
      try {
        run = await runTask(task, { runsDirectory: options.runsDirectory, signal: options.signal, captureText: options.captureText === true });
      } catch (error) {
        // One run that cannot be recorded must not end a scheduled monitor or lose the round's other verdicts.
        notRun.push({ file, taskId: task.id, reason: unrecordedReason(error) });
        continue;
      }
      const { result } = run;
      const infrastructure = isInfrastructureFailure(result);
      const evidence = result.status === "failed" && !infrastructure ? watchEvidence(task, result, await readBrowserObservations(run.directory)) : undefined;
      results.push({ result, ...(evidence ? { evidence } : {}) });
      entries.push({ file, taskId: result.taskId, runId: result.runId, status: result.status,
        ...(result.status === "failed" ? { category: result.failure.category } : {}),
        ...(evidence ? { evidence } : {}), ...(infrastructure ? { infrastructure: true as const } : {}) });
      await options.onRun?.(file, run);
    }
    const finishedAt = new Date().toISOString();
    const applied = applyRound(state, results, finishedAt);
    state = applied.state;
    let saveError: unknown;
    try {
      await saveWatchState(options.statePath, state);
    } catch (error) {
      saveError = error;
    }
    // The round, and above all its alerts, is reported even when the state could not be saved; then watch stops.
    await options.onRound({
      schemaVersion: 1, round, startedAt, finishedAt, ...(round === 1 ? { state: loaded.source } : {}), tasks: entries, alerts: applied.alerts,
      ...(notRun.length ? { notRun } : {}), ...(saveError ? { stateNotSaved: true as const } : {}),
    });
    if (saveError) throw saveError;
  }
  return round;
}
