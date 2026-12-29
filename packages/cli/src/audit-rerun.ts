// `agentpath audit --rerun` (docs/audit.md): runs the base version of each flagged test against the head build,
// next to the head version, with the project's own Playwright. This executes the project's tests, configuration and
// web server, as `npx playwright test` would; it is opt-in on the command line only.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync, unlinkSync } from "node:fs";
import { lstat, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve, sep } from "node:path";
import { auditReportSchema } from "@agentpath/contracts";
import type { AuditedTest, AuditReport, TestRerun } from "@agentpath/contracts";
import { classifyRerun, controlTestLine, isParameterised, MAX_SOURCE_BYTES, plainText, readTests, RERUN_COPY, rerunCopyName, rerunSide, runsSerially, tokenize, usesSnapshotFiles } from "@agentpath/core/gate";
import type { PlaywrightExplanation, RerunSideResult } from "@agentpath/core/gate";
import { git } from "./git.js";

export class RerunUsageError extends Error {}

export interface RerunOptions {
  /** A Playwright configuration file, relative to the working directory. Otherwise the nearest one above each test file. */
  config?: string;
  project?: string;
  timeoutMs: number;
}

const MAX_RERUN_TESTS = 50;
const RESULTS_LIMIT = 64 * 1024 * 1024;
const CONTEXT_LIMIT = 2 * 1024 * 1024;
const TRACE_LIMIT = 512 * 1024 * 1024;
const KILL_GRACE_MS = 5000;
const CONFIG_NAMES = ["playwright.config.ts", "playwright.config.mts", "playwright.config.cts", "playwright.config.js", "playwright.config.mjs", "playwright.config.cjs"];
const HOOK_TITLE = /^\[(beforeEach|afterEach|beforeAll|afterAll) \d+\]$/;
const HELPER_TITLE = /^\[helper .+\]$/;

/** `head` is the new version to run; `headHeld` marks one that exists but is kept out of the run (test.only). */
interface Planned { test: AuditedTest; copy: string; baseLine: number; control?: number; head?: { path: string; line: number }; headHeld?: boolean }
type Outcome = { rerun: TestRerun; direction?: AuditedTest["direction"] };

/** `git status` entries (tracked changes and untracked files, not ignored ones), keyed by path. */
async function treeState(root: string): Promise<Map<string, string>> {
  const fields = (await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0");
  const entries = new Map<string, string>();
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    if (field.length < 4) continue;
    entries.set(field.slice(3), field.slice(0, 2));
    if (field[0] === "R" || field[0] === "C") index++;
  }
  return entries;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

async function findConfig(root: string, from: string): Promise<string | undefined> {
  for (let directory = from; ; directory = dirname(directory)) {
    for (const name of CONFIG_NAMES) if (await exists(join(directory, name))) return join(directory, name);
    if (directory === root || dirname(directory) === directory || !directory.startsWith(root)) return undefined;
  }
}

/** The project's own Playwright command-line entry, resolved from the configuration's directory. */
function playwrightCli(configDirectory: string): string | undefined {
  const require = createRequire(join(configDirectory, "noop.js"));
  for (const name of ["playwright/package.json", "@playwright/test/package.json"]) {
    try { return join(dirname(require.resolve(name)), "cli.js"); } catch { /* try the next */ }
  }
  return undefined;
}

/**
 * Runs Playwright in its own process group. On timeout the group gets SIGINT, the signal Playwright cleans up on (it
 * ends its web server, which runs in a group of its own; SIGTERM would leave it running), then SIGKILL.
 */
function runPlaywright(cli: string, args: string[], cwd: string, resultsFile: string, timeoutMs: number, track: (child?: ChildProcess) => void): Promise<boolean> {
  return new Promise((done) => {
    const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: resultsFile, PLAYWRIGHT_JSON_OUTPUT_NAME: resultsFile };
    const child = spawn(process.execPath, [cli, ...args], { cwd, env, detached: process.platform !== "win32", stdio: "ignore" });
    track(child);
    let timedOut = false;
    const signal = (name: NodeJS.Signals) => {
      try { if (process.platform === "win32") child.kill(name); else process.kill(-child.pid!, name); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signal("SIGINT");
      setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS).unref();
    }, Math.max(1, timeoutMs));
    const finish = () => {
      clearTimeout(timer);
      // Anything the run left in its own group (a web server, a browser) is ended with it.
      signal("SIGTERM");
      track(undefined);
      done(timedOut);
    };
    child.once("exit", finish);
    child.once("error", finish);
  });
}

