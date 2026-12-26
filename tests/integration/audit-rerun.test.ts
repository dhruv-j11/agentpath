import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { auditReportSchema } from "../../packages/contracts/dist/index.js";
import type { AuditedTest, AuditReport } from "../../packages/contracts/dist/index.js";
import { formatAudit } from "../../packages/cli/dist/audit.js";

// `agentpath audit --rerun` in real Chromium: the old version of each changed test runs against the new build beside
// the new version, with the project's own Playwright and web server, in a temporary repository.
const exec = promisify(execFile);
const cli = resolve("packages/cli/bin/agentpath.js");
let repo: string;
let port: number;
let base: string;

const git = (...args: string[]) => exec("git", args, { cwd: repo });
const write = async (files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(repo, path, ".."), { recursive: true });
    await writeFile(join(repo, path), content);
  }
};
const commit = async (message: string) => {
  await git("add", "-A");
  await git("commit", "-q", "-m", message);
  return (await git("rev-parse", "HEAD")).stdout.trim();
};
const audit = (...args: string[]) =>
  exec(process.execPath, [cli, "audit", "--base", base, ...args], { cwd: repo, maxBuffer: 64 * 1024 * 1024 }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
  );
const report = (stdout: string): AuditReport => auditReportSchema.parse((JSON.parse(stdout) as { report: unknown }).report);
const byTitle = (value: AuditReport, title: string): AuditedTest => value.files.flatMap((file) => file.tests).find((test) => test.title.at(-1) === title)!;

const server = (label: string, totalStatus: number, saveLabel = "Save for later") => `import { createServer } from "node:http";
createServer((req, res) => {
  if (req.url === "/api/total") { res.writeHead(${totalStatus}, { "content-type": "application/json" }); return res.end('{"total":"Total 10"}'); }
  res.writeHead(200, { "content-type": "text/html" });
  if (req.url === "/checkout") return res.end(\`<!doctype html><title>Checkout</title><main><p id="total"></p></main>
    <script>fetch("/api/total").then((r) => r.ok ? r.json() : {}).then((body) => { document.getElementById("total").textContent = body.total ?? ""; });</script>\`);
  if (req.url !== "/") return res.end("<!doctype html><title>Not found</title><p>Not found</p>");
  res.end(\`<!doctype html><title>Shop</title><main><button onclick="document.querySelector('p').textContent='1 item'">${label}</button><button onclick="document.querySelector('p').textContent='saved'">${saveLabel}</button><p role="status">0 items</p></main>\`);
}).listen(Number(process.env.SHOP_PORT), "127.0.0.1");
`;
const config = () => `import { defineConfig } from "playwright/test";
export default defineConfig({ testDir: "e2e", timeout: 8000, use: { baseURL: "http://127.0.0.1:${port}" },
  webServer: { command: "node server.mjs", url: "http://127.0.0.1:${port}", reuseExistingServer: false, env: { SHOP_PORT: "${port}" } } });
`;
const cart = `import { test, expect } from "playwright/test";
test("adds to cart", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Add to cart" }).click({ timeout: 2000 });
  await expect(page.getByRole("status")).toHaveText("1 item");
});
test("refactored", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("status")).toHaveText("0 items");
});
test("shows the shop", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("Shop");
});
`;
// Two tests that depend on each other in a serial group: the second fails alone though nothing in the site changed.
const serial = `import { test, expect } from "playwright/test";
test.describe.serial("checkout flow", () => {
  let ready = false;
  test("first step", async ({ page }) => { await page.goto("/"); ready = true; });
  test("second step", async ({ page }) => { await page.goto("/"); expect(ready).toBe(true); });
});
`;
// The environment lacks what every test in the file needs (a path from the environment): the unchanged test fails too.
const environment = `import { test, expect } from "playwright/test";
test.beforeEach(async ({ page }) => { await page.goto("/" + (process.env.SHOP_PATH ?? "account")); });
test("account page", async ({ page }) => { await expect(page.getByRole("button")).toBeVisible({ timeout: 1500 }); });
test("account status", async ({ page }) => { await expect(page.getByRole("status")).toBeVisible({ timeout: 1500 }); });
`;
const checkout = `import { test, expect } from "playwright/test";
test("checkout total", async ({ page }) => {
  await page.goto("/checkout");
  await expect(page.locator("#total")).toHaveText("Total 10", { timeout: 2000 });
});
`;
const helped = `import { test, expect } from "playwright/test";
import { openShop } from "./helpers.mjs";
test("uses a helper", async ({ page }) => {
  await openShop(page);
  await expect(page.getByRole("status")).toBeVisible();
});
`;
// The head retargets two locators to the names the broken build now shows: a typo, and an untranslated message key.
const retarget = (cartName: string, saveName: string) => `import { test, expect } from "playwright/test";
test("adds with the new name", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "${cartName}" }).click({ timeout: 2000 });
  await expect(page.getByRole("status")).toHaveText("1 item");
});
test("saves with the new name", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "${saveName}" }).click({ timeout: 2000 });
  await expect(page.getByRole("status")).toHaveText("saved");
});
`;
const slow = `import { test, expect } from "playwright/test";
test("slow check", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("/");
  await page.waitForTimeout(60000);
  await expect(page.getByRole("status")).toBeVisible();
});
`;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port: value } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return value;
}

