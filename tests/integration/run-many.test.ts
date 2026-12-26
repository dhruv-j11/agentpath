import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLabOutside, createLabSite } from "../../apps/demo-site/dist/lab-site.js";

// `agentpath run` with several task files and CI reports, in real Chromium against the lab app.
const cli = new URL("../../packages/cli/bin/agentpath.js", import.meta.url).pathname;
let lab: Server;
let outside: Server;
let host = "";
let work = "";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function cli_(...args: string[]) {
  const child = spawn(process.execPath, [cli, "run", ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  return { code, stdout, stderr };
}

function task(id: string, build: string, assertion: unknown, timeoutMs = 3_000) {
  return {
    schemaVersion: 1, id, name: `Report <${id}> | [x](y)`, mode: "deterministic", goal: "Generate the quarterly report.",
    baseUrl: `http://${host}/b/${build}/`, allowedHosts: [host], browser: { timeoutMs },
    steps: [{ action: "navigate", url: "reports" }, { action: "click", target: { by: "role", role: "button", name: "Generate report" } }],
    assertions: [assertion],
  };
}

async function file(name: string, value: unknown): Promise<string> {
  const path = join(work, name);
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

beforeAll(async () => {
  const origin = () => "http://127.0.0.1:9";
  outside = createLabOutside();
  await listen(outside);
  lab = createLabSite({ cdn: origin, elsewhere: origin });
  host = await listen(lab);
  work = await mkdtemp(join(tmpdir(), "agentpath-run-many-"));
});

afterAll(async () => {
  await Promise.all([lab, outside].map((server) => new Promise<void>((done) => server.close(() => done()))));
  await rm(work, { recursive: true, force: true });
});

describe("agentpath run with several tasks", () => {
  it("runs each task, exits 1 when one fails, and writes JUnit and Markdown reports", async () => {
    const ready = { assert: "visible", target: { by: "role", role: "heading", name: "Report ready" } };
    const pass = await file("pass.json", task("report-pass", "healthy", ready));
    const fail = await file("fail.json", task("report-fail", "healthy", { assert: "visible", target: { by: "role", role: "heading", name: "Report Ready" } }, 2_500));
    const junit = join(work, "junit.xml");
    const summary = join(work, "summary.md");
    const runs = join(work, "runs");
    const { code, stdout } = await cli_(pass, fail, "--runs-dir", runs, "--junit", junit, "--summary", summary);
    expect(code).toBe(1);
    expect(stdout).toContain("PASSED report-pass");
    expect(stdout).toContain("FAILED report-fail");
    expect(stdout).toContain("1 passed, 1 failed of 2 tasks");
    expect((await readdir(runs)).filter((name) => !name.startsWith("."))).toHaveLength(2);

    const xml = await readFile(junit, "utf8");
    expect(xml).toContain('<testsuite name="agentpath" tests="2" failures="1" errors="0" skipped="0"');
    expect(xml).toContain('name="report-fail — Report &lt;report-fail&gt; | [x](y)"');
    expect(xml).toContain('<failure type="ASSERTION_FAILED" message="ASSERTION_FAILED at assertion 1 (task file /assertions/0)">');
    expect(xml).toContain("[points to the task]");
    expect(xml).not.toMatch(/<[^/?a-z]/);

    const md = await readFile(summary, "utf8");
    expect(md).toContain("## AgentPath: 1 of 2 passed, 1 failed");
    expect(md).toContain("| ✅ passed |");
    expect(md).toContain("❌ `ASSERTION_FAILED`");
    expect(md).toContain("the task");
    // Names are neutralised: no raw table pipe, link or tag can come from a task or page.
    expect(md).not.toContain("<report-fail>");
    expect(md).not.toContain("[x](y)");
    expect(md).toContain('"value":"Report ready"');
  });

  it("prints one JSON line per task with the file it came from", async () => {
    const ready = { assert: "visible", target: { by: "role", role: "heading", name: "Report ready" } };
    const a = await file("a.json", task("json-a", "healthy", ready));
    const b = await file("b.json", task("json-b", "healthy", ready));
    const { code, stdout } = await cli_(a, b, "--runs-dir", join(work, "runs-json"), "--json");
    expect(code).toBe(0);
    const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => [line.file, line.result.status])).toEqual([[a, "passed"], [b, "passed"]]);
  });

  it("runs tasks in parallel with --workers and still reports them in file order", async () => {
    const ready = { assert: "visible", target: { by: "role", role: "heading", name: "Report ready" } };
    const files = await Promise.all(["w-a", "w-b", "w-c"].map((id) => file(`${id}.json`, task(id, "healthy", ready))));
    const failing = await file("w-fail.json", task("w-fail", "healthy", { assert: "visible", target: { by: "role", role: "heading", name: "Report Ready" } }, 2_500));
    const runs = join(work, "runs-workers");
    const { code, stdout } = await cli_(files[0]!, failing, files[1]!, files[2]!, "--runs-dir", runs, "--workers", "2", "--json");
    expect(code).toBe(1);
    const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => [line.file, line.result.status])).toEqual([
      [files[0], "passed"], [failing, "failed"], [files[1], "passed"], [files[2], "passed"],
    ]);
    // Every run has its own directory, and the runs overlapped in time.
    expect(new Set(lines.map((line) => line.directory)).size).toBe(4);
    expect((await readdir(runs)).filter((name) => !name.startsWith("."))).toHaveLength(4);
    const spans = lines.map((line): [number, number] => [Date.parse(line.result.startedAt), Date.parse(line.result.finishedAt)]);
    expect(spans.some(([start], index) => spans.some(([otherStart, otherEnd], other) => other !== index && start >= otherStart && start < otherEnd))).toBe(true);
  });

  it("refuses a --workers value outside 1 to 8 before starting a browser", async () => {
    const good = await file("workers-good.json", task("workers-valid", "healthy", { assert: "url", pattern: "*" }));
    for (const value of ["0", "9", "2.5", "x"]) {
      const { code, stderr } = await cli_(good, "--runs-dir", join(work, "runs-workers-bad"), "--workers", value);
      expect(code).toBe(2);
      expect(stderr).toContain("--workers must be a whole number from 1 to 8.");
    }
    await expect(readdir(join(work, "runs-workers-bad"))).rejects.toThrow();
  });

  it("validates every file before starting a browser", async () => {
    const good = await file("good.json", task("valid", "healthy", { assert: "url", pattern: "*" }));
    const bad = await file("bad.json", "{ not json");
    const runs = join(work, "runs-invalid");
    const { code, stderr } = await cli_(good, bad, "--runs-dir", runs);
    expect(code).toBe(2);
    expect(stderr).toContain(`${bad}: The task file is not valid JSON`);
    await expect(readdir(runs)).rejects.toThrow();
  });
});
