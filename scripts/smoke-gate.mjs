#!/usr/bin/env node
// Installs the gate-only package (pnpm pack:release -- --gate) into a disposable project and checks it as a user would:
// version and help, the gate's three commands, the reporter's import, and that no server or Studio code came with it.
//   node scripts/smoke-gate.mjs .agentpath/release/gate/agentpath-<version>.tgz
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const archive = resolve(process.argv[2] ?? "");
assert.ok(existsSync(archive), "Give the gate package's .tgz path.");
const project = await mkdtemp(join(tmpdir(), "agentpath-gate-smoke-"));
const run = (file, args, cwd = project) => exec(file, args, { cwd, maxBuffer: 32 << 20 }).then(
  ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
  (error) => ({ code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }));
try {
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "gate-smoke", private: true, type: "module" }));
  const installed = await run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", archive]);
  assert.equal(installed.code, 0, installed.stderr);
  const bin = join(project, "node_modules", ".bin", "agentpath");
  const manifest = JSON.parse(await readFile(join(project, "node_modules", "agentpath", "package.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ["playwright", "zod"]);
  for (const absent of ["fastify", "@fastify/static", "react"]) assert.ok(!existsSync(join(project, "node_modules", absent)), `${absent} was installed with the gate`);

  assert.equal((await run(bin, ["--version"])).stdout.trim(), manifest.version);
  const help = await run(bin, ["--help"]);
  assert.equal(help.code, 0);
  for (const command of ["audit", "ledger", "explain"]) assert.match(help.stdout, new RegExp(`agentpath ${command} `));
  assert.doesNotMatch(help.stdout, /agentpath (studio|run|demo|mcp|watch) /);
  const studio = await run(bin, ["studio"]);
  assert.equal(studio.code, 2);
  assert.match(studio.stderr, /This package has audit, ledger and explain/);

  // A small repository: a test changed to expect a new total, beside a product change that holds it.
  const repo = join(project, "repo");
  await mkdir(join(repo, "e2e"), { recursive: true });
  const git = (...args) => run("git", args, repo);
  await git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.email", "smoke@example.test"], ["user.name", "Smoke"], ["commit.gpgsign", "false"]]) await git("config", key, value);
  const spec = (total) => `import { test, expect } from "@playwright/test";\ntest("total", async ({ page }) => { await expect(page.getByTestId("total")).toHaveText(${JSON.stringify(total)}); });\n`;
  await writeFile(join(repo, "e2e", "shop.spec.mjs"), spec("Total 10"));
  await writeFile(join(repo, "server.mjs"), 'export const label = "Total 10";\n');
  await git("add", "-A");
  await git("commit", "-q", "-m", "base");
  await writeFile(join(repo, "e2e", "shop.spec.mjs"), spec("Total 12"));
  await writeFile(join(repo, "server.mjs"), 'export const label = "Total 12";\n');
  await git("commit", "-q", "-am", "head");
  const audit = await run(bin, ["audit", "--base", "HEAD~1", "--json"], repo);
  assert.equal(audit.code, 0, audit.stderr);
  const { report } = JSON.parse(audit.stdout);
  assert.deepEqual(report.files[0].tests[0].product, { match: "literal", path: "server.mjs", line: 1 });
  const weakening = await run(bin, ["audit", "--base", "HEAD~1", "--fail-on-weakening"], repo);
  assert.equal(weakening.code, 0, weakening.stderr);
  assert.match(weakening.stdout, /Gate \(exit 0\)/);
  const ledger = await run(bin, ["ledger", "--json"], repo);
  assert.equal(ledger.code, 0, ledger.stderr);

  // explain loads Playwright's library (no browser) only when asked: an empty output directory is reported, not a crash.
  const explain = await run(bin, ["explain", join(project, "no-results")]);
  assert.ok([0, 2].includes(explain.code), explain.stderr);
  assert.doesNotMatch(explain.stderr, /runtime module is missing|could not load its runtime/);
  const reporter = await run(process.execPath, ["--input-type=module", "-e", 'await import("agentpath/playwright-reporter"); await import("agentpath/playwright-fixture"); console.log("ok")']);
  assert.equal(reporter.stdout.trim(), "ok", reporter.stderr);
  console.log(`Gate package ${manifest.version}: install, help, audit with product changes, ledger, explain and the reporter's import passed; no server or Studio code installed.`);
} finally {
  await rm(project, { recursive: true, force: true });
}
