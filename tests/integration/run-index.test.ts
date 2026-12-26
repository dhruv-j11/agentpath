import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runListSchema } from "../../packages/contracts/dist/index.js";
import type { RunSummary } from "../../packages/contracts/dist/index.js";
import { RunIndex, RunRepository } from "../../packages/core/dist/index.js";
import { createLocalApi } from "../../packages/server/dist/index.js";
import { seedRun } from "../support/seed.js";

const exec = promisify(execFile);
const statuses = ["passed", "failed", "cancelled"] as const;
const total = 1_200;
let workspace: string;
let root: string;
const seeded = new Map<string, { status: string; taskId: string; startedAt: string }>();
const epoch = Date.parse("2026-01-01T00:00:00.000Z");

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "agentpath-index-"));
  root = join(workspace, ".agentpath/runs");
  await mkdir(root, { recursive: true });
  const entries = Array.from({ length: total }, (_, position) => ({
    status: statuses[position % 3]!, taskId: `task-${position % 7}`,
    // Pairs share a start time, so ordering must fall back to the run ID.
    startedAt: new Date(epoch + Math.floor(position / 2) * 60_000),
  }));
  for (let offset = 0; offset < entries.length; offset += 100) {
    await Promise.all(entries.slice(offset, offset + 100).map(async (entry) => {
      const id = await seedRun(root, entry);
      seeded.set(id, { status: entry.status, taskId: entry.taskId, startedAt: entry.startedAt.toISOString() });
    }));
  }
}, 60_000);
afterAll(async () => { await rm(workspace, { recursive: true, force: true }); });

async function all(repository: RunRepository, options: Parameters<RunRepository["list"]>[0] = {}) {
  const runs: RunSummary[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await repository.list({ ...options, cursor });
    runs.push(...page.runs);
    cursor = page.nextCursor;
    pages++;
  } while (cursor);
  return { runs, pages };
}

it("paginates 1,200 canonical runs without duplicates, in the same order as a full scan", async () => {
  const repository = new RunRepository(root);
  const { runs, pages } = await all(repository, { limit: 137 });
  expect(pages).toBe(Math.ceil(total / 137));
  expect(new Set(runs.map((run) => run.runId)).size).toBe(total);
  expect(runs.map((run) => run.runId)).toEqual((await repository.scan()).map((run) => run.runId));
  for (const run of runs) expect(run).toMatchObject(seeded.get(run.runId)!);
  // Ties on start time are broken by descending run ID.
  for (const [position, run] of runs.entries()) {
    const next = runs[position + 1];
    if (next) expect(`${run.startedAt}|${run.runId}` > `${next.startedAt}|${next.runId}`).toBe(true);
  }
  expect((await repository.list({ limit: 5 })).source).toBe("index");
});

it("filters by status, task, and time, and rejects malformed cursors", async () => {
  const repository = new RunRepository(root);
  const failed = await all(repository, { status: ["failed"], limit: 200 });
  expect(failed.runs).toHaveLength(total / 3);
  expect(failed.runs.every((run) => run.status === "failed")).toBe(true);
  const task = await all(repository, { taskId: "task-3", status: ["passed", "cancelled"], limit: 50 });
  expect(task.runs.length).toBe([...seeded.values()].filter((run) => run.taskId === "task-3" && run.status !== "failed").length);
  const since = new Date(epoch + 300 * 60_000).toISOString();
  const until = new Date(epoch + 400 * 60_000).toISOString();
  const window = await all(repository, { since, until, limit: 33 });
  expect(window.runs.length).toBe([...seeded.values()].filter((run) => run.startedAt >= since && run.startedAt < until).length);
  await expect(repository.list({ cursor: "bm90LWEtY3Vyc29y" })).rejects.toThrow(/cursor/);
});

it("derives new and changed runs incrementally and removes deleted ones", async () => {
  const repository = new RunRepository(root);
  await repository.list({ limit: 1 });
  const fresh = await seedRun(root, { startedAt: new Date("2027-01-01T00:00:00.000Z"), status: "unfinished", taskId: "late-task" });
  expect((await repository.list({ limit: 1 })).runs[0]).toMatchObject({ runId: fresh, status: "incomplete" });
  // Finalizing the same directory replaces its unfinished row.
  await seedRun(root, { id: fresh, startedAt: new Date("2027-01-01T00:00:00.000Z"), status: "passed", taskId: "late-task" });
  expect((await repository.list({ limit: 1 })).runs[0]).toMatchObject({ runId: fresh, status: "passed" });
  await rm(join(root, fresh), { recursive: true });
  expect((await repository.list({ limit: 1 })).runs[0]?.runId).not.toBe(fresh);
});

