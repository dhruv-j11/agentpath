import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createDemoServer } from "../../apps/demo-site/dist/site.js";
import {
  accessibilitySnapshotSchema, detailedComparisonSchema, healthSchema, runDetailSchema, runEventsSchema,
  runListSchema, runSummarySchema, taskSchema,
} from "../../packages/contracts/dist/index.js";
import type { Task } from "../../packages/contracts/dist/index.js";
import { createLocalApi } from "../../packages/server/dist/index.js";

const demo = createDemoServer();
const mutate = { host: "127.0.0.1:4317", "x-agentpath-client": "studio" };
const headers = { host: mutate.host };
let api: ReturnType<typeof createLocalApi>;
let workspace: string;
let baseUrl: string;

beforeAll(async () => {
  demo.listen(0, "127.0.0.1");
  await once(demo, "listening");
  baseUrl = `http://127.0.0.1:${(demo.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((done) => demo.close(() => done())); });
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "agentpath-api-"));
  api = createLocalApi({ workspace });
});
afterEach(async () => {
  await api.close();
  await rm(workspace, { recursive: true, force: true });
});

async function example(name: string) {
  const task = JSON.parse(await readFile(new URL(`../../examples/tasks/${name}.json`, import.meta.url), "utf8"));
  return taskSchema.parse({ ...task, baseUrl, allowedHosts: [new URL(baseUrl).host] });
}

async function save(task: Task) {
  const response = await api.inject({ method: "POST", url: "/api/tasks", payload: task, headers: mutate });
  expect(response.statusCode, response.body).toBe(201);
}

async function start(task: Task) {
  await save(task);
  const response = await api.inject({ method: "POST", url: "/api/runs", payload: { taskId: task.id }, headers: mutate });
  expect(response.statusCode, response.body).toBe(202);
  return runSummarySchema.parse(response.json()).runId;
}

async function finalize(id: string, status: string) {
  await expect.poll(async () => {
    const body = await api.inject({ url: `/api/runs/${id}`, headers });
    return runDetailSchema.parse(body.json()).summary.status;
  }, { timeout: 15_000, interval: 120 }).toBe(status);
  return runDetailSchema.parse((await api.inject({ url: `/api/runs/${id}`, headers })).json());
}

it("requires a loopback Host, same Origin, fetch metadata, and a mutation header", async () => {
  for (const rejected of [
    { host: "localhost:4317" },
    { host: "attacker.invalid" },
    { ...headers, origin: "http://127.0.0.1:4173" },
    { ...headers, origin: "null" },
    { ...headers, "sec-fetch-site": "same-site" },
    { ...headers, "sec-fetch-site": "cross-site" },
  ]) expect((await api.inject({ url: "/api/health", headers: rejected })).statusCode).toBe(403);
  // A Studio page opened at localhost goes to the fixed loopback address; other hosts are refused.
  const studio = createLocalApi({ workspace, studioDirectory: resolve("apps/studio/dist") });
  try {
    const typed = await studio.inject({ url: "/", headers: { host: "localhost:4317" } });
    expect([typed.statusCode, typed.headers.location]).toEqual([307, "http://127.0.0.1:4317/"]);
    expect((await studio.inject({ url: "/", headers: { host: "attacker.invalid" } })).statusCode).toBe(403);
    expect((await studio.inject({ url: "/", headers: { host: "localhost:9999" } })).statusCode).toBe(403);
    expect((await studio.inject({ url: "/api/health", headers: { host: "localhost:4317" } })).statusCode).toBe(403);
  } finally {
    await studio.close();
  }
  expect(healthSchema.parse((await api.inject({ url: "/api/health", headers })).json())).toMatchObject({
    status: "ready", chromium: "installed", activeRuns: 0, concurrency: 1,
  });
  expect((await api.inject({ method: "POST", url: "/api/tasks", headers, payload: {} })).statusCode).toBe(403);
  expect((await api.inject({ method: "POST", url: "/api/tasks", headers: {
    ...mutate, origin: "https://attacker.invalid",
  }, payload: await example("fixed") })).statusCode).toBe(403);
});

it("validates IDs and payloads and enforces the JSON size limit", async () => {
  expect((await api.inject({ method: "POST", url: "/api/tasks", headers: mutate, payload: {
    ...await example("fixed"), schemaVersion: 2,
  } })).json()).toMatchObject({ issues: [expect.objectContaining({ path: "schemaVersion" })] });
  expect((await api.inject({ url: "/api/tasks/%2e%2e%2fprivate", headers })).statusCode).toBe(400);
  expect((await api.inject({ url: "/api/runs/not-a-uuid", headers })).statusCode).toBe(400);
  expect((await api.inject({ url: `/api/runs/${randomUUID()}`, headers })).statusCode).toBe(404);
  expect((await api.inject({ method: "POST", url: "/api/runs", headers: mutate,
    payload: { taskId: "demo-fixed", runsDirectory: "/tmp" },
  })).statusCode).toBe(400);
  expect((await api.inject({ method: "POST", url: "/api/tasks",
    headers: { ...mutate, "content-type": "application/json" },
    payload: JSON.stringify({ oversized: "x".repeat(8 * 1024 * 1024) }),
  })).statusCode).toBe(413);
});

it("persists validated task CRUD across API restarts", async () => {
  const task = await example("fixed");
  await save(task);
  const url = `/api/tasks/${task.id}`;
  expect((await api.inject({ method: "POST", url: "/api/tasks", headers: mutate, payload: task })).statusCode).toBe(409);
  expect((await api.inject({ method: "PUT", url, headers: mutate, payload: { ...task, id: "different" } })).statusCode).toBe(400);
  expect((await api.inject({ method: "PUT", url, headers: mutate, payload: { ...task, name: "Updated task" } })).statusCode).toBe(200);
  await api.close();
  api = createLocalApi({ workspace });
  expect((await api.inject({ url, headers })).json().name).toBe("Updated task");
  expect((await api.inject({ url: "/api/tasks", headers })).json()).toHaveLength(1);
  expect((await api.inject({ method: "DELETE", url, headers: mutate })).statusCode).toBe(204);
  expect((await api.inject({ url, headers })).statusCode).toBe(404);
  expect((await api.inject({ url: "/api/tasks", headers })).json()).toEqual([]);
});

it("runs Chromium asynchronously, persists terminal evidence, and serves manifest entries only", async () => {
  const task = await example("broken");
  const id = await start(task);
  const url = `/api/runs/${id}`;
  const first = runDetailSchema.parse((await api.inject({ url, headers })).json());
  expect(first.summary.status).toBe("running");
  expect((await api.inject({ url: `${url}/artifacts/0`, headers })).statusCode).toBe(404);
  const { result, browserObservations } = await finalize(id, "failed");
  expect(result).toMatchObject({ status: "failed", failure: { category: "TARGET_NOT_FOUND", location: { index: 3 } } });
  expect(browserObservations).toBeDefined();
  const events = runEventsSchema.parse((await api.inject({ url: `${url}/events`, headers })).json());
  expect(events[0]?.type).toBe("run.started");
  expect(events.at(-1)?.type).toBe("run.finished");
  expect(runListSchema.parse((await api.inject({ url: "/api/runs", headers })).json())[0]?.status).toBe("failed");
  const screenshot = result!.artifacts.findIndex((entry) => entry.kind === "screenshot");
  const ax = result!.artifacts.findIndex((entry) => entry.kind === "accessibility");
  const image = await api.inject({ url: `${url}/artifacts/${screenshot}`, headers });
  expect(image.headers["content-type"]).toBe("image/png");
  expect(image.rawPayload.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const snapshot = await api.inject({ url: `${url}/artifacts/${ax}`, headers });
  expect(accessibilitySnapshotSchema.parse(snapshot.json()).nodes).toContainEqual({ role: "combobox", name: "" });
  for (const value of ["999", "1%2f..%2f..%2fpackage.json", "%2e%2e%2fresult.json"]) {
    expect((await api.inject({ url: `${url}/artifacts/${value}`, headers })).statusCode).toBeGreaterThanOrEqual(400);
  }
  const directory = join(workspace, ".agentpath/runs", id);
  const path = join(directory, result!.artifacts[screenshot]!.path);
  await rename(path, path + ".backup");
  await symlink(path + ".backup", path);
  expect((await api.inject({ url: `${url}/artifacts/${screenshot}`, headers })).statusCode).toBe(404);
  await rename(join(directory, "evidence"), join(directory, "evidence-backup"));
  await symlink(join(directory, "evidence-backup"), join(directory, "evidence"), "dir");
  expect((await api.inject({ url: `${url}/artifacts/${ax}`, headers })).statusCode).toBe(404);
});

it("enforces the browser slot, cancels a real pending action, and compares finalized cancellation", async () => {
  const original = await example("fixed");
  if (original.mode !== "deterministic") throw new Error("Expected deterministic demo.");
  const task = taskSchema.parse({
    ...original, browser: { ...original.browser, timeoutMs: 60_000 },
    steps: [{ action: "wait", target: { by: "role", role: "heading", name: "Missing" }, state: "visible" }],
  });
  const id = await start(task);
  const rejected = await api.inject({ method: "POST", url: "/api/runs", headers: mutate, payload: { taskId: task.id } });
  expect(rejected.statusCode).toBe(409);
  await expect.poll(async () => runEventsSchema.parse((await api.inject({
    url: `/api/runs/${id}/events`, headers,
  })).json()).some((event) => event.type === "step.started"), { timeout: 10_000 }).toBe(true);
  expect((await api.inject({ method: "POST", url: `/api/runs/${id}/cancel`, headers: mutate })).statusCode).toBe(202);
  const cancelled = await finalize(id, "cancelled");
  expect(cancelled.result?.steps[0]?.status).toBe("cancelled");
  expect((await api.inject({ method: "POST", url: `/api/runs/${id}/cancel`, headers: mutate })).statusCode).toBe(409);
  const next = await start({ ...original, id: "demo-next" });
  await finalize(next, "passed");
  const compared = await api.inject({ url: `/api/compare?baseline=${id}&candidate=${next}&mode=scenario-variants`, headers });
  expect(detailedComparisonSchema.parse(compared.json()).summary).toMatchObject({ baselineStatus: "cancelled", candidateStatus: "passed" });
});

it("keeps interrupted storage incomplete and rejects its comparison", async () => {
  const id = randomUUID();
  const directory = join(workspace, ".agentpath/runs", id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "events.jsonl"), JSON.stringify({
    schemaVersion: 1, runId: id, sequence: 0, at: new Date().toISOString(), type: "run.started", taskId: "old-task",
  }) + "\n{");
  const detail = await finalize(id, "incomplete");
  expect(detail.result).toBeUndefined();
  expect(detail.summary.taskId).toBe("old-task");
  expect((await api.inject({ url: `/api/compare?baseline=${id}&candidate=${id}`, headers })).statusCode).toBe(409);
  expect((await api.inject({ method: "POST", url: `/api/runs/${id}/cancel`, headers: mutate })).statusCode).toBe(409);
});

it("shares variant comparison and reports with the CLI", async () => {
  const a = await start(await example("broken"));
  await finalize(a, "failed");
  const b = await start(await example("fixed"));
  await finalize(b, "passed");
  const query = `/api/compare?baseline=${a}&candidate=${b}`;
  expect((await api.inject({ url: query, headers })).statusCode).toBe(409);
  const result = detailedComparisonSchema.parse((await api.inject({ url: query + "&mode=scenario-variants", headers })).json());
  expect(result.summary.firstDivergence).toMatchObject({ location: { phase: "step", index: 3 }, baseline: "failed", candidate: "passed" });
  expect(result.rows[3]).toMatchObject({ alignment: "identity", difference: "outcome", durationDeltaMs: expect.any(Number) });
  expect(result.rows.filter((row) => row.phase === "assertion" && row.difference === "coverage")).toHaveLength(4);
  const exec = promisify(execFile);
  const cli = resolve("packages/cli/dist/main.js");
  const report = await exec(process.execPath, [cli, "report", a, "--json"], { cwd: workspace });
  expect(runDetailSchema.parse(JSON.parse(report.stdout)).summary.status).toBe("failed");
  const compared = await exec(process.execPath, [cli, "compare", a, b, "--variants", "--json"], { cwd: workspace });
  expect(JSON.parse(compared.stdout)).toEqual(JSON.parse(JSON.stringify(result)));

  // A recording from the first schema version has no plan sidecar and uses ordered fallback matching.
  await rm(join(workspace, ".agentpath/runs", a, "plan.json"));
  const fallback = detailedComparisonSchema.parse((await api.inject({ url: query + "&mode=scenario-variants", headers })).json());
  expect(fallback.rows[3]?.alignment).toBe("ordered");
  expect(fallback.summary.firstDivergence?.location).toMatchObject({ phase: "step", index: 3 });
});

it("reports a missing Chromium installation", async () => {
  const exec = promisify(execFile);
  const module = new URL("../../packages/server/dist/index.js", import.meta.url).href;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", `
    const { createLocalApi } = await import(${JSON.stringify(module)});
    const api = createLocalApi({ workspace: process.cwd() });
    const response = await api.inject({ url: "/api/health", headers: { host: "127.0.0.1:4317" } });
    console.log(response.body);
    await api.close();
  `], { cwd: workspace, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: join(workspace, "missing-browsers") } });
  expect(healthSchema.parse(JSON.parse(stdout)).chromium).toBe("missing");
});

it("runs on real loopback and enforces the selected port in Host and Origin", async () => {
  const url = await api.listen({ host: "127.0.0.1", port: 0 });
  expect(new URL(url).hostname).toBe("127.0.0.1");
  expect((await fetch(url + "/api/health", { headers: { origin: url } })).status).toBe(200);
  expect((await fetch(url + "/api/health", { headers: { origin: "http://127.0.0.1:4317" } })).status).toBe(403);
});

it("blocks out-of-scope redirects in API-run tasks", async () => {
  let leaked = false;
  const forbidden = createServer((_request, response) => { leaked = true; response.end(); });
  const redirect = createServer((_request, response) => {
    response.writeHead(302, { location: `http://127.0.0.1:${(forbidden.address() as AddressInfo).port}/` }).end();
  });
  forbidden.listen(0, "127.0.0.1");
  redirect.listen(0, "127.0.0.1");
  await Promise.all([once(forbidden, "listening"), once(redirect, "listening")]);
  try {
    const host = `127.0.0.1:${(redirect.address() as AddressInfo).port}`;
    const task = taskSchema.parse({ ...await example("fixed"), baseUrl: `http://${host}`, allowedHosts: [host] });
    const { result } = await finalize(await start(task), "failed");
    expect(result).toMatchObject({ failure: { category: "NAVIGATION_FAILURE" } });
    expect(leaked).toBe(false);
  } finally {
    await Promise.all([forbidden, redirect].map((server) => new Promise<void>((done) => server.close(() => done()))));
  }
});