interface JsonTest { projectName?: unknown; status?: unknown; results?: unknown }
interface JsonSpec { file?: unknown; line?: unknown; tests?: unknown }
interface JsonSuite { specs?: unknown; suites?: unknown }

type Results = Map<string, Map<string, RerunSideResult>>;

/**
 * Per test location (`realpath:line`), per project: the side result. Failed results are read with explain's engine.
 * `loadErrors` says Playwright reported errors outside any test, such as a file that could not be imported.
 */
async function readResults(resultsFile: string, outputDirectory: string): Promise<{ results: Results; loadErrors: boolean }> {
  const results: Results = new Map();
  let parsed: { config?: { rootDir?: unknown }; suites?: unknown; errors?: unknown };
  try {
    if ((await lstat(resultsFile)).size > RESULTS_LIMIT) return { results, loadErrors: false };
    parsed = JSON.parse(await readFile(resultsFile, "utf8")) as typeof parsed;
  } catch {
    return { results, loadErrors: false };
  }
  const loadErrors = Array.isArray(parsed.errors) && parsed.errors.length > 0;
  const rootDir = typeof parsed.config?.rootDir === "string" ? parsed.config.rootDir : undefined;
  if (!rootDir) return { results, loadErrors };
  const inside = (path: unknown): path is string => typeof path === "string" && resolve(path).startsWith(outputDirectory + sep);
  const pending: unknown[] = Array.isArray(parsed.suites) ? [...parsed.suites] : [];
  for (let visited = 0; pending.length && visited < 100_000; visited++) {
    const suite = pending.pop() as JsonSuite;
    if (!suite || typeof suite !== "object") continue;
    if (Array.isArray(suite.suites)) pending.push(...suite.suites);
    for (const spec of Array.isArray(suite.specs) ? suite.specs as JsonSpec[] : []) {
      if (typeof spec?.file !== "string" || typeof spec.line !== "number" || !Array.isArray(spec.tests)) continue;
      const file = await realpath(resolve(rootDir, spec.file)).catch(() => resolve(rootDir, spec.file as string));
      const key = `${file}:${spec.line}`;
      for (const test of spec.tests as JsonTest[]) {
        const runs = Array.isArray(test?.results) ? test.results as { status?: unknown; attachments?: unknown }[] : [];
        const last = runs.at(-1);
        const outcome = typeof test?.status === "string" ? test.status : "";
        let explanation: PlaywrightExplanation | undefined;
        if (outcome === "unexpected" && last) {
          const attachments = Array.isArray(last.attachments) ? last.attachments as { name?: unknown; path?: unknown }[] : [];
          const context = attachments.find((entry) => entry?.name === "error-context")?.path;
          const trace = attachments.find((entry) => entry?.name === "trace")?.path;
          if (inside(context)) {
            try {
              if ((await lstat(context)).size <= CONTEXT_LIMIT) {
                let traceBytes: Buffer | "unreadable" | undefined;
                if (inside(trace)) traceBytes = (await lstat(trace)).size > TRACE_LIMIT ? "unreadable" : await readFile(trace);
                // Reading Playwright's output loads its error classes: only a rerun that failed needs it.
                const { explainFailedTest } = await import("@agentpath/core/explain");
                explanation = explainFailedTest(dirname(context), await readFile(context, "utf8"), traceBytes);
              }
            } catch { /* unread: the failure stays outside a locator or assertion */ }
          }
        }
        const side = rerunSide(outcome, typeof last?.status === "string" ? last.status : "", explanation);
        const project = typeof test?.projectName === "string" ? test.projectName : "";
        if (!results.has(key)) results.set(key, new Map());
        // A repeated run (--repeat-each) lists one entry per repeat: a failure at the page outranks the others.
        const previous = results.get(key)!.get(project);
        if (!previous || sideRank(side) > sideRank(previous)) results.get(key)!.set(project, side);
      }
    }
  }
  return { results, loadErrors };
}

