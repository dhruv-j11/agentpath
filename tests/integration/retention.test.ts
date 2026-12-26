import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { executePrune, planPrune, RunRepository } from "../../packages/core/dist/index.js";
import { seedLease, seedRun } from "../support/seed.js";

const exec = promisify(execFile);
const cli = resolve("packages/cli/dist/main.js");
const day = 86_400_000;
const old = new Date(Date.now() - 40 * day);
const recent = new Date(Date.now() - 2 * day);
let workspace: string;
let root: string;
let outside: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "agentpath-retention-"));
  root = join(workspace, "runs");
  outside = join(workspace, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "must survive");
});
afterEach(async () => { await rm(workspace, { recursive: true, force: true }); });

async function exists(path: string) {
  try { await lstat(path); return true; } catch { return false; }
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  return child.pid!;
}

async function fixture() {
  const ids = {
    passed: await seedRun(root, { startedAt: old, status: "passed" }),
    failed: await seedRun(root, { startedAt: old, status: "failed" }),
    cancelled: await seedRun(root, { startedAt: old, status: "cancelled" }),
    recent: await seedRun(root, { startedAt: recent, status: "passed" }),
    running: await seedRun(root, { startedAt: old, status: "unfinished" }),
    stale: await seedRun(root, { startedAt: old, status: "unfinished" }),
    abandoned: await seedRun(root, { startedAt: old, status: "unfinished" }),
    legacy: await seedRun(root, { startedAt: old, status: "unfinished" }),
    unreadable: await seedRun(root, { startedAt: old, status: "passed" }),
  };
  await seedLease(root, ids.running);
  // This process is alive and its start time matches, so an expired lease here is only stale.
  await seedLease(root, ids.stale, { heartbeatAt: new Date(Date.now() - day) });
  await seedLease(root, ids.abandoned, { heartbeatAt: new Date(Date.now() - day), pid: await deadPid() });
  await writeFile(join(root, ids.unreadable, "result.json"), "{ corrupted manifest");
  await utimes(join(root, ids.unreadable), old, old);
  // A link inside a run points outside the workspace; deletion must remove the link, not its target.
  await symlink(join(outside, "keep.txt"), join(root, ids.passed, "evidence-link"));
  return ids;
}

it("previews by default and deletes nothing without --yes", async () => {
  const ids = await fixture();
  // A dry run may create the derived index, but must not touch any run directory.
  const runDirectories = async () => (await readdir(root)).filter((name) => !name.startsWith(".")).sort();
  const before = await runDirectories();
  const preview = await exec(process.execPath, [cli, "runs", "prune", "--older-than", "30d", "--runs-dir", root]);
  expect(preview.stdout).toMatch(/^Dry run: 3 runs started before/);
  expect(preview.stdout).toMatch(/Nothing was deleted/);
  const { stdout } = await exec(process.execPath, [cli, "runs", "prune", "--older-than", "30d", "--runs-dir", root, "--json"]);
  const { dryRun, plan } = JSON.parse(stdout);
  expect(dryRun).toBe(true);
  expect(plan.candidates.map((entry: { runId: string }) => entry.runId).sort()).toEqual([ids.passed, ids.failed, ids.cancelled].sort());
  expect(plan.totalBytes).toBeGreaterThan(0);
  expect(Object.fromEntries(plan.excluded.map((entry: { runId: string; reason: string }) => [entry.runId, entry.reason]))).toEqual({
    [ids.running]: "active", [ids.stale]: "liveness-uncertain", [ids.legacy]: "liveness-uncertain",
    [ids.abandoned]: "abandoned-not-approved", [ids.unreadable]: "unreadable-not-approved",
  });
  expect(await runDirectories()).toEqual(before);
  await expect(exec(process.execPath, [cli, "runs", "prune", "--runs-dir", root])).rejects.toMatchObject({ code: 2 });
  await expect(exec(process.execPath, [cli, "runs", "prune", "--older-than", "30 days", "--runs-dir", root])).rejects.toMatchObject({ code: 2 });
});

