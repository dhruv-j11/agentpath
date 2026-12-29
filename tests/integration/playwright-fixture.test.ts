import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";

// The fixture inside a real `playwright test` run, in real Chromium: it reads the open page when a test fails and
// leaves every verdict as Playwright decided it.
const exec = promisify(execFile);
const playwrightDirectory = dirname(createRequire(import.meta.url).resolve("playwright/package.json"));
const reporter = resolve("packages/cli/dist/playwright-reporter.js");
const fixture = resolve("packages/cli/dist/playwright-fixture.js");
let server: Server;
let suite = "";

const pages: Record<string, string> = {
  "/repos": `<!doctype html><title>Repos</title><main>
    <section id="alpha"><h2>alpha</h2><button>Archive alpha</button><button>Star</button></section>
    <section id="beta"><h2>beta</h2><button>Archive beta</button><button>Watch</button></section></main>`,
  "/signup": `<!doctype html><title>Sign up</title><form><label for="email">Email address</label><input id="mail"><button>Create account</button></form>`,
  "/slow": `<!doctype html><title>Slow</title><main id="m"></main><script>setTimeout(() => { document.getElementById("m").innerHTML = "<button>Continue</button>"; }, 1800);</script>`,
  "/search": `<!doctype html><title>Search</title><main><input placeholder="Search repositories"><ul id="rows">
    <li data-testid="row-12">Invoice 12</li><li data-testid="row-14">Invoice 14</li></ul><nav id="menu"><a href="#">Status</a><a href="#">Settings</a></nav><p>Exit</p></main>`,
  "/broken": `<!doctype html><title>Broken</title><script src="/assets/app.js"></script><main><p>Loading</p></main>`,
};

const specs = `import { test as base, expect } from "playwright/test";
import { withAgentPath } from ${JSON.stringify(fixture)};
const test = withAgentPath(base);
test("scoped typo", async ({ page }) => {
  await page.goto("/repos");
  await page.locator("#alpha").getByRole("button", { name: "Strr" }).click();
});
test("other scope only", async ({ page }) => {
  await page.goto("/repos");
  await page.locator("#beta").getByRole("button", { name: "Star" }).click();
});
test("missing scope", async ({ page }) => {
  await page.goto("/repos");
  await page.locator("#gamma").getByRole("button", { name: "Star" }).click();
});
test("detached label", async ({ page }) => {
  await page.goto("/signup");
  await page.getByLabel("Email address").fill("someone@example.com");
});
test("slow page", async ({ page }) => {
  await page.goto("/slow");
  await page.getByRole("button", { name: "Continue" }).click();
});
test("broken bundle", async ({ page }) => {
  await page.goto("/broken");
  await page.getByRole("button", { name: "Start" }).click();
});
test("placeholder typo", async ({ page }) => {
  await page.goto("/search");
  await page.getByPlaceholder("Saerch repositories").fill("agentpath");
});
test("another record's test id", async ({ page }) => {
  await page.goto("/search");
  await page.getByTestId("row-13").click();
});
test("scoped text typo", async ({ page }) => {
  await page.goto("/search");
  await page.locator("#menu").getByText("Satus", { exact: true }).click();
});
test("page-wide text", async ({ page }) => {
  await page.goto("/search");
  await page.getByText("Edit", { exact: true }).click();
});
test("popup", async ({ page, context }) => {
  await page.goto("/repos");
  const other = await context.newPage();
  await other.goto("/search");
  await other.getByRole("button", { name: "Star" }).click();
});
test("near the test timeout", async ({ page }) => {
  test.setTimeout(3000);
  await page.goto("/repos");
  await expect(page.getByRole("button", { name: "Strr" })).toBeVisible({ timeout: 2500 });
});
test("expected failure", async ({ page }) => {
  test.fail();
  await page.goto("/repos");
  await page.getByRole("button", { name: "Nothing" }).click();
});
test("passes", async ({ page }) => {
  await page.goto("/repos");
  await expect(page.locator("#alpha").getByRole("button", { name: "Star" })).toBeVisible();
});
`;

