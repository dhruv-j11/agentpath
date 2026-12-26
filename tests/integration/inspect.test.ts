import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pageInspectionSchema } from "../../packages/contracts/dist/index.js";
import type { PageInspection } from "../../packages/contracts/dist/index.js";
import { inspectPage, InspectionFailure } from "../../packages/core/dist/index.js";
import { createRealWorldSite } from "../../apps/demo-site/dist/real-world-site.js";

// `agentpath inspect` against the Real-world fixtures, in real Chromium behind the run's egress guard.
const outsideHits: string[] = [];
const outside = createServer((request, response) => {
  outsideHits.push(request.url ?? "");
  response.setHeader("content-type", "text/javascript");
  response.end("const b = document.createElement('button'); b.textContent = 'Injected from outside'; document.body.append(b);");
});
let outsideHost = "";
let site: Server;
let host = "";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  outsideHost = await listen(outside);
  site = createRealWorldSite(() => `http://${outsideHost}`);
  host = await listen(site);
});

afterAll(async () => {
  site.closeAllConnections();
  await Promise.all([site, outside].map((server) => new Promise<void>((done) => server.close(() => done()))));
});

async function inspect(path: string): Promise<PageInspection> {
  const result = await inspectPage({ url: `http://${host}${path}`, allowedHosts: [host] });
  expect(pageInspectionSchema.parse(result)).toEqual(result);
  return result;
}

const target = (result: PageInspection, role: string, name: string) =>
  result.targets.find((entry) => entry.role === role && entry.name === name);

describe("inspect lists targetable roles, names and labels", () => {
  it("lists links, the searchbox and its label, confirmed unique", async () => {
    const result = await inspect("/examples");
    expect(result.url).toBe(`http://${host}/examples`);
    expect(result.targets).toEqual([
      { role: "heading", name: "Examples", match: "unique", matches: 1 },
      { role: "link", name: "Add/Remove Elements", match: "unique", matches: 1 },
      { role: "link", name: "Checkboxes", match: "unique", matches: 1 },
      { role: "searchbox", name: "Search examples", match: "unique", matches: 1 },
    ]);
    expect(result.labels).toEqual([{ label: "Search examples", match: "unique", matches: 1 }]);
    expect(result.unnamed).toContainEqual({ role: "main", count: 1, roleMatches: 1 });
    expect(result).toMatchObject({ targetsTruncated: false, labelsTruncated: false, embeddedFrames: 0, blockedHosts: [] });
  });

  it("shows a call to action is a link, not a button", async () => {
    const result = await inspect("/docs-home");
    expect(target(result, "link", "Get started")?.match).toBe("unique");
    expect(result.targets.some((entry) => entry.role === "button")).toBe(false);
  });

  it("shows the combobox name of a wrapped select and that its label text includes the options", async () => {
    const result = await inspect("/wrapped-select");
    expect(target(result, "combobox", "Dropdown (select)")?.match).toBe("unique");
    expect(result.labels.map((entry) => entry.label)).toEqual(["Dropdown (select)Open this select menuOneTwo"]);
  });

  it("flags unnamed checkboxes instead of listing them as targets", async () => {
    const result = await inspect("/unnamed-checkboxes");
    expect(result.targets.some((entry) => entry.role === "checkbox")).toBe(false);
    expect(result.unnamed).toContainEqual({ role: "checkbox", count: 2, roleMatches: 2 });
    expect(result.labels).toEqual([]);
  });

  it("separates the only unnamed main from two unnamed lists", async () => {
    const result = await inspect("/unnamed-regions");
    expect(result.unnamed).toContainEqual({ role: "main", count: 1, roleMatches: 1 });
    expect(result.unnamed).toContainEqual({ role: "list", count: 2, roleMatches: 2 });
  });

  it("counts embedded frames and lists nothing from inside them", async () => {
    const result = await inspect("/framed-text");
    expect(result.embeddedFrames).toBe(1);
    expect(result.targets).toEqual([{ role: "heading", name: "Editor", match: "unique", matches: 1 }]);
  });

  it("flags repeated names, strips hidden characters and bounds long names", async () => {
    const result = await inspect("/repeated-names");
    expect(target(result, "button", "Delete")).toEqual({ role: "button", name: "Delete", match: "ambiguous", matches: 2 });
    expect(result.labels).toEqual([{ label: "Email", match: "ambiguous", matches: 2 }]);
    const long = result.targets.find((entry) => entry.nameTruncated);
    expect(long).toMatchObject({ role: "button", match: "unique", matches: 1 });
    expect(long?.name).toHaveLength(160);
    // Chromium drops the zero-width space; the escape character becomes a space, so the exact locator misses.
    expect(result.targets.find((entry) => entry.role === "link")).toEqual({ role: "link", name: "Paynow [31m", match: "not-matched", matches: 0 });
    for (const entry of result.targets) expect(entry.name).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });
});

