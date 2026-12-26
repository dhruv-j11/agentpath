import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ledgerReportSchema } from "../../packages/contracts/dist/index.js";

const exec = promisify(execFile);
const cli = resolve("packages/cli/bin/agentpath.js");
let repo: string;
let day = 0;

const git = (args: string[], date?: string) => exec("git", args, { cwd: repo, env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } });
/** One commit per call, a day apart (or `days` apart), so ages are fixed. */
const commit = async (files: Record<string, string | null>, message: string, options: { days?: number; move?: [string, string] } = {}) => {
  if (options.move) {
    await mkdir(join(repo, options.move[1], ".."), { recursive: true });
    await git(["mv", ...options.move]);
  }
  for (const [path, content] of Object.entries(files)) {
    if (content === null) await git(["rm", "-q", path]);
    else {
      await mkdir(join(repo, path, ".."), { recursive: true });
      await writeFile(join(repo, path), content);
      await git(["add", path]);
    }
  }
  day += options.days ?? 1;
  const date = new Date(Date.UTC(2026, 0, 1) + day * 86_400_000).toISOString();
  await git(["commit", "-q", "-m", message], date);
  return (await git(["rev-parse", "HEAD"])).stdout.trim();
};
const ledger = (cwd: string, ...args: string[]) =>
  exec(process.execPath, [cli, "ledger", ...args], { cwd }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
  );

const cart = (a = "test", c = "test", title = "adds to cart") => `import { test, expect } from "@playwright/test";
${a}("${title}", async ({ page }) => { await page.goto("/shop"); });
${c}("shows the total", async ({ page }) => { await page.goto("/cart"); });
test("by browser", async ({ page, browserName }) => { test.skip(browserName === "webkit", "flaky there"); });
`;
const group = (title = "checkout") => `import { test } from "@playwright/test";
test.describe.fixme("${title}", () => {
  test("pays", async ({ page }) => { await page.goto("/pay"); });
  test("refunds", async ({ page }) => { await page.goto("/refund"); });
});
`;
let skipped: string;
let reenabled: string;

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), "agentpath-ledger-"));
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "ledger@example.test"]);
  await git(["config", "user.name", "Ledger Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await commit({
    "playwright.config.ts": 'export default { testDir: "./e2e", retries: 0 };\n',
    "e2e/cart.spec.ts": cart(),
    "src/app.ts": "export const total = 1;\n",
    "src/app.test.ts": 'import { test } from "vitest";\ntest.skip("unit test, not Playwright", () => {});\n',
  }, "first");
  skipped = await commit({ "e2e/cart.spec.ts": cart("test.skip", "test.fixme") },
    "Skip flaky cart tests\n\nCo-authored-by: Helper Bot <helper[bot]@users.noreply.example.test>", { days: 10 });
  await commit({ "e2e/checkout.spec.ts": group() }, "Add checkout tests, flaky, not ready yet");
  // A moved file and a renamed test, then a renamed group: the turned-off tests keep their history.
  await commit({ "e2e/shop/cart.spec.ts": cart("test.skip", "test.fixme", "adds an item to cart") }, "Move the cart spec", { move: ["e2e/cart.spec.ts", "e2e/shop/cart.spec.ts"] });
  await commit({ "e2e/checkout.spec.ts": group("checkout flow") }, "Rename the checkout group");
  reenabled = await commit({ "e2e/shop/cart.spec.ts": cart("test.skip", "test", "adds an item to cart"), "src/app.ts": "export const total = 2;\n" }, "Fix the cart total", { days: 5 });
  await commit({ "README.md": "docs\n" }, "Docs", { days: 30 });
});

afterAll(async () => {
  if (repo) await rm(repo, { recursive: true, force: true });
});

it("lists tests turned off at head with their turning-off commit, following a moved file, inside the Playwright suite only", async () => {
  const result = await ledger(repo, "--json");
  expect(result.code).toBe(0);
  const { untrusted, report: raw } = JSON.parse(result.stdout);
  expect(untrusted).toBe("repository-provided text");
  const report = ledgerReportSchema.parse(raw);
  expect(report.suites).toEqual(["e2e"]);
  expect(report.disabled.map((test) => [test.path, test.title.join(" > "), test.how, test.scope])).toEqual([
    ["e2e/shop/cart.spec.ts", "adds an item to cart", "skip", "test"],
    ["e2e/checkout.spec.ts", "checkout flow > pays", "fixme", "group"],
    ["e2e/checkout.spec.ts", "checkout flow > refunds", "fixme", "group"],
  ]);
  const [cartTest, pays] = report.disabled;
  expect(cartTest!.since).toMatchObject({ commit: skipped, subject: "Skip flaky cart tests", saysFlaky: true, automated: true });
  expect(cartTest!.appearedOff).toBeUndefined();
  expect(cartTest!.ageDays).toBe(38);
  expect(pays!.since).toMatchObject({ subject: "Add checkout tests, flaky, not ready yet", saysFlaky: true, automated: false });
  expect(pays!.appearedOff).toBe(true);
  expect(report.totals).toMatchObject({ testFiles: 2, tests: 5, disabled: 3, conditional: 1, disabledSaysFlaky: 1, disabledAutomated: 1, disabledSinceUnknown: 0, disabledAppearedOff: 2 });
});

