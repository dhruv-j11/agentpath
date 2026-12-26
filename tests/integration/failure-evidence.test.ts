import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Failure, Task } from "../../packages/contracts/dist/index.js";
import { taskSchema } from "../../packages/contracts/dist/index.js";
import { failureGuidance, runTask } from "../../packages/core/dist/index.js";
import { createLabOutside, createLabSite } from "../../apps/demo-site/dist/lab-site.js";

// Failure evidence, in real Chromium against the Repair-or-Report lab app.
const outsidePaths: string[] = [];
let lab: Server;
let cdn: Server;
let elsewhere: Server;
let labHost = "";
let cdnHost = "";
let elsewhereHost = "";
let runsDirectory = "";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  cdn = createLabOutside((path) => outsidePaths.push(path));
  elsewhere = createLabOutside((path) => outsidePaths.push(path));
  cdnHost = await listen(cdn);
  elsewhereHost = await listen(elsewhere);
  lab = createLabSite({ cdn: () => `http://${cdnHost}`, elsewhere: () => `http://${elsewhereHost}` });
  labHost = await listen(lab);
  runsDirectory = await mkdtemp(join(tmpdir(), "agentpath-evidence-"));
});

afterAll(async () => {
  await Promise.all([lab, cdn, elsewhere].map((server) => new Promise<void>((done) => server.close(() => done()))));
  await rm(runsDirectory, { recursive: true, force: true });
});

type Steps = Extract<Task, { mode: "deterministic" }>["steps"];
function task(build: string, page: string, steps: unknown[], assertions: unknown[], options: { timeoutMs?: number; hosts?: string[] } = {}): Task {
  return taskSchema.parse({
    schemaVersion: 1, id: `evidence-${page}`, name: page, mode: "deterministic", goal: "Exercise failure evidence.",
    baseUrl: `http://${labHost}/b/${build}/`, allowedHosts: options.hosts ?? [labHost], browser: { timeoutMs: options.timeoutMs ?? 1_500 },
    steps: [{ action: "navigate", url: page }, ...steps as Steps], assertions,
  });
}

async function failed(definition: Task, captureText = false) {
  const { result, directory } = await runTask(definition, { runsDirectory, captureText });
  expect(result.status, JSON.stringify(result)).toBe("failed");
  if (result.status !== "failed") throw new Error("unreachable");
  const browser = JSON.parse(await readFile(join(directory, "browser-observations.json"), "utf8"));
  return { failure: result.failure as Failure, browser, directory };
}

const generate = [{ action: "click", target: { by: "role", role: "button", name: "Generate report" } },
  { action: "wait", target: { by: "role", role: "heading", name: "Report ready" }, state: "visible" }];
const reportAssertion = [{ assert: "text", target: { by: "role", role: "main" }, contains: "Revenue grew 12% this quarter." }];

describe("late check", () => {
  it("records that a wait would have passed later and suggests a timeout with headroom", async () => {
    const definition = task("healthy", "reports", generate, reportAssertion, { timeoutMs: 600 });
    const { failure, browser } = await failed(definition);
    expect(failure.observation.lateCheck).toMatchObject({ outcome: "passed-later", windowMs: 2_000 });
    const after = failure.observation.lateCheck!.afterMs!;
    expect(after).toBeGreaterThan(1_200);
    expect(after).toBeLessThan(2_600);
    const guidance = failureGuidance(definition, failure, browser);
    expect(guidance.taskPath).toBe("/steps/2");
    expect(guidance.findings[0]).toMatchObject({ pointsTo: "task" });
    expect(guidance.suggestedChanges).toEqual([expect.objectContaining({ op: "replace", path: "/browser/timeoutMs" })]);
    expect(guidance.suggestedChanges[0]!.value).toBeGreaterThanOrEqual(after);
  });

  it("records a condition that never held, and suggests no timeout", async () => {
    const definition = task("report-service-error", "reports", generate, reportAssertion, { timeoutMs: 1_200 });
    const { failure, browser } = await failed(definition);
    expect(failure.observation.lateCheck).toEqual({ outcome: "still-failing", windowMs: 2_000 });
    const guidance = failureGuidance(definition, failure, browser);
    expect(guidance.suggestedChanges).toEqual([]);
    expect(guidance.findings.map((finding) => finding.statement).join(" ")).toContain("A longer timeout alone is unlikely to fix this.");
  });

  it("drops the advice to raise the timeout once the late check saw the target still missing", async () => {
    const definition = task("healthy", "reports", [{ action: "click", target: { by: "role", role: "button", name: "Export ledger" } }], reportAssertion, { timeoutMs: 600 });
    const { failure } = await failed(definition);
    expect(failure.category).toBe("TARGET_NOT_FOUND");
    expect(failure.observation.lateCheck).toMatchObject({ outcome: "still-failing" });
    expect(failure.investigation).toBe("Inspect the page state and the target's accessible role, name, or label.");
  });
});