describe("inspect keeps egress blocked", () => {
  it("lists a blocked script host while nothing reaches it", async () => {
    const before = outsideHits.length;
    const result = await inspect("/cdn-script");
    expect(result.blockedHosts).toEqual([{ host: outsideHost, requests: 1 }]);
    expect(result.targets.some((entry) => entry.name === "Injected from outside")).toBe(false);
    expect(outsideHits.length).toBe(before);
  });

  it("refuses a redirect off the allowlist and never reaches the destination", async () => {
    const before = outsideHits.length;
    const failure = await inspectPage({ url: `http://${host}/leave`, allowedHosts: [host] }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InspectionFailure);
    expect((failure as InstanceType<typeof InspectionFailure>).observation.disallowedHost).toBe(outsideHost);
    expect(outsideHits.length).toBe(before);
  });

  it("refuses a URL outside the allowlist before starting a browser", async () => {
    await expect(inspectPage({ url: `http://${outsideHost}/`, allowedHosts: [host] })).rejects.toThrow("is not an allowed host");
    await expect(inspectPage({ url: `http://${host}/examples`, allowedHosts: ["*"] })).rejects.toThrow();
  });

  it("reports an HTTP error page as a failure", async () => {
    await expect(inspectPage({ url: `http://${host}/missing`, allowedHosts: [host] })).rejects.toThrow("HTTP 404");
  });
});

describe("agentpath inspect", () => {
  const cli = new URL("../../packages/cli/bin/agentpath.js", import.meta.url).pathname;
  async function run(...args: string[]) {
    const child = spawn(process.execPath, [cli, "inspect", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const [code] = await once(child, "exit");
    return { code, stdout, stderr };
  }

  it("prints quoted targets, ambiguity and unnamed controls", async () => {
    const { code, stdout } = await run(`http://${host}/repeated-names`, "--allow", host);
    expect(code).toBe(0);
    expect(stdout).toContain('  button "Delete" — ambiguous, 2 matches; a step would fail');
    expect(stdout).toContain('  "Email" — ambiguous, 2 matches; a step would fail');
    expect(stdout).toContain("name cut at 160 characters");
    expect(stdout).toContain("  listitem ×2");
  });

  it("prints one JSON object in the inspection shape", async () => {
    const before = outsideHits.length;
    const { code, stdout } = await run(`http://${host}/cdn-script`, "--allow", host, "--json");
    expect(code).toBe(0);
    const result = pageInspectionSchema.parse(JSON.parse(stdout));
    expect(target(result, "button", "Hide")?.match).toBe("unique");
    expect(result.blockedHosts).toEqual([{ host: outsideHost, requests: 1 }]);
    expect(outsideHits.length).toBe(before);
  });

  it("exits 2 with the blocked host for a redirect off the allowlist", async () => {
    const { code, stdout, stderr } = await run(`http://${host}/leave`, "--allow", host, "--json");
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain(`Blocked destination host: "${outsideHost}"`);
  });

  it("exits 130 when interrupted while the page is still loading", async () => {
    const child = spawn(process.execPath, [cli, "inspect", `http://${host}/hang`, "--allow", host], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    const exited = once(child, "exit");
    await new Promise((done) => setTimeout(done, 2_000));
    child.kill("SIGINT");
    const [code] = await exited;
    expect(code).toBe(130);
    expect(stdout).toBe("");
  });

  it("allows only the URL's own host without --allow, and requires a URL on an allowed host", async () => {
    const own = await run(`http://${host}/examples`);
    expect(own.code).toBe(0);
    expect(own.stdout).toContain(`Targets on http://${host}/examples`);
    const invalid = await run("not-a-url");
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain("inspect requires a valid http(s) URL");
    const offList = await run(`http://${outsideHost}/`, "--allow", host);
    expect(offList.code).toBe(2);
    expect(offList.stderr).toContain(`url — The URL host "${outsideHost}" is not an allowed host`);
  });
});
