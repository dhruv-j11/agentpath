import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromiumAvailability, RunIndex, RunRepository, runTask } from "@agentpath/core";
import { createDemoServer } from "@agentpath/demo-site";
import { studioPort } from "@agentpath/server";
import { checkPort, closeLoopback, errorCode, listenLoopback, portOption, sample, startStudio } from "./local.js";

const require = createRequire(import.meta.url);
const playwright = require("playwright/package.json") as { version: string; bin: { playwright: string } };
const { version } = require("../../../package.json") as { version: string };
const helpBrowser = "Run agentpath browser install. If launch still fails, check Playwright host libraries and Chromium sandbox support.";
const checksVersion = 1;

type Check = {
  id: string;
  status: "PASS" | "WARNING" | "FAIL";
  message: string;
  resolution: string;
};

function check(id: string, status: Check["status"], message: string, resolution = "No action needed."): Check {
  return { id, status, message, resolution };
}

async function browserChecks(directory: string): Promise<Check[]> {
  const location = await chromiumAvailability();
  if (location === "missing") {
    return [check("chromium-executable", "FAIL", "Playwright Chromium is missing or not executable.",
      "Run agentpath browser install with the same Chromium cache settings.")];
  }
  const checks = [check("chromium-executable", "PASS", `Chromium executable for Playwright ${playwright.version} was found.`)];
  const site = createDemoServer();
  try {
    const url = await listenLoopback(site, 0);
    const task = await sample("fixed", url);
    const { result, directory: runDirectory } = await runTask({ ...task, browser: { runTimeoutMs: 18_000 },
      artifacts: { screenshots: "off", accessibility: "off", trace: false } }, { runsDirectory: directory });
    if (result.status !== "passed") {
      checks.push(check("chromium-launch", "FAIL", "The sandboxed Chromium launch or rendered-page verification failed.", helpBrowser));
      return checks;
    }
    const environment = JSON.parse(await readFile(join(runDirectory, "environment.json"), "utf8")) as { browserVersion?: string };
    checks.push(check("chromium-launch", "PASS", "Sandboxed Chromium launched behind the engine proxy and passed a loopback browser task."));
    const browserVersion = environment.browserVersion;
    if (browserVersion && /^\d+(\.\d+){1,3}$/.test(browserVersion)) {
      checks.push(check("chromium-version", "PASS",
        `Playwright ${playwright.version} rendered and verified the fixture with its managed Chromium ${browserVersion}.`));
    } else {
      checks.push(check("chromium-version", "WARNING", "The browser passed the smoke task but its version was unavailable.",
        "Reinstall the managed Chromium build with agentpath browser install."));
    }
  } catch {
    checks.push(check("chromium-launch", "FAIL", "Could not complete the constrained Chromium smoke test.", helpBrowser));
  } finally {
    await closeLoopback(site);
  }
  return checks;
}

async function ensureDirectory(path: string) {
  await mkdir(path, { mode: 0o700, recursive: true });
  if (!(await lstat(path)).isDirectory()) throw new Error("Expected a real directory.");
}

async function workspaceChecks(workspace: string): Promise<Check[]> {
  const data = join(workspace, ".agentpath");
  const runs = join(data, "runs");
  const checks: Check[] = [];
  let probe: string | undefined;
  try {
    await ensureDirectory(workspace);
    await ensureDirectory(data);
    const workspaceProbe = await mkdtemp(join(data, "doctor-"));
    await rm(workspaceProbe, { recursive: true });
    checks.push(check("workspace", "PASS", "The workspace storage directory is writable."));
    await ensureDirectory(runs);
    probe = await mkdtemp(join(runs, ".doctor-"));
    await writeFile(join(probe, "write-check"), "ok", { flag: "wx", mode: 0o600 });
    const repository = new RunRepository(probe);
    await repository.list();
    checks.push(check("run-storage", "PASS", "Run storage initialized and an isolated run listing completed."));
    try {
      const index = await RunIndex.open(probe);
      index?.close();
      checks.push(index ? check("sqlite", "PASS", "The built-in SQLite run index opened.")
        : check("sqlite", "WARNING", "SQLite is unavailable. Run listing uses a directory scan.",
          "Use a supported Node build with node:sqlite to enable indexing."));
    } catch {
      checks.push(check("sqlite", "WARNING", "The test SQLite index could not be opened. Run data is stored in directories.",
        "Check filesystem access. Use agentpath runs reindex if the workspace index needs rebuilding."));
    }
  } catch (error) {
    const id = checks.length ? "run-storage" : "workspace";
    const denied = ["EACCES", "EPERM", "EROFS"].includes(errorCode(error) ?? "");
    checks.push(check(id, "FAIL", denied ? "Permission denied when writing local storage." : "Could not initialize local storage.",
      "Choose a writable directory with --workspace and ensure its storage paths are real directories."));
  } finally {
    if (probe) await rm(probe, { recursive: true, force: true }).catch(() => {});
  }
  return checks;
}

