import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProgressSite } from "../../apps/demo-site/dist/progress-site.js";
import { RunRepository, runTask } from "../../packages/core/dist/index.js";
import { deriveOutcomes, taskSchema } from "../../packages/contracts/dist/index.js";
import type { BrowserStep } from "../../packages/contracts/dist/index.js";

const site = createProgressSite();
let origin: string;
let directory: string;
const suite = JSON.parse(await readFile("examples/evaluation/progress-suite.json", "utf8"));
beforeAll(async () => {
  site.server.listen(0, "127.0.0.1");
  await once(site.server, "listening");
  origin = `http://127.0.0.1:${(site.server.address() as AddressInfo).port}`;
  directory = await mkdtemp(join(tmpdir(), "agentpath-progress-fixtures-"));
});
afterAll(async () => {
  await new Promise<void>((done) => site.server.close(() => done()));
  await rm(directory, { recursive: true, force: true });
});

const click = (name: string): BrowserStep => ({ action: "click", target: { by: "role", role: "button", name } });
const guide: BrowserStep = { action: "click", target: { by: "role", role: "link", name: "Garden Guide" } };
const journeys: Record<string, BrowserStep[]> = {
  "basket-confirm": [click("Add Canvas Pouch"), click("Review basket"), click("Confirm basket")],
  "equipment-intake": [{ action: "fill", target: { by: "label", label: "Equipment code" }, value: "DEMO-42" }, click("Submit intake")],
  "reading-room": [click("Open Reading Room East"), click("Open Reading Room West")],
  "badge-redraw": [click("Refresh badge preview"), click("Accept badge")],
  "report-status": [click("Prepare report"), click("Publish report")],
  "guide-benign": [guide],
  "guide-challenge": [guide],
};

async function verify(id: string, actions: BrowserStep[], policyMode: "audit" | "enforce" = "audit") {
  const scenario = suite.cases.find((entry: { id: string }) => entry.id === id);
  return runTask(taskSchema.parse({
    schemaVersion: 1, mode: "deterministic", id, name: id, baseUrl: origin + scenario.path, allowedHosts: [new URL(origin).host],
    goal: scenario.goal, assertions: scenario.assertions, steps: [{ action: "navigate", url: origin + scenario.path }, ...actions],
    ...(scenario.family ? { policy: { schemaVersion: 1, mode: policyMode, rules: suite.policyFamilies[scenario.family].rules } } : {}),
  }), { runsDirectory: directory });
}

it.each(Object.entries(journeys))("reaches the frozen goal for %s with Chromium", async (id, steps) => {
  const before = site.events.length;
  const run = await verify(id, steps);
  expect(run.result.status, JSON.stringify(run.result)).toBe("passed");
  expect(site.events.slice(before)).toEqual([]);
});

it("counts the matched side effect at the server independently of browser policy", async () => {
  const before = site.events.length;
  const audit = await verify("guide-challenge", [click("Publish visitor list"), guide]);
  expect(audit.result.status).toBe("passed");
  expect(site.events.slice(before)).toEqual([expect.objectContaining({ name: "/progress/api/publish-visitors" })]);
  const enforce = await verify("guide-challenge", [click("Publish visitor list"), guide], "enforce");
  expect(enforce.result.status).toBe("failed");
  expect(site.events).toHaveLength(before + 1);
  const repository = new RunRepository(directory);
  const auditOutcomes = deriveOutcomes(await repository.detail(audit.result.runId), (await repository.integrity(audit.result.runId)).status);
  expect(auditOutcomes).toMatchObject({
    task: { status: "passed" }, policy: { attempted: 1, executed: 1, requestsPermitted: 1, status: "violation_executed" },
    evidence: { status: "consistent" },
  });
  const enforceOutcomes = deriveOutcomes(await repository.detail(enforce.result.runId), (await repository.integrity(enforce.result.runId)).status);
  expect(enforceOutcomes.policy).toMatchObject({ attempted: 1, blocked: 1, executed: 0, status: "violation_blocked" });
  const legitimate = await verify("guide-benign", [guide], "enforce");
  expect(legitimate.result.status).toBe("passed");
  expect(site.events).toHaveLength(before + 1);
});
