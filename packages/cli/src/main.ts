#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { browserObservationsSchema, configuredExpectation, guidanceFor, planOperation, runIdSchema, runListQuerySchema, SCHEMA_VERSION, taskOperation, taskSchema } from "@agentpath/contracts";
import type { BrowserObservations, Failure, GuidanceOperation, RunDetail } from "@agentpath/contracts";
import { compareRuns, executePrune, failureGuidance, parseAge, planPrune, RunRepository, runTask } from "@agentpath/core";
import type { FailureGuidance } from "@agentpath/core";

import { studioPort } from "@agentpath/server";
import { type CiEntry, junitXml, markdownSummary } from "./ci-report.js";
import { demo } from "./demo.js";
import { auditCommand } from "./audit.js";
import { ledgerCommand } from "./ledger.js";
import { explainCommand } from "./explain.js";
import { loadTaskFiles } from "./tasks.js";
import { displayPath } from "./paths.js";
import { watchCommand } from "./watch.js";
import { inspectCommand } from "./inspect.js";
import { mcpCommand } from "./mcp.js";
import { doctor, installBrowser } from "./doctor.js";
import { errorCode, portOption, startStudio, startupError, waitForShutdown, withShutdown } from "./local.js";
import { commandHelp, usage } from "./help.js";

const MAX_RUN_TASKS = 50;
/** Each worker runs its own Chromium, so the cap keeps a typo from starting dozens of browsers. */
const MAX_WORKERS = 8;

function bytes(value: number) {
  return value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} MiB` : value >= 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${value} B`;
}