async function studioChecks(workspace: string, port: number): Promise<Check[]> {
  try {
    await checkPort(port);
  } catch (error) {
    return [check("studio-port", "FAIL", errorCode(error) === "EADDRINUSE"
      ? "The requested Studio port is busy." : "Could not bind a loopback TCP port.",
    "Stop the program using the port or pass --port 0 to choose a free port.")];
  }
  const checks = [check("studio-port", "PASS", "The requested loopback port was available.")];
  try {
    const { server, url } = await startStudio(workspace, port);
    try {
      const health = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(3000) });
      if (!health.ok || (await health.json() as { status?: string }).status !== "ready") throw new Error("Unhealthy API.");
      const page = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!page.ok || !(await page.text()).includes("AgentPath Studio")) throw new Error("Missing Studio document.");
      checks.push(check("studio-health", "PASS", "Studio served its HTML and the local API returned ready."));
    } finally {
      await server.close();
    }
  } catch {
    checks.push(check("studio-health", "FAIL", "Studio could not start or return its health response.",
      "Check workspace permissions and port availability. Reinstall the package if Studio assets are missing."));
  }
  return checks;
}

async function modelCheck(provider: "ollama" | "openai-compatible", configured?: string): Promise<Check> {
  if (!configured) return check(provider, "WARNING", "No OpenAI-compatible endpoint configured. Deterministic runs are available.",
    "Set AGENTPATH_MODEL_ENDPOINT only if you want to check an OpenAI-compatible model service.");
  let endpoint: URL;
  try {
    endpoint = new URL(configured);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("Invalid endpoint.");
    }
  } catch {
    return check(provider, "WARNING", "The model endpoint configuration is invalid.",
      "Use an HTTP(S) base URL without credentials, query parameters or fragments.");
  }
  const modelHint = "Start the model service or check its base URL, access and installed models. This is optional.";
  const route = provider === "ollama" ? "api/tags" : /\/v1\/?$/.test(endpoint.pathname) ? "models" : "v1/models";
  const url = new URL(route, endpoint.href.endsWith("/") ? endpoint : endpoint.href + "/");
  // Runs approve an external endpoint, and send its key, only when AGENTPATH_MODEL_ENDPOINT is the exact normalized
  // URL. Doctor applies the same rule, and says so instead of silently checking without the key.
  if (provider === "openai-compatible" && configured !== endpoint.href) {
    return check(provider, "WARNING", "AGENTPATH_MODEL_ENDPOINT is not written as a normalized URL, so runs will not use it.",
      `Set it to exactly ${JSON.stringify(endpoint.href)}.`);
  }
  const key = provider === "openai-compatible" ? process.env.AGENTPATH_MODEL_API_KEY : undefined;
  let response: Response;
  try {
    response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(2500),
      headers: key ? { authorization: `Bearer ${key}` } : undefined });
  } catch {
    return check(provider, "WARNING", "The optional model endpoint is unavailable.", modelHint);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return check(provider, "WARNING", "The optional model endpoint rejected the model-list request.", modelHint);
  }
  const reader = response.body?.getReader();
  try {
    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 512 * 1024) throw new Error("Model list too large.");
      body += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(body + decoder.decode());
    const models: unknown = provider === "ollama" ? data?.models : data?.data;
    const field = provider === "ollama" ? "name" : "id";
    if (!Array.isArray(models) || models.some((entry) => typeof entry?.[field] !== "string")) throw new Error("Invalid model list.");
    if (!models.length) return check(provider, "WARNING", "The endpoint reported no models.", modelHint);
    return check(provider, "PASS", `The endpoint reported ${models.length} available model(s). No inference was run.`);
  } catch {
    return check(provider, "WARNING", "The optional endpoint returned an invalid or incomplete model list.", modelHint);
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

async function isolatedBrowserChecks() {
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "agentpath-browser-check-"));
    return await browserChecks(directory);
  } catch {
    return [check("chromium-launch", "FAIL", "Could not create an isolated browser test directory.",
      "Check permissions on your system temporary directory.")];
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

function printChecks(checks: Check[]) {
  for (const entry of checks) console.log(`${entry.status.padEnd(7)} ${entry.id}  ${entry.message} ${entry.resolution}`);
}

export async function doctor(args: string[]) {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" }, workspace: { type: "string" }, port: { type: "string" } } });
  const workspace = resolve(values.workspace ?? ".");
  const port = portOption(values.port, studioPort);
  const storage = await workspaceChecks(workspace);
  const [studio, chromium, ollama, openai] = await Promise.all([
    storage.some(({ status }) => status === "FAIL")
      ? checkPort(port).then(() => [check("studio-port", "PASS", "The requested loopback port was available.")],
        () => [check("studio-port", "FAIL", "The loopback port was unavailable.", "Try --port 0 or free the port.")])
      : studioChecks(workspace, port),
    isolatedBrowserChecks(),
    modelCheck("ollama", "http://127.0.0.1:11434/"),
    modelCheck("openai-compatible", process.env.AGENTPATH_MODEL_ENDPOINT),
  ]);
  const qualifiedPlatform = ["darwin", "linux", "win32"].includes(process.platform) && ["arm64", "x64"].includes(process.arch);
  const checks = [
    check("agentpath", "PASS", `AgentPath ${version}.`),
    qualifiedPlatform ? check("platform", "PASS", `${process.platform} / ${process.arch}.`)
      : check("platform", "WARNING", `${process.platform} / ${process.arch} has no release coverage.`,
        "Use a Playwright-supported macOS, Linux or Windows environment."),
    check("node", "PASS", `Node ${process.versions.node}.`),
    check("dependencies", "PASS", `The compiled runtime and required modules loaded. Playwright ${playwright.version}.`),
    ...storage, ...studio, ...chromium, ollama, openai,
  ];
  const ready = checks.every(({ status }) => status !== "FAIL");
  if (values.json) console.log(JSON.stringify({ schemaVersion: checksVersion, version, ready, checks }));
  else {
    printChecks(checks);
    console.log(ready ? "Ready for deterministic browser tasks. Try agentpath demo." : "Resolve failed checks and run agentpath doctor again.");
  }
  return ready ? 0 : 2;
}

export async function installBrowser(args: string[]) {
  if (args.length !== 1 || args[0] !== "install") throw new Error("Use agentpath browser install.");
  const cli = require.resolve("playwright/package.json");
  const entry = resolve(cli, "..", playwright.bin.playwright);
  console.log(`Installing managed Chromium for Playwright ${playwright.version} (${process.platform} / ${process.arch}).`);
  const code = await new Promise<number | null>((done, reject) => {
    const child = spawn(process.execPath, [entry, "install", "chromium"], { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", done);
  }).catch(() => null);
  if (code !== 0) {
    console.error("Chromium installation failed. Check network access and cache permissions, then retry agentpath browser install.");
    return 2;
  }
  const checks = await isolatedBrowserChecks();
  printChecks(checks);
  if (checks.some(({ status }) => status === "FAIL")) {
    if (process.platform === "linux") {
      console.error("On Linux, ask your administrator to provision Playwright's Chromium system libraries and sandbox support.");
      console.error("See https://playwright.dev/docs/browsers#install-system-dependencies for install-deps chromium.");
    }
    console.error("Playwright finished installation. Run agentpath doctor to diagnose the launch failure.");
    return 2;
  }
  console.log("Chromium installed and verified. Next, run agentpath doctor or agentpath demo.");
  return 0;
}