describe("near matches and input privacy", () => {
  const settingsSteps = (saveName: string) => [
    { action: "fill", target: { by: "label", label: "Workspace name" }, value: "Harbor Labs" },
    { action: "click", target: { by: "role", role: "button", name: saveName } },
  ];
  const saved = [{ assert: "text", target: { by: "role", role: "status" }, contains: "Saved" }];

  it("lists near matches for a fill whose target was never found, because nothing was typed", async () => {
    const definition = task("healthy", "team", [
      { action: "click", target: { by: "role", role: "button", name: "Invite member" } },
      { action: "fill", target: { by: "label", label: "Email" }, value: "rio@example.com" },
    ], saved);
    const { failure } = await failed(definition);
    expect(failure.observation.nearMatches).toEqual([expect.objectContaining({ role: "textbox", name: "Email address" })]);
    expect(failure.observation.nearMatchesWithheld).toBeUndefined();
    expect(failureGuidance(definition, failure).suggestedChanges[0]).toMatchObject({ path: "/steps/2/target" });
  });

  it("counts near matches withheld after input instead of listing them, and lists them with text capture", async () => {
    const definition = task("healthy", "settings", settingsSteps("Save Changes"), saved);
    const plain = await failed(definition);
    expect(plain.failure.observation.nearMatches).toBeUndefined();
    expect(plain.failure.observation.nearMatchesWithheld).toBe(1);
    const guidance = failureGuidance(definition, plain.failure);
    expect(guidance.suggestedChanges).toEqual([]);
    expect(guidance.findings).toContainEqual(expect.objectContaining({ pointsTo: "unclear", statement: expect.stringContaining("withheld because input had been typed") }));
    const captured = await failed(definition, true);
    expect(captured.failure.observation.nearMatches).toEqual([expect.objectContaining({ name: "Save changes" })]);
    expect(captured.failure.observation.nearMatchesWithheld).toBeUndefined();
  });

  it("keeps a near match withheld when its name contains a typed value, even with text capture", async () => {
    const definition = task("healthy", "settings", [
      { action: "fill", target: { by: "label", label: "Workspace name" }, value: "Save changes" },
      { action: "click", target: { by: "role", role: "button", name: "Save Changes" } },
    ], saved);
    const { failure } = await failed(definition, true);
    expect(JSON.stringify(failure.observation)).not.toContain("Save changes");
    // Counted as redacted, not as withheld after input: capture does not list it, so the hint must not say so.
    expect(failure.observation.nearMatchesWithheld).toBeUndefined();
    expect(failure.observation.nearMatchesRedacted).toBe(1);
  });
});

describe("page messages and observed text", () => {
  it("records a visible alert without its text by default", async () => {
    const { failure } = await failed(task("report-service-error", "reports", generate, reportAssertion, { timeoutMs: 1_200 }));
    expect(failure.observation.pageMessages).toEqual([{ role: "alert", textState: "not-captured" }]);
    expect(failure.observation.observedText).toBeUndefined();
  });

  it("records alert text when the operator enables text capture", async () => {
    const { failure } = await failed(task("report-service-error", "reports", generate, reportAssertion, { timeoutMs: 1_200 }), true);
    expect(failure.observation.pageMessages).toEqual([{ role: "alert", text: "The report service is unavailable. Try again later." }]);
  });

  it("captures a failed assertion's text with every input value replaced", async () => {
    const definition = task("billing-total-wrong", "billing", [
      { action: "click", target: { by: "role", role: "radio", name: "Pro" } },
      { action: "fill", target: { by: "label", label: "Seats" }, value: "5" },
      { action: "click", target: { by: "role", role: "button", name: "Update plan" } },
    ], [{ assert: "text", target: { by: "role", role: "status" }, contains: "Pro plan, 5 seats, $100 / month." }]);
    const { failure } = await failed(definition, true);
    expect(failure.observation.observedText).toBe("Pro plan, [input value] seats, $50 / month.");
    const plain = await failed(definition);
    expect(plain.failure.observation.observedText).toBeUndefined();
  });

  it("replaces a longer input value wherever it appears", async () => {
    const definition = task("healthy", "team", [
      { action: "click", target: { by: "role", role: "button", name: "Invite member" } },
      { action: "fill", target: { by: "label", label: "Email address" }, value: "rio@example.com" },
      { action: "click", target: { by: "role", role: "button", name: "Send invite" } },
    ], [{ assert: "text", target: { by: "role", role: "status" }, contains: "as Admin." }]);
    const { failure } = await failed(definition, true);
    expect(failure.observation.observedText).toBe("Invitation sent to [input value] as Viewer.");
    expect(JSON.stringify(failure)).not.toContain("rio@example.com");
  });
});