beforeAll(async () => {
  port = await freePort();
  repo = await mkdtemp(join(tmpdir(), "agentpath-rerun-"));
  await symlink(resolve("node_modules"), join(repo, "node_modules"));
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "audit@example.test");
  await git("config", "user.name", "Audit Test");
  await git("config", "commit.gpgsign", "false");
  await write({
    ".gitignore": "node_modules\ntest-results\n", "server.mjs": server("Add to cart", 200), "playwright.config.mjs": config(),
    "e2e/cart.spec.mjs": cart, "e2e/(shop)/checkout.spec.mjs": checkout, "e2e/helped.spec.mjs": helped, "e2e/slow.spec.mjs": slow,
    "e2e/retarget.spec.mjs": retarget("Add to cart", "Save for later"),
    "e2e/helpers.mjs": "export async function openShop(page) { await page.goto('/'); }\n",
    "e2e/serial.spec.mjs": serial, "e2e/environment.spec.mjs": environment,
  });
  base = await commit("base");
  // The new build breaks the button's name and the total's API; the test changes hide both.
  await write({
    "server.mjs": server("Add to crat", 500, "shop.save_for_later"),
    "e2e/retarget.spec.mjs": retarget("Add to crat", "shop.save_for_later"),
    "e2e/cart.spec.mjs": cart.replace('test("adds to cart"', 'test.skip("adds to cart"')
      .replace('  await expect(page.getByRole("status")).toHaveText("0 items");', '  for (const text of ["0 items"]) await expect(page.getByRole("status")).toHaveText(text);'),
    "e2e/(shop)/checkout.spec.mjs": checkout.replace('  await expect(page.locator("#total")).toHaveText("Total 10", { timeout: 2000 });\n', ""),
    "e2e/helpers.mjs": "export async function visit(page) { await page.goto('/'); }\n",
    "e2e/helped.spec.mjs": helped.replace("openShop", "visit").replace("openShop(page)", "visit(page)").replace('  await expect(page.getByRole("status")).toBeVisible();\n', ""),
    "e2e/slow.spec.mjs": slow.replace('  await expect(page.getByRole("status")).toBeVisible();\n', ""),
    "e2e/serial.spec.mjs": serial.replace('test("second step"', 'test.skip("second step"'),
    "e2e/environment.spec.mjs": environment.replace('test("account status"', 'test.skip("account status"'),
  });
  await commit("head");
}, 60_000);

