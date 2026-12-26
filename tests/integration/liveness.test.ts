import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { integrityReportSchema, runDetailSchema, runListSchema, runLivenessRecordSchema } from "../../packages/contracts/dist/index.js";
import { RunRepository } from "../../packages/core/dist/index.js";
import { createLocalApi } from "../../packages/server/dist/index.js";

// A gate holds the navigation open until the test releases it, so a run stays in progress deterministically.
const waiting: ServerResponse[] = [];
const arrivals: (() => void)[] = [];
const site = createServer((request, response) => {
  response.setHeader("content-type", "text/html; charset=utf-8");
  if (request.url !== "/gate") { response.end("<h1>Elsewhere</h1>"); return; }
  waiting.push(response);
  arrivals.shift()?.();
});
const cli = resolve("packages/cli/dist/main.js");
const headers = { host: "127.0.0.1:4317" };
let host: string;
let workspace: string;
let runs: string;
let taskPath: string;
const children: ChildProcess[] = [];

beforeAll(async () => {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  host = `127.0.0.1:${(site.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((done) => site.close(() => done())); });
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "agentpath-liveness-"));
  runs = join(workspace, ".agentpath/runs");
  taskPath = join(workspace, "gate.json");
  await writeFile(taskPath, JSON.stringify({
    schemaVersion: 1, id: "gated", name: "Gated task", goal: "Stay running until released", mode: "deterministic",
    baseUrl: `http://${host}`, allowedHosts: [host], browser: { timeoutMs: 30_000, runTimeoutMs: 60_000 },
    steps: [{ action: "navigate", url: "/gate" }],
    assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Released" } }],
  }));
});
afterEach(async () => {
  release();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      await exited;
    }
  }
  await rm(workspace, { recursive: true, force: true });
});

function release() {
  for (const response of waiting.splice(0)) response.end("<h1>Released</h1>");
}

function arrived(count = 1) {
  return Promise.all(Array.from({ length: count }, () => new Promise<void>((done) => arrivals.push(done))));
}