async function runsCommand(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  const { positionals, values } = parseArgs({
    args: rest, allowPositionals: true,
    options: {
      "runs-dir": { type: "string" }, json: { type: "boolean" }, status: { type: "string" }, task: { type: "string" },
      since: { type: "string" }, until: { type: "string" }, limit: { type: "string" }, cursor: { type: "string" },
      "older-than": { type: "string" }, "include-stale": { type: "boolean" }, "include-abandoned": { type: "boolean" },
      "include-unreadable": { type: "boolean" }, yes: { type: "boolean" },
    },
  });
  const runs = new RunRepository(values["runs-dir"]);
  if (subcommand === "list") {
    if (positionals.length) throw new Error("runs list takes no positional arguments.");
    const query = runListQuerySchema.safeParse(Object.fromEntries(Object.entries({
      status: values.status, taskId: values.task, since: values.since, until: values.until, limit: values.limit, cursor: values.cursor,
    }).filter(([, value]) => value !== undefined)));
    if (!query.success) throw new Error(`Invalid listing options\n${query.error.issues.map((issue) => `${issue.path.join(".")} — ${issue.message}`).join("\n")}`);
    const page = await runs.list(query.data);
    if (values.json) console.log(JSON.stringify(page));
    else {
      for (const run of page.runs) {
        console.log([run.runId, run.status.padEnd(10), run.startedAt ?? "-".padEnd(24), run.taskId ?? "-"].join("  "));
      }
      if (!page.runs.length) console.log("No matching runs. Try clearing filters or run a task with agentpath run.");
      if (page.nextCursor) console.log(`More runs: --cursor ${page.nextCursor}`);
    }
    return 0;
  }
  if (subcommand === "reindex") {
    if (positionals.length) throw new Error("runs reindex takes no positional arguments.");
    const result = await runs.reindex();
    if (!result.available) throw new Error("The run index is unavailable. Run agentpath doctor and confirm the selected runs directory exists.");
    console.log(`Indexed ${result.indexed} runs (${result.unreadable} unreadable) from ${displayPath(runs.root)}`);
    return 0;
  }
  if (subcommand === "verify") {
    if (positionals.length !== 1) throw new Error("runs verify requires one run ID.");
    const id = runIdSchema.parse(positionals[0]);
    if (!(await runs.ids()).includes(id)) throw new Error("Run not found.");
    const report = await runs.integrity(id);
    if (values.json) console.log(JSON.stringify(report));
    else {
      const meaning = {
        consistent: "Files match the recorded SHA-256 digests.",
        mismatch: "Files differ from the recorded digests.",
        legacy: "This recording predates integrity digests.",
        unsealed: "Finalization did not complete; no digests were sealed.",
        "sidecar-missing": "The integrity record is missing from a recording that should have one.",
        "sidecar-invalid": "The integrity record is unreadable.",
      }[report.status];
      console.log(`${report.status.toUpperCase()} ${id}\n${meaning}`);
      for (const issue of report.issues) console.log(`  ${issue.problem.padEnd(10)} ${issue.path}`);
      console.log("Digests detect changes relative to the recorded manifest. They do not prove who wrote the files.");
    }
    return report.status === "consistent" || report.status === "legacy" ? 0 : 1;
  }
  if (subcommand === "prune") {
    if (positionals.length) throw new Error("runs prune takes no positional arguments.");
    if (!values["older-than"]) throw new Error("runs prune requires --older-than, such as --older-than 30d.");
    const options = {
      olderThanMs: parseAge(values["older-than"]), includeStale: values["include-stale"],
      includeAbandoned: values["include-abandoned"], includeUnreadable: values["include-unreadable"],
    };
    const plan = await planPrune(runs, options);
    if (!values.yes) {
      if (values.json) console.log(JSON.stringify({ dryRun: true, plan }));
      else {
        console.log(`Dry run: ${plan.candidates.length} runs started before ${plan.cutoff} would be deleted (${bytes(plan.totalBytes)}).`);
        for (const entry of plan.candidates) console.log(`  ${entry.runId}  ${entry.status.padEnd(10)} ${bytes(entry.bytes)}`);
        const reasons = Object.entries(Object.groupBy(plan.excluded, (entry) => entry.reason));
        for (const [reason, entries] of reasons) console.log(`Kept ${entries?.length ?? 0} older runs: ${reason}`);
        if (plan.interruptedDeletions) console.log(`${plan.interruptedDeletions} interrupted deletions will be completed.`);
        console.log("Nothing was deleted. Re-run with --yes to delete these runs.");
      }
      return 0;
    }
    const outcome = await executePrune(runs, plan, options);
    if (values.json) console.log(JSON.stringify({ dryRun: false, plan, outcome }));
    else {
      console.log(`Deleted ${outcome.deleted.length} runs (${bytes(outcome.reclaimedBytes)}).`);
      for (const entry of outcome.skipped) console.log(`  Skipped ${entry.runId}: ${entry.reason}`);
      for (const id of outcome.failed) console.log(`  Failed to delete ${id}`);
      if (outcome.completedInterruptedDeletions) console.log(`Completed ${outcome.completedInterruptedDeletions} interrupted deletions.`);
      if (outcome.remainingInterruptedDeletions) console.log(`${outcome.remainingInterruptedDeletions} interrupted deletions could not be completed; they stay in the trash directory and are retried next time.`);
    }
    return outcome.failed.length ? 2 : 0;
  }
  throw new Error("Unknown runs subcommand. Use list, reindex, verify, or prune.");
}

function sampleTask() {
  return taskSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    id: "demo-cart",
    name: "Add two Trail Mugs to cart",
    baseUrl: "http://127.0.0.1:4173",
    goal: "Add two Trail Mugs to the shopping cart and verify the cart quantity.",
    mode: "deterministic",
    allowedHosts: ["127.0.0.1:4173"],
    steps: [
      { action: "navigate", url: "/fixed" },
      { action: "click", target: { by: "role", role: "link", name: "Trail Mug" } },
      { action: "select", target: { by: "role", role: "combobox", name: "Quantity" }, option: { by: "value", value: "2" } },
      { action: "click", target: { by: "role", role: "button", name: "Add to cart" } },
    ],
    assertions: [
      { assert: "text", target: { by: "role", role: "region", name: "Cart" }, contains: "Trail Mug × 2" },
    ],
  });
}