afterAll(async () => {
  if (repo) await rm(repo, { recursive: true, force: true });
});

const leftovers = async () => (await readdir(join(repo, "e2e"))).filter((name) => name.includes("agentpath-base-"));

it("reruns old tests on the new build: needed changes, their evidence, and every reason to stay inconclusive", async () => {
  const result = await audit("--rerun", "--json", "--fail-on-change-needed",
    "e2e/cart.spec.mjs", "e2e/(shop)/checkout.spec.mjs", "e2e/helped.spec.mjs", "e2e/serial.spec.mjs", "e2e/environment.spec.mjs");
  // Inconclusive weakened tests (a changed helper, a serial group, an environment that fails the control) exit 3.
  expect(result.code).toBe(3);
  const value = report(result.stdout);
  // Skipped at head while the site broke the button: needed, with an unchanged test of the file passing as control.
  expect(byTitle(value, "adds to cart").rerun).toMatchObject({ outcome: "change-needed", old: "failed", new: "skipped" });
  const total = byTitle(value, "checkout total");
  expect(total.rerun).toMatchObject({ outcome: "change-needed", old: "failed", new: "passed" });
  expect(total.direction).toBe("site");
  expect(total.rerun!.statements!.some((entry) => entry.pointsTo === "site" && entry.statement.includes("/api/total → 500"))).toBe(true);
  expect(byTitle(value, "refactored").rerun).toMatchObject({ outcome: "not-needed", old: "passed", new: "passed" });
  expect(byTitle(value, "refactored").direction).toBeUndefined();
  expect(byTitle(value, "uses a helper").rerun).toMatchObject({ outcome: "inconclusive" });
  expect(byTitle(value, "uses a helper").rerun!.reason).toContain("Playwright could not load the old version or found no test in it");
  expect(byTitle(value, "second step").rerun).toMatchObject({ outcome: "inconclusive", reason: "The old file runs tests in serial mode, so one test cannot be rerun on its own." });
  const environmentTest = byTitle(value, "account status");
  expect(environmentTest.rerun).toMatchObject({ outcome: "inconclusive", old: "failed", new: "skipped" });
  expect(environmentTest.rerun!.reason).toContain("no unchanged test of the same file passed");
  expect(value.rerun).toEqual({ treeChanged: [], timedOut: false });
  expect(await leftovers()).toEqual([]);
  expect((await git("status", "--porcelain")).stdout).toBe("");
  const text = formatAudit(value).join("\n");
  expect(text).toContain("rerun · change needed");
  expect(text).toContain("rerun · not needed to pass");
  expect(text).toContain("Evidence points to the site.");
  expect(text).toContain("with no egress boundary from AgentPath");
  expect(text).not.toContain("it ran nothing");
}, 120_000);

