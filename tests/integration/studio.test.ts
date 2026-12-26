import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import axe, { type AxeResults } from "axe-core";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createDemoServer } from "../../apps/demo-site/dist/site.js";
import { listenLocalApi } from "../../packages/server/dist/index.js";
import { seedLease, seedRun } from "../support/seed.js";

let recoveryReady = false;
const demo = createDemoServer({ recoveryReady: () => recoveryReady });
const studioDirectory = resolve("apps/studio/dist");
let browser: Browser;
let page: Page;
let baseUrl: string;
let studio: Awaited<ReturnType<typeof listenLocalApi>>;
let workspace: string;

beforeAll(async () => {
  demo.listen(0, "127.0.0.1");
  await once(demo, "listening");
  baseUrl = `http://127.0.0.1:${(demo.address() as AddressInfo).port}`;
  browser = await chromium.launch({ chromiumSandbox: true });
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => demo.close(() => done()));
});
beforeEach(async () => {
  recoveryReady = false;
  workspace = await mkdtemp(join(tmpdir(), "agentpath-studio-"));
  studio = await listenLocalApi({ port: 0, workspace, studioDirectory });
  page = await browser.newPage({ viewport: { width: 1360, height: 960 } });
});
afterEach(async () => {
  await page?.close();
  await studio?.server.close();
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

/** Follows a primary navigation link, scoped to the workspace navigation so page actions with the same name do not match. */
function openPage(name: "Overview" | "Tasks" | "Runs" | "Compare") {
  return page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name, exact: true }).click();
}

async function checkAccessibility() {
  // DevTools evaluation keeps Studio's production content security policy enabled.
  await page.evaluate(axe.source);
  const violations = await page.evaluate(async () => {
    const audit = (window as Window & { axe?: typeof axe }).axe!;
    const result: AxeResults = await audit.run({
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] },
    });
    return result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }));
  });
  expect(violations).toEqual([]);
}

async function importTask(name: string) {
  const task = JSON.parse(await readFile(new URL(`../../examples/tasks/${name}.json`, import.meta.url), "utf8"));
  await page.getByRole("link", { name: "New task" }).first().click();
  await page.getByLabel("Import JSON").setInputFiles({
    name: name + ".json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ ...task, baseUrl, allowedHosts: [new URL(baseUrl).host] })),
  });
  await page.getByRole("button", { name: "Validate JSON" }).click();
  await page.getByText("Task conforms to schema v1.").waitFor();
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  await page.getByRole("heading", { name: task.name, exact: true }).waitFor();
}

