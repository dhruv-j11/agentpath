import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { executePrune, explainPlaywrightResults, planPrune, RunRepository, sealRun } from "../../packages/core/dist/index.js";
import { seedRun } from "../support/seed.js";

// Failure paths found in a code review: each one used to end a command or lose results.
const exec = promisify(execFile);
const cli = resolve("packages/cli/bin/agentpath.js");
let workspace: string;
const restore: string[] = [];

beforeAll(async () => { workspace = await mkdtemp(join(tmpdir(), "agentpath-robust-")); });
afterAll(async () => {
  for (const path of restore) await chmod(path, 0o700).catch(() => {});
  await rm(workspace, { recursive: true, force: true });
});

async function readOnly(path: string) {
  restore.push(path);
  await chmod(path, 0o500);
}

it("lists runs by scanning when the derived index cannot be written", async () => {
  const root = join(workspace, "index-runs");
  await mkdir(root, { recursive: true });
  const ids = [await seedRun(root, { status: "passed", startedAt: new Date() }), await seedRun(root, { status: "failed", startedAt: new Date() })];
  // The runs directory is read-only (for example a mounted CI artifact), so the index cannot be created.
  await readOnly(root);
  const page = await new RunRepository(root).list();
  expect(page.source).toBe("scan");
  expect(page.runs.map((run) => run.runId).sort()).toEqual([...ids].sort());
  const { stdout } = await exec(process.execPath, [cli, "runs", "list", "--runs-dir", root, "--json"]);
  expect(stdout).toContain(ids[0]);
});

it("keeps deleting old runs when a leftover interrupted deletion cannot be removed", async () => {
  const root = join(workspace, "prune-runs");
  await mkdir(root, { recursive: true });
  await seedRun(root, { status: "passed", startedAt: new Date(Date.now() - 90 * 86_400_000) });
  const stuck = join(root, ".trash", `${randomUUID()}.${randomUUID()}`, "evidence");
  await mkdir(stuck, { recursive: true });
  await writeFile(join(stuck, "failure.json"), "{}");
  await readOnly(stuck);
  const repository = new RunRepository(root);
  const options = { olderThanMs: 30 * 86_400_000 };
  const outcome = await executePrune(repository, await planPrune(repository, options), options);
  expect(outcome).toMatchObject({ completedInterruptedDeletions: 0, remainingInterruptedDeletions: 1, failed: [] });
  expect(outcome.deleted).toHaveLength(1);
});

it("seals a run that holds a trace larger than the artifact read limit", async () => {
  const directory = join(workspace, "large-trace");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "events.jsonl"), "{}\n");
  // A sparse 100 MB file: the old 80 MB limit threw here and left the run without its terminal event.
  const trace = await open(join(directory, "trace.zip"), "w");
  await trace.truncate(100 * 1024 * 1024);
  await trace.close();
  const record = await sealRun(directory, randomUUID());
  expect(record.state === "sealed" && record.files).toEqual([expect.objectContaining({ path: "trace.zip", bytes: 100 * 1024 * 1024 })]);
});

it("reports an unreadable test output directory without failing the whole explanation", async () => {
  const root = join(workspace, "test-results");
  await mkdir(join(root, "locked"), { recursive: true });
  await mkdir(join(root, "fine"), { recursive: true });
  await chmod(join(root, "locked"), 0o000);
  restore.push(join(root, "locked"));
  const results = await explainPlaywrightResults(root);
  expect(results).toEqual([expect.objectContaining({ directory: "locked", status: "unreadable" })]);
});

it("still writes the JUnit report when a run cannot be recorded", async () => {
  const root = join(workspace, "unwritable-runs");
  await mkdir(root, { recursive: true });
  await readOnly(root);
  const task = join(workspace, "task.json");
  await writeFile(task, JSON.stringify({
    schemaVersion: 1, id: "unrecorded", name: "Unrecorded", mode: "deterministic", goal: "g",
    baseUrl: "http://127.0.0.1:9/", allowedHosts: ["127.0.0.1:9"], steps: [{ action: "navigate", url: "/" }],
    assertions: [{ assert: "visible", target: { by: "role", role: "main" } }],
  }));
  const junit = join(workspace, "junit.xml");
  const failure = await exec(process.execPath, [cli, "run", task, "--runs-dir", root, "--junit", junit]).catch((error: { code: number }) => error);
  expect((failure as { code: number }).code).toBe(2);
  expect((await stat(junit)).isFile()).toBe(true);
  expect(await readFile(junit, "utf8")).toContain("<testsuite");
});