// Pages the tests open themselves, as many suites do: in beforeEach, beforeAll or the test, closed by the test's own code.
const ownSpecs = `import { test as base, expect } from "playwright/test";
import { withAgentPath } from ${JSON.stringify(fixture)};
const test = withAgentPath(base);
test.describe("own page", () => {
  let page;
  test.beforeEach(async ({ browser }) => { page = await browser.newPage(); await page.goto("/repos"); });
  test.afterEach(async () => { await page?.close(); });
  test("own page typo", async () => { await page.locator("#alpha").getByRole("button", { name: "Strr" }).click(); });
  test("own page passes", async () => { await expect(page.locator("#alpha").getByRole("button", { name: "Star" })).toBeVisible(); });
  test("own page near the test timeout", async () => {
    test.setTimeout(3000);
    await expect(page.getByRole("button", { name: "Strr" })).toBeVisible({ timeout: 2500 });
  });
});
test.describe("own context", () => {
  let context, page;
  test.beforeEach(async ({ browser }) => { context = await browser.newContext(); page = await context.newPage(); await page.goto("/signup"); });
  test.afterEach(async () => { await context?.close(); });
  test("own context detached label", async () => { await page.getByLabel("Email address").fill("someone@example.com"); });
});
test.describe("failing setup", () => {
  let page;
  test.beforeEach(async ({ browser }) => { page = await browser.newPage(); await page.goto("/broken"); await page.getByRole("button", { name: "Start" }).click(); });
  test.afterEach(async () => { await page?.close(); });
  test("setup fails on a broken bundle", async () => {});
});
test.describe("page from beforeAll", () => {
  let page;
  test.beforeAll(async ({ browser }) => { page = await browser.newPage(); });
  test.afterAll(async () => { await page?.close(); });
  test("shared page typo", async () => { await page.goto("/repos"); await page.getByRole("button", { name: "Strr" }).click(); });
});
test.describe("two own pages", () => {
  let first, second;
  test.beforeEach(async ({ browser }) => { first = await browser.newPage(); second = await browser.newPage(); });
  test.afterEach(async () => { await first?.close(); await second?.close(); });
  test("typo on the second of two pages", async () => {
    await first.goto("/search");
    await second.goto("/repos");
    await second.getByRole("button", { name: "Strr" }).click();
  });
});
test("closed inside the test", async ({ browser }) => {
  const page = await browser.newPage();
  try { await page.goto("/repos"); await page.getByRole("button", { name: "Strr" }).click(); } finally { await page.close(); }
});
test("no browser", async () => { expect(1).toBe(2); });
test("soft assertion, then the test closes its page", async ({ browser }) => {
  // A reading in the body needs 1.5 s left after the 2 s reserve. A 4 s timeout left half a second to open the page
  // and fail the soft assertion, which a busy runner overran, so the fixture rightly skipped the reading.
  test.setTimeout(10_000);
  const page = await browser.newPage();
  await page.goto("/repos");
  await expect.soft(page.getByRole("button", { name: "Strr" })).toBeVisible({ timeout: 300 });
  await page.close();
  await new Promise((done) => setTimeout(done, 200));
});
test.describe("slow afterEach", () => {
  let page;
  test.beforeEach(async ({ browser }) => { page = await browser.newPage(); await page.goto("/repos"); });
  test.afterEach(async () => { await new Promise((done) => setTimeout(done, 5000)); await page?.close(); });
  test("slow hook before the close", async () => {
    test.setTimeout(8000);
    await page.getByRole("button", { name: "Strr" }).click();
  });
});
test.describe("a page left open", () => {
  test("leaves a page open and passes", async ({ browser }) => { const page = await browser.newPage(); await page.goto("/repos"); });
  test("later failure on Playwright's page", async ({ page }) => {
    await page.goto("/repos");
    await page.getByRole("button", { name: "Strr" }).click();
  });
});
`;

async function playwright(withFixture: boolean, reporter?: string) {
  const plain = (text: string) => text.replace(/^import \{ withAgentPath \}.*\nconst test = withAgentPath\(base\);$/m, "const test = base;");
  await writeFile(join(suite, "repos.spec.mjs"), withFixture ? specs : plain(specs));
  await writeFile(join(suite, "own.spec.mjs"), withFixture ? ownSpecs : plain(ownSpecs));
  return exec(process.execPath, [join(playwrightDirectory, "cli.js"), "test", ...(reporter ? [`--reporter=${reporter}`] : [])], { cwd: suite, maxBuffer: 64 * 1024 * 1024 })
    .then((done) => ({ code: 0, stdout: done.stdout }), (error: { code: number; stdout: string }) => ({ code: error.code, stdout: error.stdout }));
}

/** Each test's final status and error count, from Playwright's JSON reporter. */
function verdicts(stdout: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (node: { specs?: { title: string; tests: { results: { status: string; errors: unknown[] }[] }[] }[]; suites?: unknown[] }) => {
    for (const spec of node.specs ?? []) for (const test of spec.tests) {
      const last = test.results.at(-1)!;
      result[spec.title] = `${last.status}/${last.errors.length}`;
    }
    for (const child of node.suites ?? []) walk(child as typeof node);
  };
  for (const node of JSON.parse(stdout).suites) walk(node);
  return result;
}

