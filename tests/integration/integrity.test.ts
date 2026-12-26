import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { CaptureEntry, RunResult } from "../../packages/contracts/dist/index.js";
import { compareRuns, RunRepository, runTask } from "../../packages/core/dist/index.js";
import { ArtifactRecorder } from "../../packages/core/dist/artifacts.js";
import { RunStorage } from "../../packages/core/dist/storage.js";
import { createLocalApi } from "../../packages/server/dist/index.js";

const exec = promisify(execFile);
let ready = true;
const site = createServer((_request, response) => {
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(`<main><h1>${ready ? "Ready" : "Waiting"}</h1><label>Code <input name="code"></label></main>`);
});
let workspace: string;
let root: string;
let task: Record<string, unknown>;
let runs: RunRepository;
let passed: RunResult;
let failed: RunResult;
const cli = resolve("packages/cli/dist/main.js");

beforeAll(async () => {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const host = `127.0.0.1:${(site.address() as AddressInfo).port}`;
  workspace = await mkdtemp(join(tmpdir(), "agentpath-integrity-"));
  root = join(workspace, ".agentpath/runs");
  runs = new RunRepository(root);
  task = {
    schemaVersion: 1, id: "integrity", name: "Integrity", goal: "Record evidence", mode: "deterministic",
    baseUrl: `http://${host}`, allowedHosts: [host], artifacts: { screenshots: "steps", accessibility: "steps" },
    steps: [{ action: "navigate", url: "/" }],
    assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Ready" } }],
  };
  ready = false;
  failed = (await runTask(task, { runsDirectory: root })).result;
  ready = true;
  passed = (await runTask(task, { runsDirectory: root })).result;
}, 60_000);
afterAll(async () => {
  await new Promise<void>((done) => site.close(() => done()));
  await rm(workspace, { recursive: true, force: true });
});

const file = (id: string, path: string) => join(root, id, path);

/** Applies a change, checks the report, and restores the original bytes. */
async function tampered(path: string, change: (bytes: Buffer) => Buffer | undefined, expected: { problem: string; path?: string }) {
  const id = passed.runId;
  const original = await readFile(file(id, path));
  const next = change(Buffer.from(original));
  if (next) await writeFile(file(id, path), next);
  else await rm(file(id, path));
  try {
    const report = await runs.integrity(id);
    expect(report.status).toBe("mismatch");
    expect(report.issues).toContainEqual({ path: expected.path ?? path, problem: expected.problem });
    return report;
  } finally {
    await writeFile(file(id, path), original);
    expect((await runs.integrity(id)).status).toBe("consistent");
  }
}

it("seals an intact bundle before the terminal event and verifies it from the CLI", async () => {
  const report = await runs.integrity(passed.runId);
  expect(report).toMatchObject({ status: "consistent", algorithm: "sha256", issues: [] });
  expect(report.checkedFiles).toBeGreaterThan(6);
  const verified = await exec(process.execPath, [cli, "runs", "verify", passed.runId, "--runs-dir", root]);
  expect(verified.stdout).toMatch(/^CONSISTENT/);
  expect(verified.stdout).toMatch(/do not prove who wrote the files/);
});

it("distinguishes modified, truncated, deleted, and unexpected files", async () => {
  await tampered("result.json", (bytes) => Buffer.concat([bytes, Buffer.from(" ")]), { problem: "modified" });
  await tampered("metadata.json", (bytes) => Buffer.from(bytes.toString().replace('"integrity"', '"integritx"')), { problem: "modified" });
  const screenshot = passed.artifacts.find((ref) => ref.kind === "screenshot")!.path;
  await tampered(screenshot, (bytes) => { bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 0xff, bytes.length - 1); return bytes; }, { problem: "modified" });
  await tampered(screenshot, (bytes) => bytes.subarray(0, bytes.length - 10), { problem: "truncated" });
  const snapshot = passed.artifacts.find((ref) => ref.kind === "accessibility")!.path;
  await tampered(snapshot, () => undefined, { problem: "missing" });
  await tampered("events.jsonl", (bytes) => Buffer.from(bytes.toString().replace('"type":"run.started"', '"type":"run.started" ')), { problem: "modified" });

  await writeFile(file(passed.runId, "evidence/extra.png"), "unmanifested");
  const extra = await runs.integrity(passed.runId);
  expect(extra).toMatchObject({ status: "mismatch", issues: [{ path: "evidence/extra.png", problem: "unexpected" }] });
  await rm(file(passed.runId, "evidence/extra.png"));

  // Every change above was restored, so the bundle verifies again.
  await exec(process.execPath, [cli, "runs", "verify", passed.runId, "--runs-dir", root]);
});

