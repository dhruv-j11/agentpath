import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Task, WatchRound } from "../../packages/contracts/dist/index.js";
import { taskSchema, watchRoundSchema } from "../../packages/contracts/dist/index.js";
import { applyRound, runTask, watchTasks } from "../../packages/core/dist/index.js";
import { parseInterval } from "../../packages/cli/dist/watch.js";

// `agentpath watch` against a local site whose page changes between rounds, in real Chromium.
const exec = promisify(execFile);
let healthy = true;
let serverError = false;
const site = createServer((request, response) => {
  if (request.url === "/api") {
    response.statusCode = serverError ? 500 : 200;
    response.end("{}");
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  if (request.url === "/app") {
    response.end(`<!doctype html><title>App</title><main><h1>Loading</h1></main><script>
      fetch("/api").then((r) => { document.querySelector("h1").textContent = r.ok ? "Ready" : "Something went wrong"; });</script>`);
    return;
  }
  response.end(`<!doctype html><title>Status</title><h1>${healthy ? "Ready" : "Down for maintenance"}</h1>`);
});
let host = "";
let scratch = "";

beforeAll(async () => {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  host = `127.0.0.1:${(site.address() as AddressInfo).port}`;
  await mkdir(resolve(".agentpath"), { recursive: true });
  scratch = await mkdtemp(join(resolve(".agentpath"), "watch-"));
});

afterAll(async () => {
  site.closeAllConnections();
  site.close();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

const task = (id: string, path = "/") => taskSchema.parse({
  schemaVersion: 1, id, name: id, mode: "deterministic", goal: "The status page is ready.",
  baseUrl: `http://${host}`, allowedHosts: [host], browser: { timeoutMs: 1_000 },
  steps: [{ action: "navigate", url: path }],
  assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Ready" } }],
}) as Task;

async function watch(directory: string, rounds: number, between: (round: number) => void = () => {}, path = "/") {
  const seen: WatchRound[] = [];
  await watchTasks([{ file: "status.json", task: task("status", path) }], {
    statePath: join(directory, "watch-state.json"), runsDirectory: join(directory, "runs"), everyMs: 1_000, rounds,
    onRound: (round) => { seen.push(watchRoundSchema.parse(round)); between(round.round); },
  });
  return seen;
}

const watchApi = (directory: string, rounds: number, between: (round: number) => void) => watch(directory, rounds, between, "/app");

describe("agentpath watch", () => {
  it("alerts once on a transition, never on a repeat, and keeps its state between invocations", async () => {
    const directory = join(scratch, "transitions");
    healthy = true;
    // Rounds 1 and 2 pass; the site goes down after round 2, so round 3 fails.
    const first = await watch(directory, 3, (round) => { if (round === 2) healthy = false; });
    expect(first.map((round) => round.tasks[0]!.status)).toEqual(["passed", "passed", "failed"]);
    expect(first[0]!.state).toBe("new");
    expect(first.map((round) => round.alerts.length)).toEqual([0, 0, 1]);
    expect(first[2]!.alerts[0]).toMatchObject({ taskId: "status", from: "passed", to: "failed", category: "ASSERTION_FAILED",
      runId: first[2]!.tasks[0]!.runId, previousRunId: first[1]!.tasks[0]!.runId });

    // A new invocation reads the stored state: still failing is not an alert, recovery is.
    const second = await watch(directory, 2, () => { healthy = true; });
    expect(second[0]).toMatchObject({ state: "read", alerts: [] });
    expect(second[1]!.alerts).toEqual([expect.objectContaining({ from: "failed", to: "passed" })]);
  }, 60_000);

  it("rebuilds an unreadable state file from run directories instead of failing", async () => {
    const directory = join(scratch, "unreadable");
    healthy = true;
    await watch(directory, 1);
    await writeFile(join(directory, "watch-state.json"), "{ not json");
    healthy = false;
    const rounds = await watch(directory, 1);
    // The previous passed verdict came from the run directory, so the failure is a transition.
    expect(rounds[0]).toMatchObject({ state: "rebuilt-unreadable", alerts: [expect.objectContaining({ from: "passed", to: "failed" })] });
    expect(JSON.parse(await readFile(join(directory, "watch-state.json"), "utf8"))).toMatchObject({ schemaVersion: 1, tasks: { status: { verdict: "failed" } } });
    // An unknown schema version is unreadable too, never guessed at.
    await writeFile(join(directory, "watch-state.json"), JSON.stringify({ schemaVersion: 2, tasks: {} }));
    healthy = true;
    const again = await watch(directory, 1);
    expect(again[0]).toMatchObject({ state: "rebuilt-unreadable", alerts: [expect.objectContaining({ from: "failed", to: "passed" })] });
  }, 60_000);

  it("takes the previous verdict from run directories when there is no state file", async () => {
    const directory = join(scratch, "rebuilt");
    healthy = true;
    // A run of the same task ID outside watch, such as agentpath run, counts as the previous verdict.
    await runTask(task("status"), { runsDirectory: join(directory, "runs") });
    healthy = false;
    const rounds = await watch(directory, 1);
    expect(rounds[0]).toMatchObject({ state: "rebuilt", alerts: [expect.objectContaining({ from: "passed", to: "failed" })] });
  }, 60_000);

  it("stops on an interrupt during the wait without printing a partial round", async () => {
    const directory = join(scratch, "interrupt");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "status.json");
    await writeFile(file, JSON.stringify(task("status")));
    healthy = true;
    const child = spawn(process.execPath, [resolve("packages/cli/bin/agentpath.js"), "watch", file, "--every", "1h", "--json",
      "--runs-dir", join(directory, "runs")], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("\n")) child.kill("SIGINT");
    });
    const [code] = await once(child, "exit") as [number | null];
    expect(code).toBe(130);
    expect(stdout.trim().split("\n").map((line) => watchRoundSchema.parse(JSON.parse(line)).round)).toEqual([1]);
  }, 60_000);

  it("reports a browser that cannot start as not checked, never as a verdict or an alert", async () => {
    const directory = join(scratch, "infrastructure");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "status.json");
    await writeFile(file, JSON.stringify(task("status")));
    const cli = async (env: NodeJS.ProcessEnv = {}, json = true) => (await exec(process.execPath, [resolve("packages/cli/bin/agentpath.js"), "watch", file,
      "--every", "1s", "--rounds", "1", ...(json ? ["--json"] : []), "--runs-dir", join(directory, "runs")], { timeout: 60_000, env: { ...process.env, ...env } })).stdout;
    const round = async (env: NodeJS.ProcessEnv = {}) => watchRoundSchema.parse(JSON.parse((await cli(env)).trim()));
    // Playwright finds no browser here, so the run fails at startup without reaching the site.
    const broken = { PLAYWRIGHT_BROWSERS_PATH: join(directory, "no-browsers") };
    healthy = true;
    expect((await round()).tasks[0]).toMatchObject({ status: "passed" });
    const down = await round(broken);
    expect(down.tasks[0]).toMatchObject({ status: "failed", category: "BROWSER_ERROR", infrastructure: true });
    expect(down.tasks[0]!.evidence).toBeUndefined();
    expect(down.alerts).toEqual([]);
    expect(JSON.parse(await readFile(join(directory, "watch-state.json"), "utf8")).tasks.status.verdict).toBe("passed");
    expect(await cli(broken, false)).toMatch(/0 passed, 0 failed, 1 not checked, no change\nNOT CHECKED status: the browser could not start/);
    // A rebuild from run directories skips the startup failures too, so the site going down is still one alert.
    await rm(join(directory, "watch-state.json"));
    healthy = false;
    const changed = await round();
    expect(changed).toMatchObject({ state: "rebuilt", alerts: [expect.objectContaining({ from: "passed", to: "failed", category: "ASSERTION_FAILED" })] });
    expect(changed.alerts[0]!.evidence).toBe(changed.tasks[0]!.evidence);
    expect(["task", "site", "unclear"]).toContain(changed.alerts[0]!.evidence);
  }, 90_000);

  it("says in an alert when the recorded evidence points to the site", async () => {
    const directory = join(scratch, "site-evidence");
    healthy = true;
    serverError = false;
    // The page loads, but the API it needs returns 500 after round 1: a failed request to an allowed host points to the site.
    const rounds = await watchApi(directory, 2, (round) => { if (round === 1) serverError = true; });
    serverError = false;
    expect(rounds[1]!.alerts).toEqual([expect.objectContaining({ from: "passed", to: "failed", evidence: "site" })]);
  }, 60_000);

  it("keeps watching when a run cannot be recorded, and reports it as not run", async () => {
    const directory = join(scratch, "not-run");
    const runs = join(directory, "runs");
    healthy = true;
    // After round 1 the runs directory becomes read-only, so round 2 cannot record its run.
    const rounds = await watch(directory, 3, (round) => {
      if (round === 1) void chmod(runs, 0o500);
      if (round === 2) void chmod(runs, 0o700);
    });
    expect(rounds[1]).toMatchObject({ tasks: [], alerts: [], notRun: [{ taskId: "status", reason: expect.stringMatching(/could not be recorded/) }] });
    expect(rounds[2]).toMatchObject({ alerts: [], tasks: [expect.objectContaining({ status: "passed" })] });
    expect(rounds[2]!.notRun).toBeUndefined();
  }, 60_000);

  it("prints one JSON line per round from the CLI", async () => {
    const directory = join(scratch, "cli");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "status.json");
    await writeFile(file, JSON.stringify(task("status")));
    healthy = true;
    const { stdout } = await exec(process.execPath, [resolve("packages/cli/bin/agentpath.js"), "watch", file, "--every", "1s", "--rounds", "2",
      "--json", "--runs-dir", join(directory, "runs")], { timeout: 60_000 });
    const lines = stdout.trim().split("\n").map((line) => watchRoundSchema.parse(JSON.parse(line)));
    expect(lines.map((round) => round.round)).toEqual([1, 2]);
    expect(lines.every((round) => round.alerts.length === 0)).toBe(true);
    // The default state file sits next to the runs directory.
    expect(JSON.parse(await readFile(join(directory, "watch-state.json"), "utf8")).tasks.status.verdict).toBe("passed");
  }, 60_000);
});

