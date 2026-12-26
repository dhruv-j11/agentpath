import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDemoServer } from "../../apps/demo-site/dist/site.js";
import {
  accessibilitySnapshotSchema, environmentSchema, failureEvidenceSchema, runEventSchema, runResultSchema, taskSchema,
} from "../../packages/contracts/dist/index.js";
import type { RunEvent } from "../../packages/contracts/dist/index.js";
import { readRunResult, runTask, UnsupportedExecutionModeError } from "../../packages/core/dist/index.js";

const exec = promisify(execFile);
const cli = resolve("packages/cli/dist/main.js");
const demo = createDemoServer();
let baseUrl: string;
let runsDirectory: string;

beforeAll(async () => {
  const scratch = resolve(".agentpath");
  await mkdir(scratch, { recursive: true });
  runsDirectory = await mkdtemp(join(scratch, "test-"));
  demo.listen(0, "127.0.0.1");
  await once(demo, "listening");
  const address = demo.address();
  if (!address || typeof address === "string") throw new Error("The demo did not start on TCP.");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => demo.close(() => done()));
  if (runsDirectory) await rm(runsDirectory, { recursive: true, force: true });
});

function serverOrigin(server: ReturnType<typeof createServer>): string {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fixture did not start on TCP.");
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(name: string) {
  const task = JSON.parse(await readFile(new URL(`../../examples/tasks/${name}.json`, import.meta.url), "utf8"));
  return { ...task, baseUrl, allowedHosts: [new URL(baseUrl).host] };
}

async function withServer(
  handler: RequestListener,
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(serverOrigin(server));
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

async function json(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

describe("Chromium runner", () => {
  it("passes the fixed shopping task and records a schema-valid and inspectable artifact bundle", async () => {
    const task = await fixture("fixed");
    task.artifacts.trace = true;
    const observed: RunEvent[] = [];
    const { directory, result } = await runTask(task, { runsDirectory, onEvent: (event) => observed.push(event) });
    expect(result.status, JSON.stringify(result)).toBe("passed");
    expect(result.steps.map(({ status }) => status)).toEqual(Array(5).fill("passed"));
    expect(result.assertions.map(({ status }) => status)).toEqual(Array(4).fill("passed"));
    expect(result.steps[3]?.evidence.map(({ path }) => path)).toEqual([
      "evidence/step-3-before-accessibility.json", "evidence/step-3-before.png",
      "evidence/step-3-after-accessibility.json", "evidence/step-3-after.png",
    ]);
    expect(runResultSchema.parse(await json(join(directory, "result.json")))).toEqual(result);
    expect(await readRunResult(directory)).toEqual(result);
    const events = (await readFile(join(directory, "events.jsonl"), "utf8")).trim().split("\n")
      .map((line) => runEventSchema.parse(JSON.parse(line)));
    expect(events).toEqual(observed);
    expect(events.map(({ sequence }) => sequence)).toEqual(events.map((_, index) => index));
    expect(events[0]?.type).toBe("run.started");
    expect(events.at(-1)?.type).toBe("run.finished");
    const environment = environmentSchema.parse(await json(join(directory, "environment.json")));
    expect(environment.browserVersion).toBeTruthy();
    expect(environment.engine).toBe("chromium");
    for (const artifact of result.artifacts) {
      const path = join(directory, artifact.path);
      const bytes = await readFile(path);
      if (artifact.kind === "screenshot") expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      if (artifact.kind === "trace") expect(bytes.subarray(0, 4).toString("hex")).toBe("504b0304");
      if (artifact.kind === "accessibility") accessibilitySnapshotSchema.parse(await json(path));
    }
    expect(result.artifacts).toContainEqual({ kind: "trace", path: "trace.zip" });
  });

  it("reports the missing accessible name from real browser evidence", async () => {
    const { directory, result } = await runTask(await fixture("broken"), { runsDirectory });
    expect(result).toMatchObject({
      status: "failed",
      failure: {
        category: "TARGET_NOT_FOUND",
        location: { phase: "step", index: 3, action: "select" },
        observed: expect.stringContaining("empty accessible name"),
        observation: { matchCount: 0, role: "combobox", roleCandidateCount: 1, unnamedRoleCandidateCount: 1 },
      },
    });
    expect(result.steps).toHaveLength(4);
    expect(result.assertions).toHaveLength(0);
    const failure = failureEvidenceSchema.parse(await json(join(directory, "evidence/failure.json")));
    expect(failure.observation.unnamedRoleCandidateCount).toBe(1);
    const snapshot = accessibilitySnapshotSchema.parse(await json(join(directory, "evidence/step-3-after-accessibility.json")));
    expect(snapshot.nodes).toContainEqual({ role: "combobox", name: "" });
    expect(result.artifacts).not.toContainEqual(expect.objectContaining({ kind: "trace" }));
  });

  it("rejects an ambiguous click instead of acting on the first match", async () => {
    const { result } = await runTask(await fixture("ambiguous"), { runsDirectory });
    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "TARGET_AMBIGUOUS", location: { phase: "step", index: 4 }, observation: { matchCount: 2 } },
    });
    expect(result.assertions).toHaveLength(0);
  });

  it("fails the independent assertion even when every planned step passes", async () => {
    const { result } = await runTask(await fixture("assertion-failure"), { runsDirectory });
    expect(result.steps.every(({ status }) => status === "passed")).toBe(true);
    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "ASSERTION_FAILED", location: { phase: "assertion", index: 3, assertion: "text" } },
    });
  });

  it("rejects invalid and unsupported tasks without creating run directories", async () => {
    const before = await readdir(runsDirectory);
    const task = await fixture("fixed");
    delete task.steps;
    await expect(runTask({ ...task, schemaVersion: 42 }, { runsDirectory })).rejects.toThrow(/schemaVersion/);
    await expect(runTask({ ...task, mode: "autonomous" }, { runsDirectory })).rejects.toThrow(UnsupportedExecutionModeError);
    expect(await readdir(runsDirectory)).toEqual(before);
  });

  it("finalizes a pre-cancelled run without launching Chromium", async () => {
    const { directory, result } = await runTask(await fixture("fixed"), {
      runsDirectory, signal: AbortSignal.abort(),
    });
    expect(result).toMatchObject({ status: "cancelled", steps: [], assertions: [] });
    const environment = environmentSchema.parse(await json(join(directory, "environment.json")));
    expect(environment.browserVersion).toBeUndefined();
    expect(await readRunResult(directory)).toEqual(result);
  });

  it("cancels during a pending step and persists a cancelled result", async () => {
    const controller = new AbortController();
    const task = await fixture("broken");
    task.browser.timeoutMs = 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = performance.now();
    try {
      const { result } = await runTask(task, {
        runsDirectory, signal: controller.signal,
        onEvent: (event) => {
          if (event.type === "step.started" && event.action === "select") {
            timer = setTimeout(() => controller.abort(), 100);
          }
        },
      });
      expect(result.status).toBe("cancelled");
      expect(result.steps.at(-1)).toMatchObject({ action: "select", status: "cancelled" });
      expect(result.assertions).toHaveLength(0);
      expect(performance.now() - start).toBeLessThan(10_000);
    } finally {
      clearTimeout(timer);
    }
  });

  it("reports a failing navigation when the destination returns 404", async () => {
    const task = await fixture("fixed");
    task.steps = [{ action: "navigate", url: "/does-not-exist" }];
    const { result } = await runTask(task, { runsDirectory });
    expect(result).toMatchObject({
      status: "failed",
      failure: { category: "NAVIGATION_FAILURE", observation: { httpStatus: 404 } },
    });
  });

  it("distinguishes a disabled action target from a missing one", async () => {
    await withServer((_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end("<button disabled>Save</button>");
    }, async (baseUrl) => {
      const task = await fixture("fixed");
      const { result } = await runTask({
        ...task, baseUrl, allowedHosts: [new URL(baseUrl).host], browser: { timeoutMs: 750 },
        steps: [
          { action: "navigate", url: "/" },
          { action: "click", target: { by: "role", role: "button", name: "Save" } },
        ],
      }, { runsDirectory });
      expect(result).toMatchObject({
        status: "failed",
        failure: { category: "TARGET_NOT_INTERACTABLE", observation: { matchCount: 1, enabled: false } },
      });
    });
  });

  it("blocks out-of-scope HTTP redirect hops before they reach the destination", async () => {
    let reached = false;
    const forbidden = createServer((_request, response) => {
      reached = true;
      response.end("Unexpected destination");
    });
    forbidden.listen(0, "127.0.0.1");
    await once(forbidden, "listening");
    const forbiddenOrigin = serverOrigin(forbidden);
    const redirect = createServer((request, response) => {
      if (request.url === "/") {
        response.writeHead(302, { location: "/next" });
      } else {
        response.writeHead(302, { location: forbiddenOrigin });
      }
      response.end();
    });
    redirect.listen(0, "127.0.0.1");
    await once(redirect, "listening");
    try {
      const task = await fixture("fixed");
      task.baseUrl = serverOrigin(redirect);
      task.allowedHosts = [new URL(task.baseUrl).host];
      task.steps = [{ action: "navigate", url: "/" }];
      const { result } = await runTask(task, { runsDirectory });
      expect(result).toMatchObject({
        status: "failed",
        failure: {
          category: "NAVIGATION_FAILURE",
          observation: { disallowedHost: new URL(forbiddenOrigin).host },
        },
      });
      expect(reached).toBe(false);
    } finally {
      await Promise.all([redirect, forbidden].map((server) => new Promise<void>((done) => server.close(() => done()))));
    }
  });

  it("uses label-based fill and key press and omits the submitted value from structured reports", async () => {
    await withServer((_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(`<form aria-label="Catalog search"><label>Search <input name="q"></label></form>
        <section aria-label="Result"></section><script>
          document.forms[0].addEventListener('submit', (event) => {
            event.preventDefault();
            document.querySelector('section').textContent = new FormData(event.target).get('q');
            history.pushState(null, '', '?q=' + encodeURIComponent(new FormData(event.target).get('q')));
          });
        </script>`);
    }, async (baseUrl) => {
      const secret = "private string 9ce71";
      const label = { by: "label", label: "Search" };
      const { directory, result } = await runTask({
        schemaVersion: 1, id: "label-and-key", name: "Submit the search", baseUrl,
        goal: "Search", mode: "deterministic", allowedHosts: [new URL(baseUrl).host],
        steps: [
          { action: "navigate", url: "/" },
          { action: "fill", target: label, value: secret },
          { action: "press", target: label, key: "Enter" },
        ],
        assertions: [{ assert: "text", target: { by: "role", name: "Result", role: "region" }, contains: secret }],
        artifacts: { accessibility: "steps" },
      }, { runsDirectory });
      expect(result.status, JSON.stringify(result)).toBe("passed");
      expect(result.steps.at(-1)?.url).toBe(baseUrl + "/");
      for (const path of ["result.json", "events.jsonl", ...result.artifacts.map(({ path }) => path)]) {
        const report = await readFile(join(directory, path), "utf8");
        expect(report).not.toContain(secret);
        expect(report).not.toContain(encodeURIComponent(secret));
      }
    });
  });

  it("initializes and runs a task through the CLI with machine-readable exit behavior", async () => {
    const path = join(runsDirectory, "cli-task.json");
    await exec(process.execPath, [cli, "init", path]);
    await expect(exec(process.execPath, [cli, "init", path])).rejects.toMatchObject({ code: 2 });
    const created = await json(path);
    const task = { ...taskSchema.parse(created), baseUrl, allowedHosts: [new URL(baseUrl).host] };
    await writeFile(path, JSON.stringify(task));
    const args = [cli, "run", path, "--runs-dir", runsDirectory, "--json"];
    const { stdout } = await exec(process.execPath, args);
    const output = JSON.parse(stdout);
    expect(runResultSchema.parse(output.result).status).toBe("passed");
    expect(await readRunResult(output.directory)).toEqual(output.result);

    await writeFile(path, JSON.stringify({ ...task, assertions: [{ assert: "url", pattern: "about:blank" }] }));
    const failed = await exec(process.execPath, args).catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: 1, stdout: expect.stringContaining("ASSERTION_FAILED") });
    await writeFile(path, "{}");
    await expect(exec(process.execPath, args)).rejects.toMatchObject({
      code: 2, stderr: expect.stringContaining("Invalid task configuration"),
    });
  });
});