it("rejects a changed artifact on read and blocks strict recovery until it is restored", async () => {
  const a = await runs.comparisonDetail(failed.runId);
  expect(compareRuns(a, await runs.comparisonDetail(passed.runId), "same-task").interpretation.status).toBe("verified-recovery");

  const index = passed.artifacts.findIndex((ref) => ref.kind === "screenshot");
  const path = file(passed.runId, passed.artifacts[index]!.path);
  const original = await readFile(path);
  const changed = Buffer.from(original);
  changed.writeUInt8(changed.readUInt8(changed.length - 1) ^ 0xff, changed.length - 1);
  await writeFile(path, changed);
  const api = createLocalApi({ workspace });
  try {
    const read = await api.inject({ url: `/api/runs/${passed.runId}/artifacts/${index}`, headers: { host: "127.0.0.1:4317" } });
    expect(read.statusCode).toBe(422);
    const verify = await exec(process.execPath, [cli, "runs", "verify", passed.runId, "--runs-dir", root]).catch((error) => error);
    expect(verify.code).toBe(1);
    expect(verify.stdout).toMatch(/^MISMATCH/);
    const comparison = compareRuns(a, await runs.comparisonDetail(passed.runId), "same-task");
    expect(comparison.interpretation.status).toBe("inconclusive");
    expect(comparison.interpretation.missingEvidence).toContainEqual({ runId: passed.runId, path: passed.artifacts[index]!.path, reason: "modified" });
  } finally {
    await api.close();
    await writeFile(path, original);
  }
  expect(compareRuns(a, await runs.comparisonDetail(passed.runId), "same-task").interpretation.status).toBe("verified-recovery");
});

it("reports legacy, removed, malformed, and unsealed integrity records distinctly", async () => {
  const id = passed.runId;
  const sidecar = await readFile(file(id, "integrity.json"));
  const lease = await readFile(file(id, "liveness.json"));
  const events = await readFile(file(id, "events.jsonl"));
  try {
    await writeFile(file(id, "integrity.json"), "{");
    expect((await runs.integrity(id)).status).toBe("sidecar-invalid");
    await rm(file(id, "integrity.json"));
    expect((await runs.integrity(id)).status).toBe("sidecar-missing");
    // An older recording has neither the lease nor the sidecar.
    await rm(file(id, "liveness.json"));
    expect((await runs.integrity(id))).toMatchObject({ status: "legacy", issues: [] });
    expect(compareRuns(await runs.comparisonDetail(failed.runId), await runs.comparisonDetail(id), "same-task").interpretation.status).toBe("verified-recovery");

    // Interrupted finalization: the seal and terminal event never landed, and the owner released its lease.
    await writeFile(file(id, "liveness.json"), lease);
    await writeFile(file(id, "integrity.json"), JSON.stringify({ schemaVersion: 1, runId: id, algorithm: "sha256", state: "pending" }));
    const lines = events.toString().split("\n");
    await writeFile(file(id, "events.jsonl"), lines.slice(0, -2).join("\n") + "\n");
    expect((await runs.integrity(id)).status).toBe("unsealed");
    expect((await runs.detail(id)).summary).toMatchObject({ status: "abandoned", liveness: { reason: "released-without-verdict" } });
  } finally {
    await writeFile(file(id, "integrity.json"), sidecar);
    await writeFile(file(id, "liveness.json"), lease);
    await writeFile(file(id, "events.jsonl"), events);
  }
  expect((await runs.integrity(id)).status).toBe("consistent");
});