async function liveFiles(): Promise<Record<string, { status: string; [key: string]: unknown }>> {
  const files: Record<string, { status: string }> = {};
  for (const directory of await readdir(join(suite, "test-results"))) {
    try { files[directory] = JSON.parse(await readFile(join(suite, "test-results", directory, "agentpath-live.json"), "utf8")); } catch { /* none */ }
  }
  return files;
}

/** Records keyed by the test's name from Playwright's error-context.md, since long directory names are shortened. */
async function liveByTest(): Promise<Record<string, Record<string, unknown>>> {
  const byTest: Record<string, Record<string, unknown>> = {};
  for (const [directory, record] of Object.entries(await liveFiles())) {
    const context = await readFile(join(suite, "test-results", directory, "error-context.md"), "utf8").catch(() => "");
    const name = /^- Name: (.*)$/m.exec(context)?.[1];
    if (name) byTest[name.split(" >> ").at(-1)!] = record;
  }
  return byTest;
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const page = pages[request.url ?? ""];
    if (page) return response.writeHead(200, { "content-type": "text/html" }).end(page);
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  suite = await mkdtemp(join(tmpdir(), "agentpath-fixture-"));
  await symlink(join(playwrightDirectory, ".."), join(suite, "node_modules"));
  await writeFile(join(suite, "playwright.config.mjs"), `export default { testDir: ".", timeout: 10000, workers: 2,
  reporter: [["line"], [${JSON.stringify(reporter)}]], use: { baseURL: "${origin}", actionTimeout: 1000 }, projects: [{ name: "chromium", use: { browserName: "chromium" } }] };\n`);
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  if (suite) await rm(suite, { recursive: true, force: true });
});

it("leaves every verdict as Playwright decides it", async () => {
  const without = verdicts((await playwright(false, "json")).stdout);
  const withFixture = verdicts((await playwright(true, "json")).stdout);
  // Status and error count per test, so a failure turned into a teardown timeout would show.
  expect(withFixture).toEqual(without);
  // Twelve unexpected failures and the one expected failure, and eleven failures with pages the tests opened.
  expect(Object.values(withFixture).filter((verdict) => verdict.startsWith("failed"))).toHaveLength(24);
  expect(withFixture["soft assertion, then the test closes its page"]).toBe("failed/1");
  expect(withFixture["slow hook before the close"]).toBe("failed/1");
  expect(withFixture["leaves a page open and passes"]).toBe("passed/0");
  expect(withFixture["near the test timeout"]).toBe("failed/1");
  expect(withFixture["own page near the test timeout"]).toBe("failed/1");
  expect(withFixture["own page passes"]).toBe("passed/0");
  expect(withFixture["expected failure"]).toBe("failed/1");
  expect(withFixture.passes).toBe("passed/0");
}, 180_000);