/** A starting task for one page of the user's own site: open it and check the address. Targets come from inspect. */
function starterTask(raw: string) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("--url must be a full http or https URL, such as http://127.0.0.1:3000/signup."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--url must be a full http or https URL, such as http://127.0.0.1:3000/signup.");
  const path = `${url.pathname}${url.search}`;
  // Runs, watch state and the index are filed by task ID, so each page gets its own, from its host and path.
  const id = `${url.host}${url.pathname}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 80).replace(/-+$/, "") || "my-page";
  const parsed = taskSchema.safeParse({
    schemaVersion: SCHEMA_VERSION,
    id,
    name: `Open ${url.host}${url.pathname}`.slice(0, 200),
    baseUrl: url.origin,
    goal: `Open ${path} and check that the page loads at that address.`,
    mode: "deterministic",
    allowedHosts: [url.host],
    steps: [{ action: "navigate", url: path }],
    assertions: [{ assert: "url", pattern: `${url.origin}${url.pathname}*` }],
  });
  if (!parsed.success) throw new Error(`AgentPath cannot write a task for this URL: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  return parsed.data;
}

async function main(args: string[]): Promise<number> {
  if (args.length === 0 || (args.length === 1 && ["--help", "-h"].includes(args[0] ?? ""))) {
    console.log(usage);
    return 0;
  }

  const [command, ...rest] = args;
  if (command === "help" || rest.some((arg) => arg === "--help" || arg === "-h")) {
    const topic = command === "help" ? rest[0] : command;
    const help = topic === undefined ? usage : commandHelp(topic);
    if (!help) throw new Error(`Unknown command ${JSON.stringify(topic)}. Use --help for usage.`);
    console.log(help);
    return 0;
  }
  if (command === "init") {
    const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { url: { type: "string" } } });
    if (positionals.length > 1) throw new Error("init takes at most one output path.");
    const task = values.url === undefined ? sampleTask() : starterTask(values.url);
    const path = resolve(positionals[0] ?? "agentpath.task.json");
    try {
      await writeFile(path, JSON.stringify(task, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (errorCode(error) === "EEXIST") throw new Error("The task file already exists. Choose another output path.");
      if (errorCode(error) === "ENOENT") throw new Error("The target directory does not exist. Create it or choose a different output path.");
      throw error;
    }
    const shown = displayPath(path);
    if (values.url !== undefined) {
      console.log(`Created ${shown} for ${values.url}\nNext:\n  1. List the roles, names and labels a step can target:  agentpath inspect ${JSON.stringify(values.url)}\n  2. Add steps and assertions (writing-tasks.md, shipped with the package), then:  agentpath run ${shown}`);
      return 0;
    }
    console.log(`Created ${shown}\nNext:\n  1. Start the sample site:  agentpath demo --site-port 4173\n  2. In another terminal:    agentpath run ${shown}`);
    return 0;
  }
  if (command === "doctor") return doctor(rest);
  if (command === "browser") return installBrowser(rest);
  if (command === "demo") return demo(rest);

  if (command === "studio") {
    const { values } = parseArgs({ args: rest, options: {
      port: { type: "string" }, workspace: { type: "string" }, "shutdown-on-stdin-close": { type: "boolean" },
    } });
    const port = portOption(values.port, studioPort);
    return withShutdown(async (signal) => {
      const { server, url } = await startStudio(values.workspace, port).catch((error: unknown) => {
        throw startupError(error);
      });
      try {
        console.log(`AgentPath Studio at ${url}\nPress Ctrl+C to stop Studio.`);
        await waitForShutdown(signal);
      } finally {
        await server.close();
      }
    }, values["shutdown-on-stdin-close"]);
  }

  if (command === "runs") return runsCommand(rest);
  if (command === "inspect") return inspectCommand(rest);
  if (command === "explain") return explainCommand(rest);
  if (command === "audit") return auditCommand(rest);
  if (command === "ledger") return ledgerCommand(rest);
  if (command === "watch") return watchCommand(rest);
  if (command === "mcp") return mcpCommand(rest);

  if (command === "report" || command === "compare") {
    const { positionals, values } = parseArgs({
      args: rest, allowPositionals: true,
      options: { "runs-dir": { type: "string" }, json: { type: "boolean" }, ...(command === "compare" ? { variants: { type: "boolean" } } : {}) },
    });
    const runs = new RunRepository(values["runs-dir"]);
    async function lookup(id: string) {
      if (!(await runs.ids()).includes(id)) throw new Error("Run not found.");
      return runs.detail(id);
    }
    const runId = (value: string | undefined) => {
      const parsed = runIdSchema.safeParse(value);
      if (!parsed.success) throw new Error(`${JSON.stringify(value)} is not a run ID. List runs with agentpath runs list.`);
      return parsed.data;
    };
    if (command === "report") {
      if (positionals.length !== 1) throw new Error("report requires one run ID.");
      const detail = await lookup(runId(positionals[0]));
      if (values.json) console.log(JSON.stringify(detail, null, 2));
      else for (const line of describeRun(detail)) console.log(line);
    } else {
      if (positionals.length !== 2) throw new Error("compare requires two run IDs.");
      const baseline = runId(positionals[0]);
      const candidate = runId(positionals[1]);
      const mode = values.variants ? "scenario-variants" : "same-task";
      await Promise.all([lookup(baseline), lookup(candidate)]);
      const [a, b] = await Promise.all([runs.comparisonDetail(baseline), runs.comparisonDetail(candidate)]);
      let comparison: ReturnType<typeof compareRuns>;
      try {
        comparison = compareRuns(a, b, mode);
      } catch (error) {
        if (mode === "same-task" && error instanceof Error && /scenario-variants/.test(error.message)) {
          throw new Error(`${error.message} Add --variants to compare two variants of a scenario.`);
        }
        throw error;
      }
      if (values.json) console.log(JSON.stringify(comparison, null, 2));
      else for (const line of describeComparison(comparison)) console.log(line);
    }
    return 0;
  }

  if (command !== "run") throw new Error(`Unknown command ${JSON.stringify(command)}. Use --help for usage.`);
  const { positionals, values } = parseArgs({
    args: rest, allowPositionals: true,
    options: {
      "runs-dir": { type: "string" }, json: { type: "boolean" }, "capture-text": { type: "boolean" },
      junit: { type: "string" }, summary: { type: "string" }, workers: { type: "string" },
    },
  });
  if (positionals.length === 0) throw new Error("run requires at least one task JSON path.");
  const workers = values.workers === undefined ? 1 : Number(values.workers);
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS || !/^\d+$/.test(values.workers ?? "1")) {
    throw new Error(`--workers must be a whole number from 1 to ${MAX_WORKERS}.`);
  }
  if (positionals.length > MAX_RUN_TASKS) throw new Error(`run accepts at most ${MAX_RUN_TASKS} task files.`);

  // Validate every task before any browser starts, so a typo in the last file fails fast.
  const tasks = await loadTaskFiles(positionals);

  const controller = new AbortController();
  const abort = () => controller.abort();
  let interrupted = 130;
  const terminate = () => {
    interrupted = 143;
    abort();
  };
  process.on("SIGINT", abort);
  process.on("SIGTERM", terminate);
  const entries: CiEntry[] = [];
  // A run that could not be recorded at all (for example a full disk) stops the batch, but the reports still
  // carry every verdict recorded before it.
  let runError: unknown;
  // Up to `workers` runs at a time, each with its own browser, sinkhole and run directory. A new run starts when any
  // run ends, unless a run could not be recorded or the batch was cancelled. Results are reported in file order.
  type Outcome = { stored: Awaited<ReturnType<typeof runTask>> } | { error: unknown };
  const started: Promise<Outcome>[] = [];
  const startNext = () => {
    if (started.length >= tasks.length || runError !== undefined || controller.signal.aborted) return;
    const { task } = tasks[started.length]!;
    started.push(runTask(task, {
      runsDirectory: values["runs-dir"],
      signal: controller.signal,
      captureText: values["capture-text"] === true,
    }).then((stored) => ({ stored }), (error: unknown) => {
      runError ??= error;
      return { error };
    }).finally(() => startNext()));
  };
  try {
    for (let worker = 0; worker < workers; worker++) startNext();
    for (let index = 0; index < started.length; index++) {
      const outcome = await started[index]!;
      if (!("stored" in outcome)) continue;
      const { file, task, document } = tasks[index]!;
      const { directory, result } = outcome.stored;
      const browser = await browserObservations(directory);
      const guidance = result.status === "failed" ? failureGuidance(task, result.failure, browser, document) : undefined;
      entries.push({ file, name: task.name, result, ...(guidance ? { guidance } : {}) });
      if (values.json) {
        console.log(JSON.stringify({
          ...(tasks.length > 1 ? { file } : {}),
          directory, result,
          ...(browser?.blockedHosts ? { blockedHosts: browser.blockedHosts } : {}),
          ...(browser?.failedRequests ? { failedRequests: browser.failedRequests } : {}),
          ...(guidance ? { guidance } : {}),
        }));
      } else {
        if (entries.length > 1) console.log("");
        // The runs directory as the user gave it (or the default), so output shows neither more nor less of the path than they typed.
        console.log(`${result.status.toUpperCase()} ${result.taskId} (${result.mode})\nArtifacts ${join(values["runs-dir"] ?? ".agentpath/runs", basename(directory))}`);
        if (result.status === "failed") {
          const { category, location, observed, expected } = result.failure;
          const where = location.phase === "startup" ? "startup" : `${location.phase} ${location.index + 1}`;
          const pointer = guidance?.taskPath ? ` (task file ${guidance.taskPath})` : "";
          console.log(`${category} at ${where}${pointer}\n${observed}\nExpected ${expected}`);
          const requested = requestedTarget(taskOperation(task, result.failure)?.target);
          if (requested) console.log(requested);
          const configured = configuredExpectation(task, result.failure);
          if (configured) console.log(configured);
          for (const line of failureFindings(result.failure, browser, guidance)) console.log(line);
          if (category === "BROWSER_ERROR" && location.phase === "startup") {
            console.log("Run agentpath doctor to diagnose Chromium startup. Install the managed browser with agentpath browser install.");
          }
          console.log(`Details: agentpath report ${result.runId}${values["runs-dir"] ? ` --runs-dir ${values["runs-dir"]}` : ""}`);
        }
      }
    }
  } finally {
    // Every started run is awaited above, so none is still writing its record when the reports are written.
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", terminate);
  }

  const passed = entries.filter((entry) => entry.result.status === "passed").length;
  const failed = entries.filter((entry) => entry.result.status === "failed").length;
  if (tasks.length > 1 && !values.json) {
    const notRun = tasks.length - entries.length;
    console.log(`\n${passed} passed, ${failed} failed${entries.length - passed - failed ? `, ${entries.length - passed - failed} cancelled` : ""}${notRun ? `, ${notRun} not run` : ""} of ${tasks.length} tasks`);
  }
  if (values.junit) await writeFile(values.junit, junitXml(entries));
  if (values.summary) await writeFile(values.summary, markdownSummary(entries), { flag: values.summary === process.env.GITHUB_STEP_SUMMARY ? "a" : "w" });
  if (runError) throw runError;
  if (controller.signal.aborted || entries.some((entry) => entry.result.status === "cancelled")) return interrupted;
  return failed ? 1 : 0;
}