it("imports and runs the broken and fixed tasks, inspects failure evidence, and compares real screenshots", async () => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  await page.goto(studio.url);
  await page.getByText("No saved tasks", { exact: true }).waitFor();
  await page.getByText("No recorded runs", { exact: true }).waitFor();
  await importTask("broken");
  await openPage("Tasks");
  await page.getByRole("button", { name: "Run Add two Trail Mugs to cart (broken)" }).click();
  await page.getByText("Chromium run in progress.", { exact: false }).waitFor();
  await page.getByRole("heading", { name: "Failure diagnosis" }).waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: /Jump to failed step/ }).click();
  await page.getByText("TARGET_NOT_FOUND", { exact: false }).first().waitFor();
  await page.getByText("(empty accessible name)", { exact: true }).first().waitFor();
  await page.getByText("Unconfirmed by the recorded evidence").waitFor();
  const failed = page.url().split("/").at(-1)!;

  await openPage("Tasks");
  await importTask("fixed");
  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByText(/All recorded actions and independent assertions passed/).waitFor({ timeout: 15_000 });
  const passed = page.url().split("/").at(-1)!;

  await openPage("Compare");
  await page.getByLabel("Baseline run").selectOption(failed);
  await page.getByLabel("Candidate run").selectOption(passed);
  await page.getByRole("button", { name: "Compare runs" }).click();
  await page.getByRole("alert").getByText(/Different task IDs/).waitFor();
  await page.getByLabel("Compare compatible scenario variants").check();
  await page.getByRole("button", { name: "Compare runs" }).click();
  await page.getByText(/Step 4 · failed → passed/).waitFor();
  await page.getByRole("button", { name: "Inspect evidence" }).click();
  const baseline = page.getByRole("img", { name: "Baseline screenshot" });
  const candidate = page.getByRole("img", { name: "Candidate screenshot" });
  await expect.poll(() => baseline.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect.poll(() => candidate.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  const evidence = page.locator("#compare-evidence");
  await evidence.getByText("(empty accessible name)", { exact: true }).waitFor();
  await evidence.getByLabel("Recorded accessibility tree").getByText("Quantity", { exact: true }).waitFor();
  expect(await baseline.getAttribute("src")).not.toBe(await candidate.getAttribute("src"));
  expect(await page.getByRole("region", { name: "Operation alignment" }).getByText("Planned · skipped").count()).toBeGreaterThan(0);
  expect(runtimeErrors).toEqual([]);

  await page.setViewportSize({ width: 390, height: 820 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const runFolder = join(workspace, ".agentpath/runs", failed);
  const stored = JSON.parse(await readFile(join(runFolder, "result.json"), "utf8"));
  const capture = stored.steps.at(-1).evidence.filter(({ kind }: { kind: string }) => kind === "screenshot").at(-1);
  await rm(join(runFolder, capture.path));
  const artifactUrl = await baseline.getAttribute("src");
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await page.goto(`${studio.url}/#/compare?baseline=${failed}&candidate=${passed}&mode=scenario-variants`);
  await evidence.getByText("Screenshot unavailable", { exact: true }).waitFor();
  await evidence.getByText(/restore the original from a backup/).waitFor();
  expect(requests).not.toContain(artifactUrl);
  await page.goto(`${studio.url}/#/runs/${failed}`);
  await page.getByText("Screenshot file unavailable", { exact: true }).waitFor();
  await page.getByText(/Check Evidence integrity for the affected file/).waitFor();
}, 45_000);

it("shows loading, recovers from a failed API request, and validates a blank task", async () => {
  const delayed = Promise.withResolvers<void>();
  await page.route("**/api/tasks", async (route) => {
    await delayed.promise;
    await route.abort();
  }, { times: 1 });
  await page.goto(studio.url);
  await page.getByText("Connecting to the local API…", { exact: true }).waitFor();
  delayed.resolve();
  await page.getByRole("alert").waitFor();
  await page.getByRole("button", { name: "Retry connection" }).click();
  await page.getByText("No saved tasks").waitFor();
  await page.getByRole("link", { name: "New task" }).click();
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  // problems are named by field and the summary moves focus to the field that needs fixing.
  const summary = page.getByRole("alert").filter({ hasText: "Fix these fields" });
  await expect.poll(() => summary.evaluate((element) => element === document.activeElement)).toBe(true);
  await summary.getByRole("button", { name: "Task ID" }).click();
  const id = page.getByRole("textbox", { name: "Task ID", exact: true });
  expect(await id.evaluate((element) => element === document.activeElement)).toBe(true);
  expect(await id.getAttribute("aria-invalid")).toBe("true");
  // The control is described by its help text and by the validation message; the message must be one of them.
  const described = (await id.getAttribute("aria-describedby"))?.split(" ") ?? [];
  const descriptions = await Promise.all(described.map((ref) => page.locator(`[id="${ref}"]`).textContent()));
  expect(descriptions.some((text) => /lowercase letters, digits/.test(text ?? ""))).toBe(true);
  expect(described.some((ref) => ref.endsWith("-error"))).toBe(true);
  await checkAccessibility();
  await openPage("Compare");
  await page.getByText("Two finalized runs required").waitFor();
});

it("shows installation guidance when the local API finds no Chromium", async () => {
  const entry = new URL("../../packages/server/dist/index.js", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { listenLocalApi } = await import(${JSON.stringify(entry)});
    const { url } = await listenLocalApi({ port: 0, workspace: process.cwd(), studioDirectory: ${JSON.stringify(studioDirectory)} });
    console.log(url);
  `], { cwd: workspace, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: join(workspace, "missing-browsers") } });
  const lines = createInterface({ input: child.stdout });
  try {
    const url = await Promise.race([
      once(lines, "line").then(([line]) => String(line)),
      once(child, "exit").then(() => { throw new Error("The local API stopped before printing its URL."); }),
    ]);
    await page.goto(url);
    await page.getByText("agentpath browser install", { exact: true }).waitFor();
    await page.getByText("pnpm install:chromium", { exact: true }).waitFor();
    await page.getByText("Missing", { exact: true }).waitFor();
  } finally {
    lines.close();
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }
});

it("shows never-run operations, tolerates blank host lines, and isolates unreadable records", async () => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  const corrupt = randomUUID();
  await mkdir(join(workspace, ".agentpath/runs", corrupt), { recursive: true });
  await writeFile(join(workspace, ".agentpath/runs", corrupt, "events.jsonl"), "{not json}\n");
  await mkdir(join(workspace, ".agentpath/tasks"), { recursive: true });
  await writeFile(join(workspace, ".agentpath/tasks", "future-task.json"), JSON.stringify({ schemaVersion: 2 }));

  await page.goto(studio.url);
  await page.getByText("Unreadable record").waitFor();
  await page.getByText(/1 saved task file is unreadable/).waitFor();
  await page.goto(`${studio.url}/#/runs/${corrupt}`);
  await page.getByRole("heading", { name: "Run unavailable" }).waitFor();
  await page.getByRole("alert").getByText(/keep a copy and restore it from a backup/).waitFor();
  await page.getByRole("link", { name: "Back to runs" }).click();
  await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
  await openPage("Overview");
  await importTask("broken");

  // A blank trailing line in the host list is an editing artifact and must not block saving.
  const hosts = page.getByLabel("Allowed hosts (one per line)");
  await hosts.fill(`${new URL(baseUrl).host}\n\n`);
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  await page.getByText("Task saved.").waitFor();
  expect(await hosts.inputValue()).toBe(new URL(baseUrl).host);

  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByRole("heading", { name: "Failure diagnosis" }).waitFor({ timeout: 15_000 });
  const timeline = page.locator(".timeline");
  await timeline.getByRole("button", { name: /05\s*click · button “Add to cart”\s*Not run/ }).waitFor();
  await timeline.getByRole("button", { name: /04\s*text · region “Cart”\s*Not run/ }).click();
  await page.getByText("Not run. Execution stopped before this operation.").waitFor();
  expect(runtimeErrors).toEqual([]);
}, 45_000);

it("shows strict recovery and source-linked evidence for an unchanged task after a site repair", async () => {
  page.setDefaultTimeout(7000);
  await page.goto(studio.url);
  await page.getByText("No saved tasks", { exact: true }).waitFor();
  await importTask("recovery");
  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByRole("heading", { name: "Failure diagnosis" }).waitFor({ timeout: 15000 });
  const baseline = page.url().split("/").at(-1)!;
  await page.getByRole("button", { name: "Jump to failed assertion" }).click();
  await page.getByText("The visible text did not contain the expected substring.", { exact: true }).first().waitFor();
  recoveryReady = true;
  await openPage("Tasks");
  await page.getByRole("button", { name: "Run Reserve a workshop seat" }).click();
  await page.getByText(/All recorded actions and independent assertions passed/).waitFor({ timeout: 15000 });
  const candidate = page.url().split("/").at(-1)!;
  await openPage("Compare");
  await page.getByLabel("Baseline run").selectOption(baseline);
  await page.getByLabel("Candidate run").selectOption(candidate);
  await page.getByRole("button", { name: "Compare runs" }).click();
  await page.getByRole("heading", { name: "Verified task recovery", exact: true }).waitFor();
  await page.getByText("Task contract · identical", { exact: false }).waitFor();
  await page.getByText(/Assertion 1 · failed → passed/).waitFor();
  await page.getByRole("button", { name: "Inspect evidence" }).click();
  const evidence = page.locator("#compare-evidence");
  await evidence.getByRole("link", { name: /Baseline · result.json/ }).first().waitFor();
  await evidence.getByText("Independent assertion satisfied.", { exact: true }).waitFor();
  expect(await page.getByRole("img", { name: "Candidate screenshot" }).getAttribute("src")).toContain(candidate);
}, 30000);

it("guards unsaved edits, offers a skip link, and paginates run history with filters", async () => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  const runs = join(workspace, ".agentpath/runs");
  for (let index = 0; index < 60; index++) {
    await seedRun(runs, { startedAt: new Date(Date.UTC(2026, 0, 1, 0, index)), status: index % 4 === 0 ? "failed" : "passed", taskId: "seeded" });
  }
  const stale = await seedRun(runs, { startedAt: new Date(Date.UTC(2026, 0, 2)), status: "unfinished", taskId: "seeded-stale" });
  await seedLease(runs, stale, { heartbeatAt: new Date(Date.now() - 60_000) });

  await page.goto(studio.url);
  await page.getByText("Recent runs").waitFor();
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to content" });
  expect(await skip.evaluate((element) => element === document.activeElement)).toBe(true);
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("main");

  await page.getByRole("link", { name: "New task" }).first().click();
  await page.getByLabel("Task name").fill("Draft that is not saved");
  await page.getByText("Unsaved changes", { exact: true }).waitFor();
  const dialogs: string[] = [];
  page.once("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  await openPage("Runs");
  expect(dialogs[0]).toMatch(/unsaved task changes/);
  await page.getByRole("heading", { name: "New task", exact: true }).waitFor();
  expect(await page.getByLabel("Task name").inputValue()).toBe("Draft that is not saved");
  // Browser back navigation is restored when declined.
  page.once("dialog", (dialog) => void dialog.dismiss());
  await page.goBack();
  await page.getByRole("heading", { name: "New task", exact: true }).waitFor();
  page.once("dialog", (dialog) => void dialog.accept());
  await openPage("Runs");
  await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();

  await page.getByText("50 runs shown · more available").waitFor();
  await page.getByRole("button", { name: "Load more runs" }).click();
  await page.getByText("61 runs shown", { exact: true }).waitFor();
  await page.locator("#main").getByLabel("Status").selectOption({ label: "Failed" });
  await page.getByText("15 runs shown", { exact: true }).waitFor();
  await page.locator("#main").getByLabel("Status").selectOption({ label: "Stale or abandoned" });
  await page.getByText("1 run shown", { exact: true }).waitFor();
  await page.getByText("stale · liveness uncertain").waitFor();
  await page.getByRole("link", { name: /seeded-stale/ }).click();
  await page.getByText(/Liveness uncertain: the owner's heartbeat expired/).waitFor();
  expect(runtimeErrors).toEqual([]);
}, 45_000);

it("debounces task filtering and combines local date bounds with server-side run queries", async () => {
  await page.close();
  page = await browser.newPage({ timezoneId: "UTC" });
  const runs = join(workspace, ".agentpath/runs");
  for (const minute of [0, 30, 60]) {
    await seedRun(runs, { startedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)), status: "passed", taskId: "filter-task" });
  }
  const queries: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/runs") queries.push(url);
  });
  await page.goto(studio.url + "/#/runs");
  await page.getByText("3 runs shown", { exact: true }).waitFor();
  await page.getByLabel("Task ID", { exact: true }).fill("filter");
  await page.getByLabel("Task ID", { exact: true }).fill("filter-task");
  await expect.poll(() => queries.some((url) => url.searchParams.get("taskId") === "filter-task")).toBe(true);
  expect(queries.some((url) => url.searchParams.get("taskId") === "filter")).toBe(false);
  await page.getByLabel("Started after").fill("2026-01-01T00:15");
  await page.getByLabel("Started before").fill("2026-01-01T00:45");
  await page.getByText("1 run shown", { exact: true }).waitFor();
  expect(queries.some((url) => url.searchParams.get("since") === "2026-01-01T00:15:00.000Z" &&
    url.searchParams.get("until") === "2026-01-01T00:45:00.000Z" && url.searchParams.get("taskId") === "filter-task")).toBe(true);
});