it("lists a test turned back on with the product files its commit changed", async () => {
  const { report } = JSON.parse((await ledger(repo, "--json")).stdout);
  expect(report.reenabled).toEqual([expect.objectContaining({
    path: "e2e/shop/cart.spec.ts", title: ["shows the total"], how: "fixme", days: 8, productFiles: 1,
    disabled: expect.objectContaining({ commit: skipped }), enabled: expect.objectContaining({ commit: reenabled, subject: "Fix the cart total" }),
  })]);
  expect(report.totals).toMatchObject({ reenabled: 1, reenabledWithProduct: 1 });
  // A window that ends before the re-enable lists none.
  const narrow = JSON.parse((await ledger(repo, "--json", "--days", "10")).stdout).report;
  expect(narrow.reenabled).toEqual([]);
});

it("prints a text report that groups a turned-off describe and says it ran nothing", async () => {
  const { stdout, code } = await ledger(repo);
  expect(code).toBe(0);
  expect(stdout).toContain("Turned-off Playwright tests at");
  expect(stdout).toContain("3 of 5 tests in 2 test files under e2e/.");
  expect(stdout).toContain("1 say flaky, 1 from a bot or agent, 0 not in the history read, 2 added already off (not counted as flaky or bot).");
  expect(stdout).toContain('2 tests in "checkout flow"');
  expect(stdout).toContain("[says flaky] [bot or agent]");
  expect(stdout).toContain('on  · ');
  expect(stdout).toContain("changed 1 product file");
  expect(stdout).toContain("it ran nothing");
  expect(stdout).not.toContain("unit test, not Playwright");
  const summary = join(repo, "..", `ledger-summary-${Date.now()}.md`);
  try {
    expect((await ledger(repo, "--summary", summary)).code).toBe(0);
    const text = await readFile(summary, "utf8");
    expect(text).toContain("## AgentPath ledger: 3 of 5 tests turned off");
    expect(text).toContain("### Turned off and back on since");
  } finally {
    await rm(summary, { force: true });
  }
});

it("reads the paths given instead of the suite, and reports what it could not read", async () => {
  const { report } = JSON.parse((await ledger(join(repo, "src"), "--json", ".")).stdout);
  expect(report.suites).toEqual([]);
  expect(report.disabled.map((test: { title: string[] }) => test.title)).toEqual([["unit test, not Playwright"]]);
  const broken = await commit({ "e2e/broken.spec.ts": 'test("open, ' }, "Broken file");
  const result = JSON.parse((await ledger(repo, "--json", "--head", broken)).stdout).report;
  expect(result.unreadable.map((entry: { path: string }) => entry.path)).toContain("e2e/broken.spec.ts");
  await git(["reset", "-q", "--hard", "HEAD~1"]);
});

it("says when the commit that turned a test off only added it already off", async () => {
  const legacy = (modifier: string) => `import { test } from "@playwright/test";\ntest${modifier}("legacy flow", async ({ page }) => { await page.goto("/legacy"); });\n`;
  const start = (await git(["rev-parse", "HEAD"])).stdout.trim();
  try {
    await commit({ "e2e/legacy.spec.ts": legacy(".skip") }, "Bring over the legacy suite");
    await commit({ "e2e/legacy.spec.ts": legacy("") }, "Turn the legacy flow back on");
    const { report } = JSON.parse((await ledger(repo, "--json")).stdout);
    expect(report.reenabled.find((test: { title: string[] }) => test.title[0] === "legacy flow")).toMatchObject({ disabledAppeared: true, productFiles: 0 });
    expect((await ledger(repo)).stdout).toContain("skipped for at least 1 day");
  } finally {
    await git(["reset", "-q", "--hard", start]);
  }
});

