import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const cli = resolve("packages/cli/bin/agentpath.js");

it("prints help for one command however a newcomer asks for it", async () => {
  for (const args of [["run", "--help"], ["run", "task.json", "-h"], ["help", "run"]]) {
    const { stdout } = await exec(process.execPath, [cli, ...args]);
    expect(stdout).toMatch(/^Run task files in real Chromium/);
    expect(stdout).toContain("agentpath run <task.json>...");
    expect(stdout).toContain("[--junit <file>] [--summary <file>]");
    expect(stdout).toContain("run takes up to 50 task files");
    expect(stdout).toContain("Use it only on sites you are authorized to test.");
    expect(stdout).not.toContain("agentpath watch");
    expect(stdout).not.toContain("agentpath runs");
  }
  const { stdout: explain } = await exec(process.execPath, [cli, "explain", "--help"]);
  expect(explain).toContain("It runs nothing and visits nothing.");
  const { stdout: ledger } = await exec(process.execPath, [cli, "ledger", "--help"]);
  expect(ledger).toMatch(/^List the Playwright tests turned off/);
  expect(ledger).toContain("agentpath ledger [--head <commit>] [--days <n>] [<path>...] [--json] [--summary <file>]");
  expect(ledger).toContain("It reads test source and\nfirst-parent history from git only and runs nothing.");
  const { stdout: audit } = await exec(process.execPath, [cli, "audit", "--help"]);
  expect(audit).toContain("agentpath audit --base <commit> [--head <commit>] [<path>...] [--json] [--summary <file>] [--fail-on-weakening]");
  expect(audit).toContain("Without --rerun it reads test source from git only and runs nothing.");
  expect(audit).toContain("with no egress boundary from AgentPath: use it only where you would run those tests.");
  for (const command of ["watch", "inspect", "mcp"]) {
    const { stdout: help } = await exec(process.execPath, [cli, command, "--help"]);
    expect(help).toMatch(/only (on )?sites you are authorized to test/);
  }
  const { stdout: all } = await exec(process.execPath, [cli, "--help"]);
  expect(all).toContain("Use them only on development or test sites you are\nauthorized to operate.");
  const { stdout: runs } = await exec(process.execPath, [cli, "runs", "--help"]);
  expect(runs).toContain("agentpath runs prune");
  expect(runs).toContain("[--include-unreadable] [--yes]");
});

it("names an unknown command instead of running anything", async () => {
  for (const args of [["deploy", "--help"], ["deploy"]]) {
    const failure = await exec(process.execPath, [cli, ...args]).then(() => undefined, (error: { code: number; stderr: string }) => error);
    expect(failure?.code).toBe(2);
    expect(failure?.stderr).toContain('Unknown command "deploy"');
  }
});

it("says plainly when a task's version is a string or a target is a CSS selector", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "agentpath-task-messages-"));
  try {
    const base = { id: "t", name: "t", mode: "deterministic", goal: "g", baseUrl: "http://127.0.0.1:9/", allowedHosts: ["127.0.0.1:9"],
      steps: [{ action: "click", target: { by: "css", selector: "#go" } }], assertions: [{ assert: "url", pattern: "*" }] };
    const stringVersion = join(directory, "string.json");
    const css = join(directory, "css.json");
    await writeFile(stringVersion, JSON.stringify({ ...base, schemaVersion: "1" }));
    await writeFile(css, JSON.stringify({ ...base, schemaVersion: 1 }));
    const failure = (file: string) => exec(process.execPath, [cli, "run", file]).then(() => undefined, (error: { code: number; stderr: string }) => error);
    const version = await failure(stringVersion);
    expect(version?.code).toBe(2);
    expect(version?.stderr).toContain('schemaVersion must be the number 1, not the string "1".');
    const selector = await failure(css);
    expect(selector?.code).toBe(2);
    expect(selector?.stderr).toContain('steps.0.target — Targets by "css" are not supported.');
    expect(selector?.stderr).not.toContain("Unrecognized key");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("writes a starting task for the user's own page with init --url", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "agentpath-init-url-"));
  try {
    const file = join(directory, "page.json");
    const { stdout } = await exec(process.execPath, [cli, "init", file, "--url", "http://127.0.0.1:4520/signup"]);
    expect(stdout).toContain("agentpath inspect");
    const task = JSON.parse(await readFile(file, "utf8"));
    expect(task).toMatchObject({ baseUrl: "http://127.0.0.1:4520", allowedHosts: ["127.0.0.1:4520"],
      steps: [{ action: "navigate", url: "/signup" }], assertions: [{ assert: "url", pattern: "http://127.0.0.1:4520/signup*" }] });
    expect(task.id).toBe("127-0-0-1-4520-signup");
    await exec(process.execPath, [cli, "init", join(directory, "long.json"), "--url", `http://127.0.0.1:4520/${"a/".repeat(300)}`]);
    const long = JSON.parse(await readFile(join(directory, "long.json"), "utf8"));
    expect(long.id.length).toBeLessThanOrEqual(80);
    expect(long.id).not.toBe(task.id);
    const refused = await exec(process.execPath, [cli, "init", join(directory, "other.json"), "--url", "file:///etc/hosts"])
      .then(() => undefined, (error: { code: number; stderr: string }) => error);
    expect(refused?.code).toBe(2);
    expect(refused?.stderr).toContain("--url must be a full http or https URL");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
