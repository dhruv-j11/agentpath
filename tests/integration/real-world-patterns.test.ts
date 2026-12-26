import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Failure, Task } from "../../packages/contracts/dist/index.js";
import { taskSchema } from "../../packages/contracts/dist/index.js";
import { runTask } from "../../packages/core/dist/index.js";
import { createRealWorldSite } from "../../apps/demo-site/dist/real-world-site.js";

// Patterns found by the Real-world benchmark, reproduced locally in real Chromium.
const outsideHits: string[] = [];
const outside = createServer((request, response) => {
  outsideHits.push(request.url ?? "");
  response.setHeader("content-type", "text/javascript");
  response.end("document.getElementById('hide').onclick = () => { document.getElementById('target').style.display = 'none'; };");
});
let outsideOrigin = "";
let site: Server;
let host = "";
let runsDirectory = "";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  outsideOrigin = `http://${await listen(outside)}`;
  site = createRealWorldSite(() => outsideOrigin);
  host = await listen(site);
  runsDirectory = await mkdtemp(join(tmpdir(), "agentpath-real-world-"));
});

afterAll(async () => {
  await Promise.all([site, outside].map((server) => new Promise<void>((done) => server.close(() => done()))));
  await rm(runsDirectory, { recursive: true, force: true });
});

type Steps = Extract<Task, { mode: "deterministic" }>["steps"];
function task(path: string, steps: unknown[], assertions: unknown[] = [{ assert: "url", pattern: "*" }], timeoutMs = 1_200): Task {
  return taskSchema.parse({
    schemaVersion: 1, id: `real-world-${path.slice(1)}`, name: path, mode: "deterministic", goal: "Reproduce a real-world pattern.",
    baseUrl: `http://${host}`, allowedHosts: [host], browser: { timeoutMs },
    steps: [{ action: "navigate", url: path }, ...steps as Steps], assertions,
  });
}

async function failed(definition: Task): Promise<{ failure: Failure; directory: string }> {
  const { result, directory } = await runTask(definition, { runsDirectory });
  expect(result.status, JSON.stringify(result)).toBe("failed");
  if (result.status !== "failed") throw new Error("unreachable");
  return { failure: result.failure, directory };
}

describe("an assertion on an element that stayed empty", () => {
  it("says the element had no text, not only that it was not visible", async () => {
    const { failure } = await failed(task("/empty-status", [{ action: "click", target: { by: "role", role: "button", name: "Subscribe" } }],
      [{ assert: "text", target: { by: "role", role: "status" }, contains: "You are subscribed" }]));
    expect(failure.category).toBe("ASSERTION_FAILED");
    expect(failure.observed).toBe("The matched element was not visible, and it had no text.");
  });

  it("does not call an element empty when it has text but no size", async () => {
    const { failure } = await failed(task("/collapsed-status", [{ action: "click", target: { by: "role", role: "button", name: "Subscribe" } }],
      [{ assert: "text", target: { by: "role", role: "status" }, contains: "You are subscribed" }]));
    expect(failure.category).toBe("ASSERTION_FAILED");
    expect(failure.observed).toBe("The matched element was not visible.");
  });
});

