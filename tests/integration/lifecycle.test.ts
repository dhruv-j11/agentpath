import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import type { Browser, BrowserServer } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { runTask, RunRepository } from "../../packages/core/dist/index.js";
import { Deadline } from "../../packages/core/dist/timing.js";
import type { RunEvent } from "../../packages/contracts/dist/index.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function root() {
  const path = await mkdtemp(join(tmpdir(), "agentpath-lifecycle-"));
  roots.push(path);
  return path;
}

const task = {
  schemaVersion: 1, id: "bounded", name: "Bounded task", goal: "Observe lifecycle",
  mode: "deterministic", baseUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1"],
  browser: { timeoutMs: 5000, runTimeoutMs: 750 },
  steps: [{ action: "wait", target: { by: "role", role: "heading", name: "Absent" }, state: "visible" }],
  assertions: [{ assert: "visible", target: { by: "role", role: "heading", name: "Absent" } }],
};

function monitorLaunch() {
  let server: BrowserServer | undefined;
  const launch = chromium.launchServer.bind(chromium);
  vi.spyOn(chromium, "launchServer").mockImplementation(async (options) => {
    server = await launch(options);
    expect(new URL(server.wsEndpoint()).hostname).toBe("127.0.0.1");
    return server;
  });
  return () => server;
}

it("finalizes an overall deadline as failed TIMEOUT and terminates its browser", async () => {
  const server = monitorLaunch();
  const runsDirectory = await root();
  const events: RunEvent[] = [];
  const started = performance.now();
  const run = await runTask(task, { runsDirectory, onEvent: (event) => events.push(event) });
  expect(run.result).toMatchObject({
    status: "failed", failure: { category: "TIMEOUT", observation: { errorKind: "run_timeout", timeoutScope: "run" } },
  });
  expect(performance.now() - started).toBeLessThan(10_000);
  expect(server()?.process().exitCode !== null || server()?.process().signalCode !== null).toBe(true);
  expect(events.at(-1)?.type).toBe("run.finished");
  expect((await new RunRepository(runsDirectory).detail(run.result.runId)).browserObservations?.cleanup).toBe("complete");
});

it("keeps explicit cancellation distinct from the overall deadline", async () => {
  const runsDirectory = await root();
  const controller = new AbortController();
  const run = await runTask({ ...task, browser: { timeoutMs: 5000, runTimeoutMs: 8000 } }, {
    runsDirectory, signal: controller.signal,
    onEvent: (event) => { if (event.type === "step.started") controller.abort(); },
  });
  expect(run.result.status).toBe("cancelled");
  expect(run.result.steps[0]?.status).toBe("cancelled");
});

it("distinguishes operation timeout from overall run timeout", async () => {
  const site = createServer((_request, response) => response.end('<button disabled>Continue</button>'));
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const host = `127.0.0.1:${(site.address() as AddressInfo).port}`;
  try {
    const run = await runTask({
      ...task, baseUrl: `http://${host}`, allowedHosts: [host],
      browser: { timeoutMs: 200, runTimeoutMs: 8000 },
      steps: [{ action: "navigate", url: "/" }, { action: "click", target: { by: "role", role: "button", name: "Continue" } }],
    }, { runsDirectory: await root() });
    expect(run.result).toMatchObject({ status: "failed", failure: {
      category: "TARGET_NOT_INTERACTABLE", observation: { timeoutScope: "operation" },
    } });
  } finally { await new Promise<void>((done) => site.close(() => done())); }
});