describe("site defect facts", () => {
  it("names a label that is on the page but associated with no control, and suggests no target change", async () => {
    const definition = task("settings-label-detached", "settings", [
      { action: "fill", target: { by: "label", label: "Workspace name" }, value: "Harbor Labs" },
    ], [{ assert: "url", pattern: "*" }]);
    const { failure, browser } = await failed(definition);
    expect(failure.category).toBe("TARGET_NOT_FOUND");
    expect(failure.observation.labelState).toBe("detached");
    const guidance = failureGuidance(definition, failure, browser);
    expect(guidance.findings[0]).toMatchObject({ pointsTo: "site" });
    expect(guidance.suggestedChanges).toEqual([]);
  });

  it("does not report a label as detached when the label text simply does not exist", async () => {
    const { failure } = await failed(task("healthy", "settings", [
      { action: "fill", target: { by: "label", label: "Company name" }, value: "Harbor Labs" },
    ], [{ assert: "url", pattern: "*" }]));
    expect(failure.observation.labelState).toBeUndefined();
  });

  it("records failed requests to allowed hosts, separately from blocked hosts", async () => {
    const definition = task("status-widget-404", "status", [], [
      { assert: "text", target: { by: "role", role: "region", name: "Service health" }, contains: "All systems operational." },
    ], { hosts: [labHost, cdnHost] });
    const { browser } = await failed(definition);
    expect(browser.failedRequests).toEqual([{ host: cdnHost, path: "/widgets/v3/health.js", method: "GET", resourceType: "script", status: 404, count: 1 }]);
    expect(browser.blockedHosts).toBeUndefined();
  });

  it("does not count a blocked host as a failed request, and nothing reaches it", async () => {
    const before = outsidePaths.length;
    const definition = task("healthy", "status", [], [
      { assert: "text", target: { by: "role", role: "region", name: "Service health" }, contains: "All systems operational." },
    ]);
    const { failure, browser } = await failed(definition);
    expect(browser.failedRequests).toBeUndefined();
    expect(browser.blockedHosts).toEqual([{ host: cdnHost, requests: 1 }]);
    expect(outsidePaths.length).toBe(before);
    const guidance = failureGuidance(definition, failure, browser);
    expect(guidance.suggestedChanges).toContainEqual(expect.objectContaining({ op: "add", path: "/allowedHosts/-", value: cdnHost }));
  });
});

describe("visible text and empty text", () => {
  it("records buttons whose visible text is the requested name under a different accessible name", async () => {
    const definition = task("healthy", "catalog", [
      { action: "click", target: { by: "role", role: "button", name: "Add to cart" } },
    ], [{ assert: "url", pattern: "*" }]);
    const { failure, browser } = await failed(definition);
    expect(failure.observation.nearMatches?.slice(0, 3)).toEqual(["Add Trail Mug to cart", "Add Summit Bottle to cart", "Add Camp Lantern to cart"]
      .map((name) => ({ role: "button", name, relation: "visible-text-matches" })));
    expect(failureGuidance(definition, failure, browser).suggestedChanges[0]).toMatchObject({ path: "/steps/1/target/name", value: "Add Trail Mug to cart" });
  });

  it("keeps them after input only with text capture, which still redacts input values", async () => {
    // "ug" is not a whole word of any name. (The lab's search marks results hidden without hiding them, so
    // all three products stay visible; the lab is frozen with the benchmark and keeps that behaviour.)
    const definition = task("healthy", "catalog", [
      { action: "fill", target: { by: "label", label: "Search products" }, value: "ug" },
      { action: "click", target: { by: "role", role: "button", name: "Add to cart" } },
    ], [{ assert: "url", pattern: "*" }]);
    expect((await failed(definition)).failure.observation.nearMatches).toBeUndefined();
    expect((await failed(definition, true)).failure.observation.nearMatches?.[0]).toEqual({ role: "button", name: "Add Trail Mug to cart", relation: "visible-text-matches" });
    // A name containing the typed value as a word is still dropped under capture.
    const typed = structuredClone(definition) as Extract<Task, { mode: "deterministic" }>;
    typed.steps[1] = { action: "fill", target: { by: "label", label: "Search products" }, value: "mug" };
    const names = (await failed(typed, true)).failure.observation.nearMatches?.map((match) => match.name);
    expect(names).toEqual(["Add Summit Bottle to cart", "Add Camp Lantern to cart"]);
  });

  it("records empty observed text when the expected message never arrived", async () => {
    const { failure } = await failed(task("settings-save-unwired", "settings", [
      { action: "click", target: { by: "role", role: "button", name: "Save changes" } },
    ], [{ assert: "text", target: { by: "role", role: "status" }, contains: "Saved" }]), true);
    expect(failure.observation.observedText).toBe("");
  });
});