describe("real-world target diagnostics", () => {
  it("records a similar name for a mistyped target and the timeout it waited", async () => {
    const { failure } = await failed(task("/examples", [{ action: "click", target: { by: "role", role: "link", name: "Add/Remove Element" } }]));
    expect(failure.category).toBe("TARGET_NOT_FOUND");
    expect(failure.observation.nearMatches).toEqual([{ role: "link", name: "Add/Remove Elements", relation: "similar-name" }]);
    expect(failure.observation.timeoutMs).toBe(1_200);
    expect(failure.observed).toContain("1200 ms operation timeout");
  });

  it("records a target with the same name and a different role", async () => {
    const { failure } = await failed(task("/docs-home", [{ action: "click", target: { by: "role", role: "button", name: "Get started" } }]));
    expect(failure.observation.nearMatches).toEqual([{ role: "link", name: "Get started", relation: "same-name-other-role" }]);
  });

  it("records a case-only difference", async () => {
    const { failure } = await failed(task("/examples", [{ action: "click", target: { by: "role", role: "link", name: "checkboxes" } }]));
    expect(failure.observation.nearMatches?.[0]).toEqual({ role: "link", name: "Checkboxes", relation: "case-or-spacing" });
  });

  it("still refuses a wrapped select by label and names its accessible name", async () => {
    const { failure } = await failed(task("/wrapped-select", [
      { action: "select", target: { by: "label", label: "Dropdown (select)" }, option: { by: "label", label: "Two" } },
    ]));
    expect(failure.category).toBe("TARGET_NOT_FOUND");
    expect(failure.observation.nearMatches).toEqual([{ role: "combobox", name: "Dropdown (select)", relation: "accessible-name-matches-label" }]);
  });

  it("explains several unnamed candidates", async () => {
    const { failure } = await failed(task("/unnamed-checkboxes", [{ action: "click", target: { by: "role", role: "checkbox", name: "checkbox 1" } }]));
    expect(failure.observed).toBe("No exact match. All 2 checkbox elements in scope had an empty accessible name.");
    expect(failure.observation).toMatchObject({ roleCandidateCount: 2, unnamedRoleCandidateCount: 2 });
  });

  it("withholds page-provided near matches after input, like other untrusted names", async () => {
    const { failure } = await failed(task("/examples", [
      { action: "fill", target: { by: "label", label: "Search examples" }, value: "add" },
      { action: "click", target: { by: "role", role: "link", name: "Add/Remove Element" } },
    ]));
    expect(failure.category).toBe("TARGET_NOT_FOUND");
    expect(failure.observation.nearMatches).toBeUndefined();
  });
});

describe("name-less inspection targets", () => {
  it("asserts text in the only unnamed main region", async () => {
    const { result } = await runTask(task("/unnamed-regions", [], [
      { assert: "text", target: { by: "role", role: "main" }, contains: "You successfully clicked an alert" },
    ]), { runsDirectory });
    expect(result.status, JSON.stringify(result)).toBe("passed");
  });

  it("keeps uniqueness: two unnamed lists fail instead of picking one", async () => {
    const { failure } = await failed(task("/unnamed-regions", [], [
      { assert: "text", target: { by: "role", role: "list" }, contains: "Buy oat milk" },
    ]));
    expect(failure).toMatchObject({ category: "ASSERTION_FAILED", observed: "Observed 2 matching elements." });
  });

  it("keeps names required for actions", () => {
    expect(taskSchema.safeParse({
      schemaVersion: 1, id: "nameless-click", name: "x", mode: "deterministic", goal: "x", baseUrl: "http://127.0.0.1:1",
      allowedHosts: ["127.0.0.1:1"], steps: [{ action: "click", target: { by: "role", role: "button" } }],
      assertions: [{ assert: "url", pattern: "*" }],
    }).success).toBe(false);
  });

  it("says when the page has embedded frames that were not searched", async () => {
    const { failure } = await failed(task("/framed-text", [], [
      { assert: "text", target: { by: "role", role: "main" }, contains: "Your content goes here." },
    ]));
    expect(failure.category).toBe("ASSERTION_FAILED");
    expect(failure.observation.embeddedFrames).toBe(1);
  });
});