function captures(entries: CaptureEntry[] | undefined, patch: Partial<CaptureEntry>) {
  return (entries ?? []).filter((entry) => Object.entries(patch).every(([key, value]) => entry[key as keyof CaptureEntry] === value));
}

it("records captured, privacy-suppressed, not-requested, and not-attempted capture states", async () => {
  const detail = await runs.detail(passed.runId);
  expect(captures(detail.captureStates?.entries, { phase: "step", index: 0, point: "after", kind: "screenshot" }))
    .toEqual([expect.objectContaining({ state: "captured", path: "evidence/step-0-after.png" })]);
  // Tracing is opt-in and was not requested.
  expect(captures(detail.captureStates?.entries, { phase: "run", kind: "trace" })).toEqual([{ phase: "run", kind: "trace", state: "not-requested", reason: "capture-disabled" }]);

  const privacy = await runTask({ ...task, id: "integrity-privacy", steps: [
    { action: "navigate", url: "/" }, { action: "fill", target: { by: "label", label: "Code" }, value: "secret-9081" },
  ] }, { runsDirectory: root });
  const states = (await runs.detail(privacy.result.runId)).captureStates?.entries;
  expect(captures(states, { phase: "step", index: 1, point: "after", kind: "screenshot" }))
    .toEqual([expect.objectContaining({ state: "privacy-suppressed", reason: "post-input-screenshot-policy" })]);
  expect(captures(states, { phase: "assertion", index: 0, kind: "screenshot" })[0]?.state).toBe("privacy-suppressed");
  expect(JSON.stringify(states)).not.toContain("secret-9081");

  const stopped = await runTask({ ...task, id: "integrity-stopped", artifacts: { screenshots: "off", accessibility: "failure" }, steps: [
    { action: "navigate", url: "/" }, { action: "click", target: { by: "role", role: "button", name: "Missing" } },
    { action: "navigate", url: "/" },
  ] }, { runsDirectory: root });
  expect(stopped.result.status).toBe("failed");
  const stoppedStates = (await runs.detail(stopped.result.runId)).captureStates?.entries;
  expect(captures(stoppedStates, { phase: "step", index: 0, point: "after", kind: "accessibility" })[0])
    .toMatchObject({ state: "not-requested", reason: "failure-only" });
  expect(captures(stoppedStates, { phase: "step", index: 1, point: "after", kind: "accessibility" })[0])
    .toMatchObject({ state: "captured" });
  expect(captures(stoppedStates, { phase: "step", index: 2 })).toEqual([
    { phase: "step", index: 2, kind: "accessibility", state: "not-attempted", reason: "operation-not-run" },
    { phase: "step", index: 2, kind: "screenshot", state: "not-requested", reason: "capture-disabled" },
  ]);
  expect(captures(stoppedStates, { phase: "assertion", index: 0, kind: "accessibility" })[0]?.state).toBe("not-attempted");
}, 60_000);

it("records failed and interrupted captures distinctly from suppressed ones", async () => {
  const storage = await RunStorage.create(join(workspace, "capture-unit"));
  const recorder = new ArtifactRecorder(storage, { screenshots: "steps", accessibility: "off", trace: false }, {
    steps: [{ action: "navigate", url: "/" }], assertions: [{ assert: "url", pattern: "*" }], allowedHosts: ["127.0.0.1"],
  });
  const page = { isClosed: () => false, frames: () => [], url: () => "about:blank", screenshot: async () => { throw new Error("capture failed"); } };
  const controller = new AbortController();
  const where = { phase: "step" as const, index: 0, point: "after" as const };
  expect(await recorder.capture(page as never, "step-0-after", false, controller.signal, where)).toEqual([]);
  controller.abort();
  await recorder.capture(page as never, "step-1-after", false, controller.signal, { ...where, index: 1 });
  expect(recorder.captureStates.filter((entry) => entry.kind === "screenshot")).toEqual([
    { ...where, kind: "screenshot", state: "capture-failed", reason: "capture-error" },
    { ...where, index: 1, kind: "screenshot", state: "capture-interrupted", reason: "run-aborted" },
  ]);
});