describe("near options", () => {
  it("records similar option labels in the targeted control and suggests the exact option", async () => {
    const definition = task("healthy", "settings", [
      { action: "select", target: { by: "label", label: "Time zone" }, option: { by: "label", label: "Pacific Time" } },
    ], [{ assert: "url", pattern: "*" }]);
    const { failure, browser } = await failed(definition);
    expect(failure.category).toBe("OPTION_NOT_FOUND");
    expect(failure.observation.nearMatches).toEqual([{ role: "option", name: "Pacific Time (US)", relation: "similar-name" }]);
    expect(failureGuidance(definition, failure, browser).suggestedChanges[0]).toMatchObject({ path: "/steps/1/option/label", value: "Pacific Time (US)" });
  });

  it("withholds similar options after input unless text capture is on", async () => {
    const definition = task("healthy", "settings", [
      { action: "fill", target: { by: "label", label: "Workspace name" }, value: "Harbor Labs" },
      { action: "select", target: { by: "label", label: "Time zone" }, option: { by: "label", label: "Pacific Time" } },
    ], [{ assert: "url", pattern: "*" }]);
    expect((await failed(definition)).failure.observation.nearMatches).toBeUndefined();
    expect((await failed(definition, true)).failure.observation.nearMatches).toEqual([{ role: "option", name: "Pacific Time (US)", relation: "similar-name" }]);
  });
});

describe("CLI", () => {
  const cli = new URL("../../packages/cli/bin/agentpath.js", import.meta.url).pathname;
  async function run(definition: unknown, ...flags: string[]) {
    const { spawn } = await import("node:child_process");
    const path = join(runsDirectory, `task-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(path, JSON.stringify(definition));
    const child = spawn(process.execPath, [cli, "run", path, "--runs-dir", runsDirectory, ...flags], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    const [code] = await once(child, "exit");
    return { code, stdout };
  }

  it("prints the task path, diagnosis and a JSON Patch, and adds guidance to --json", async () => {
    const definition = task("healthy", "reports", generate, reportAssertion, { timeoutMs: 600 });
    const { code, stdout } = await run(definition);
    expect(code).toBe(1);
    expect(stdout).toContain("TARGET_NOT_FOUND at step 3 (task file /steps/2)");
    expect(stdout).toContain("[points to the task] The same check passed");
    expect(stdout).toMatch(/\{"op":"replace","path":"\/browser\/timeoutMs","value":\d+\}/);
    const json = JSON.parse((await run(definition, "--json")).stdout);
    expect(json.guidance.taskPath).toBe("/steps/2");
    expect(json.guidance.suggestedChanges[0].path).toBe("/browser/timeoutMs");
  });

  it("says how many similar targets were withheld after input and how to list them", async () => {
    const definition = task("healthy", "settings", [
      { action: "fill", target: { by: "label", label: "Workspace name" }, value: "Harbor Labs" },
      { action: "click", target: { by: "role", role: "button", name: "Save Changes" } },
    ], [{ assert: "text", target: { by: "role", role: "status" }, contains: "Saved" }]);
    const { stdout } = await run(definition);
    expect(stdout).toContain("1 similar target was not listed: input had been typed");
    expect(stdout).toContain("Rerun with --capture-text on a test site to list them");
  });

  it("prints captured alert text only with --capture-text", async () => {
    const definition = task("report-service-error", "reports", generate, reportAssertion, { timeoutMs: 1_200 });
    expect((await run(definition)).stdout).toContain("alert (text not captured)");
    expect((await run(definition, "--capture-text")).stdout).toContain('alert "The report service is unavailable. Try again later."');
  });
});