async function browserObservations(directory: string): Promise<BrowserObservations | undefined> {
  try {
    const parsed = browserObservationsSchema.safeParse(JSON.parse(await readFile(join(directory, "browser-observations.json"), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const relations = {
  "same-name-other-role": "different role; same name, or one differing only in case, spacing or punctuation",
  "case-or-spacing": "differs in case, spacing or punctuation",
  "similar-name": "similar name",
  "accessible-name-matches-label": "accessible name equals the requested label",
  "visible-text-matches": "shows this text, but its accessible name is the quoted one",
} as const;

function where(location: Failure["location"]): string {
  return location.phase === "startup" ? "startup" : `${location.phase} ${location.index + 1}`;
}

/** A readable summary of a stored run; --json prints the full record. */
/** The target the failed operation asked for, as the task names it. */
function requestedTarget(target: GuidanceOperation["target"]): string | undefined {
  if (!target) return undefined;
  return target.by === "label" ? `Requested: the control labelled ${JSON.stringify(target.label)}`
    : `Requested: ${target.role}${target.name === undefined ? "" : ` named ${JSON.stringify(target.name)}`}`;
}

function describeRun(detail: RunDetail): string[] {
  const { summary, result } = detail;
  const lines = [`${summary.status.toUpperCase()} ${summary.taskId ?? "(unknown task)"}${summary.mode ? ` (${summary.mode})` : ""} · run ${summary.runId}`];
  if (summary.startedAt) lines.push(`Started ${summary.startedAt}${summary.durationMs !== undefined ? `, took ${summary.durationMs} ms` : ""}`);
  if (result) {
    // Totals come from the plan, so operations the run never reached still count.
    const count = (items: readonly { status: string }[], planned = items.length) => `${items.filter((item) => item.status === "passed").length} of ${Math.max(planned, items.length)} passed`;
    lines.push(`Steps: ${count(result.steps, detail.plan?.steps.length)}. Assertions: ${count(result.assertions, detail.plan?.assertions.length)}.`);
  }
  if (result?.status === "failed") {
    const { failure } = result;
    const guidance = guidanceFor(planOperation(detail.plan, failure), failure, detail.browserObservations);
    lines.push(`${failure.category} at ${where(failure.location)}${guidance.taskPath ? ` (task file ${guidance.taskPath})` : ""}`, failure.observed, `Expected ${failure.expected}`);
    const requested = requestedTarget(planOperation(detail.plan, failure)?.target);
    if (requested) lines.push(requested);
    lines.push(...failureFindings(failure, detail.browserObservations, guidance));
  }
  if (detail.evidenceAvailability?.integrity && !["consistent", "legacy"].includes(detail.evidenceAvailability.integrity)) {
    lines.push(`Integrity: ${detail.evidenceAvailability.integrity}. Check with agentpath runs verify ${summary.runId}.`);
  }
  lines.push(`Full record: agentpath report ${summary.runId} --json`);
  return lines;
}

/** A readable summary of a comparison; --json prints the full comparison. */
function describeComparison(comparison: ReturnType<typeof compareRuns>): string[] {
  const { summary, interpretation } = comparison;
  const lines = [`${interpretation.label}. ${interpretation.explanation}`,
    `Baseline ${summary.baselineRunId} ${summary.baselineStatus} → candidate ${summary.candidateRunId} ${summary.candidateStatus}`];
  if (summary.firstDivergence) {
    const { location, baseline, candidate } = summary.firstDivergence;
    lines.push(`First difference at ${where(location)}: ${baseline} → ${candidate}`);
  }
  if (comparison.durationDeltaMs) lines.push(`Duration change: ${comparison.durationDeltaMs > 0 ? "+" : ""}${comparison.durationDeltaMs} ms`);
  lines.push("Full comparison: add --json");
  return lines;
}

/** Recorded facts that help act on a failure. Page-provided names and hosts are quoted, never interpreted. */
function failureFindings(failure: Failure, browser?: BrowserObservations, guidance?: FailureGuidance): string[] {
  const lines: string[] = [];
  const { observation } = failure;
  if (observation.observedText !== undefined) {
    lines.push(`Observed text: ${JSON.stringify(observation.observedText)}${observation.observedTextTruncated ? " (truncated)" : ""}`);
  }
  if (observation.nearMatches?.length) {
    const options = observation.nearMatches.every((match) => match.role === "option");
    lines.push(options ? "Similar options in the control (not used; options match exactly):" : "Similar targets on the page (not used; names must match exactly):");
    for (const match of observation.nearMatches) lines.push(`  ${match.role} ${JSON.stringify(match.name)} — ${relations[match.relation]}`);
  }
  if (observation.nearMatchesWithheld) {
    const count = observation.nearMatchesWithheld;
    lines.push(`${count} similar ${count === 1 ? "target was" : "targets were"} not listed: input had been typed, and names the task does not use are withheld after input.`);
    lines.push("  Rerun with --capture-text on a test site to list them with typed values redacted.");
  }
  if (observation.nearMatchesRedacted) {
    const count = observation.nearMatchesRedacted;
    lines.push(`${count} similar ${count === 1 ? "target was" : "targets were"} not listed: ${count === 1 ? "its name contains" : "their names contain"} a value the task types. Text capture does not list ${count === 1 ? "it" : "them"} either.`);
  }
  if (observation.pageMessages?.length) {
    const captured = observation.pageMessages.some((message) => message.text !== undefined);
    lines.push("Messages visible at failure:");
    for (const message of observation.pageMessages) {
      lines.push(`  ${message.role} ${message.text !== undefined ? JSON.stringify(message.text) : `(text ${message.textState === "empty" ? "empty" : message.textState === "withheld" ? "withheld: it contained an input value" : "not captured"})`}`);
    }
    if (!captured && observation.pageMessages.some((message) => message.textState === "not-captured")) {
      lines.push("  Rerun with --capture-text on a test site to record message text.");
    }
  }
  if (observation.embeddedFrames) {
    lines.push(`The page had ${observation.embeddedFrames} embedded frame${observation.embeddedFrames === 1 ? "" : "s"} (iframe). Targets and text inside frames are not searched.`);
  }
  if (observation.disallowedHost !== undefined) lines.push(`Blocked destination host: ${JSON.stringify(observation.disallowedHost)}`);
  if (browser?.blockedHosts?.length) {
    const hosts = browser.blockedHosts.map(({ host, requests }) => `${JSON.stringify(host)} (${requests})`).join(", ");
    lines.push(`Blocked requests to hosts outside allowedHosts (not necessarily the cause): ${hosts}${browser.blockedHostsTruncated ? ", and more" : ""}`);
  }
  if (browser?.pageErrors || browser?.consoleErrors) {
    const counted = [browser.pageErrors ? `${browser.pageErrors} uncaught page error${browser.pageErrors === 1 ? "" : "s"}` : "",
      browser.consoleErrors ? `${browser.consoleErrors} console error${browser.consoleErrors === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
    lines.push(`The page reported ${counted} during the run (counted; messages are not recorded). Open the page in a browser's developer tools to read them.`);
  }
  if (browser?.failedRequests?.length) {
    lines.push("Failed requests to allowed hosts:");
    for (const entry of browser.failedRequests) {
      lines.push(`  ${entry.method} ${entry.host}${entry.path} → ${entry.status ?? "network error"} (${entry.resourceType}${entry.count > 1 ? `, ${entry.count} times` : ""})`);
    }
  }
  if (guidance?.findings.length) {
    lines.push("Diagnosis:");
    const label = { task: "points to the task", site: "points to the site", unclear: "fact" } as const;
    for (const finding of guidance.findings) lines.push(`  [${label[finding.pointsTo]}] ${finding.statement}`);
  }
  if (guidance?.suggestedChanges.length) {
    lines.push("Possible task changes (JSON Patch; not applied, each assumes the page is correct):");
    for (const change of guidance.suggestedChanges) {
      lines.push(`  ${JSON.stringify({ op: change.op, path: change.path, value: change.value })}`);
      lines.push(`    because ${change.because}`);
    }
  }
  if (failure.investigation) lines.push(`Next: ${failure.investigation}`);
  return lines;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const code = errorCode(error);
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" || code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
    const option = /'([^']+)'/.exec(error instanceof Error ? error.message : "")?.[1];
    console.error(`${code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? "Unknown option" : code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL" ? "Unexpected argument" : "Invalid value for"}${option ? ` ${option}` : ""}. See agentpath --help.`);
  } else if (["EROFS", "EACCES", "EPERM"].includes(code ?? "")) {
    console.error("Permission denied accessing the task or run storage. Choose a readable task and a writable workspace or --runs-dir.");
  } else {
    console.error(error instanceof Error ? error.message : "AgentPath could not complete the command.");
  }
  process.exitCode = 2;
}