it("revalidates finalized rows, isolates unreadable records, and handles missing artifacts", async () => {
  const repository = new RunRepository(root);
  const id = await seedRun(root, { startedAt: new Date("2027-02-01T00:00:00.000Z"), status: "passed" });
  expect((await repository.list({ limit: 1 })).runs[0]).toMatchObject({ runId: id, status: "passed" });
  // Removing the result of an indexed finalized run is noticed by the page's cheap stat check.
  await rm(join(root, id, "result.json"));
  expect((await repository.list({ limit: 1 })).runs[0]).toEqual({ runId: id, status: "unreadable" });
  const corrupt = (await seedRun(root, { startedAt: new Date("2027-02-02T00:00:00.000Z"), status: "passed" }));
  await writeFile(join(root, corrupt, "events.jsonl"), "{not json}\n");
  const unreadable = await all(repository, { status: ["unreadable"] });
  expect(unreadable.runs).toEqual(expect.arrayContaining([{ runId: id, status: "unreadable" }, { runId: corrupt, status: "unreadable" }]));
  await rm(join(root, id), { recursive: true });
  await rm(join(root, corrupt), { recursive: true });
});

it("discards a corrupt or foreign index file and rebuilds it from the run directories", async () => {
  const repository = new RunRepository(root);
  const expected = (await repository.scan()).map((run) => run.runId);
  await RunIndex.destroy(root);
  await writeFile(RunIndex.path(root), "this is not a sqlite database".repeat(100));
  const rebuilt = await all(repository, { limit: 200 });
  expect(rebuilt.runs.map((run) => run.runId)).toEqual(expected);
  // A missing index is created again on demand.
  await RunIndex.destroy(root);
  expect((await repository.list({ limit: 3 })).runs.map((run) => run.runId)).toEqual(expected.slice(0, 3));
  const summary = await repository.reindex();
  expect(summary).toMatchObject({ available: true, indexed: expected.length, unreadable: 0 });
});

it("serves bounded API pages with a next-cursor header and rejects invalid queries", async () => {
  const api = createLocalApi({ workspace });
  try {
    const headers = { host: "127.0.0.1:4317" };
    const first = await api.inject({ url: "/api/runs?limit=25&status=failed,passed", headers });
    expect(first.statusCode, first.body).toBe(200);
    const page = runListSchema.parse(first.json());
    expect(page).toHaveLength(25);
    expect(first.headers["x-agentpath-run-source"]).toBe("index");
    const cursor = String(first.headers["x-agentpath-next-cursor"]);
    const second = runListSchema.parse((await api.inject({ url: `/api/runs?limit=25&status=failed,passed&cursor=${cursor}`, headers })).json());
    expect(second.some((run) => page.some((other) => other.runId === run.runId))).toBe(false);
    expect(runListSchema.parse((await api.inject({ url: "/api/runs", headers })).json())).toHaveLength(50);
    for (const query of ["limit=0", "limit=201", "status=bogus", "cursor=%2e%2e", "since=yesterday", "cursor=bm90LWEtY3Vyc29y", "extra=1"]) {
      expect((await api.inject({ url: `/api/runs?${query}`, headers })).statusCode, query).toBe(400);
    }
  } finally {
    await api.close();
  }
});

it("keeps the index consistent while two other processes add runs concurrently", async () => {
  const seed = fileURLToPath(new URL("../support/seed-process.mjs", import.meta.url));
  const repository = new RunRepository(root);
  const before = (await repository.scan()).length;
  const writers = [0, 1].map((worker) => exec(process.execPath, [seed, root, "40", `writer-${worker}`]));
  // Read concurrently with the writers to exercise reconciliation under contention.
  for (let reads = 0; reads < 5; reads++) await repository.list({ limit: 20 });
  const outputs = await Promise.all(writers);
  for (const output of outputs) expect(output.stdout.trim()).toBe("40");
  const listed = await all(repository, { limit: 200 });
  expect(listed.runs).toHaveLength(before + 80);
  expect(new Set(listed.runs.map((run) => run.runId)).size).toBe(before + 80);
  expect(listed.runs.filter((run) => run.taskId?.startsWith("writer-"))).toHaveLength(80);
}, 60_000);

it("measures indexed listing against the previous full scan", async () => {
  const repository = new RunRepository(root);
  await repository.list({ limit: 50 });
  const timings = { scan: [] as number[], indexed: [] as number[] };
  for (let sample = 0; sample < 5; sample++) {
    let started = performance.now();
    await repository.scan();
    timings.scan.push(performance.now() - started);
    started = performance.now();
    await repository.list({ limit: 50 });
    timings.indexed.push(performance.now() - started);
  }
  const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
  const runs = (await repository.scan()).length;
  console.log(`[run-index benchmark] ${runs} runs: full scan median ${median(timings.scan).toFixed(1)} ms, indexed 50-run page median ${median(timings.indexed).toFixed(1)} ms`);
  expect(timings.indexed.every(Number.isFinite)).toBe(true);
}, 120_000);
