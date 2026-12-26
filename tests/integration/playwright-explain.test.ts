import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PlaywrightExplanation } from "../../packages/core/dist/index.js";
import { explainPlaywrightResults } from "../../packages/core/dist/index.js";

// `agentpath explain` on the files a real `playwright test` run writes, in real Chromium: an action timeout,
// a failed expect(), a test-timeout death, server errors (one on a script) and a request still pending at the failure.
const exec = promisify(execFile);
const playwrightDirectory = dirname(createRequire(import.meta.url).resolve("playwright/package.json"));
let server: Server;
let origin = "";
let suite = "";
let results: PlaywrightExplanation[] = [];

const page = `<!doctype html><title>Shop</title><main><h1>Shop</h1>
<label>Email address <input></label><button type="button">Proceed to checkout</button>
<ul>${Array.from({ length: 12 }, (_, index) => `<li><button type="button">Pay INV-${1180 + index}</button></li>`).join("")}</ul>
<p role="status"></p></main><script src="/app.js"></script><script>fetch("/api/cart"); fetch("/api/poll");</script>`;

const spec = `import { test, expect } from "playwright/test";
test.beforeEach(async ({ page }) => { await page.goto("/shop"); });
test("action timeout on a misspelled button", async ({ page }) => {
  await page.getByRole("button", { name: "Proceed to checkot" }).click({ timeout: 1000 });
});
test("expect on a misspelled button", async ({ page }) => {
  await expect(page.getByRole("button", { name: "Proceed to checkot" })).toBeVisible({ timeout: 1000 });
});
test.describe(() => {
  test.use({ actionTimeout: 0 });
  test("test timeout on another record", async ({ page }) => {
    test.setTimeout(3000);
    await page.getByRole("button", { name: "Pay INV-1199", exact: true }).click();
  });
});
test("scoped locator", async ({ page }) => {
  await page.getByRole("list").getByRole("button", { name: "Pay INV-1199" }).click({ timeout: 1000 });
});
`;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/shop") return response.writeHead(200, { "content-type": "text/html" }).end(page);
    if (request.url === "/app.js") return response.writeHead(500, { "content-type": "text/plain" }).end("error");
    if (request.url === "/api/cart") return response.writeHead(500, { "content-type": "text/plain" }).end("error");
    if (request.url === "/api/poll") return; // never answers: pending when the test fails
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  suite = await mkdtemp(join(tmpdir(), "agentpath-explain-"));
  await symlink(join(playwrightDirectory, ".."), join(suite, "node_modules"));
  await writeFile(join(suite, "playwright.config.mjs"), `export default { testDir: ".", timeout: 10000, workers: 2, use: { baseURL: "${origin}" }, projects: [{ name: "chromium", use: { browserName: "chromium" } }] };\n`);
  await writeFile(join(suite, "shop.spec.mjs"), spec);
  await exec(process.execPath, [join(playwrightDirectory, "cli.js"), "test", "--trace", "retain-on-failure", "--reporter", "line"], { cwd: suite })
    .catch((error: { code?: number }) => { if (error.code !== 1) throw error; }); // every test fails on purpose
  results = await explainPlaywrightResults(join(suite, "test-results"));
}, 90_000);

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  if (suite) await rm(suite, { recursive: true, force: true });
});

const find = (title: string) => {
  const result = results.find((entry) => entry.test?.includes(title));
  if (!result) throw new Error(`no explanation for ${title}: ${JSON.stringify(results.map((entry) => entry.test))}`);
  return result;
};

describe("agentpath explain on a real Playwright run", () => {
  it("explains every failed test", () => {
    expect(results).toHaveLength(4);
    expect(results.every((entry) => entry.trace === "read")).toBe(true);
  });

  it("reads the server error from the trace, ignores the pending request, and withholds suggestions", () => {
    const result = find("action timeout");
    expect(result).toMatchObject({ status: "explained", presentInSnapshot: false });
    // The script's 500 is kept even though Chromium records its body as aborted; the pending poll is not a failure.
    expect(result.failedRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "/app.js", status: 500 }), expect.objectContaining({ path: "/api/cart", status: 500 })]));
    expect(result.failedRequests).toHaveLength(2);
    expect(result.nearMatches).toContainEqual({ role: "button", name: "Proceed to checkout", relation: "similar-name" });
    expect(result.guidance?.findings.some((finding) => finding.pointsTo === "site")).toBe(true);
    expect(result.suggestedLocators).toBeUndefined();
  });

  it("finds the snapshot of a failed expect()", () => {
    const result = find("expect on");
    expect(result.status).toBe("explained");
    expect(result.nearMatches).toContainEqual({ role: "button", name: "Proceed to checkout", relation: "similar-name" });
  });

  it("names the locator of a test-timeout death and never suggests another record", () => {
    const result = find("test timeout");
    expect(result.locator).toEqual({ by: "role", role: "button", name: "Pay INV-1199", exact: true });
    expect(result.nearMatches?.length).toBeGreaterThan(0);
    expect(result.guidance?.findings.map((finding) => finding.statement).join(" ")).toMatch(/different record/);
    expect(result.suggestedLocators).toBeUndefined();
  });

  it("words the JSON output for tests, as the text output is", async () => {
    const { stdout } = await exec(process.execPath, [resolve("packages/cli/bin/agentpath.js"), "explain", join(suite, "test-results"), "--json"]);
    const statements = (JSON.parse(stdout) as { results: { guidance?: { findings: { statement: string }[] } }[] }).results
      .flatMap((result) => result.guidance?.findings.map((finding) => finding.statement) ?? []).join(" ");
    expect(statements).toContain("Requests to the test's page hosts");
    expect(statements).not.toMatch(/allowed hosts|the task's target/);
  });

  it("refuses a scoped locator instead of guessing", () => {
    expect(find("scoped locator")).toMatchObject({ status: "unsupported-locator" });
  });
});