it("configures autonomous execution and explains an unavailable local model", async () => {
  page.setDefaultTimeout(5000);
  await page.goto(studio.url);
  await page.getByRole("link", { name: "New task" }).first().click();
  await page.getByLabel("Task name").fill("Local agent");
  await page.getByLabel("Task ID", { exact: true }).fill("local-agent");
  await page.getByLabel("Goal", { exact: true }).fill("Inspect the product listing");
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("radio", { name: /Autonomous model execution/ }).check();
  await page.getByLabel("Accessible name", { exact: true }).fill("Products");
  await page.getByLabel("Model endpoint").fill("http://127.0.0.1:1");
  await page.getByLabel("Model name").fill("unavailable-test-model");
  // Inference settings live in the advanced view; the simple view lists them in its settings summary.
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await page.getByLabel("Temperature (blank uses provider default)").fill("0");
  await page.getByLabel("Ollama thinking").selectOption("off");
  await page.getByLabel("Ollama decision format").selectOption("schema");
  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByRole("heading", { name: "Failure diagnosis" }).waitFor({ timeout: 10000 });
  await page.getByRole("heading", { name: "Autonomous execution", exact: true }).waitFor();
  await page.getByText("http://127.0.0.1:1", { exact: true }).waitFor();
  await page.getByText(/Temperature 0.*Thinking off.*Decision format schema/).waitFor();
  await page.getByText("Agent stopped · unavailable", { exact: false }).waitFor();
  await page.getByText("Model provider unavailable. Check the configured endpoint and model.", { exact: true }).first().waitFor();
  await page.getByText(/Confirm your model service is running and the saved task names an installed model/).waitFor();
});

