import { once } from "node:events";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDemoServer } from "../../apps/demo-site/dist/site.js";
import { compareRuns, RunRepository, runTask } from "../../packages/core/dist/index.js";

let ready = false;
const site = createDemoServer({ recoveryReady: () => ready });
let root: string;
let task: Record<string, unknown>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "agentpath-recovery-"));
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const host = `127.0.0.1:${(site.address() as AddressInfo).port}`;
  task = {
    ...JSON.parse(await readFile(new URL("../../examples/tasks/recovery.json", import.meta.url), "utf8")),
    baseUrl: `http://${host}`, allowedHosts: [host],
  };
});
afterAll(async () => {
  await new Promise<void>((done) => site.close(() => done()));
  await rm(root, { recursive: true, force: true });
});

it("verifies same-task recovery against changed site behavior and cites actual records", async () => {
  const runs = new RunRepository(root);
  ready = false;
  const failed = await runTask(task, { runsDirectory: root });
  const failedAgain = await runTask(task, { runsDirectory: root });
  expect(failed.result).toMatchObject({ status: "failed", failure: { category: "ASSERTION_FAILED" } });
  ready = true;
  const passed = await runTask(task, { runsDirectory: root });
  const passedAgain = await runTask(task, { runsDirectory: root });
  expect(passed.result.status).toBe("passed");
  const a = await runs.comparisonDetail(failed.result.runId);
  const b = await runs.comparisonDetail(passed.result.runId);
  const recovery = compareRuns(a, b, "same-task");
  expect(recovery.contract).toMatchObject({ status: "identical", assertionsEquivalent: true });
  expect(recovery.interpretation).toMatchObject({ status: "verified-recovery", label: "Verified task recovery", missingEvidence: [] });
  expect(recovery.summary.firstDivergence?.location).toMatchObject({ phase: "assertion", index: 0 });
  expect(compareRuns(b, a, "same-task").interpretation.status).toBe("regression");
  expect(compareRuns(a, await runs.comparisonDetail(failedAgain.result.runId), "same-task").interpretation.status).toBe("unchanged");
  expect(compareRuns(b, await runs.comparisonDetail(passedAgain.result.runId), "same-task").interpretation.status).toBe("unchanged");

  for (const row of recovery.rows) {
    for (const difference of row.evidenceDiff ?? []) {
      for (const source of difference.sources) {
        const record = JSON.parse(await readFile(join(root, source.runId, source.path), "utf8"));
        const selected = source.pointer.split("/").slice(1).reduce((value, key) => value?.[key], record);
        expect(selected, JSON.stringify(source)).not.toBeUndefined();
      }
    }
  }

  const image = b.result!.artifacts.find((artifact) => artifact.kind === "screenshot")!;
  const imagePath = join(root, b.summary.runId, image.path);
  await rename(imagePath, imagePath + ".saved");
  expect(compareRuns(a, await runs.comparisonDetail(b.summary.runId), "same-task").interpretation.status).toBe("inconclusive");
  await rename(imagePath + ".saved", imagePath);

  const metadataPath = join(root, b.summary.runId, "metadata.json");
  await rename(metadataPath, metadataPath + ".saved");
  const legacy = await runs.comparisonDetail(b.summary.runId);
  const unknown = compareRuns(a, legacy, "same-task");
  expect(unknown.contract.message).toBe("Task definition equivalence not established.");
  expect(unknown.interpretation.status).not.toBe("verified-recovery");
  await rename(metadataPath + ".saved", metadataPath);

  const changedTask = { ...task, assertions: [{ assert: "text", target: { by: "role", role: "status", name: "Reservation" }, contains: "Reserved" }] };
  const changed = await runTask(changedTask, { runsDirectory: root });
  const different = compareRuns(a, await runs.comparisonDetail(changed.result.runId), "same-task");
  expect(different.contract).toMatchObject({ status: "changed", assertionsEquivalent: false });
  expect(different.interpretation.status).toBe("observed-improvement");
}, 30_000);