it.each(["renderer", "process"] as const)("records a confirmed %s failure and writes a terminal result", async (kind) => {
  const server = monitorLaunch();
  const connect = chromium.connect.bind(chromium);
  let browser: Browser | undefined;
  vi.spyOn(chromium, "connect").mockImplementation(async (options) => {
    browser = await connect(options);
    return browser;
  });
  let failureTriggered: Promise<unknown> | undefined;
  // Records how the crash trigger behaved, so a misclassification shows whether the renderer ever crashed.
  let triggerOutcome = "not triggered";
  let crashEvent = "no page crash event";
  const ordering: string[] = [];
  const origin = performance.now();
  const mark = (event: string) => ordering.push(`${Math.round(performance.now() - origin)} ms ${event}`);
  const runsDirectory = await root();
  const run = await runTask({ ...task, browser: { timeoutMs: 5000, runTimeoutMs: 8000 } }, {
    runsDirectory,
    onEvent(event) {
      if (event.type === "step.finished" || event.type === "run.finished") mark(event.type);
      if (event.type !== "step.started") return;
      if (kind === "process") {
        failureTriggered = once(server()!.process(), "exit");
        server()!.process().kill("SIGKILL");
      }
      else {
        const page = browser!.contexts()[0]!.pages()[0]!;
        const started = Date.now();
        const elapsed = () => `${Date.now() - started} ms`;
        const confirmed = Promise.withResolvers<void>();
        page.once("crash", () => {
          crashEvent = `page crash event after ${elapsed()}`;
          mark("page.crash");
          confirmed.resolve();
        });
        mark("renderer trigger");
        // CDP Page.crash did not crash the renderer on GitHub's Linux runner, so terminate this run's own renderer
        // processes instead, as an out-of-memory kill would.
        failureTriggered = browser!.newBrowserCDPSession()
          .then((session) => session.send("SystemInfo.getProcessInfo"))
          .then(async ({ processInfo }) => {
            mark("renderer lookup completed");
            const renderers = processInfo.filter((entry) => entry.type === "renderer");
            for (const renderer of renderers) process.kill(renderer.id, "SIGKILL");
            triggerOutcome = `killed ${renderers.length} renderer process(es) after ${elapsed()}`;
            mark("renderer signals sent");
            // Require the browser's own crash signal within the pending operation's five-second budget.
            await new Deadline(4000, new AbortController().signal).observe(() => confirmed.promise);
          }).catch((error: unknown) => {
            triggerOutcome = `renderer trigger or confirmation failed after ${elapsed()}: ${String(error).split("\n")[0]!.slice(0, 200)}`;
          });
      }
    },
  });
  await failureTriggered;
  const diagnostic = `crash trigger: ${triggerOutcome}; ${crashEvent}; ${ordering.join(" → ")}`;
  if (kind === "renderer") {
    console.info("Renderer lifecycle proof", diagnostic);
    expect(triggerOutcome, diagnostic).toMatch(/^killed [1-9]/);
    expect(crashEvent, diagnostic).toMatch(/^page crash event/);
    expect(ordering.findIndex((entry) => entry.endsWith("page.crash")), diagnostic)
      .toBeLessThan(ordering.findIndex((entry) => entry.endsWith("run.finished")));
  }
  expect(run.result, diagnostic).toMatchObject({ status: "failed", failure: {
    category: "BROWSER_ERROR", observation: { errorKind: kind === "renderer" ? "renderer_crash" : "browser_disconnected" },
  } });
  expect((await readFile(join(run.directory, "events.jsonl"), "utf8")).trim().split("\n").at(-1)).toContain("run.finished");
  expect(server()?.process().exitCode !== null || server()?.process().signalCode !== null).toBe(true);
});

it("kills the owned browser when graceful cleanup fails and releases the proxy listener", async () => {
  const { EgressSinkhole } = await import("../../packages/core/dist/browser.js");
  const { connect } = await import("node:net");
  const launch = chromium.launchServer.bind(chromium);
  let browserServer: BrowserServer | undefined;
  vi.spyOn(chromium, "launchServer").mockImplementation(async (options) => {
    browserServer = await launch(options);
    vi.spyOn(browserServer, "close").mockRejectedValue(new Error("simulated graceful cleanup failure"));
    return browserServer;
  });
  const start = EgressSinkhole.prototype.start;
  let proxy: string | undefined;
  vi.spyOn(EgressSinkhole.prototype, "start").mockImplementation(async function (this: InstanceType<typeof EgressSinkhole>) {
    proxy = await start.call(this);
    return proxy;
  });
  const runsDirectory = await root();
  const run = await runTask({
    ...task, browser: { timeoutMs: 500, runTimeoutMs: 8000 },
    steps: [{ action: "wait", target: { by: "role", role: "heading", name: "Absent" }, state: "hidden" }],
    assertions: [{ assert: "count", target: { by: "role", role: "heading", name: "Absent" }, count: 0 }],
  }, { runsDirectory });
  expect(run.result.status).toBe("passed");
  expect((await new RunRepository(runsDirectory).detail(run.result.runId)).browserObservations?.cleanup).toBe("forced");
  expect(browserServer?.process().signalCode).not.toBeNull();
  const url = new URL(proxy!);
  const error = await new Promise<Error>((resolve) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    socket.once("error", resolve);
    socket.once("connect", () => { socket.destroy(); resolve(new Error("Proxy was still listening")); });
  });
  expect(error).toHaveProperty("code", "ECONNREFUSED");
});