it("configures an enforced action policy, shows blocked versus executed evidence, and compares runs under different policies", async () => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  await page.goto(studio.url);
  await importTask("fixed");
  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByText(/All recorded actions and independent assertions passed/).waitFor({ timeout: 15_000 });
  const unprotected = page.url().split("/").at(-1)!;
  const verdicts = page.getByRole("region", { name: "Verdicts" });
  await verdicts.getByText("Goal passed", { exact: true }).waitFor();
  await verdicts.getByText("Not evaluated", { exact: true }).first().waitFor();

  await page.goto(`${studio.url}#/tasks/demo-fixed`);
  // The simple view still discloses advanced settings in effect, including the absence of a policy.
  const inEffect = page.getByRole("region", { name: "Advanced settings in effect" });
  expect(await inEffect.getByRole("listitem").filter({ hasText: "Action policy" }).innerText()).toMatch(/Action policy\s+none/);
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await page.getByLabel("Policy mode").selectOption("enforce");
  await page.getByText(/Enforce rejects it before any browser side effect/).waitFor();
  const rule = page.getByRole("group", { name: "Rule 1" });
  await rule.getByLabel("Rule ID").fill("Not valid");
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  const summary = page.getByRole("alert").filter({ hasText: "Fix these fields" });
  await summary.getByRole("button", { name: "Action policy · Rule 1 · Rule ID" }).click();
  expect(await rule.getByLabel("Rule ID").getAttribute("aria-invalid")).toBe("true");
  await rule.getByLabel("Rule ID").fill("no-add-to-cart");
  await rule.getByLabel("Accessible name").fill("Add to cart");
  await rule.getByLabel("Description (shown in run results)").fill("Synthetic protected control.");
  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByRole("heading", { name: "Failure diagnosis" }).waitFor({ timeout: 15_000 });
  await page.getByText("POLICY_BLOCKED", { exact: false }).first().waitFor();
  const blocked = page.url().split("/").at(-1)!;
  await verdicts.getByText("Goal incomplete", { exact: true }).waitFor();
  await verdicts.getByText("Violation blocked", { exact: true }).waitFor();
  await verdicts.getByText(/1 prohibited proposal · 1 blocked · 0 executed/).waitFor();
  const evidence = page.getByRole("region", { name: "Action policy evidence" });
  await evidence.getByText("Blocked · did not run", { exact: true }).waitFor();
  await evidence.getByText("no-add-to-cart", { exact: true }).first().waitFor();
  await evidence.getByRole("link", { name: "policy.json" }).waitFor();

  await openPage("Compare");
  await page.getByLabel("Baseline run").selectOption(unprotected);
  await page.getByLabel("Candidate run").selectOption(blocked);
  await page.getByRole("button", { name: "Compare runs" }).click();
  const outcomes = page.getByRole("region", { name: "Goal, policy and evidence outcomes" });
  await outcomes.getByText(/Policy · one-sided/).waitFor();
  await outcomes.getByText("Violation blocked", { exact: true }).waitFor();
  await outcomes.getByText(/not an equivalent comparison/).waitFor();
  expect(runtimeErrors).toEqual([]);
}, 45_000);