it("deletes only finalized old runs with --yes, keeps the index in sync, and never follows links", async () => {
  const ids = await fixture();
  const repository = new RunRepository(root);
  expect((await repository.list({ limit: 200 })).runs).toHaveLength(9);
  const { stdout } = await exec(process.execPath, [cli, "runs", "prune", "--older-than", "30d", "--runs-dir", root, "--yes", "--json"]);
  const { outcome } = JSON.parse(stdout);
  expect(outcome.deleted.sort()).toEqual([ids.passed, ids.failed, ids.cancelled].sort());
  expect(outcome.failed).toEqual([]);
  for (const id of outcome.deleted) expect(await exists(join(root, id))).toBe(false);
  for (const id of [ids.recent, ids.running, ids.stale, ids.abandoned, ids.legacy, ids.unreadable]) expect(await exists(join(root, id))).toBe(true);
  expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("must survive");
  expect((await repository.list({ limit: 200 })).runs.map((run) => run.runId).sort())
    .toEqual([ids.recent, ids.running, ids.stale, ids.abandoned, ids.legacy, ids.unreadable].sort());
  expect(await readdir(join(root, ".trash"))).toEqual([]);
});

it("requires separate approval for stale, abandoned, and unreadable runs", async () => {
  const ids = await fixture();
  const repository = new RunRepository(root);
  const options = { olderThanMs: 30 * day, includeAbandoned: true, includeUnreadable: true };
  const outcome = await executePrune(repository, await planPrune(repository, options), options);
  expect(outcome.deleted).toEqual(expect.arrayContaining([ids.abandoned, ids.unreadable]));
  expect(outcome.deleted).not.toContain(ids.stale);
  expect(await exists(join(root, ids.running))).toBe(true);
  const uncertain = { olderThanMs: 30 * day, includeStale: true };
  const second = await executePrune(repository, await planPrune(repository, uncertain), uncertain);
  expect(second.deleted.sort()).toEqual([ids.stale, ids.legacy].sort());
  // An active lease is never eligible.
  expect(await exists(join(root, ids.running))).toBe(true);
});

it("re-checks liveness before deleting and skips runs that became active", async () => {
  const ids = await fixture();
  const repository = new RunRepository(root);
  const options = { olderThanMs: 30 * day, includeStale: true };
  const plan = await planPrune(repository, options);
  expect(plan.candidates.map((entry) => entry.runId)).toContain(ids.stale);
  // The owner renewed its heartbeat after planning.
  await seedLease(root, ids.stale);
  const outcome = await executePrune(repository, plan, options);
  expect(outcome.skipped).toContainEqual({ runId: ids.stale, status: "running", reason: "active" });
  expect(await exists(join(root, ids.stale))).toBe(true);
});

it("ignores symlinked run entries, refuses a symlinked root, and completes interrupted deletions", async () => {
  await seedRun(root, { startedAt: old, status: "passed" });
  const target = join(outside, "pretend-run");
  await mkdir(target);
  await seedRun(outside, { id: "00000000-0000-4000-8000-000000000001", startedAt: old, status: "passed" });
  await symlink(join(outside, "00000000-0000-4000-8000-000000000001"), join(root, randomUUID()), "dir");
  const repository = new RunRepository(root);
  const options = { olderThanMs: 30 * day };
  const plan = await planPrune(repository, options);
  expect(plan.candidates).toHaveLength(1);
  // A previous deletion was interrupted after detaching the directory.
  const tombstone = join(root, ".trash", `${randomUUID()}.${randomUUID()}`);
  await mkdir(join(tombstone, "evidence"), { recursive: true });
  await writeFile(join(tombstone, "result.json"), "{}");
  const outcome = await executePrune(repository, plan, options);
  expect(outcome).toMatchObject({ completedInterruptedDeletions: 1, failed: [] });
  expect(outcome.deleted).toHaveLength(1);
  expect(await exists(join(outside, "00000000-0000-4000-8000-000000000001", "result.json"))).toBe(true);

  const linkedRoot = join(workspace, "linked-runs");
  await symlink(outside, linkedRoot, "dir");
  const linked = new RunRepository(linkedRoot);
  expect((await planPrune(linked, options)).candidates).toEqual([]);
  await expect(executePrune(linked, { ...plan, root: linkedRoot }, options)).rejects.toThrow(/real directory/);
  expect(await exists(join(outside, "00000000-0000-4000-8000-000000000001"))).toBe(true);
});