/** Starts `agentpath run` in its own process group so the group, including Chromium, can be terminated. */
function startCli() {
  const child = spawn(process.execPath, [cli, "run", taskPath, "--runs-dir", runs, "--json"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const exit = once(child, "exit").then(([code, signal]) => ({ code: code as number | null, signal: signal as NodeJS.Signals | null }));
  return { child, exit };
}

async function lease(id: string) {
  return runLivenessRecordSchema.parse(JSON.parse(await readFile(join(runs, id, "liveness.json"), "utf8")));
}

async function onlyRunning(api: ReturnType<typeof createLocalApi>, count = 1) {
  const list = runListSchema.parse((await api.inject({ url: "/api/runs?status=running", headers })).json());
  expect(list).toHaveLength(count);
  return list;
}

it("shows a CLI run to a separate Studio server, across a Studio restart, through completion", async () => {
  const gate = arrived();
  const { exit } = startCli();
  await gate;
  let api = createLocalApi({ workspace });
  try {
    const [running] = await onlyRunning(api);
    expect(running).toMatchObject({ taskId: "gated", status: "running", liveness: { state: "active", reason: "heartbeat-fresh" } });
    const id = running!.runId;
    expect(runDetailSchema.parse((await api.inject({ url: `/api/runs/${id}`, headers })).json()).summary.status).toBe("running");
    // Studio observes another process's run but never signals it.
    expect((await api.inject({ method: "POST", url: `/api/runs/${id}/cancel`, headers: { ...headers, "x-agentpath-client": "studio" } })).statusCode).toBe(409);

    await api.close();
    api = createLocalApi({ workspace });
    expect((await onlyRunning(api))[0]?.runId).toBe(id);

    release();
    expect(await exit).toEqual({ code: 0, signal: null });
    const detail = runDetailSchema.parse((await api.inject({ url: `/api/runs/${id}`, headers })).json());
    expect(detail.summary).toMatchObject({ status: "passed" });
    expect(detail.summary.liveness).toBeUndefined();
    expect((await lease(id)).state).toBe("released");
    expect(integrityReportSchema.parse((await api.inject({ url: `/api/runs/${id}/integrity`, headers })).json()).status).toBe("consistent");
  } finally {
    await api.close();
  }
}, 60_000);

it("finalizes explicit SIGINT and SIGTERM cancellation and releases the lease", async () => {
  const gate = arrived();
  const { child, exit } = startCli();
  await gate;
  const [running] = await new RunRepository(runs).scan();
  child.kill("SIGINT");
  // Without the cancellation handler, Playwright's SIGINT handler exited the process before the cancelled result was written.
  expect((await exit).code).toBe(130);
  const detail = await new RunRepository(runs).detail(running!.runId);
  expect(detail.summary.status).toBe("cancelled");
  expect(detail.result?.steps[0]?.status).toBe("cancelled");
  expect((await lease(running!.runId)).state).toBe("released");

  const again = arrived();
  const terminated = startCli();
  await again;
  const next = (await new RunRepository(runs).scan()).find((run) => run.status === "running")!;
  terminated.child.kill("SIGTERM");
  expect((await terminated.exit).code).toBe(143);
  expect((await new RunRepository(runs).detail(next.runId)).summary.status).toBe("cancelled");
}, 60_000);

it("leaves a distinguishable lease after process termination and reports abandonment only after expiry", async () => {
  const gate = arrived();
  const { child, exit } = startCli();
  await gate;
  const [running] = await new RunRepository(runs).scan();
  const id = running!.runId;
  process.kill(-child.pid!, "SIGKILL");
  expect((await exit).signal).toBe("SIGKILL");
  // Nothing in the terminated process group, including Chromium, survives.
  const survivors = await new Promise<string>((done) => execFile("pgrep", ["-g", String(child.pid)], (_error, stdout) => done(stdout.trim())));
  expect(survivors).toBe("");

  expect((await lease(id)).state).toBe("active");
  // Until the lease expires a reader cannot tell termination from a live run.
  expect((await new RunRepository(runs).detail(id)).summary.status).toBe("running");
  const later = new RunRepository(runs, { now: () => Date.now() + 60_000 });
  const detail = await later.detail(id);
  expect(detail.summary).toMatchObject({ status: "abandoned", liveness: { state: "abandoned", reason: "owner-exited" } });
  expect(detail.result).toBeUndefined();
  expect((await later.list({ status: ["abandoned"] })).runs.map((run) => run.runId)).toEqual([id]);
}, 60_000);

it("reports a suspended owner as stale, not crashed, and recovers when heartbeats resume", async () => {
  const gate = arrived();
  const { child, exit } = startCli();
  await gate;
  const [running] = await new RunRepository(runs).scan();
  const id = running!.runId;
  child.kill("SIGSTOP");
  const stopped = (await lease(id)).sequence;
  const later = new RunRepository(runs, { now: () => Date.now() + 60_000 });
  expect((await later.detail(id)).summary).toMatchObject({ status: "stale", liveness: { state: "stale", reason: "heartbeat-expired" } });

  child.kill("SIGCONT");
  const deadline = Date.now() + 15_000;
  while ((await lease(id)).sequence <= stopped) {
    if (Date.now() > deadline) throw new Error("The heartbeat did not resume.");
    await new Promise((done) => setTimeout(done, 100));
  }
  expect((await new RunRepository(runs).detail(id)).summary.status).toBe("running");
  release();
  expect((await exit).code).toBe(0);
  expect((await new RunRepository(runs).detail(id)).summary.status).toBe("passed");
}, 60_000);

it("tracks two independent concurrent CLI runs", async () => {
  const gates = arrived(2);
  const first = startCli();
  const second = startCli();
  await gates;
  const api = createLocalApi({ workspace });
  try {
    const running = await onlyRunning(api, 2);
    expect(new Set(running.map((run) => run.runId)).size).toBe(2);
    release();
    expect([(await first.exit).code, (await second.exit).code]).toEqual([0, 0]);
    const finished = runListSchema.parse((await api.inject({ url: "/api/runs", headers })).json());
    expect(finished.filter((run) => running.some((other) => other.runId === run.runId)).map((run) => run.status)).toEqual(["passed", "passed"]);
  } finally {
    await api.close();
  }
}, 60_000);