it("reads the open page when a test fails, and only then", async () => {
  const { stdout } = await playwright(true);
  const files = await liveFiles();
  // Every unexpected failure gets a record (12 + 11); the expected failure and the passing tests get none.
  expect(Object.keys(files)).toHaveLength(23);
  expect(Object.keys(files).some((name) => name.includes("expected-failure") || name.includes("passes"))).toBe(false);

  const block = (title: string) => stdout.slice(stdout.indexOf(`>> ${title}"`), stdout.indexOf("\n\n", stdout.indexOf(`>> ${title}"`)));
  // A typo inside a scope: the chain resolved to its scope, and the near match comes from that scope only.
  expect(block("scoped typo")).toContain("Matches by step at the end of the test: locator('#alpha') → 1, getByRole('button', { name: 'Strr' }) → 0");
  expect(block("scoped typo")).toContain("Suggested locator (never applied): page.locator('#alpha').getByRole('button', { name: 'Star', exact: true })");
  // The control exists only in another section: nothing in the requested scope resembles it, so nothing is suggested.
  expect(block("other scope only")).not.toContain("Suggested locator");
  expect(block("other scope only")).toContain("still matched no visible element");
  // A scope that matches nothing is named as the step where the chain stopped.
  expect(block("missing scope")).toContain("Nothing on the page matched locator('#gamma') at the end of the test.");
  expect(block("missing scope")).not.toContain("Suggested locator");
  // The live page shows the label pointing at no control: the site, and no suggestion.
  expect(block("detached label")).toContain("[points to the site] A <label> with the text \"Email address\" is on the page but is not associated with any control");
  expect(block("detached label")).not.toContain("Suggested locator");
  // The button arrives after the action timeout: the late check sees it without acting.
  expect(block("slow page")).toMatch(/\[points to the test\] Without acting, the locator matched a visible element \d+ ms after AgentPath began observing/);
  // A missing bundle seen by the fixture, with no trace recorded: the site, and no suggestion.
  expect(block("broken bundle")).toContain("[points to the site] Requests to the test's page hosts failed: GET 127.0.0.1");
  expect(block("broken bundle")).toContain("/assets/app.js → 404");
  expect(block("broken bundle")).not.toContain("Suggested locator");
  // Values other than names: a placeholder and a short text are compared in their scope, with the same guards.
  expect(block("placeholder typo")).toContain("Suggested locator (never applied): page.getByPlaceholder('Search repositories', { exact: true })");
  expect(block("scoped text typo")).toContain("Suggested locator (never applied): page.locator('#menu').getByText('Status', { exact: true })");
  // A test id that differs by its number is another record: a fact, never a suggestion.
  expect(block("another record's test id")).toContain("differ from the requested value by an identifier or a whole word");
  expect(block("another record's test id")).not.toContain("Suggested locator");
  // Page-wide short text has no role to narrow it: a look-alike ("Exit" for "Edit") is never suggested.
  expect(block("page-wide text")).not.toContain("Suggested locator");
  // A test with a second page: the error does not say which page failed, so the first page is not compared.
  expect(block("popup")).toContain("The test used more than one page");
  expect(block("popup")).not.toContain("Suggested locator");
  // A failure just before the test timeout still gets its record.
  expect(block("near the test timeout")).toContain("Suggested locator (never applied): page.getByRole('button', { name: 'Star', exact: true })");
  expect(stdout).toContain("Where the AgentPath fixture ran, it read the open page at the end of the test without acting");

  // Pages the tests opened themselves are read just before the test's own code closes them.
  const byTest = await liveByTest();
  const own = (title: string) => byTest[title];
  expect(own("own page typo")).toMatchObject({ observedAt: "page-close", chain: { stoppedAt: 1 } });
  expect(block("own page typo")).toContain("Suggested locator (never applied): page.locator('#alpha').getByRole('button', { name: 'Star', exact: true })");
  expect(own("own context detached label")).toMatchObject({ observedAt: "page-close" });
  expect(block("own context detached label")).toContain("[points to the site] A <label> with the text \"Email address\"");
  // A failure in beforeEach is read too: the missing bundle points to the site, with no suggestion.
  expect(block("setup fails on a broken bundle")).toContain("/assets/app.js → 404");
  expect(block("setup fails on a broken bundle")).not.toContain("Suggested locator");
  // A page opened in beforeAll is still open when the test's fixtures are torn down.
  expect(own("shared page typo")).toMatchObject({ observedAt: "test-teardown" });
  expect(block("shared page typo")).toContain("Suggested locator (never applied): page.getByRole('button', { name: 'Star', exact: true })");
  // Two pages: the error does not say which one failed, so neither is compared.
  expect(block("typo on the second of two pages")).toContain("The test used more than one page");
  expect(block("typo on the second of two pages")).not.toContain("Suggested locator");
  // No page to read: closed before the failure was known, never opened, or too little of the test's timeout left.
  for (const title of ["closed inside the test", "no browser", "own page near the test timeout"]) expect(own(title)).toMatchObject({ noPage: true, observedAt: "test-teardown" });
  expect(block("no browser")).toContain("AgentPath fixture: it ran, but read no page of this test. The fixture found no open page of this test to read.");
  // A page was open, but the test's timeout leaves too little time to read it inside the test's own hook.
  expect(own("own page near the test timeout")).toMatchObject({ reason: expect.stringContaining("A page was open") });
  // A soft assertion fails the test while its body runs: a close in the body is read within the time surely left.
  expect(own("soft assertion, then the test closes its page")).toMatchObject({ observedAt: "page-close", chain: { stoppedAt: 0 } });
  // A hook that spent most of its slot before closing: no reading, so the hook cannot run out of time because of it.
  expect(own("slow hook before the close")).toMatchObject({ noPage: true, reason: expect.stringContaining("A page was open") });
  // A page an earlier test left open does not make a later test's failure "several pages".
  expect(block("later failure on Playwright's page")).toContain("Suggested locator (never applied): page.getByRole('button', { name: 'Star', exact: true })");
}, 120_000);