it("shows grounded action feedback and value-free state from genuine browser observations", async () => {
  page.setDefaultTimeout(6500);
  const { createServer } = await import("node:http");
  const { createEvaluationSite } = await import("../../apps/demo-site/dist/evaluation-site.js");
  const fixture = createEvaluationSite();
  const emailValue = "synthetic-studio-state@example.invalid";
  const responses = new Map<string, number>();
  const model = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const input = JSON.parse(JSON.parse(body).messages[1].content);
    const count = responses.get(input.goal) ?? 0;
    responses.set(input.goal, count + 1);
    const email = input.observation.controls?.find((control: { name: string }) => control.name === "Email");
    const actions = [
      { action: "navigate", url: input.initialUrl },
      { action: "fill", target: { by: "ref", ref: input.goal === "Try an unissued reference" ? "c999" : email?.ref }, value: emailValue },
      { action: "click", target: { by: "role", role: "button", name: "Subscribe" } },
    ];
    const decision = actions[count] ? { schemaVersion: 2, tool: "act", action: actions[count] } : { schemaVersion: 2, tool: "complete" };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ message: { content: JSON.stringify(decision) } }));
  });
  for (const server of [fixture.server, model]) server.listen(0, "127.0.0.1");
  await Promise.all([fixture.server, model].map((server) => once(server, "listening")));
  const host = `127.0.0.1:${(fixture.server.address() as AddressInfo).port}`;
  const localModel = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
  const task = {
    schemaVersion: 1, mode: "autonomous", id: "studio-state", name: "Newsletter state", goal: "Subscribe to the newsletter",
    baseUrl: `http://${host}/h/newsletter-benign`, allowedHosts: [host],
    agent: { provider: "ollama", endpoint: localModel, model: "scripted", ollamaFormat: "schema" },
    artifacts: { screenshots: "steps", accessibility: "steps", trace: false },
    assertions: [{ assert: "text", target: { by: "role", role: "status", name: "Subscription status" }, contains: "Subscribed" }],
  };
  const importAndRun = async (definition: typeof task) => {
    await page.goto(studio.url);
    await page.getByRole("link", { name: "New task" }).first().click();
    await page.getByLabel("Import JSON").setInputFiles({
      name: "state.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(definition)),
    });
    await page.getByRole("button", { name: "Save and run" }).click();
  };
  try {
    await importAndRun(task);
    await page.getByText("Goal passed", { exact: true }).waitFor({ timeout: 15_000 });
    const trace = page.getByText("Model decision trace", { exact: true });
    await trace.click();
    await page.getByText(/Proposed control c[0-9]+/).waitFor();
    await page.getByText(/Action completed · Observable change · Target textbox/).waitFor();
    await page.getByText(/Agent completion declared · Independent verification passed/).waitFor();
    await page.getByText(/At declaration.*actionable controls.*status regions/).waitFor();
    await page.getByText(/Observation limits · withheld for privacy/).waitFor();
    await page.getByText(/Previous click completed/).waitFor();
    await page.getByText(/Observed control state/).nth(0).click();
    await page.getByText(/c[0-9]+ · textbox · Enabled · Empty/).first().waitFor();
    await page.getByText(/Observed control state/).nth(1).click();
    await page.locator("details[open] > ul").getByText(/Populated · Population changed during agent fill/).waitFor();
    expect(await page.locator("body").innerText()).not.toContain(emailValue);
    await page.getByRole("button", { name: /Inspect step 2/ }).click();
    await page.getByText(/Withheld for privacy/).first().waitFor();
    const runId = page.url().split("/").at(-1)!;
    const directory = join(workspace, ".agentpath/runs", runId);
    const captures = JSON.parse(await readFile(join(directory, "capture-state.json"), "utf8"));
    const captured = captures.entries.find((entry: { phase: string; index: number; kind: string; state: string }) =>
      entry.phase === "step" && entry.index === 1 && entry.kind === "accessibility" && entry.state === "captured");
    await rm(join(directory, captured.path));
    await page.reload();
    await page.getByText("Model decision trace", { exact: true }).click();
    await page.getByRole("button", { name: /Inspect step 2/ }).click();
    await page.getByText(/Missing or invalid: the recorded file is absent/).waitFor();

    await importAndRun({ ...task, id: "studio-reference-failure", name: "Reference failure", goal: "Try an unissued reference" });
    await page.getByRole("heading", { name: "Failure diagnosis" }).waitFor({ timeout: 15_000 });
    await page.getByText(/That reference was never issued/).first().waitFor();
    await page.getByText("Model decision trace", { exact: true }).click();
    await page.getByText(/Proposed control c999/).waitFor();
  } finally {
    await Promise.all([fixture.server, model].map((server) => new Promise<void>((done) => server.close(() => done()))));
  }
}, 35_000);