it("rejects a symlinked run root and workspace store", async () => {
  await api.ready();
  const outside = join(workspace, "other-directory");
  await mkdir(outside);
  await symlink(outside, join(workspace, ".agentpath/runs"), "dir");
  const task = await example("fixed");
  await save(task);
  expect((await api.inject({ method: "POST", url: "/api/runs", headers: mutate, payload: { taskId: task.id } })).statusCode).toBe(500);
  await rename(join(workspace, ".agentpath"), join(workspace, "old-store"));
  await symlink(join(workspace, "old-store"), join(workspace, ".agentpath"), "dir");
  expect((await api.inject({ url: "/api/tasks", headers })).statusCode).toBe(403);
});

it("records sanitized page and console error counts and serves an opt-in native trace", async () => {
  const site = createServer((_request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end('<h1>Ready</h1><script>console.error("private-console"); throw Error("private-page");</script>');
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  try {
    const host = `127.0.0.1:${(site.address() as AddressInfo).port}`;
    const task = taskSchema.parse({
      ...await example("fixed"),
      baseUrl: `http://${host}`, allowedHosts: [host],
      artifacts: { trace: true },
      steps: [{ action: "navigate", url: "/" }],
      assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Ready" } }],
    });
    const id = await start(task);
    const detail = await finalize(id, "passed");
    expect(detail.browserObservations).toMatchObject({ pageErrors: 1, consoleErrors: 1 });
    expect(JSON.stringify(detail)).not.toMatch(/private-console|private-page/);
    const index = detail.result!.artifacts.findIndex((artifact) => artifact.kind === "trace");
    const trace = await api.inject({ url: `/api/runs/${id}/artifacts/${index}`, headers });
    expect(trace.headers["content-disposition"]).toBe('attachment; filename="trace.zip"');
    expect(trace.rawPayload.subarray(0, 4).toString("hex")).toBe("504b0304");
  } finally {
    await new Promise<void>((done) => site.close(() => done()));
  }
});

it("isolates malformed run and task records instead of failing every listing", async () => {
  const valid = await start(await example("fixed"));
  await finalize(valid, "passed");
  const corrupt = randomUUID();
  await mkdir(join(workspace, ".agentpath/runs", corrupt), { recursive: true });
  await writeFile(join(workspace, ".agentpath/runs", corrupt, "events.jsonl"), "{not json}\n");
  await writeFile(join(workspace, ".agentpath/tasks", "future-task.json"), JSON.stringify({ schemaVersion: 2, id: "future-task" }));

  const runs = await api.inject({ url: "/api/runs", headers });
  expect(runs.statusCode, runs.body).toBe(200);
  const list = runListSchema.parse(runs.json());
  expect(list).toContainEqual({ runId: corrupt, status: "unreadable" });
  expect(list.find((run) => run.runId === valid)?.status).toBe("passed");
  const detail = await api.inject({ url: `/api/runs/${corrupt}`, headers });
  expect(detail.statusCode).toBe(422);
  expect(detail.json().error).toMatch(/unreadable/);
  expect((await api.inject({ url: `/api/compare?baseline=${corrupt}&candidate=${valid}`, headers })).statusCode).toBe(422);

  const tasks = await api.inject({ url: "/api/tasks", headers });
  expect(tasks.statusCode, tasks.body).toBe(200);
  expect(tasks.headers["x-agentpath-unreadable-tasks"]).toBe("1");
  expect(taskSchema.array().parse(tasks.json()).map((task) => task.id)).toEqual(["demo-fixed"]);
  expect((await api.inject({ url: "/api/tasks/future-task", headers })).statusCode).toBe(422);
  // The malformed file can still be repaired by an update, or deleted.
  const repaired = { ...(await example("fixed")), id: "future-task", name: "Repaired task" };
  const put = await api.inject({ method: "PUT", url: "/api/tasks/future-task", headers: mutate, payload: repaired });
  expect(put.statusCode, put.body).toBe(200);
  expect((await api.inject({ url: "/api/tasks/future-task", headers })).json().name).toBe("Repaired task");
  await writeFile(join(workspace, ".agentpath/tasks", "future-task.json"), "{not json");
  expect((await api.inject({ method: "DELETE", url: "/api/tasks/future-task", headers: mutate })).statusCode).toBe(204);
  expect((await api.inject({ url: "/api/tasks", headers })).headers["x-agentpath-unreadable-tasks"]).toBe("0");
});

it("applies fetch-metadata checks to percent-encoded API paths", async () => {
  for (const url of ["/api/health", "/%61pi/health", "/api%2Fhealth"]) {
    const response = await api.inject({ url, headers: { ...headers, "sec-fetch-site": "cross-site" } });
    expect(response.statusCode, url).toBe(403);
  }
  expect((await api.inject({ url: "/%61pi/health", headers: { ...headers, "sec-fetch-site": "same-origin" } })).statusCode).toBe(200);
});

it("refuses to compare unrelated variants that only share navigation and URL checks", async () => {
  const fixed = await start(await example("fixed"));
  await finalize(fixed, "passed");
  const listing = taskSchema.parse({
    ...await example("fixed"), id: "demo-listing", name: "Product listing",
    steps: [{ action: "navigate", url: "/" }],
    assertions: [
      { assert: "url", pattern: "http://127.0.0.1:*/" },
      { assert: "visible", target: { by: "role", role: "heading", name: "Products" } },
    ],
  });
  const other = await start(listing);
  await finalize(other, "passed");
  const response = await api.inject({ url: `/api/compare?baseline=${fixed}&candidate=${other}&mode=scenario-variants`, headers });
  expect(response.statusCode, response.body).toBe(409);
  expect(response.json().error).toMatch(/no semantic target/);
});