describe("watch rules", () => {
  const passed = (runId: string) => ({ status: "passed", taskId: "a", runId }) as never;
  const cancelled = (runId: string) => ({ status: "cancelled", taskId: "a", runId }) as never;
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

  it("treats a first verdict as a baseline and a cancelled run as no verdict", () => {
    const empty = { schemaVersion: 1 as const, tasks: {} };
    const first = applyRound(empty, [passed(id(1))], "2026-12-03T00:00:00.000Z");
    expect(first.alerts).toEqual([]);
    const skipped = applyRound(first.state, [cancelled(id(2))], "2026-12-03T00:01:00.000Z");
    expect(skipped).toEqual({ state: first.state, alerts: [] });
  });

  it("does not alert on a new failure category while a task keeps failing", () => {
    const failed = (runId: string, category: string) => ({ status: "failed", taskId: "a", runId, failure: { category, location: { phase: "assertion", index: 0 } } }) as never;
    const start = applyRound({ schemaVersion: 1, tasks: {} }, [failed(id(1), "TARGET_NOT_FOUND")], "2026-12-03T00:00:00.000Z");
    expect(applyRound(start.state, [failed(id(2), "NAVIGATION_FAILURE")], "2026-12-03T00:01:00.000Z").alerts).toEqual([]);
  });

  it("accepts intervals from one second to a week", () => {
    expect(parseInterval("30s")).toBe(30_000);
    expect(parseInterval("10m")).toBe(600_000);
    expect(parseInterval("2h")).toBe(7_200_000);
    for (const bad of ["0s", "500ms", "10", "169h", "1d", "-1m"]) expect(() => parseInterval(bad), bad).toThrow();
  });
});