it("takes no commit text from the log, reads a merge's merged messages, clamps long titles and reads every literal testDir", async () => {
  const start = (await git(["rev-parse", "HEAD"])).stdout.trim();
  // A message shaped like a log record of the old format: the log no longer carries commit text at all.
  const forged = `\x1e${"f".repeat(40)}\x1f2020-01-01\x1fx\x1fy\x1fforged\x1f\ne2e/forged.spec.ts`;
  try {
  await commit({ "e2e/odd.spec.ts": `import { test } from "@playwright/test";\ntest.skip("${"long ".repeat(500)}", async () => {});\n` }, `Odd message ${forged}`);
  await git(["checkout", "-q", "-b", "side"]);
  await commit({ "e2e/side.spec.ts": 'import { test } from "@playwright/test";\ntest.fixme("side flow", async ({ page }) => { await page.goto("/side"); });\n' }, "Mark the side flow flaky");
  await git(["checkout", "-q", "main"]);
  await git(["merge", "-q", "--no-ff", "-m", "Merge the side branch", "side"]);
  await commit({ "playwright.config.ts": '// testDir: "./old",\nexport default { projects: [{ testDir: "./e2e" }, { testDir: "./more" }, { testDir: dir }] };\n', "more/extra.spec.ts": 'import { test } from "@playwright/test";\ntest.skip("extra", async () => {});\n' }, "More suites");
    const result = await ledger(repo, "--json");
    expect(result.code).toBe(0);
    const report = ledgerReportSchema.parse(JSON.parse(result.stdout).report);
    expect(report.suites).toEqual(["e2e", "more"]);
    expect(report.unreadable).toContainEqual({ path: "playwright.config.ts", reason: expect.stringContaining("not a plain string literal") });
    const odd = report.disabled.find((test) => test.path === "e2e/odd.spec.ts")!;
    expect(odd.title[0]!.length).toBe(2000);
    expect(odd.since!.subject).toBe(`Odd message  ${"f".repeat(40)} 2020-01-01 x y forged`);
    expect(report.disabled.some((test) => test.path === "e2e/forged.spec.ts")).toBe(false);
    const side = report.disabled.find((test) => test.path === "e2e/side.spec.ts")!;
    expect(side.since).toMatchObject({ subject: "Merge the side branch", saysFlaky: true });
    expect(report.disabled.map((test) => test.path)).toContain("more/extra.spec.ts");
    // A computed testDir reads only directories named for end-to-end tests, not the repository's unit tests.
    expect(report.disabled.map((test) => test.path)).not.toContain("src/app.test.ts");
  } finally {
    await git(["checkout", "-q", "main"]).catch(() => undefined);
    await git(["reset", "-q", "--hard", start]);
    await git(["branch", "-q", "-D", "side"]).catch(() => undefined);
  }
});

it("lists a re-enable outside today's suites only from a Playwright file, and says when a testMatch is not applied", async () => {
  const start = (await git(["rev-parse", "HEAD"])).stdout.trim();
  try {
    // Outside the e2e suite, in folders named for end-to-end tests: an API test runner's file and a Playwright file.
    const api = (call: string) => `const { test } = require("node:test");\n${call}("api members", () => {});\n`;
    const old = (call: string) => `import { test } from "@playwright/test";\n${call}("old flow", async ({ page }) => { await page.goto("/old"); });\n`;
    // A Playwright test that imports the project's own fixtures names no Playwright module, but takes { page }.
    const fixtures = (call: string) => `import { test, expect } from "./fixtures";\n${call}("fixture flow", async ({ page }) => { await expect(page).toHaveTitle("Shop"); });\n`;
    const files = (call: string) => ({ "api-e2e/members.test.js": api(call), "old-e2e/flow.spec.ts": old(call), "old-e2e/fixture.spec.ts": fixtures(call) });
    await commit(files("test"), "Add API and old flows");
    await commit(files("test.skip"), "Skip flaky flows");
    await commit(files("test"), "Turn the flows back on");
    await commit({
      "ui/playwright.config.ts": "/* UI suite */ export default { testDir: './tests', testMatch: '**/*.ui-test.ts' }; /* end */\n",
      "ui/tests/basket.ui-test.ts": 'import { test } from "@playwright/test";\ntest.skip("basket", async ({ page }) => { await page.goto("/basket"); });\n',
      "env/playwright.config.ts": "export default { testDir: './tests', testMatch: process.env.MATCH };\n",
      "browsers/playwright.config.ts": "export default { testDir: './tests', projects: [{ testMatch: /.*chrome.test.ts/ }] };\n",
    }, "A UI suite, a browser suite and a computed one");
    const report = ledgerReportSchema.parse(JSON.parse((await ledger(repo, "--json")).stdout).report);
    const paths = report.reenabled.map((test) => test.path);
    expect(paths).toContain("old-e2e/flow.spec.ts");
    expect(paths).toContain("old-e2e/fixture.spec.ts");
    expect(paths).not.toContain("api-e2e/members.test.js");
    // A testMatch written as a glob ending is applied, even between comments; one that is computed is listed.
    expect(report.disabled.map((test) => test.path)).toContain("ui/tests/basket.ui-test.ts");
    expect(report.unreadable).toContainEqual({ path: "env/playwright.config.ts", reason: expect.stringContaining("A testMatch the ledger does not apply") });
    // A testMatch inside what the ledger reads (a regular expression for .test. files) is not listed.
    expect(report.unreadable.filter((entry) => entry.reason.includes("testMatch")).map((entry) => entry.path)).toEqual(["env/playwright.config.ts"]);
  } finally {
    await git(["reset", "-q", "--hard", start]);
  }
});