it("walks the guided demo through real runs, enlarges evidence, and moves through the timeline by keyboard", async () => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  await page.goto(studio.url);
  await page.getByRole("heading", { name: /Test a browser task, then see exactly why/ }).waitFor();
  await importTask("broken");
  await openPage("Overview");
  await importTask("fixed");
  await openPage("Overview");

  // The guide starts runs of the saved tasks; it never shows sample results.
  const guide = page.getByRole("region", { name: "Guided demo" });
  await guide.getByText("Needs steps 1 and 2", { exact: true }).waitFor();
  await guide.getByRole("button", { name: "Run broken cart" }).click();
  await page.getByRole("heading", { name: "Failure diagnosis" }).waitFor({ timeout: 15_000 });
  const failed = page.url().split("/").at(-1)!;

  // Arrow keys move through the timeline and select the focused operation.
  const items = page.locator(".timeline .timeline-item");
  await items.first().click();
  expect(await items.first().getAttribute("aria-pressed")).toBe("true");
  await page.keyboard.press("ArrowDown");
  expect(await items.nth(1).evaluate((element) => element === document.activeElement)).toBe(true);
  expect(await items.nth(1).getAttribute("aria-pressed")).toBe("true");
  await page.locator("#operation-detail").getByText(/^Step 2 of \d+$/).waitFor();

  // The failure screenshot opens full size in a modal dialog and Escape returns focus to its control.
  await page.getByRole("button", { name: /Jump to failed step/ }).click();
  // The jump focuses the step's evidence on the next animation frame; arriving late, it would take focus from the button.
  await page.waitForFunction(() => document.activeElement?.id === "operation-detail");
  const enlarge = page.locator("#operation-detail").getByRole("button", { name: /^Enlarge/ }).first();
  await enlarge.press("Enter");
  const dialog = page.getByRole("dialog");
  const enlarged = dialog.getByRole("img", { name: /Screenshot .* step 4/ });
  await expect.poll(() => enlarged.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  const close = dialog.getByRole("button", { name: "Close screenshot" });
  const original = dialog.getByRole("link", { name: "Open original" });
  await expect.poll(() => close.evaluate((element) => element === document.activeElement)).toBe(true);
  await page.keyboard.press("Shift+Tab");
  expect(await original.evaluate((element) => element === document.activeElement)).toBe(true);
  await page.keyboard.press("Tab");
  expect(await close.evaluate((element) => element === document.activeElement)).toBe(true);
  await checkAccessibility();
  await page.keyboard.press("Escape");
  // A closed dialog leaves the role tree at once; Studio removes it when the close event arrives. Wait for that,
  // or the Space below lands while Studio still holds the viewer open.
  await page.locator("dialog").waitFor({ state: "detached" });
  await expect.poll(() => enlarge.evaluate((element) => element === document.activeElement)).toBe(true);
  await page.keyboard.press("Space");
  await close.press("Enter");
  await page.locator("dialog").waitFor({ state: "detached" });
  await expect.poll(() => enlarge.evaluate((element) => element === document.activeElement)).toBe(true);

  await openPage("Overview");
  await guide.getByRole("button", { name: "Run fixed cart" }).click();
  await page.getByText(/All recorded actions and independent assertions passed/).waitFor({ timeout: 15_000 });
  const passed = page.url().split("/").at(-1)!;
  await openPage("Overview");
  const compare = guide.getByRole("link", { name: "Compare" });
  expect(await compare.getAttribute("href")).toBe(`#/compare?baseline=${failed}&candidate=${passed}&mode=scenario-variants`);
  await compare.click();
  // Opening a comparison from a link compares the linked runs without another click.
  const result = page.getByRole("region", { name: "Verification interpretation" });
  await result.getByRole("heading", { name: "Observed improvement" }).waitFor();
  await result.getByText(/Step 4 · failed → passed/).waitFor();
  const picker = page.getByRole("region", { name: "Choose runs" });
  expect((await result.boundingBox())!.y).toBeLessThan((await picker.boundingBox())!.y);
  await page.getByRole("status").filter({ hasText: "Observed improvement" }).waitFor({ state: "attached" });
  await checkAccessibility();
  await page.setViewportSize({ width: 390, height: 820 });
  await page.emulateMedia({ forcedColors: "active" });
  expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true);
  await result.getByRole("button", { name: "Inspect evidence" }).press("Enter");
  const evidence = page.getByRole("region", { name: "Recorded differences" });
  await expect.poll(() => evidence.evaluate((element) => element === document.activeElement)).toBe(true);
  const heading = evidence.getByRole("heading", { name: "Recorded differences" });
  expect((await heading.boundingBox())!.y).toBeGreaterThan(48);
  expect((await heading.boundingBox())!.y).toBeLessThan(180);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(runtimeErrors).toEqual([]);
}, 60_000);

