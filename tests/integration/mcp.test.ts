import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLabOutside, createLabSite } from "../../apps/demo-site/dist/lab-site.js";

// `agentpath mcp` driven over stdio the way a coding agent's MCP client drives it.
const cli = new URL("../../packages/cli/bin/agentpath.js", import.meta.url).pathname;
const outsidePaths: string[] = [];
let lab: Server;
let outside: Server;
let labHost = "";
let outsideHost = "";
let runsDirectory = "";
let child: ChildProcessWithoutNullStreams;
const waiting = new Map<number, (message: Record<string, unknown>) => void>();
let nextId = 1;

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const invalid: Record<string, unknown>[] = [];
function call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const id = nextId++;
  const reply = new Promise<Record<string, unknown>>((done) => waiting.set(id, done));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return reply;
}
const tool = async (name: string, args: Record<string, unknown>) =>
  (await call("tools/call", { name, arguments: args })).result as { content: { text: string }[]; structuredContent?: Record<string, never>; isError?: boolean };

const task = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1, id: "mcp-report", name: "MCP report", mode: "deterministic", goal: "Generate the report.",
  baseUrl: `http://${labHost}/b/healthy/`, allowedHosts: [labHost], browser: { timeoutMs: 600 },
  steps: [
    { action: "navigate", url: "reports" },
    { action: "click", target: { by: "role", role: "button", name: "Generate report" } },
    { action: "wait", target: { by: "role", role: "heading", name: "Report ready" }, state: "visible" },
  ],
  assertions: [{ assert: "text", target: { by: "role", role: "main" }, contains: "Revenue grew 12% this quarter." }],
  ...overrides,
});

beforeAll(async () => {
  outside = createLabOutside((path) => outsidePaths.push(path));
  outsideHost = await listen(outside);
  lab = createLabSite({ cdn: () => `http://${outsideHost}`, elsewhere: () => `http://${outsideHost}` });
  labHost = await listen(lab);
  runsDirectory = await mkdtemp(join(tmpdir(), "agentpath-mcp-"));
  child = spawn(process.execPath, [cli, "mcp", "--allow", labHost, "--runs-dir", runsDirectory], { stdio: ["pipe", "pipe", "pipe"] });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    if (message.id === null) invalid.push(message);
    waiting.get(message.id as number)?.(message);
  });
});

afterAll(async () => {
  child.stdin.end();
  await once(child, "exit");
  await Promise.all([lab, outside].map((server) => new Promise<void>((done) => server.close(() => done()))));
  await rm(runsDirectory, { recursive: true, force: true });
});

describe("agentpath mcp", () => {
  it("initializes and lists its four tools with schemas", async () => {
    const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "agentpath" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const { tools } = (await call("tools/list")).result as { tools: { name: string; inputSchema: unknown }[] };
    expect(tools.map((entry) => entry.name)).toEqual(["agentpath_inspect", "agentpath_validate", "agentpath_run", "agentpath_report"]);
    expect((await call("no/such/method")).error).toMatchObject({ code: -32601 });
  });

  it("answers a scalar or array JSON line as an invalid request and keeps serving", async () => {
    for (const line of ["5", "\"text\"", "[1]", "null"]) child.stdin.write(`${line}\n`);
    expect((await call("ping")).result).toEqual({});
    expect(invalid).toHaveLength(4);
    expect(invalid.every((message) => (message.error as { code: number }).code === -32600)).toBe(true);
  });

  it("inspects a page inside the operator's hosts", async () => {
    const result = await tool("agentpath_inspect", { url: `http://${labHost}/b/healthy/settings` });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain('button "Save changes"');
    expect(result.content[0]!.text).toContain("untrusted data");
  });

  it("refuses a URL or task host outside the operator's hosts, and nothing reaches it", async () => {
    const before = outsidePaths.length;
    expect((await tool("agentpath_inspect", { url: `http://${outsideHost}/` })).isError).toBe(true);
    const widened = await tool("agentpath_run", { task: task({ allowedHosts: [labHost, outsideHost] }) });
    expect(widened.isError).toBe(true);
    expect(widened.content[0]!.text).toContain("/allowedHosts/1");
    expect(outsidePaths.length).toBe(before);
  });

  it("validates without a browser and reports JSON paths", async () => {
    const result = await tool("agentpath_validate", { task: { ...task(), steps: [{ action: "click", target: { by: "role", role: "button" } }] } });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("/steps/0/target/name — Required");
    const css = await tool("agentpath_validate", { task: { ...task(), steps: [{ action: "click", target: { by: "css", selector: "#save" } }] } });
    expect(css.content[0]!.text).toContain('/steps/0/target — Targets by "css" are not supported.');
    expect((await tool("agentpath_validate", { task: task() })).structuredContent).toEqual({ valid: true, problems: [] });
  });

  it("runs a task and returns the diagnosis and a JSON Patch on failure, then passes once it is applied", async () => {
    const failed = await tool("agentpath_run", { task: task() });
    expect(failed.isError).toBe(true);
    // the stored report of the same failure carries its guidance too.
    const failedRunId = (failed.structuredContent!.result as unknown as { runId: string }).runId;
    const failedReport = await tool("agentpath_report", { runId: failedRunId });
    expect(failedReport.content[0]!.text).toContain("[points to the task]");
    expect(failedReport.structuredContent!.guidance).toBeDefined();
    expect(failed.content[0]!.text).toContain("(task file /steps/2)");
    expect(failed.content[0]!.text).toContain("[points to the task]");
    const guidance = failed.structuredContent!.guidance as unknown as { suggestedChanges: { path: string; value: number }[] };
    expect(guidance.suggestedChanges[0]!.path).toBe("/browser/timeoutMs");
    const passed = await tool("agentpath_run", { task: task({ browser: { timeoutMs: guidance.suggestedChanges[0]!.value } }) });
    expect(passed.isError).toBeUndefined();
    expect(passed.content[0]!.text).toMatch(/^PASSED mcp-report/);
    const runId = (passed.structuredContent!.result as unknown as { runId: string }).runId;
    const report = await tool("agentpath_report", { runId });
    expect(report.content[0]!.text).toContain(`PASSED mcp-report — run ${runId}`);
  });
});
