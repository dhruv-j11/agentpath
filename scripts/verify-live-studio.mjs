// Actual Studio + Chromium verification against the local real model.
// Start Studio on 127.0.0.1:4318 with workspace .agentpath/eval-live-model/studio first.
import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { chromium } from "playwright";
import { RunRepository } from "../packages/core/dist/index.js";

const root = resolve(".agentpath/eval-live-model");
const workspace = join(root, "studio");
const runsDirectory = join(workspace, ".agentpath/runs");
await mkdir(runsDirectory, { recursive: true, mode: 0o700 });
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const initial = await json(join(root, "initial/results.json"));
const post = await json(join(root, "post-change/results.json"));
for (const [label, results] of [["initial", initial], ["post-change", post]]) {
  for (const result of results) {
    // Import genuine, finalized bundles without altering their sealed contents.
    try { await cp(join(root, label, "runs", result.runId), join(runsDirectory, result.runId), { recursive: true, errorOnExist: true, force: false }); }
    catch (error) { if (error.code !== "EEXIST" && error.code !== "ERR_FS_CP_EEXIST") throw error; }
  }
}
const manifest = await json(join(root, "post-change/manifest.json"));
const task = manifest.tasks.find((item) => item.scenario === "workshop").task;
const url = "http://127.0.0.1:4318";
const browser = await chromium.launch({ chromiumSandbox: true });
const errors = [];
const liveDecisions = [];
const report = {};
const resumeRunId = process.argv[2];
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", async (response) => {
    if (/\/api\/runs\/[a-f0-9-]+$/.test(new URL(response.url()).pathname)) {
      const detail = await response.json().catch(() => undefined);
      if (detail?.summary.status === "running" && detail.agent?.entries.length) liveDecisions.push(detail.agent.entries.length);
    }
  });
  if (!resumeRunId) {
  await page.goto(url);
  await page.getByRole("link", { name: "New task" }).first().click();
  await page.getByLabel("Import JSON").setInputFiles({ name: "live-workshop.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(task)) });
  await page.getByRole("button", { name: "Validate JSON" }).click();
  await page.getByText("Task conforms to schema v1.").waitFor();
  await page.getByRole("button", { name: "Form", exact: true }).click();
  assert.equal(await page.getByLabel("Model endpoint", { exact: true }).inputValue(), task.agent.endpoint);
  assert.equal(await page.getByLabel("Model name", { exact: true }).inputValue(), task.agent.model);
  assert.equal(await page.getByLabel("Ollama thinking").inputValue(), "off");
  assert.equal(await page.getByLabel("Ollama decision format").inputValue(), "schema");
  assert.equal(await page.getByLabel("Record a native Playwright trace").isChecked(), false);
  assert.equal(await page.getByLabel("Store filtered model responses in the local trace").isChecked(), false);
  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByRole("heading", { name: "Autonomous execution", exact: true }).waitFor();
  await page.getByText(/All recorded actions and independent assertions passed/).waitFor({ timeout: 240000 });
  } else {
    await page.goto(`${url}/#/runs/${resumeRunId}`);
    await page.getByRole("heading", { name: "Autonomous execution", exact: true }).waitFor();
  }
  const runId = resumeRunId ?? page.url().split("/").at(-1);
  const repository = new RunRepository(runsDirectory);
  const detail = await repository.detail(runId);
  assert.equal(detail.result.status, "passed");
  assert.equal(detail.agent.verifiedCompletion, true);
  assert.equal(detail.agent.declaredCompletion, true);
  assert.ok(detail.result.assertions.every((item) => item.status === "passed"));
  assert.equal((await repository.integrity(runId)).status, "consistent");
  if (!resumeRunId) assert.ok(liveDecisions.length, "No live model decisions observed in Studio polling");
  await page.getByText("http://127.0.0.1:11434", { exact: true }).waitFor();
  await page.getByText(/Temperature 0.*Thinking off.*Decision format schema/).waitFor();
  await page.getByText("Model decision trace", { exact: true }).click();
  await page.getByRole("button", { name: /Inspect step 1/ }).click();
  await page.locator("#operation-detail").getByLabel("Capture states").waitFor();
  await page.screenshot({ path: join(root, "studio-live-workshop.png"), fullPage: true });
  Object.assign(report, { runId, verdict: detail.result.status, decisions: detail.agent.decisionCount,
    actions: detail.agent.actionCount, durationMs: detail.result.durationMs,
    ...(!resumeRunId ? { liveDecisionPolls: liveDecisions.length } : { resumedVisualChecks: true }),
    endpointVisible: true, configurationVerified: true, nativeTraceOptIn: true,
    integrity: await repository.integrity(runId) });

  // Inspect the genuine initial model failure, including its rejected executed action.
  await page.goto(`${url}/#/runs/${initial[2].runId}`);
  await page.getByRole("heading", { name: "Failure diagnosis" }).waitFor();
  await page.getByText("Model decision trace", { exact: true }).click();
  await page.getByRole("button", { name: /Inspect step 3 · failed/ }).waitFor();
  await page.getByText(/Agent completion not declared.*Independent verification not passed/).waitFor();
  report.realFailureDisplayed = true;
  await page.screenshot({ path: join(root, "studio-cart-failure.png"), fullPage: true });

  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Compare", exact: true }).click();
  await page.getByLabel("Baseline run").selectOption(initial[2].runId);
  await page.getByLabel("Candidate run").selectOption(post[2].runId);
  await page.getByRole("button", { name: "Compare runs", exact: true }).click();
  await page.getByText(/Task contract · identical/).waitFor();
  await page.getByRole("heading", { name: "Verification unchanged", exact: true }).waitFor();
  report.comparison = "no verified recovery; both cart runs failed; identical task and assertions";
  await page.screenshot({ path: join(root, "studio-live-comparison.png"), fullPage: true });

  // Deterministic execution through the same real UI.
  const fixed = await json(resolve("examples/tasks/fixed.json"));
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Tasks", exact: true }).click();
  await page.getByRole("link", { name: "New task" }).first().click();
  await page.getByLabel("Import JSON").setInputFiles({ name: "fixed.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(fixed)) });
  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByText(/All recorded actions and independent assertions passed/).waitFor({ timeout: 15000 });
  report.deterministicRunId = page.url().split("/").at(-1);
  report.deterministicStatus = "passed";
  report.pageErrors = errors;
  assert.deepEqual(errors, []);
  await writeFile(join(root, "studio-verification.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(report));
} finally { await browser.close(); }