describe("blocked hosts", () => {
  it("records the blocked script host while nothing reaches it", async () => {
    const before = outsideHits.length;
    const { failure, directory } = await failed(task("/cdn-script", [
      { action: "click", target: { by: "role", role: "button", name: "Hide" } },
      { action: "wait", target: { by: "role", role: "button", name: "Display None" }, state: "hidden" },
    ]));
    expect(failure.category).toBe("TIMEOUT");
    expect(failure.observed).toBe("The target did not become hidden within the 1200 ms operation timeout.");
    const browser = JSON.parse(await readFile(join(directory, "browser-observations.json"), "utf8"));
    expect(browser.blockedHosts).toEqual([{ host: new URL(outsideOrigin).host, requests: 1 }]);
    expect(outsideHits.length).toBe(before);
  });

  it("passes once the needed host is allowed", async () => {
    const definition = task("/cdn-script", [
      { action: "click", target: { by: "role", role: "button", name: "Hide" } },
      { action: "wait", target: { by: "role", role: "button", name: "Display None" }, state: "hidden" },
    ]);
    const { result, directory } = await runTask({ ...definition, allowedHosts: [host, new URL(outsideOrigin).host] }, { runsDirectory });
    expect(result.status, JSON.stringify(result)).toBe("passed");
    const browser = JSON.parse(await readFile(join(directory, "browser-observations.json"), "utf8"));
    expect(browser.blockedHosts).toBeUndefined();
  });
});

describe("CLI findings", () => {
  const cli = new URL("../../packages/cli/bin/agentpath.js", import.meta.url).pathname;
  async function run(definition: unknown, ...flags: string[]) {
    const { spawn } = await import("node:child_process");
    const { writeFile } = await import("node:fs/promises");
    const path = join(runsDirectory, `task-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(path, JSON.stringify(definition));
    const child = spawn(process.execPath, [cli, "run", path, "--runs-dir", runsDirectory, ...flags], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const [code] = await once(child, "exit");
    return { code, stdout, stderr };
  }

  it("prints similar targets, blocked hosts and the next step under a failure", async () => {
    const typo = await run(task("/examples", [{ action: "click", target: { by: "role", role: "link", name: "Add/Remove Element" } }]));
    expect(typo.code).toBe(1);
    expect(typo.stdout).toContain('  link "Add/Remove Elements" — similar name');
    expect(typo.stdout).toContain("Next: Compare the requested role and name");

    const cdn = await run(task("/cdn-script", [
      { action: "click", target: { by: "role", role: "button", name: "Hide" } },
      { action: "wait", target: { by: "role", role: "button", name: "Display None" }, state: "hidden" },
    ]));
    expect(cdn.stdout).toContain(`Blocked requests to hosts outside allowedHosts (not necessarily the cause): "${new URL(outsideOrigin).host}" (1)`);

    const json = await run(task("/cdn-script", [
      { action: "click", target: { by: "role", role: "button", name: "Hide" } },
      { action: "wait", target: { by: "role", role: "button", name: "Display None" }, state: "hidden" },
    ]), "--json");
    expect(JSON.parse(json.stdout).blockedHosts).toEqual([{ host: new URL(outsideOrigin).host, requests: 1 }]);
  });

  it("names the blocked destination host", async () => {
    const before = outsideHits.length;
    const { stdout } = await run(task("/leave", []));
    expect(stdout).toContain("NAVIGATION_FAILURE at step 1");
    expect(stdout).toContain(`Blocked destination host: "${new URL(outsideOrigin).host}"`);
    expect(outsideHits.length).toBe(before);
  });

  it("says a missing field is required", async () => {
    const definition = task("/examples", [{ action: "click", target: { by: "role", role: "link", name: "Checkboxes" } }]);
    const steps = structuredClone((definition as Extract<Task, { mode: "deterministic" }>).steps) as { target?: { name?: string } }[];
    delete steps[1]!.target!.name;
    const { code, stderr } = await run({ ...definition, steps });
    expect(code).toBe(2);
    expect(stderr).toContain("steps.1.target.name — Required");
  });

  it("stores no similar targets when accessibility capture is off", async () => {
    const definition = task("/examples", [{ action: "click", target: { by: "role", role: "link", name: "Add/Remove Element" } }]);
    const { failure } = await failed({ ...definition, artifacts: { ...definition.artifacts, accessibility: "off" } });
    expect(failure.observation.nearMatches).toBeUndefined();
  });
});