const sideRank = (side: RerunSideResult) => side.status === "failed" ? (side.pageFailure ? 3 : 2) : side.status === "passed" ? 1 : 0;
/** How many more times the old version of a weakened test runs after it passed once. */
const REPEATS = 3;

/** Playwright reads each path argument as a regular expression, so a literal path is escaped. */
const target = (path: string, line: number) => `${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:${line}`;

const notRerun = (reason: string, old: TestRerun["old"] = "not-run", newSide: TestRerun["new"] = "not-run"): Outcome =>
  ({ rerun: { outcome: "inconclusive", old, new: newSide, reason } });

/**
 * Reruns the flagged tests of a static report and returns the report with `rerun` (and `direction` where the change
 * was needed) on each flagged test. Copies are removed in every case; git status is compared before and after.
 */
export async function rerunAudit(cwd: string, report: AuditReport, options: RerunOptions): Promise<AuditReport> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  if ((await git(root, ["rev-parse", "HEAD"])).trim() !== report.head) {
    throw new RerunUsageError("--rerun runs the tests in this checkout, so the checkout must be at --head. Check it out first, or leave --head out.");
  }
  if ((await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=no"])).length) {
    throw new RerunUsageError("--rerun needs a checkout without changes to tracked files, so that the build under test is --head.");
  }
  const before = await treeState(root);
  const stale = [...before.keys()].filter((path) => RERUN_COPY.test(path));
  if (stale.length) throw new RerunUsageError(`Remove the copies an earlier rerun left behind first: ${stale.slice(0, 10).map(plainText).join(", ")}.`);
  const config = options.config ? resolve(cwd, options.config) : undefined;
  if (config && !(await exists(config))) throw new RerunUsageError(`--config ${JSON.stringify(options.config)} does not exist.`);

  const outcomes = new Map<AuditedTest, Outcome>();
  const planned: Planned[] = [];
  const copies: string[] = [];
  const baseSources = new Map<string, string | undefined>();
  const headOnly = new Map<string, boolean>();
  let count = 0;
  for (const file of report.files) {
    if (file.unreadable) continue;
    const basePath = file.previousPath ?? file.path;
    for (const test of file.tests) {
      if (!test.findings.some((finding) => finding.effect !== "neutral")) continue;
      // A Vitest or Jest test read with --unit: the rerun runs Playwright only.
      if (file.runner) { outcomes.set(test, notRerun(`The rerun runs Playwright tests only; this ${file.runner === "vitest" ? "Vitest" : "Jest"} test was read from source only.`)); continue; }
      // test.only focuses the whole Playwright run, so it cannot run beside the others; --fail-on-change-needed fails on it.
      if (test.findings.some((finding) => finding.kind === "only-added")) {
        outcomes.set(test, { rerun: { outcome: "not-applicable", old: "not-run", new: "not-run", reason: "test.only focuses the whole Playwright run, so it is not rerun beside other tests." } });
        continue;
      }
      if (HOOK_TITLE.test(test.title.at(-1)!)) { outcomes.set(test, notRerun("A hook cannot be rerun on its own; rerun the tests it covers.")); continue; }
      if (HELPER_TITLE.test(test.title.at(-1)!)) { outcomes.set(test, notRerun("A helper cannot be rerun on its own, and a test that calls it runs the new version of it.")); continue; }
      if (!test.baseLine) { outcomes.set(test, { rerun: { outcome: "not-applicable", old: "absent", new: "not-run", reason: "A new test has no old version." } }); continue; }
      if (++count > MAX_RERUN_TESTS) { outcomes.set(test, notRerun(`More than ${MAX_RERUN_TESTS} tests were flagged; this one was not rerun.`)); continue; }
      if (!baseSources.has(basePath)) {
        const source = await git(root, ["cat-file", "blob", `${report.base}:${basePath}`]).catch(() => undefined);
        baseSources.set(basePath, source !== undefined && Buffer.byteLength(source) <= MAX_SOURCE_BYTES ? source : undefined);
      }
      const source = baseSources.get(basePath);
      if (source === undefined) { outcomes.set(test, notRerun("The old version could not be read again.")); continue; }
      const read = readTests(source);
      if (isParameterised(read, test.baseLine)) { outcomes.set(test, notRerun("The test's title is built when the tests run, so its line may stand for several tests; it is not rerun on its own.")); continue; }
      if ([...read.tests, ...read.parameterised].some((entry) => entry.modifiers.has("only"))) { outcomes.set(test, notRerun("The old file marks a test only, which would focus the whole run.")); continue; }
      if (runsSerially(tokenize(source))) { outcomes.set(test, notRerun("The old file runs tests in serial mode, so one test cannot be rerun on its own.")); continue; }
      if (usesSnapshotFiles(read, test.baseLine)) { outcomes.set(test, notRerun("The old version compares snapshot files, which are found by the test file's name, so a copy cannot use them.")); continue; }
      const directory = join(root, ...posix.dirname(basePath).split("/"));
      if (!(await exists(directory))) { outcomes.set(test, notRerun("The old version's directory does not exist at head.")); continue; }
      if (file.status !== "deleted" && !headOnly.has(file.path)) {
        const current = await git(root, ["cat-file", "blob", `${report.head}:${file.path}`]).catch(() => "");
        headOnly.set(file.path, Buffer.byteLength(current) > MAX_SOURCE_BYTES || (() => { try { const now = readTests(current); return [...now.tests, ...now.parameterised].some((entry) => entry.modifiers.has("only")); } catch { return true; } })());
      }
      // A head file with test.only would focus the run on itself: its tests' new versions are not run.
      const atHead = file.status !== "deleted" && test.headLine !== undefined;
      const head = atHead && !headOnly.get(file.path) ? { path: join(root, ...file.path.split("/")), line: test.headLine! } : undefined;
      const control = controlTestLine(read, new Set(file.tests.flatMap((entry) => entry.baseLine ? [entry.baseLine] : [])));
      planned.push({ test, copy: basePath, baseLine: test.baseLine, ...(control ? { control } : {}), ...(head ? { head } : atHead ? { headHeld: true } : {}) });
    }
  }

  let child: ChildProcess | undefined;
  const output = await mkdtemp(join(tmpdir(), "agentpath-rerun-"));
  const cleanup = () => {
    for (const copy of copies) { try { unlinkSync(copy); } catch { /* already gone */ } }
    // The output holds traces of the pages; it goes with the copies, also on Ctrl-C.
    try { rmSync(output, { recursive: true, force: true }); } catch { /* best effort */ }
    // SIGINT lets Playwright end its web server and browsers after this process has gone.
    if (child?.pid) { try { if (process.platform === "win32") child.kill("SIGINT"); else process.kill(-child.pid, "SIGINT"); } catch { /* gone */ } }
  };
  const onSignal = (signal: NodeJS.Signals) => { cleanup(); process.exit(signal === "SIGINT" ? 130 : 143); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const deadline = Date.now() + options.timeoutMs;
  let timedOut = false;
  try {
    // One copy per base file, written beside it with exclusive creation; never over an existing file.
    const copyOf = new Map<string, string>();
    for (const entry of planned) {
      if (!copyOf.has(entry.copy)) {
        const name = rerunCopyName(posix.basename(entry.copy), randomBytes(4).toString("hex"))!;
        const path = join(root, ...posix.dirname(entry.copy).split("/"), name);
        await writeFile(path, baseSources.get(entry.copy)!, { flag: "wx" });
        copies.push(path);
        copyOf.set(entry.copy, await realpath(path));
      }
      entry.copy = copyOf.get(entry.copy)!;
    }
    // Group by configuration: the nearest playwright.config above the copy, unless --config was given.
    const groups = new Map<string, Planned[]>();
    for (const entry of planned) {
      const found = config ?? await findConfig(root, dirname(entry.copy));
      if (!found) { outcomes.set(entry.test, notRerun("No playwright.config was found above the test file. Pass --config.")); continue; }
      if (!groups.has(found)) groups.set(found, []);
      groups.get(found)!.push(entry);
    }
    let run = 0;
    for (const [configFile, entries] of groups) {
      const cli = playwrightCli(dirname(configFile));
      if (!cli) { for (const entry of entries) outcomes.set(entry.test, notRerun("Playwright is not installed for this configuration.")); continue; }
      const common = ["--config", configFile, "--reporter=json", "--retries=0", "--trace=retain-on-failure", "--update-snapshots=none", ...(options.project ? ["--project", options.project] : [])];
      const once = async (targets: string[], extra: string[] = []) => {
        const resultsFile = join(output, `results-${++run}.json`);
        const directory = join(output, `run-${run}`);
        timedOut = (await runPlaywright(cli, ["test", ...new Set(targets), ...common, ...extra, `--output=${directory}`], dirname(configFile), resultsFile, deadline - Date.now(), (value) => { child = value; })) || timedOut;
        return readResults(resultsFile, directory);
      };
      // Head files by their real path, as Playwright's results name them.
      const headFile = new Map<Planned, string>();
      for (const entry of entries) if (entry.head) headFile.set(entry, await realpath(entry.head.path).catch(() => entry.head!.path));
      const headKey = (entry: Planned) => `${headFile.get(entry)}:${entry.head!.line}`;
      const targetsOf = (group: Planned[]) => [
        ...group.flatMap((entry) => [target(entry.copy, entry.baseLine), ...(entry.control ? [target(entry.copy, entry.control)] : [])]),
        ...group.flatMap((entry) => entry.head ? [target(headFile.get(entry)!, entry.head.line)] : []),
      ];
      const combined = timedOut ? { results: new Map() as Results, loadErrors: false } : await once(targetsOf(entries));
      const first = combined.results;
      // A file Playwright cannot load stops the whole run, so each copy left without results is run on its own.
      const unloaded = new Set<string>();
      if (combined.loadErrors) {
        for (const copy of new Set(entries.filter((entry) => !first.has(`${entry.copy}:${entry.baseLine}`)).map((entry) => entry.copy))) {
          if (timedOut) break;
          const alone = await once(targetsOf(entries.filter((entry) => entry.copy === copy)));
          for (const [key, value] of alone.results) first.set(key, value);
          if (alone.loadErrors) unloaded.add(copy);
        }
      }
      // A failure counts only once a second run of the old version fails the same way.
      const failed = entries.filter((entry) => [...(first.get(`${entry.copy}:${entry.baseLine}`)?.values() ?? [])].some((side) => side.status === "failed" && side.pageFailure));
      const confirm = failed.length && !timedOut ? (await once(failed.map((entry) => target(entry.copy, entry.baseLine)))).results : new Map() as Results;
      // A weakened test whose old version passed is run again: one pass does not show a failure the product shows only
      // some of the time is gone, and a weakening (a retry, a skip) is what hides one.
      const steady = entries.filter((entry) => entry.test.findings.some((finding) => finding.effect === "weakens")
        && [...(first.get(`${entry.copy}:${entry.baseLine}`)?.values() ?? [])].some((side) => side.status === "passed"));
      const repeated = steady.length && !timedOut ? (await once(steady.map((entry) => target(entry.copy, entry.baseLine)), [`--repeat-each=${REPEATS}`])).results : new Map() as Results;
      for (const entry of entries) {
        if (timedOut && !first.size) { outcomes.set(entry.test, notRerun("The rerun ran out of time.")); continue; }
        const old = first.get(`${entry.copy}:${entry.baseLine}`) ?? new Map();
        if (!old.size && unloaded.has(entry.copy)) { outcomes.set(entry.test, notRerun("Playwright could not load the old version or found no test in it: an import it uses may have changed at head, or testMatch or testIgnore may exclude the copy.")); continue; }
        const head = entry.head ? first.get(headKey(entry)) ?? new Map() : entry.headHeld ? new Map() : "absent" as const;
        const control = entry.control ? first.get(`${entry.copy}:${entry.control}`) : undefined;
        outcomes.set(entry.test, classifyRerun(old, confirm.get(`${entry.copy}:${entry.baseLine}`) ?? new Map(), head, control ?? new Map(), repeated.get(`${entry.copy}:${entry.baseLine}`) ?? new Map()));
      }
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    cleanup();
  }
  const after = await treeState(root);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
  const files = report.files.map((file) => ({ ...file, tests: file.tests.map((test) => {
    const outcome = outcomes.get(test);
    return outcome ? { ...test, rerun: outcome.rerun, ...(outcome.direction ? { direction: outcome.direction } : {}) } : test;
  }) }));
  return auditReportSchema.parse({ ...report, files, rerun: { treeChanged: changed.slice(0, 200).map((path) => plainText(path).slice(0, 2000)), timedOut } });
}
