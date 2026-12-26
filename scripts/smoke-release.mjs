import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const rootVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
const artifact = resolve(process.argv[2] ?? `.agentpath/release/agentpath-full-${rootVersion}.tgz`);
const screenshot = process.argv[3] ? resolve(process.argv[3]) : undefined;
const packageName = "agentpath-full";
const version = basename(artifact).match(/agentpath-full-(.+)\.tgz$/)?.[1];
assert.ok(version, "Expected a versioned AgentPath tarball.");
const cwd = await mkdtemp(join(tmpdir(), "agentpath-consumer-"));
const windows = process.platform === "win32";
const consumerBrowser = process.env.AGENTPATH_SMOKE_BROWSER_CACHE ?? join(cwd, "chromium-cache");
process.env.PLAYWRIGHT_BROWSERS_PATH = consumerBrowser;
const env = { ...process.env, npm_config_userconfig: join(cwd, ".npmrc") };
for (const key of ["NODE_PATH", "NODE_OPTIONS", "AGENTPATH_MODEL_ENDPOINT", "AGENTPATH_MODEL_API_KEY",
  "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "INIT_CWD", "npm_execpath"]) delete env[key];
const localBin = join(cwd, "node_modules", ".bin", windows ? "agentpath.cmd" : "agentpath");
const prefix = join(cwd, "prefix");
const globalBin = windows ? join(prefix, "agentpath.cmd") : join(prefix, "bin", "agentpath");
const services = new Set();

function forceStop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (windows && child.pid) {
    const cleanup = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    cleanup.on("error", () => child.kill());
  } else {
    child.kill("SIGKILL");
  }
}

function launch(executable, args, { overrides, timeout = 40_000 } = {}) {
  const settings = { cwd, env: { ...env, ...overrides }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true };
  let command = executable;
  let commandArgs = args;
  if (windows && executable.endsWith(".cmd")) {
    // Invoke the generated .cmd shims in cmd. Paths with whitespace stay quoted.
    const tokens = [executable, ...args];
    assert.ok(tokens.every((token) => !/[%"\r\n]/.test(token)), "Unsupported character in Windows smoke-test arguments.");
    command = process.env.ComSpec ?? "cmd.exe";
    commandArgs = ["/d", "/s", "/v:off", "/c", `"${tokens.map((token) => `"${token}"`).join(" ")}"`];
    settings.windowsVerbatimArguments = true;
  }
  const child = spawn(command, commandArgs, settings);
  child.stdin.on("error", () => {});
  let stdout = "";
  let stderr = "";
  let expired = false;
  child.stdout.on("data", (part) => { stdout += part.toString(); });
  child.stderr.on("data", (part) => { stderr += part.toString(); });
  const timer = setTimeout(() => {
    expired = true;
    child.stdin.end();
    setTimeout(() => forceStop(child), 2000).unref();
  }, timeout);
  const done = new Promise((finish) => {
    child.once("error", (error) => { stderr += error.message; });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      finish({ code, signal, stdout, stderr, expired });
    });
  });
  return { child, done, output: () => stdout + stderr };
}

async function command(executable, args, { code = 0, ...options } = {}) {
  const result = await launch(executable, args, options).done;
  assert.equal(result.expired, false, `Timed out running ${args[0]}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.code, code, `${args[0]} exited ${result.code ?? result.signal}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

const cli = (args, options) => command(localBin, args, options);
function npm(args) {
  // Windows setup-node installs npm beside node.exe. Use that CLI directly so npm.cmd
  // cannot resolve the npm runtime relative to the empty consumer working directory.
  if (windows) {
    const npmEntry = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return command(process.execPath, [npmEntry, ...args], { timeout: 180_000 });
  }
  return command("npm", args, { timeout: 180_000 });
}
const json = async (args, options) => JSON.parse(await cli(args, options));
const loopback = /^http:\/\/127\.0\.0\.1:\d+$/;
const route = async (base, path) => fetch(new URL(path, base), { signal: AbortSignal.timeout(2500) });
const readJSON = async (path) => JSON.parse(await readFile(path, "utf8"));

async function waitForOutput(service, pattern) {
  for (let i = 0; i < 240; i++) {
    const match = service.output().match(pattern);
    if (match) return match;
    if (service.child.exitCode !== null || service.child.signalCode !== null) break;
    await delay(250);
  }
  throw new Error(`Service did not announce ${pattern}:\n${service.output()}`);
}

function start(args) {
  const service = launch(localBin, [...args, "--shutdown-on-stdin-close"], { timeout: 240_000 });
  services.add(service);
  return service;
}

async function stop(service, url, site) {
  if (windows) service.child.stdin.end();
  else service.child.kill("SIGINT");
  const deadline = new AbortController();
  const timeout = delay(15_000, undefined, { signal: deadline.signal }).then(() => {
    throw new Error(`Service did not shut down:\n${service.output()}`);
  });
  try {
    const result = await Promise.race([service.done, timeout]);
    assert.equal(result.code, 0, service.output());
    services.delete(service);
    await assert.rejects(route(url, "/api/health"), TypeError);
    if (site) await assert.rejects(route(site, "/"), TypeError);
  } finally {
    deadline.abort();
  }
}

async function inspectStudio(packageRoot, studio) {
  const { chromium } = createRequire(join(packageRoot, "package.json"))("playwright");
  const browser = await chromium.launch({ chromiumSandbox: true, timeout: 15_000, env });
  const traceDir = process.env.AGENTPATH_SMOKE_TRACE_DIR;
  const errors = [];
  const requests = [];
  let page;
  try {
    page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
    if (traceDir) await page.context().tracing.start({ screenshots: true, snapshots: true });
    // UI smoke only visits the synthetic, loopback Studio. The CLI runs exercise the engine proxy.
    await page.route("**/*", (request) => new URL(request.request().url()).origin === studio ? request.continue() : request.abort());
    page.on("requestfailed", (request) => requests.push(`${new URL(request.url()).pathname} ${request.failure()?.errorText}`));
    page.on("response", (response) => { if (response.status() >= 400) requests.push(`${new URL(response.url()).pathname} ${response.status()}`); });
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await page.goto(studio);
    const guide = page.getByRole("region", { name: "Guided demo" });
    await guide.getByRole("link", { name: "Open run", exact: true }).click();
    await page.getByText("All recorded actions and independent assertions passed.", { exact: true }).waitFor();
    const overview = page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Overview", exact: true });
    await overview.click();
    await guide.getByRole("link", { name: "Diagnose", exact: true }).click();
    await page.getByRole("button", { name: "Jump to failed step" }).click();
    // The jump moves focus to the step's evidence on the next animation frame. Wait for it: arriving late, it
    // would take focus from the screenshot button between the focus and the key press below.
    await page.waitForFunction(() => document.activeElement?.id === "operation-detail");
    await page.getByText("The only combobox", { exact: false }).first().waitFor();
    await page.getByLabel("Recorded accessibility tree").getByText("(empty accessible name)", { exact: true }).waitFor();
    const enlarge = page.getByRole("button", { name: /^Enlarge Screenshot .*step 4/ }).first();
    await enlarge.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("img").evaluate((element) => element.decode());
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await enlarge.evaluate((element) => document.activeElement === element), true);
    if (screenshot) {
      await mkdir(dirname(screenshot), { recursive: true });
      await page.screenshot({ path: screenshot });
    }
    await overview.click();
    await guide.getByRole("link", { name: "Compare", exact: true }).click();
    await page.getByRole("heading", { name: "Observed improvement", exact: true }).waitFor();
    await page.getByText("Step 4 · failed → passed", { exact: true }).waitFor();
    await overview.click();
    await guide.getByRole("link", { name: "Verify", exact: true }).click();
    const recovery = page.getByRole("region", { name: "Verification interpretation" });
    await recovery.getByRole("heading", { name: "Verified task recovery", exact: true }).waitFor();
    await recovery.getByText("Assertion 1 · failed → passed", { exact: true }).waitFor();
    const picker = page.getByRole("region", { name: "Choose runs" });
    assert.ok((await recovery.boundingBox()).y < (await picker.boundingBox()).y);
    await recovery.getByRole("button", { name: "Inspect evidence" }).click();
    await page.getByRole("region", { name: "Recorded differences" }).getByText("Independent assertion satisfied.", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log("Studio completed all four guided steps, decoded the screenshot, returned focus and opened both comparison deep links.");
  } catch (error) {
    if (page) await recordStudioFailure(page, { errors, requests }, traceDir);
    throw error;
  } finally {
    await browser.close();
  }
}

/** Prints what the Studio page held when a check failed, and keeps a Playwright trace when a directory is given. */
async function recordStudioFailure(page, observed, traceDir) {
  try {
    const state = await page.evaluate(() => {
      const describe = (element) => element ? [element.tagName.toLowerCase(), element.id && `#${element.id}`,
        element.getAttribute("aria-label") && `[${element.getAttribute("aria-label")}]`].filter(Boolean).join("") : "none";
      return {
        hash: location.hash,
        activeElement: describe(document.activeElement),
        dialogs: [...document.querySelectorAll("dialog")].map((dialog) => ({
          open: dialog.open, image: Boolean(dialog.querySelector("img")), text: dialog.innerText.slice(0, 200) })),
        enlargeButtons: [...document.querySelectorAll("button[aria-label^='Enlarge']")].map((button) => button.getAttribute("aria-label")),
      };
    });
    console.error(`Studio state at the failure: ${JSON.stringify({ ...state, ...observed })}`);
  } catch (failure) {
    console.error(`Studio state unavailable: ${failure.message}`);
  }
  if (!traceDir) return;
  try {
    await mkdir(traceDir, { recursive: true });
    await page.context().tracing.stop({ path: join(traceDir, `studio-${process.platform}-node${process.versions.node.split(".")[0]}.zip`) });
  } catch (failure) {
    console.error(`Studio trace unavailable: ${failure.message}`);
  }
}

async function smoke() {
  await writeFile(join(cwd, ".npmrc"), "");
  await writeFile(join(cwd, "package.json"), '{"name":"agentpath-disposable-consumer","private":true}\n');
  await copyFile(artifact, join(cwd, "release.tgz"));
  await npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "./release.tgz"]);
  const packageRoot = join(cwd, "node_modules", packageName);
  assert.equal(await realpath(packageRoot), join(await realpath(cwd), "node_modules", packageName));
  const manifest = await readJSON(join(packageRoot, "package.json"));
  assert.equal(manifest.private, true);
  assert.equal(manifest.license, "FSL-1.1-ALv2");
  assert.equal(manifest.version, version);
  assert.ok(!manifest.scripts);
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ["@fastify/static", "fastify", "playwright", "zod"]);
  assert.equal((await cli(["--version"])).trim(), version);
  // A project's playwright.config names the reporter by package path; it must resolve from the consumer.
  const reporterCheck = spawnSync(process.execPath, ["--input-type=module", "-e",
    `const { default: Reporter } = await import("${packageName}/playwright-reporter"); const r = new Reporter(); console.log(typeof r.onEnd, r.printsToStdio());`],
  { cwd, encoding: "utf8" });
  assert.equal(reporterCheck.stdout.trim(), "function false", reporterCheck.stderr);
  assert.match(await cli(["--help"]), /agentpath browser install/);
  await Promise.all(["README", "installation", "quickstart", "concepts", "understanding-results", "writing-tasks", "autonomous-mode", "security"]
    .map((document) => access(join(packageRoot, `${document}.md`))));
  console.log(`Installed local npm shim, AgentPath ${version} on ${process.platform}/${process.arch}, Node ${process.versions.node}.`);
  const emptyCache = join(cwd, "empty-chromium-cache");
  const missing = await json(["doctor", "--json", "--port", "0"], { code: 2, overrides: { PLAYWRIGHT_BROWSERS_PATH: emptyCache } });
  assert.equal(missing.ready, false);
  assert.equal(missing.checks.find(({ id }) => id === "chromium-executable").status, "FAIL");
  await assert.rejects(access(emptyCache), { code: "ENOENT" });

  console.log((await cli(["browser", "install"], { timeout: 360_000 })).trim());
  const doctor = await json(["doctor", "--json", "--port", "0"]);
  assert.equal(doctor.ready, true);
  assert.equal(doctor.version, version);
  // The fixture and reporter in a real failing Playwright run from the consumer: the project's own test runner,
  // both modules by package path, and the explanation under the run's output.
  const suite = join(cwd, "playwright-suite");
  await mkdir(suite, { recursive: true });
  await writeFile(join(suite, "playwright.config.mjs"), `export default { testDir: ".", timeout: 10000, workers: 1, use: { actionTimeout: 1000 },
  reporter: [["line"], ["${packageName}/playwright-reporter"]], projects: [{ name: "chromium", use: { browserName: "chromium" } }] };\n`);
  await writeFile(join(suite, "save.spec.mjs"), `import { test as base } from "playwright/test";
import { withAgentPath } from "${packageName}/playwright-fixture";
const test = withAgentPath(base);
test("save", async ({ page }) => {
  await page.setContent("<section id='s'><button>Save changes</button></section>");
  await page.locator("#s").getByRole("button", { name: "Svae changes" }).click();
});\n`);
  const run = spawnSync(process.execPath, [join(cwd, "node_modules", "playwright", "cli.js"), "test"], { cwd: suite, encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /1 failed/);
  assert.match(run.stdout, /Suggested locator \(never applied\): page\.locator\('#s'\)\.getByRole\('button', \{ name: 'Save changes', exact: true \}\)/, run.stdout);
  assert.match(run.stdout, /Where the AgentPath fixture ran, it read the open page at the end of the test without acting/);
  for (const id of ["node", "studio-port", "studio-health", "run-storage", "chromium-launch", "chromium-version"]) {
    assert.equal(doctor.checks.find((entry) => entry.id === id)?.status, "PASS", JSON.stringify(doctor));
  }
  const sqlite = doctor.checks.find(({ id }) => id === "sqlite");
  assert.ok(["PASS", "WARNING"].includes(sqlite?.status));
  console.log(doctor.checks.map(({ id, status }) => `${id}=${status}`).join(" "));
  assert.match(await cli(["init"]), /Created/);
  await cli(["init"], { code: 2 });
  await writeFile(join(cwd, "invalid.json"), "{");
  const invalid = await launch(localBin, ["run", "invalid.json"]).done;
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /not valid JSON.*agentpath init/);

  const demo = start(["demo", "--port", "0", "--site-port", "0"]);
  const [, studio] = await waitForOutput(demo, /^AgentPath Studio at ([^\r\n]+)/m);
  assert.match(studio, loopback);
  const [, site] = await waitForOutput(demo, /^Demo site at ([^\r\n]+)/m);
  assert.match(site, loopback);
  const [, workspace] = await waitForOutput(demo, /^Demo workspace: ([^\r\n]+)/m);
  const [, recoveryURL] = await waitForOutput(demo, /^Compare workshop recovery: ([^\r\n]+)/m);
  const recovery = new URL(recoveryURL);
  const params = new URLSearchParams(recovery.hash.split("?")[1]);
  const workshop = await json(["compare", params.get("baseline"), params.get("candidate"),
    "--json", "--runs-dir", join(workspace, ".agentpath", "runs")]);
  assert.equal(workshop.interpretation.status, "verified-recovery");
  const busy = await json(["doctor", "--json", "--port", new URL(studio).port], { code: 2 });
  assert.match(busy.checks.find(({ id }) => id === "studio-port").message, /busy/);
  const inputs = join(workspace, ".agentpath", "tasks");
  const runs = join(workspace, ".agentpath", "runs");
  const good = await json(["run", join(inputs, "demo-fixed.json"), "--runs-dir", runs, "--json"]);
  const bad = await json(["run", join(inputs, "demo-broken.json"), "--runs-dir", runs, "--json"], { code: 1 });
  assert.equal(good.result.status, "passed");
  assert.ok(good.result.assertions.every(({ status }) => status === "passed"));
  assert.equal(bad.result.failure.category, "TARGET_NOT_FOUND");
  const detail = await json(["report", bad.result.runId, "--json", "--runs-dir", runs]);
  assert.equal(detail.result.status, "failed");
  const integrity = await json(["runs", "verify", bad.result.runId, "--runs-dir", runs, "--json"]);
  assert.equal(integrity.status, "consistent");
  const evidence = detail.result.artifacts.find(({ kind }) => kind === "screenshot");
  assert.ok(evidence);
  const file = await readFile(join(bad.directory, evidence.path));
  assert.equal(file.subarray(1, 4).toString(), "PNG");
  const snapshot = bad.result.steps.at(-1).evidence.find(({ kind }) => kind === "accessibility");
  assert.ok(snapshot, "Expected accessibility evidence for the failed operation.");
  const accessiblePage = await readJSON(join(bad.directory, snapshot.path));
  assert.ok(accessiblePage.nodes.some(({ role, name }) => role === "combobox" && name === ""));
  const events = (await readFile(join(bad.directory, "events.jsonl"), "utf8")).trim().split("\n");
  assert.equal(JSON.parse(events.at(-1)).type, "run.finished");
  const comparison = await json(["compare", bad.result.runId, good.result.runId, "--variants", "--json", "--runs-dir", runs]);
  assert.equal(comparison.interpretation.status, "observed-improvement");
  const health = await route(studio, "/api/health").then((response) => response.json());
  assert.equal(health.status, "ready");
  assert.equal(health.chromium, "installed");
  const index = await route(studio, "/").then((response) => response.text());
  const asset = index.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(asset && (await route(studio, asset)).ok, "Expected a compiled Studio asset.");
  await inspectStudio(packageRoot, studio);
  await stop(demo, studio, site);
  await rm(workspace, { recursive: true, force: true });
  console.log("Demo, real Chromium pass and failure, PNG and accessibility evidence, integrity, and both comparisons passed.");

  const standalone = start(["studio", "--port", "0", "--workspace", "."]);
  const [, standaloneUrl] = await waitForOutput(standalone, /^AgentPath Studio at ([^\r\n]+)/m);
  assert.ok((await route(standaloneUrl, "/api/health")).ok);
  assert.ok((await route(standaloneUrl, "/")).ok);
  await stop(standalone, standaloneUrl);

  if (!process.env.CI || process.env.AGENTPATH_SMOKE_GLOBAL === "1") {
    await npm(["install", "--global", "--prefix", "prefix", "--ignore-scripts", "--no-audit", "--no-fund", "./release.tgz"]);
    assert.equal((await command(globalBin, ["--version"])).trim(), version);
    assert.match(await command(globalBin, ["--help"]), /agentpath demo/);
    const check = JSON.parse(await command(globalBin, ["doctor", "--json", "--port", "0"]));
    assert.equal(check.ready, true);
    await npm(["uninstall", "--global", "--prefix", "prefix", packageName]);
    await assert.rejects(access(globalBin));
    console.log("Disposable global-prefix shim passed version, help and doctor, then was uninstalled.");
  }
  await npm(["uninstall", "--ignore-scripts", packageName]);
  await assert.rejects(access(localBin));
  console.log("Standalone Studio stopped cleanly and the consumer package was uninstalled.");
}

try {
  await smoke();
} finally {
  for (const service of services) {
    service.child.stdin.end();
    const force = setTimeout(() => forceStop(service.child), 5000);
    await service.done;
    clearTimeout(force);
    const workspace = service.output().match(/^Demo workspace: ([^\r\n]+)/m)?.[1];
    if (workspace && /^agentpath-demo-/.test(basename(workspace)) && await realpath(dirname(workspace)) === await realpath(tmpdir())) {
      await rm(workspace, { recursive: true, force: true });
    }
  }
  await rm(cwd, { recursive: true, force: true });
  if (!process.env.CI) {
    console.log(`Consumer temp directory removed. Source checkout: ${fileURLToPath(new URL("../", import.meta.url))}`);
  }
}
