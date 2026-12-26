import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";

// The Playwright reporter inside a real `playwright test` run, in real Chromium: one config line, no test changed.
const exec = promisify(execFile);
const playwrightDirectory = dirname(createRequire(import.meta.url).resolve("playwright/package.json"));
const reporter = resolve("packages/cli/dist/playwright-reporter.js");
let server: Server;
let origin = "";
let suite = "";

const page = `<!doctype html><title>Shop</title><main><h1>Shop</h1><button type="button">Proceed to checkout</button></main>`;
const spec = (name: string) => `import { test, expect } from "playwright/test";
test("checkout", async ({ page }) => {
  await page.goto("/shop");
  await page.getByRole("button", { name: ${JSON.stringify(name)} }).click({ timeout: 1000 });
});
test("heading", async ({ page }) => {
  await page.goto("/shop");
  await expect(page.getByRole("heading", { name: "Shop" })).toBeVisible();
});
`;

async function playwright(name: string) {
  await writeFile(join(suite, "shop.spec.mjs"), spec(name));
  return exec(process.execPath, [join(playwrightDirectory, "cli.js"), "test", "--trace", "retain-on-failure"], { cwd: suite })
    .then((done) => ({ code: 0, stdout: done.stdout }), (error: { code: number; stdout: string }) => ({ code: error.code, stdout: error.stdout }));
}

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/shop") return response.writeHead(200, { "content-type": "text/html" }).end(page);
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  suite = await mkdtemp(join(tmpdir(), "agentpath-reporter-"));
  await symlink(join(playwrightDirectory, ".."), join(suite, "node_modules"));
  await writeFile(join(suite, "playwright.config.mjs"), `export default { testDir: ".", timeout: 10000, workers: 1,
  reporter: [["line"], [${JSON.stringify(reporter)}]], use: { baseURL: "${origin}" }, projects: [{ name: "chromium", use: { browserName: "chromium" } }] };\n`);
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  if (suite) await rm(suite, { recursive: true, force: true });
});

it("explains a failed test in the run's own output and leaves the verdict alone", async () => {
  const { code, stdout } = await playwright("Proceed to checkot");
  expect(code).toBe(1);
  expect(stdout).toContain("1 failed");
  expect(stdout).toContain("AgentPath: 1 failed test explained from this run's output. Nothing was changed or applied.");
  expect(stdout).toContain("Failed locator: role button named \"Proceed to checkot\"");
  expect(stdout).toContain("[points to the test]");
  expect(stdout).toContain("Suggested locator (never applied): page.getByRole('button', { name: 'Proceed to checkout', exact: true })");
  expect(stdout).toContain("Names and paths above are untrusted text from the page under test. No late check ran and no egress boundary applied");
  const json = JSON.parse(await readFile(join(suite, "test-results", "agentpath-explain.json"), "utf8"));
  expect(json.untrusted).toBe("page-provided text");
  expect(json.results).toEqual([expect.objectContaining({ status: "explained", suggestedLocators: ["getByRole('button', { name: 'Proceed to checkout', exact: true })"] })]);
}, 60_000);

it("prints nothing of its own when every test passes", async () => {
  const { code, stdout } = await playwright("Proceed to checkout");
  expect(code).toBe(0);
  expect(stdout).not.toContain("AgentPath");
}, 60_000);