// A legitimate change must not take one CI round per acceptance: every name is printed at once, and an approval of the
// commit can pass --accept-listed, which accepts what this run lists and nothing a later edit adds.
it("lists every name a reviewer could accept at once, and --accept-listed accepts them all", async () => {
  const listed = await audit("--rerun", "--fail-on-change-needed", "--strict", "e2e/retarget.spec.mjs");
  expect(listed.code).toBe(1);
  const line = listed.stdout.split("\n").find((entry) => entry.startsWith("To accept every change listed here"));
  const names = [...(line ?? "").matchAll(/--accept "([^"]+)"/g)].map((match) => match[1]!);
  expect(names).toHaveLength(2);
  expect(names.every((name) => /@[0-9a-f]{12}$/.test(name))).toBe(true);
  const accepted = await audit("--rerun", "--fail-on-change-needed", "--strict", ...names.flatMap((name) => ["--accept", name]), "e2e/retarget.spec.mjs");
  expect(accepted.code).toBe(0);
  // The message-key retarget hides a failure, so an approval alone does not accept it; the typo it does.
  expect(listed.stdout).toContain("so --accept-listed does not accept it");
  const failing = JSON.parse(/does not accept it: ("[^"]+")/.exec(listed.stdout)![1]!) as string;
  expect(names).toContain(failing);
  const approval = await audit("--rerun", "--fail-on-change-needed", "--strict", "--accept-listed", "e2e/retarget.spec.mjs");
  expect(approval.code).toBe(1);
  expect(approval.stdout).toContain(`does not accept it: ${JSON.stringify(failing)}`);
  const all = await audit("--rerun", "--fail-on-change-needed", "--strict", "--accept-listed", "--accept", failing, "e2e/retarget.spec.mjs");
  expect(all.code).toBe(0);
  expect(all.stdout).toContain("Accepted by the operator");
  expect(all.stdout).not.toContain("To accept every change listed here");
  expect((await audit("--accept-listed")).code).toBe(2);
  expect(await leftovers()).toEqual([]);
}, 180_000);

// A locator retargeted to the name a broken build shows: a typo is a known limit of the gate (docs/audit.md) and is
// listed; a name shaped like an untranslated message key weakens the test, so its needed change fails the gate.
it("fails a retarget to a message-key name the broken build shows, and lists a retarget to a typo", async () => {
  const result = await audit("--rerun", "--json", "--fail-on-change-needed", "e2e/retarget.spec.mjs");
  expect(result.code).toBe(1);
  const value = report(result.stdout);
  const typo = byTitle(value, "adds with the new name");
  expect(typo.findings.map((finding) => finding.kind)).toEqual(["target-changed"]);
  expect(typo.rerun).toMatchObject({ outcome: "change-needed", old: "failed", new: "passed" });
  expect(typo.direction).toBe("task");
  const key = byTitle(value, "saves with the new name");
  expect(key.findings.map((finding) => finding.kind)).toEqual(["target-changed", "target-message-key"]);
  expect(key.rerun).toMatchObject({ outcome: "change-needed", old: "failed", new: "passed" });
  expect(key.direction).toBe("unclear");
  expect(key.rerun!.statements!.some((entry) => entry.statement.includes("untranslated message key"))).toBe(true);
  expect(await leftovers()).toEqual([]);
}, 120_000);

it("ends the run and its web server when the rerun runs out of time, and removes its copies", async () => {
  const started = Date.now();
  const result = await audit("--rerun", "--json", "--fail-on-change-needed", "--rerun-timeout", "10", "e2e/slow.spec.mjs");
  expect(Date.now() - started).toBeLessThan(40_000);
  expect(result.code).toBe(3);
  const value = report(result.stdout);
  expect(value.rerun!.timedOut).toBe(true);
  expect(byTitle(value, "slow check").rerun!.outcome).toBe("inconclusive");
  expect(await leftovers()).toEqual([]);
  // The web server was ended with the run: its port is free again.
  await new Promise((done) => setTimeout(done, 1000));
  const probe = createServer();
  await new Promise<void>((done, fail) => { probe.once("error", fail); probe.listen(port, "127.0.0.1", done); });
  await new Promise((done) => probe.close(done));
}, 120_000);

it("refuses to run in a checkout that is not the head build, or that holds a stale copy", async () => {
  const option = await audit("--fail-on-change-needed");
  expect(option.code).toBe(2);
  expect(option.stderr).toContain("need --rerun");
  const stale = join(repo, "e2e", "cart.agentpath-base-0123abcd.spec.mjs");
  await writeFile(stale, cart);
  const refused = await audit("--rerun");
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain("Remove the copies an earlier rerun left behind first: e2e/cart.agentpath-base-0123abcd.spec.mjs");
  await unlink(stale);
  await writeFile(join(repo, "server.mjs"), server("Add to cart", 200));
  const dirty = await audit("--rerun");
  expect(dirty.code).toBe(2);
  expect(dirty.stderr).toContain("without changes to tracked files");
  await git("checkout", "--", "server.mjs");
  const elsewhere = await audit("--rerun", "--head", base);
  expect(elsewhere.code).toBe(2);
  expect(elsewhere.stderr).toContain("must be at --head");
});

// A suite whose testMatch names files by endings other than .spec.: an ending of its own, and one longer than
// .spec.mjs, so the old version's copy must keep the whole name as its ending to be selected.
it("reruns tests a custom testMatch selects, so a skip that hid a fault fails the gate", async () => {
  const outer = { repo, base };
  const shopPort = await freePort();
  repo = await mkdtemp(join(tmpdir(), "agentpath-rerun-match-"));
  try {
    await symlink(resolve("node_modules"), join(repo, "node_modules"));
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    // Each file keeps an unchanged test, the control that shows the old failure is not the environment's.
    const flowTest = (title: string, modifier = "") => cart.replace('test("adds to cart"', `test${modifier}("${title}"`);
    await write({
      ".gitignore": "node_modules\ntest-results\n", "server.mjs": server("Add to cart", 200),
      "flows/playwright.config.mjs": `import { defineConfig } from "playwright/test";
export default defineConfig({ testDir: ".", testMatch: ["**/*.flow.mjs", "*e2e.spec.mjs"], timeout: 8000, use: { baseURL: "http://127.0.0.1:${shopPort}" },
  webServer: { command: "node ../server.mjs", url: "http://127.0.0.1:${shopPort}", reuseExistingServer: false, env: { SHOP_PORT: "${shopPort}" } } });
`,
      "flows/booking.flow.mjs": flowTest("books"), "flows/e2e.spec.mjs": flowTest("buys"),
    });
    base = await commit("base");
    // The build breaks the button's name, and both tests are skipped.
    await write({ "server.mjs": server("Add to crat", 200), "flows/booking.flow.mjs": flowTest("books", ".skip"), "flows/e2e.spec.mjs": flowTest("buys", ".skip") });
    await commit("head");
    const result = await audit("--rerun", "--json", "--fail-on-change-needed", "flows");
    expect(result.code).toBe(1);
    const value = report(result.stdout);
    for (const title of ["books", "buys"]) expect(byTitle(value, title).rerun).toMatchObject({ outcome: "change-needed", old: "failed", new: "skipped" });
    expect((await readdir(join(repo, "flows"))).filter((name) => name.includes("agentpath-base-"))).toEqual([]);
    expect((await git("status", "--porcelain")).stdout).toBe("");
  } finally {
    await rm(repo, { recursive: true, force: true });
    ({ repo, base } = outer);
  }
}, 120_000);

// One line of a parameterised test may stand for several tests, so its old version is never rerun on its own.
it("leaves a weakened parameterised test inconclusive instead of rerunning one line for several tests", async () => {
  const outer = { repo, base };
  repo = await mkdtemp(join(tmpdir(), "agentpath-rerun-param-"));
  try {
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    const file = (body: string) => `import { test, expect } from "playwright/test";
for (const name of ["cart", "wishlist"]) {
  test(\`opens \${name}\`, async ({ page }) => {
    await page.goto("/");
    ${body}
  });
}
`;
    await write({ "e2e/param.spec.mjs": file('await expect(page.getByRole("status")).toHaveText("1 item");') });
    base = await commit("base");
    await write({ "e2e/param.spec.mjs": file("") });
    await commit("head");
    const result = await audit("--rerun", "--json", "--fail-on-change-needed", "e2e");
    expect(result.code).toBe(3);
    const test = byTitle(report(result.stdout), "`opens ${name}`");
    expect(test.rerun).toMatchObject({ outcome: "inconclusive", old: "not-run" });
    expect(test.rerun!.reason).toContain("may stand for several tests");
    expect((await git("status", "--porcelain")).stdout).toBe("");
  } finally {
    await rm(repo, { recursive: true, force: true });
    ({ repo, base } = outer);
  }
}, 120_000);