it("gives no turning-off commit to tests a shallow clone's boundary commit seems to add", async () => {
  const shallow = await mkdtemp(join(tmpdir(), "agentpath-ledger-shallow-"));
  try {
    // Depth 2 ends at "Fix the cart total": the cart skip and the checkout group were already off before it.
    await exec("git", ["clone", "-q", "--no-checkout", "--depth", "2", `file://${repo}`, shallow]);
    const report = ledgerReportSchema.parse(JSON.parse((await ledger(shallow, "--json")).stdout).report);
    expect(report.unreadable).toContainEqual({ path: ".", reason: expect.stringContaining("shallow clone") });
    expect(report.disabled.length).toBe(3);
    expect(report.disabled.every((test) => test.since === undefined && test.appearedOff === undefined)).toBe(true);
    expect(report.totals).toMatchObject({ disabledSinceUnknown: 3, disabledAppearedOff: 0 });
  } finally {
    await rm(shallow, { recursive: true, force: true });
  }
});

it("exits 2 on a bad --days, an unknown --head, or outside a repository", async () => {
  expect((await ledger(repo, "--days", "0")).code).toBe(2);
  expect((await ledger(repo, "--days", "1.5")).code).toBe(2);
  expect((await ledger(repo, "--head", "--nope")).code).toBe(2);
  expect((await ledger(repo, "--head", "no-such-ref")).code).toBe(2);
  const outside = await mkdtemp(join(tmpdir(), "agentpath-ledger-outside-"));
  try {
    const result = await ledger(outside);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("inside a git repository");
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

it("reads only what a top-level testMatch selects below a wide testDir, and keeps the default names beside a project", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agentpath-ledger-narrow-"));
  const run = (...args: string[]) => exec("git", args, { cwd: dir });
  try {
    await run("init", "-q", "-b", "main");
    await run("config", "user.email", "ledger@example.test");
    await run("config", "user.name", "Ledger Test");
    await run("config", "commit.gpgsign", "false");
    const skipped = (title: string) => `import { test } from "@playwright/test";\ntest.skip("${title}", async ({ page }) => { await page.goto("/"); });\n`;
    const files: Record<string, string> = {
      // The suite's testDir is the repository root; its testMatch keeps it to two directories.
      "pw/playwright.config.ts": "export default {\n  // testDir is the root: pw/e2e/** and products/*/e2e/**\n  testDir: '..',\n  testMatch: ['pw/e2e/**/*.spec.ts', 'products/*/e2e/**/*.spec.{ts,js}'],\n};\n",
      "pw/e2e/home.spec.ts": skipped("home"),
      "products/cart/e2e/cart.spec.js": skipped("cart"),
      // A unit test of another runner, named .spec., outside both directories.
      "products/cart/lib/total.spec.ts": 'import { it } from "vitest";\nit.skip("adds", () => {});\n',
      // A setup project beside a project on the default match: nothing is narrowed there.
      "admin/playwright.config.ts": "export default { projects: [{ name: 'setup', testMatch: /.*\\.setup\\.ts/ }, { name: 'chromium' }] };\n",
      "admin/users.spec.ts": skipped("users"),
      "admin/auth.setup.ts": skipped("sign in"),
      // A unit test of another runner inside a suite's directory is not read without paths.
      "admin/format.test.ts": 'import { it } from "vitest";\nit.skip("formats names", () => {});\n',
      // A testMatch ending that another runner's files share: only the Playwright one is read.
      "api/playwright.config.ts": "export default { testMatch: /.*\\.e2e-spec\\.ts/ };\n",
      "api/web.e2e-spec.ts": skipped("web"),
      "api/users.e2e-spec.ts": 'import { it } from "vitest";\nit.skip("lists users", () => {});\n',
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(dir, path, ".."), { recursive: true });
      await writeFile(join(dir, path), content);
    }
    await run("add", "-A");
    await run("commit", "-q", "-m", "Suites");
    const report = ledgerReportSchema.parse(JSON.parse((await ledger(dir, "--json")).stdout).report);
    expect(report.disabled.map((test) => test.path).sort()).toEqual(["admin/auth.setup.ts", "admin/users.spec.ts", "api/web.e2e-spec.ts", "products/cart/e2e/cart.spec.js", "pw/e2e/home.spec.ts"]);
    expect(report.unreadable.filter((entry) => entry.reason.includes("testMatch"))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