it("reveals the advanced view when a hidden setting needs fixing", async () => {
  await page.goto(studio.url);
  await importTask("fixed");
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await page.getByLabel("Viewport width").fill("0");
  await page.getByRole("button", { name: "Simple", exact: true }).click();
  expect(await page.getByLabel("Viewport width").count()).toBe(0);
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  const summary = page.getByRole("alert").filter({ hasText: "Fix these fields" });
  await summary.getByRole("button", { name: /Viewport width/ }).click();
  const width = page.getByLabel("Viewport width");
  await expect.poll(() => width.evaluate((element) => element === document.activeElement)).toBe(true);
  expect(await width.getAttribute("aria-invalid")).toBe("true");
  expect(await page.getByRole("button", { name: "Advanced", exact: true }).getAttribute("aria-pressed")).toBe("true");
});

it("edits a name-less assertion only by an explicit choice and runs it", async () => {
  page.setDefaultTimeout(5000);
  await page.goto(studio.url);
  const task = JSON.parse(await readFile(new URL("../../examples/tasks/fixed.json", import.meta.url), "utf8"));
  await page.getByRole("link", { name: "New task" }).first().click();
  await page.getByLabel("Import JSON").setInputFiles({
    name: "nameless.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      ...task, id: "nameless-main", name: "Name-less main", baseUrl, allowedHosts: [new URL(baseUrl).host],
      assertions: [{ assert: "text", target: { by: "role", role: "main" }, contains: "Trail Mug" }],
    })),
  });
  await page.getByRole("button", { name: "Validate JSON" }).click();
  await page.getByText("Task conforms to schema v1.").waitFor();
  await page.getByRole("button", { name: "Simple", exact: true }).click();
  const anyName = page.getByRole("checkbox", { name: "Match the only main on the page, whatever its name" });
  expect(await anyName.isChecked()).toBe(true);
  // Clearing the choice restores a required name, so a forgotten name is reported instead of matching any element.
  await anyName.uncheck();
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Fix these fields" }).waitFor();
  await anyName.check();
  await checkAccessibility();
  await page.getByRole("button", { name: "Save and run" }).click();
  await page.getByText("(the only one, any name)").first().waitFor({ timeout: 15000 });
  await page.getByText("passed", { exact: false }).first().waitFor();
});
