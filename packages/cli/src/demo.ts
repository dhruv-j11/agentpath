import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Task } from "@agentpath/contracts";
import { chromiumAvailability, runTask } from "@agentpath/core";
import { createDemoServer } from "@agentpath/demo-site";
import { studioPort } from "@agentpath/server";
import {
  closeLoopback, demoPort, errorCode, listenLoopback, portOption, sample, startStudio, startupError,
  waitForShutdown, withShutdown,
} from "./local.js";

async function bind<T>(start: (port: number) => Promise<T>, port: number, explicit: boolean) {
  try {
    return await start(port);
  } catch (error) {
    if (errorCode(error) !== "EADDRINUSE" || explicit) throw error;
    return start(0);
  }
}

export async function demo(args: string[]) {
  const { values } = parseArgs({ args, options: { port: { type: "string" }, "site-port": { type: "string" }, "shutdown-on-stdin-close": { type: "boolean" } } });
  const port = portOption(values.port, studioPort);
  const sitePort = portOption(values["site-port"], demoPort);
  if (await chromiumAvailability() === "missing") {
    throw new Error("Chromium is missing. Run agentpath browser install, then retry agentpath demo.");
  }
  return withShutdown(async (signal) => {
    const workspace = await mkdtemp(join(tmpdir(), "agentpath-demo-")).catch(() => {
      throw new Error("Could not create an isolated demo workspace. Check that your temporary directory is writable.");
    });
    const taskDirectory = join(workspace, ".agentpath", "tasks");
    const runsDirectory = join(workspace, ".agentpath", "runs");
    let repaired = false;
    const site = createDemoServer({ recoveryReady: () => repaired });
    const baseUrl = await bind((candidate) => listenLoopback(site, candidate), sitePort, values["site-port"] !== undefined)
      .catch((error: unknown) => { throw startupError(error, "--site-port"); });
    try {
      const [fixed, broken, recovery, ambiguous, assertionFailure] = await Promise.all([
        sample("fixed", baseUrl), sample("broken", baseUrl), sample("recovery", baseUrl),
        sample("ambiguous", baseUrl), sample("assertion-failure", baseUrl),
      ]);
      await mkdir(taskDirectory, { recursive: true, mode: 0o700 });
      for (const task of [fixed, broken, recovery, ambiguous, assertionFailure]) {
        await writeFile(join(taskDirectory, `${task.id}.json`), JSON.stringify(task, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      }
      if (signal.aborted) return;
      const { server, url } = await bind((candidate) => startStudio(workspace, candidate), port, values.port !== undefined)
        .catch((error: unknown) => { throw startupError(error); });
      try {
        console.log(`AgentPath Studio at ${url}\nDemo site at ${baseUrl}\nDemo workspace: ${workspace}`);
        console.log("Recording four deterministic runs. Press Ctrl+C to stop both servers. The workspace and evidence are kept.");
        const [passing, failing, before, after] = await (async () => {
          const record = (task: Task) => runTask(task, { runsDirectory, signal });
          const outcomes = [];
          for (const [task, expected, category] of [
            [fixed, "passed"], [broken, "failed", "TARGET_NOT_FOUND"],
            [recovery, "failed", "ASSERTION_FAILED"], [recovery, "passed"],
          ] as const) {
            if (signal.aborted) break;
            const { result } = await record(task);
            if (signal.aborted) break;
            if (result.status !== expected || (result.status === "failed" && result.failure.category !== category)) {
              throw new Error(`Demo run ${result.runId} did not reach the expected outcome. Run agentpath doctor and inspect the saved run in the printed workspace.`);
            }
            outcomes.push(result.runId);
            if (task === recovery) repaired = true;
          }
          return outcomes;
        })();
        if (signal.aborted) return;
        console.log(`Passing cart: ${url}/#/runs/${passing}\nMissing-label evidence: ${url}/#/runs/${failing}`);
        console.log(`Compare cart variants: ${url}/#/compare?baseline=${failing}&candidate=${passing}&mode=scenario-variants`);
        console.log(`Compare workshop recovery: ${url}/#/compare?baseline=${before}&candidate=${after}`);
        await waitForShutdown(signal);
      } finally {
        await server.close();
      }
    } finally {
      await closeLoopback(site);
    }
  }, values["shutdown-on-stdin-close"]);
}
