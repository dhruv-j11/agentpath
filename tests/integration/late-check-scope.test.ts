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
import { failureGuidance, runTask } from "../../packages/core/dist/index.js";

// the late check may only claim "passed later" for the condition that actually failed,
// and withheld near matches are counted by the reason they were left out. Real Chromium, pages served here so
// the frozen Repair-or-Report lab is untouched.
const pages: Record<string, string> = {
  "/readonly": `<!doctype html><title>Read-only</title><main><label>Workspace <input readonly value="Acme"></label></main>`,
  "/overlay": `<!doctype html><title>Overlay</title><main><button>Continue</button>
    <div style="position:fixed;inset:0;background:rgba(0,0,0,.2)" aria-hidden="true"></div></main>`,
  "/select": `<!doctype html><title>Select</title><main><button>Plan</button>
    <label for="size">Size</label><select id="size"><option>Small</option><option disabled>Large</option></select></main>`,
  "/typed-name": `<!doctype html><title>Typed name</title><main><label>Search <input></label>
    <button>Find Trail Mug</button></main>`,
};
let server: Server;
let host = "";
let runsDirectory = "";

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/moved") {
      // Redirects to the same server under a host name that is not allowed.
      response.writeHead(302, { location: `http://localhost:${(server.address() as AddressInfo).port}/readonly` });
      response.end();
      return;
    }
    const body = pages[request.url ?? ""];
    response.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    response.end(body ?? "not found");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  runsDirectory = await mkdtemp(join(tmpdir(), "agentpath-late-scope-"));
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  await rm(runsDirectory, { recursive: true, force: true });
});

function task(page: string, steps: unknown[]): Task {
  return taskSchema.parse({
    schemaVersion: 1, id: `late-scope-${page}`, name: page, mode: "deterministic", goal: "Exercise the late check scope.",
    baseUrl: `http://${host}/`, allowedHosts: [host], browser: { timeoutMs: 800 },
    steps: [{ action: "navigate", url: page }, ...steps], assertions: [{ assert: "visible", target: { by: "role", role: "main" } }],
  });
}

async function failure(definition: Task, captureText = false): Promise<Failure> {
  const { result } = await runTask(definition, { runsDirectory, captureText });
  expect(result.status, JSON.stringify(result)).toBe("failed");
  if (result.status !== "failed") throw new Error("unreachable");
  return result.failure as Failure;
}

describe("late check scope", () => {
  it("re-checks editability for a fill on a read-only input instead of calling the page slow", async () => {
    const definition = task("readonly", [{ action: "fill", target: { by: "label", label: "Workspace" }, value: "Beta" }]);
    const failed = await failure(definition);
    expect(failed.category).toBe("TARGET_NOT_INTERACTABLE");
    expect(failed.observation.lateCheck?.outcome).toBe("still-failing");
    const guidance = failureGuidance(definition, failed);
    expect(guidance.suggestedChanges.some((change) => change.path === "/browser/timeoutMs")).toBe(false);
    expect(guidance.findings.some((finding) => finding.statement.includes("slower than the timeout"))).toBe(false);
  });

  it("records no late check for a click blocked by an overlay, which it cannot observe", async () => {
    const definition = task("overlay", [{ action: "click", target: { by: "role", role: "button", name: "Continue" } }]);
    const failed = await failure(definition);
    expect(failed.observation).toMatchObject({ matchCount: 1, visible: true, enabled: true });
    expect(failed.observation.lateCheck).toBeUndefined();
    expect(failureGuidance(definition, failed).suggestedChanges).toEqual([]);
  });

  it("records no late check for a select on a control that is not a select", async () => {
    const definition = task("select", [{ action: "select", target: { by: "role", role: "button", name: "Plan" }, option: { by: "label", label: "Pro" } }]);
    const failed = await failure(definition);
    expect(failed.observation.errorKind).toBe("wrong_control_type");
    expect(failed.observation.lateCheck).toBeUndefined();
    expect(failureGuidance(definition, failed).suggestedChanges).toEqual([]);
  });

  it("records no late check for a disabled option, which it cannot observe", async () => {
    const definition = task("select", [{ action: "select", target: { by: "label", label: "Size" }, option: { by: "label", label: "Large" } }]);
    const failed = await failure(definition);
    expect(failed.observation.errorKind).toBe("option_disabled");
    expect(failed.observation.lateCheck).toBeUndefined();
  });
});

describe("withheld near matches", () => {
  const steps = [
    { action: "fill", target: { by: "label", label: "Search" }, value: "Trail Mug" },
    { action: "click", target: { by: "role", role: "button", name: "Find trail mugs" } },
  ];

  it("does not count a name containing a typed value as withheld after input when capture is on", async () => {
    const failed = await failure(task("typed-name", steps), true);
    expect(JSON.stringify(failed.observation)).not.toContain("Trail Mug");
    expect(failed.observation.nearMatchesWithheld).toBeUndefined();
    expect(failed.observation.nearMatchesRedacted).toBe(1);
  });

  it("counts it as redacted, not as withheld after input, before anything was typed", async () => {
    const failed = await failure(task("typed-name", [...steps].reverse()));
    expect(failed.location).toMatchObject({ phase: "step", index: 1 });
    expect(JSON.stringify(failed.observation)).not.toContain("Trail Mug");
    expect(failed.observation.nearMatchesWithheld).toBeUndefined();
    expect(failed.observation.nearMatchesRedacted).toBe(1);
  });
});

describe("failed requests", () => {
  it("does not count a request AgentPath itself blocked as a failure of the site", async () => {
    const definition = task("moved", []);
    const { result, directory } = await runTask(definition, { runsDirectory });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("unreachable");
    expect(result.failure.category).toBe("NAVIGATION_FAILURE");
    const browser = JSON.parse(await readFile(join(directory, "browser-observations.json"), "utf8"));
    expect(browser.failedRequests).toBeUndefined();
    expect(failureGuidance(definition, result.failure as Failure, browser).findings.some((finding) => finding.pointsTo === "site")).toBe(false);
  });
});
