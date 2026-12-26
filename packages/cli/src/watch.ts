import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { watchTasks } from "@agentpath/core";
import type { WatchRound } from "@agentpath/contracts";
import { loadTaskFiles } from "./tasks.js";
import { displayPath } from "./paths.js";

const MAX_WATCH_TASKS = 50;
const MAX_ROUNDS = 100_000;

/** A round interval such as 30s, 10m or 2h: at least one second, at most a week. */
export function parseInterval(value: string): number {
  const match = /^([0-9]{1,6})([smh])$/.exec(value.trim());
  const ms = match ? Number(match[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"] : NaN;
  if (!(ms >= 1_000 && ms <= 7 * 24 * 3_600_000)) throw new Error("Use an interval such as 30s, 10m or 2h, from 1s to one week.");
  return ms;
}

const evidenceText = { site: "the evidence points to the site", task: "the evidence points to the task", unclear: "the evidence does not say whether the task or the site changed" } as const;

function describe(round: WatchRound): string[] {
  const infrastructure = round.tasks.filter((task) => task.infrastructure);
  const count = (status: string) => round.tasks.filter((task) => task.status === status && !task.infrastructure).length;
  const cancelled = count("cancelled");
  const lines = [`Round ${round.round} ${round.finishedAt}: ${count("passed")} passed, ${count("failed")} failed${
    cancelled ? `, ${cancelled} cancelled` : ""}${infrastructure.length ? `, ${infrastructure.length} not checked` : ""}${round.notRun?.length ? `, ${round.notRun.length} not run` : ""}${round.alerts.length ? "" : ", no change"}`];
  const failing = round.tasks.filter((task) => task.status === "failed" && !task.infrastructure).map((task) => task.taskId);
  if (failing.length) lines.push(`  Failing: ${failing.join(", ")}${round.round === 1 && round.state === "new" ? " (first verdicts are a baseline; watch alerts only when a verdict changes)" : ""}`);
  for (const alert of round.alerts) {
    lines.push(`ALERT ${alert.taskId} ${alert.from} -> ${alert.to}${alert.category ? ` (${alert.category})` : ""}${
      alert.evidence ? `: ${evidenceText[alert.evidence]}` : ""}. Run ${alert.runId}, previous ${alert.previousRunId}. See agentpath report ${alert.runId}.`);
  }
  for (const task of round.notRun ?? []) lines.push(`NOT RUN ${task.taskId}: ${task.reason} Retried next round.`);
  if (round.stateNotSaved) lines.push("The watch state file could not be written, so watch stopped. Check the state path and free space.");
  for (const task of infrastructure) {
    lines.push(`NOT CHECKED ${task.taskId}: the browser could not start on this machine (run ${task.runId}). This is not a verdict and does not alert. Run agentpath doctor.`);
  }
  return lines;
}

export async function watchCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: {
      every: { type: "string" }, rounds: { type: "string" }, state: { type: "string" },
      "runs-dir": { type: "string" }, json: { type: "boolean" }, "capture-text": { type: "boolean" },
    },
  });
  if (positionals.length === 0) throw new Error("watch requires at least one task JSON path.");
  if (positionals.length > MAX_WATCH_TASKS) throw new Error(`watch accepts at most ${MAX_WATCH_TASKS} task files.`);
  if (!values.every) throw new Error("watch requires --every, such as --every 10m.");
  const everyMs = parseInterval(values.every);
  let rounds: number | undefined;
  if (values.rounds !== undefined) {
    rounds = Number(values.rounds);
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) throw new Error(`--rounds must be a whole number from 1 to ${MAX_ROUNDS}.`);
  }
  const tasks = await loadTaskFiles(positionals);
  for (const { file, task } of tasks) {
    if (task.mode !== "deterministic") throw new Error(`${file}: watch accepts deterministic tasks only.`);
  }
  const ids = tasks.map(({ task }) => task.id);
  if (new Set(ids).size !== ids.length) throw new Error("watch compares runs by task ID, so every task file needs a different ID.");
  const runsDirectory = values["runs-dir"];
  const statePath = resolve(values.state ?? resolve(runsDirectory ?? ".agentpath/runs", "..", "watch-state.json"));

  const controller = new AbortController();
  let interrupted = 0;
  const abort = () => { interrupted ||= 130; controller.abort(); };
  const terminate = () => { interrupted ||= 143; controller.abort(); };
  process.on("SIGINT", abort);
  process.on("SIGTERM", terminate);
  try {
    if (!values.json) console.log(`Watching ${tasks.length} task${tasks.length === 1 ? "" : "s"} every ${values.every}. State ${displayPath(statePath)}. Press Ctrl+C to stop.`);
    await watchTasks(tasks, {
      statePath, everyMs, rounds, runsDirectory, captureText: values["capture-text"] === true, signal: controller.signal,
      onRound: (round) => {
        if (values.json) console.log(JSON.stringify(round));
        else {
          if (round.state === "rebuilt-unreadable") console.log("The watch state file was unreadable; previous verdicts were rebuilt from run directories.");
          for (const line of describe(round)) console.log(line);
        }
      },
    });
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", terminate);
  }
  return interrupted;
}
