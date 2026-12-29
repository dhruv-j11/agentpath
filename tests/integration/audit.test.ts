import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { auditReportSchema } from "../../packages/contracts/dist/index.js";

const exec = promisify(execFile);
const cli = resolve("packages/cli/bin/agentpath.js");
let repo: string;

const git = (...args: string[]) => exec("git", args, { cwd: repo });
const commit = async (files: Record<string, string | null>, message: string) => {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) await git("rm", "-q", path);
    else {
      await mkdir(join(repo, path, ".."), { recursive: true });
      await writeFile(join(repo, path), content);
      await git("add", path);
    }
  }
  await git("commit", "-q", "-m", message);
  return (await git("rev-parse", "HEAD")).stdout.trim();
};
const audit = (cwd: string, ...args: string[]) =>
  exec(process.execPath, [cli, "audit", ...args], { cwd }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
  );

const spec = (assertion: string, modifier = "") => `import { test, expect } from "@playwright/test";
test${modifier}("adds to cart", async ({ page }) => {
  await page.goto("/shop");
  await page.getByRole("button", { name: "Add to cart" }).click();
  ${assertion}
});
`;
const kept = `import { test } from "@playwright/test";\ntest("unchanged", async ({ page }) => { await page.goto("/"); });\n`;
let first: string;
let weakened: string;
let renamed: string;
let unreadable: string;

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), "agentpath-audit-"));
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "audit@example.test");
  await git("config", "user.name", "Audit Test");
  await git("config", "commit.gpgsign", "false");
  first = await commit({
    "e2e/cart.spec.ts": spec('await expect(page.getByRole("status")).toHaveText("1 item");'),
    "e2e/kept.spec.ts": kept,
    "e2e/old-name.spec.ts": spec('await expect(page).toHaveURL(/cart/);'),
    "src/app.ts": "export const app = 1;\n",
  }, "first");
  weakened = await commit({
    "e2e/cart.spec.ts": spec("", ".skip"),
    "e2e/pages/cart-page.ts": "export class CartPage {}\n",
    "playwright.config.ts": "export default { retries: 3 };\n",
    "src/app.ts": "export const app = 2;\n",
  }, "weaken");
  await git("mv", "e2e/old-name.spec.ts", "e2e/new-name.spec.ts");
  renamed = await commit({}, "rename");
  unreadable = await commit({ "e2e/cart.spec.ts": 'test("adds to cart", async () => {\n' }, "break");
});

afterAll(async () => {
  if (repo) await rm(repo, { recursive: true, force: true });
});

it("lists a weakened test, the files it did not examine, and exits 1 only with --fail-on-weakening", async () => {
  const text = await audit(repo, "--base", first, "--head", weakened);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("Weakened (1)");
  expect(text.stdout).toContain('e2e/cart.spec.ts:2  "adds to cart"');
  expect(text.stdout).toContain("skip-added");
  expect(text.stdout).toContain("assertion-removed");
  // The new page object is read (it declares no function), so only the configuration is left unexamined.
  expect(text.stdout).toContain("Changed near the tests but not examined (1): playwright.config.ts");
  expect(text.stdout).not.toContain("src/app.ts");
  expect(text.stdout).not.toContain("kept.spec.ts");
  expect(text.stdout).toContain("it ran nothing");
  expect((await audit(repo, "--base", first, "--head", weakened, "--fail-on-weakening")).code).toBe(1);
});

it("says what to run next when nothing was compared, or a weakening was listed but not rerun", async () => {
  const same = await audit(repo, "--base", weakened, "--head", weakened, "--fail-on-weakening");
  expect(same.code).toBe(0);
  expect(same.stdout).toContain("there was nothing to compare");
  expect(same.stdout).toContain("--base <merge-commit>^1 --head <merge-commit>");
  expect((await audit(repo, "--base", weakened, "--head", renamed)).stdout).not.toContain("nothing to compare");
  expect((await audit(repo, "--base", first, "--head", weakened)).stdout).toContain("Next: add --rerun");
});

it("says that uncommitted test edits under the paths given are not compared, without changing the exit code", async () => {
  const path = join(repo, "e2e/draft.spec.ts");
  await writeFile(path, kept);
  try {
    const draft = await exec(process.execPath, [cli, "audit", "--base", "HEAD", "--json"], { cwd: repo });
    expect(draft.stderr).toContain("Note: uncommitted edits in 1 test file (e2e/draft.spec.ts) are not in this comparison");
    const elsewhere = await exec(process.execPath, [cli, "audit", "--base", "HEAD", "e2e/kept.spec.ts"], { cwd: repo });
    expect(elsewhere.stderr).toBe("");
    expect(() => JSON.parse(draft.stdout) as unknown).not.toThrow();
    const pinned = await exec(process.execPath, [cli, "audit", "--base", "HEAD", "--head", "HEAD"], { cwd: repo });
    expect(pinned.stderr).toBe("");
  } finally {
    await rm(path, { force: true });
  }
});

it("prints one schema-valid JSON object labelled as untrusted", async () => {
  const { code, stdout } = await audit(repo, "--base", first, "--head", weakened, "--json");
  expect(code).toBe(0);
  const parsed = JSON.parse(stdout) as { untrusted: string; report: unknown };
  expect(parsed.untrusted).toBe("repository-provided text");
  const report = auditReportSchema.parse(parsed.report);
  expect(report.base).toBe(first);
  expect(report.head).toBe(weakened);
  expect(report.totals).toEqual({ testFiles: 1, testsChanged: 1, weakened: 1, changed: 0, unreadable: 0, notExamined: 1 });
  expect(report.files[0]!.tests[0]!.direction).toBeUndefined();
});

it("appends a Markdown summary to the job summary file and still exits by the same rule", async () => {
  const summary = join(repo, "..", `audit-summary-${Date.now()}.md`);
  await writeFile(summary, "earlier step\n");
  try {
    const result = await exec(process.execPath, [cli, "audit", "--base", first, "--head", weakened, "--summary", summary, "--fail-on-weakening"], { cwd: repo, env: { ...process.env, GITHUB_STEP_SUMMARY: summary } })
      .then(() => 0, (error: { code: number }) => error.code);
    expect(result).toBe(1);
    const text = await readFile(summary, "utf8");
    expect(text.startsWith("earlier step\n## AgentPath audit: 1 test changed, 1 weakened")).toBe(true);
    expect(text).toContain("⚠️ `skip-added`");
    expect(text).toContain("nothing ran");
  } finally {
    await rm(summary, { force: true });
  }
});

it("follows a renamed test file and finds nothing changed in it", async () => {
  const { code, stdout } = await audit(repo, "--base", weakened, "--head", renamed, "--json", "--fail-on-weakening");
  expect(code).toBe(0);
  const report = auditReportSchema.parse((JSON.parse(stdout) as { report: unknown }).report);
  expect(report.files).toEqual([{ path: "e2e/new-name.spec.ts", previousPath: "e2e/old-name.spec.ts", status: "renamed", unreadableTests: [], tests: [] }]);
});

it("reports an unreadable file instead of guessing, and exits 3 with --fail-on-weakening", async () => {
  const text = await audit(repo, "--base", renamed, "--head", unreadable);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("Not read (1)");
  expect(text.stdout).toMatch(/e2e\/cart\.spec\.ts: head: Unclosed/);
  expect((await audit(repo, "--base", renamed, "--head", unreadable, "--fail-on-weakening")).code).toBe(3);
});

it("limits the audit to the paths given, relative to the working directory", async () => {
  const inside = await audit(join(repo, "e2e"), "--base", first, "--head", weakened, "--json", "cart.spec.ts");
  expect(auditReportSchema.parse((JSON.parse(inside.stdout) as { report: unknown }).report).files.map((file) => file.path)).toEqual(["e2e/cart.spec.ts"]);
  const elsewhere = await audit(repo, "--base", first, "--head", weakened, "--json", "src");
  expect(auditReportSchema.parse((JSON.parse(elsewhere.stdout) as { report: unknown }).report).files).toEqual([]);
});

it("exits 2 on a missing --base, an unknown commit, an option-shaped ref, or outside a repository", async () => {
  expect((await audit(repo)).code).toBe(2);
  const unknown = await audit(repo, "--base", "no-such-branch");
  expect(unknown.code).toBe(2);
  expect(unknown.stderr).toContain('--base "no-such-branch" is not a commit in this repository.');
  expect((await audit(repo, "--base=--output=/tmp/x")).code).toBe(2);
  const outside = await mkdtemp(join(tmpdir(), "agentpath-audit-none-"));
  try {
    const result = await audit(outside, "--base", "HEAD");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("audit must run inside a git repository.");
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

it("compares from where the head branch left the base, so tests added on the base later are not removals", async () => {
  await git("checkout", "-q", "-b", "feature");
  const feature = await commit({ "e2e/kept.spec.ts": kept.replace('await page.goto("/");', 'await page.goto("/");\n  await page.getByRole("link", { name: "Home" }).click();') }, "feature");
  await git("checkout", "-q", "main");
  await commit({ "e2e/later.spec.ts": spec('await expect(page.getByRole("status")).toBeVisible();') }, "later on main");
  const { code, stdout } = await audit(repo, "--base", "main", "--head", feature, "--json", "--fail-on-weakening");
  expect(code).toBe(0);
  const report = auditReportSchema.parse((JSON.parse(stdout) as { report: unknown }).report);
  expect(report.base).toBe(unreadable);
  expect(report.files.map((file) => file.path)).toEqual(["e2e/kept.spec.ts"]);
  expect(report.files[0]!.tests[0]!.findings.map((finding) => finding.kind)).toEqual(["action-added"]);
});

it("reads tests a configuration's testMatch names, and fails closed where a testMatch cannot be applied", async () => {
  const outer = repo;
  repo = await mkdtemp(join(tmpdir(), "agentpath-audit-match-"));
  try {
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    const base = await commit({
      "apps/web/playwright.config.ts": "export default { projects: [{ name: 'web', testMatch: /.*\\.e2e\\.tsx?/ }] };\n",
      "apps/web/booking.e2e.ts": spec('await expect(page.getByRole("status")).toHaveText("1 item");'),
      "apps/api/playwright.config.ts": "export default { testMatch: process.env.MATCH };\n",
      "apps/api/flows.ts": "export const flows = 1;\n",
      // A glob on a directory that names only .test. files cannot select other names, so nothing below it is "not read".
      "apps/docs/playwright.config.ts": "export default { testMatch: 'e2e/*.test.ts' };\n",
      "apps/docs/render.ts": "export const render = 1;\n",
    }, "base");
    // Only tests a custom testMatch selects change: one is skipped, and a file under a computed testMatch changes.
    await commit({ "apps/web/booking.e2e.ts": spec("", ".skip"), "apps/api/flows.ts": "export const flows = 2;\n" }, "head");
    const result = await audit(repo, "--base", base, "--json", "--fail-on-weakening");
    expect(result.code).toBe(3);
    const report = auditReportSchema.parse((JSON.parse(result.stdout) as { report: unknown }).report);
    const booking = report.files.find((file) => file.path === "apps/web/booking.e2e.ts")!;
    expect(booking.tests[0]!.findings.map((finding) => finding.kind)).toContain("skip-added");
    expect(report.files.find((file) => file.path === "apps/api/flows.ts")!.unreadable).toContain("testMatch that audit cannot apply");
    // Without the file a computed testMatch may select, the skip alone exits 1.
    const webOnly = await audit(repo, "--base", base, "--json", "--fail-on-weakening", "apps/web");
    expect(webOnly.code).toBe(1);
    const docs = await commit({ "apps/docs/render.ts": "export const render = 2;\n" }, "docs");
    const docsOnly = await audit(repo, "--base", (await git("rev-parse", `${docs}~1`)).stdout.trim(), "--json", "--fail-on-weakening");
    expect(docsOnly.code).toBe(0);
  } finally {
    await rm(repo, { recursive: true, force: true });
    repo = outer;
  }
});

it("lists another runner's test files without gating them, and judges that from base and head", async () => {
  const outer = repo;
  repo = await mkdtemp(join(tmpdir(), "agentpath-audit-runner-"));
  try {
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    const unit = (call: string) => `import { it, expect } from "vitest";\n${call}("adds", () => { expect(1 + 1).toBe(2); });\n`;
    const base = await commit({
      "playwright.config.ts": "export default { testDir: 'e2e' };\n",
      "e2e/cart.spec.ts": spec('await expect(page.getByRole("status")).toHaveText("1 item");'),
      "src/math.test.ts": unit("it"),
      "web/playwright.config.ts": "export default { testMatch: '**/*.e2e.ts' };\n",
      "web/booking.e2e.ts": spec('await expect(page.getByRole("status")).toHaveText("1 item");'),
    }, "base");
    // A unit test of another runner is skipped: listed, and no gate fails.
    await commit({ "src/math.test.ts": unit("it.skip") }, "skip a unit test");
    const unitOnly = await audit(repo, "--base", base, "--json", "--fail-on-weakening");
    expect(unitOnly.code).toBe(0);
    const report = auditReportSchema.parse((JSON.parse(unitOnly.stdout) as { report: unknown }).report);
    expect(report.otherRunner).toEqual(["src/math.test.ts"]);
    expect(report.files).toEqual([]);
    expect(report.totals.otherRunner).toBe(1);
    // With --unit the operator asks for Vitest and Jest tests to be read: the skip is a weakening, read from source.
    const read = await audit(repo, "--base", base, "--json", "--fail-on-weakening", "--unit");
    expect(read.code).toBe(1);
    const readReport = auditReportSchema.parse((JSON.parse(read.stdout) as { report: unknown }).report);
    expect(readReport.otherRunner).toBeUndefined();
    expect(readReport.files.map((file) => [file.path, file.runner, file.tests.flatMap((test) => test.findings.map((finding) => finding.kind))])).toEqual([["src/math.test.ts", "vitest", ["skip-added"]]]);
    expect((await audit(repo, "--base", base, "--unit")).stdout).toContain('src/math.test.ts:2  "adds" (Vitest, read from source only)');
    // A module mock added at the top of the file changes every test: the file is listed as not examined.
    const mocked = await commit({ "src/math.test.ts": `import { it, expect, vi } from "vitest";\nvi.mock("./math");\nit("adds", () => { expect(1 + 1).toBe(2); });\n`, "src/__snapshots__/math.test.ts.snap": "// snapshot\n" }, "mock the module");
    const mockedReport = auditReportSchema.parse((JSON.parse((await audit(repo, "--base", base, "--json", "--unit")).stdout) as { report: unknown }).report);
    expect(mockedReport.notExamined).toEqual(["src/__snapshots__/math.test.ts.snap", "src/math.test.ts"]);
    await commit({ "src/math.test.ts": unit("it.skip"), "src/__snapshots__/math.test.ts.snap": null }, `undo ${mocked.slice(0, 7)}`);
    // A path that names nothing is a usage error; a unit test outside the path given is not listed as outside it.
    expect((await audit(repo, "--base", base, "--json", "--fail-on-weakening", "no-such-dir")).code).toBe(2);
    // "." and a directory with a trailing slash name what they say.
    expect((await audit(repo, "--base", base, "--json", "--fail-on-weakening", ".")).code).toBe(0);
    expect(auditReportSchema.parse((JSON.parse((await audit(join(repo, "src"), "--base", base, "--json", "..")).stdout) as { report: unknown }).report).otherRunner).toEqual(["src/math.test.ts"]);
    expect((await audit(repo, "--base", base, "--json", "--fail-on-weakening", "e2e/")).code).toBe(0);
    const scoped = auditReportSchema.parse((JSON.parse((await audit(repo, "--base", base, "--json", "e2e")).stdout) as { report: unknown }).report);
    expect(scoped.outsidePaths).toBeUndefined();
    // A Playwright test that gains a vitest import in the same change is still read, and its skip fails the gate.
    const disguised = await commit({ "e2e/cart.spec.ts": `import "vitest";\n${spec("", ".skip")}` }, "skip a Playwright test");
    expect((await audit(repo, "--base", base, "--json", "--fail-on-weakening")).code).toBe(1);
    // A path that leaves that suite out lists it as changed outside the paths given.
    const elsewhere = await audit(repo, "--base", base, "--json", "--fail-on-weakening", "web");
    expect(elsewhere.code).toBe(0);
    const elsewhereReport = auditReportSchema.parse((JSON.parse(elsewhere.stdout) as { report: unknown }).report);
    expect(elsewhereReport.outsidePaths).toEqual(["e2e/cart.spec.ts"]);
    expect((await audit(repo, "--base", base, "web")).stdout).toContain("Test files changed outside the paths given, not read (1): e2e/cart.spec.ts");
    // A head that deletes a configuration with its custom-named tests: the base's testMatch still reads them, and the
    // deleted configuration's selection keys leave the gate undecided until a reviewer accepts it.
    await commit({ "web/playwright.config.ts": null, "web/booking.e2e.ts": null }, "drop the web suite");
    const dropped = await audit(repo, "--base", disguised, "--json", "--fail-on-weakening");
    expect(dropped.code).toBe(3);
    expect((await audit(repo, "--base", disguised, "--fail-on-weakening", "--accept", "web/playwright.config.ts")).code).toBe(1);
    const droppedReport = auditReportSchema.parse((JSON.parse(dropped.stdout) as { report: unknown }).report);
    expect(droppedReport.files.find((file) => file.path === "web/booking.e2e.ts")!.tests[0]!.findings.map((finding) => finding.kind)).toEqual(["test-removed"]);
  } finally {
    await rm(repo, { recursive: true, force: true });
    repo = outer;
  }
});

// A title built at run time stands for one test per parameter. Such tests are compared only when nothing outside the
// compared bodies changed in the file and no helper changed beside the tests; otherwise they stay unread (exit 3).
it("compares parameterised tests only when their parameters cannot have changed", async () => {
  const outer = repo;
  repo = await mkdtemp(join(tmpdir(), "agentpath-audit-param-"));
  try {
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    const file = (options: { names?: string; body?: string; plain?: string; declared?: string; role?: string } = {}) => `import { test, expect } from "@playwright/test";
import { roles } from "../fixtures/roles";
for (const name of [${options.names ?? '"cart", "wishlist"'}]) {
  test${options.declared ?? ""}(\`opens \${name}\`, async ({ page }) => {
    await page.goto(\`/\${name}\`);
    ${options.body ?? 'await expect(page.getByRole("heading", { name })).toBeVisible();'}
  });
}
for (const role of roles) {
  test.describe(\`as \${role}\`, () => {
    test("sees the menu", async ({ page }) => {
      await page.goto("/");
      ${options.role ?? 'await expect(page.getByRole("navigation")).toBeVisible();'}
    });
  });
}
test("plain", async ({ page }) => {
  await page.goto("/");
  ${options.plain ?? ""}
});
`;
    const base = await commit({ "e2e/param.spec.ts": file(), "fixtures/roles.ts": 'export const roles = ["admin", "guest"];\n' }, "base");
    const run = async (files: Record<string, string | null>, message: string) => {
      await git("checkout", "-q", "--detach", base);
      const head = await commit(files, message);
      const result = await audit(repo, "--base", base, "--head", head, "--json", "--fail-on-weakening", "e2e");
      return { code: result.code, report: auditReportSchema.parse((JSON.parse(result.stdout) as { report: unknown }).report) };
    };
    // An ordinary edit beside untouched parameterised tests is read in full.
    const ordinary = await run({ "e2e/param.spec.ts": file({ plain: 'await expect(page).toHaveTitle("Shop");' }) }, "ordinary");
    expect(ordinary.code).toBe(0);
    expect(ordinary.report.totals.unreadable).toBe(0);
    expect(ordinary.report.files[0]!.tests.map((test) => test.title)).toEqual([["plain"]]);
    // A weakened parameterised body is found, with its title as written.
    const removed = await run({ "e2e/param.spec.ts": file({ body: "" }) }, "assertion removed");
    expect(removed.code).toBe(1);
    expect(removed.report.files[0]!.tests[0]).toMatchObject({ title: ["`opens ${name}`"], baseLine: 4, headLine: 4 });
    expect(removed.report.files[0]!.tests[0]!.findings.map((finding) => finding.kind)).toContain("assertion-removed");
    // So is one inside a parameterised describe, and a skip added in a body.
    const inDescribe = await run({ "e2e/param.spec.ts": file({ role: "test.skip();" }) }, "skip in describe");
    expect(inDescribe.code).toBe(1);
    expect(inDescribe.report.files[0]!.tests[0]!.title).toEqual(["`as ${role}`", "sees the menu"]);
    // A shorter parameter list, a skip on the declaration and a changed helper all leave the tests unread.
    for (const [files, message] of [
      [{ "e2e/param.spec.ts": file({ names: '"cart"' }) }, "fewer parameters"],
      [{ "e2e/param.spec.ts": file({ declared: ".skip" }) }, "declaration skipped"],
      [{ "e2e/param.spec.ts": file({ plain: 'await expect(page).toHaveTitle("Shop");' }), "e2e/names.ts": "export const names = [];\n" }, "helper changed"],
      // An imported parameter list outside the tests' directory, which is not listed as near the tests.
      [{ "e2e/param.spec.ts": file({ plain: 'await expect(page).toHaveTitle("Shop");' }), "fixtures/roles.ts": 'export const roles = ["admin"];\n' }, "imported list changed"],
    ] as const) {
      const result = await run(files, message);
      expect(result.code, message).toBe(3);
      expect(result.report.files[0]!.unreadableTests.length, message).toBe(4);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
    repo = outer;
  }
});

it("fails closed on a configuration that changes which tests run, including one that replaces the loaded configuration", async () => {
  const outer = repo;
  repo = await mkdtemp(join(tmpdir(), "agentpath-audit-config-"));
  try {
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    const config = 'export default { testDir: "e2e", timeout: 8000 };\n';
    const base = await commit({ "e2e/cart.spec.ts": kept, "playwright.config.mjs": config, "web/README.md": "web\n" }, "base");
    const run = async (files: Record<string, string | null>, message: string, ...extra: string[]) => {
      await git("checkout", "-q", "--detach", base);
      const rest = { ...files };
      if (rest.rename) await git("mv", "playwright.config.mjs", rest.rename);
      delete rest.rename;
      const head = await commit(rest, message);
      const result = await audit(repo, "--base", base, "--head", head, "--json", "--fail-on-weakening", ...extra, "e2e");
      const report = auditReportSchema.parse((JSON.parse(result.stdout) as { report: unknown }).report);
      return { code: result.code, unread: report.files.filter((file) => file.unreadable).map((file) => file.path) };
    };
    // A changed selection key, and an added playwright.config.ts that Playwright loads before the .mjs.
    expect(await run({ "playwright.config.mjs": config.replace("timeout", 'grepInvert: /cart/, timeout') }, "grepInvert")).toEqual({ code: 3, unread: ["playwright.config.mjs"] });
    expect(await run({ "playwright.config.ts": 'import base from "./playwright.config.mjs";\nexport default { ...base, grepInvert: /cart/ };\n' }, "shadow")).toEqual({ code: 3, unread: ["playwright.config.ts"] });
    expect(await run({ "playwright.config.ts": 'export default { grepInvert: /cart/ };\n' }, "shadow", "--accept", "playwright.config.ts")).toEqual({ code: 0, unread: ["playwright.config.ts"] });
    // A configuration Playwright does not load by default, a new one where there was none, a rename, and a timeout.
    expect(await run({ "playwright.config.cjs": "module.exports = { grepInvert: /cart/ };\n" }, "sibling")).toEqual({ code: 0, unread: [] });
    expect(await run({ "web/playwright.config.ts": "export default { retries: 2 };\n" }, "new directory")).toEqual({ code: 0, unread: [] });
    expect(await run({ rename: "playwright.config.ts" }, "rename")).toEqual({ code: 0, unread: [] });
    expect(await run({ "playwright.config.mjs": config.replace("8000", "9000") }, "timeout")).toEqual({ code: 0, unread: [] });
    // Deleting the loaded configuration hands the directory to the next one.
    const shadowed = await commit({ "playwright.config.ts": 'export default { testDir: "e2e", timeout: 8000 };\n', "playwright.config.mjs": 'export default { testDir: "e2e", grepInvert: /cart/ };\n' }, "two configurations");
    const dropped = await commit({ "playwright.config.ts": null }, "drop the loaded one");
    const result = await audit(repo, "--base", shadowed, "--head", dropped, "--fail-on-weakening", "e2e");
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("Playwright now loads playwright.config.mjs in this directory instead.");
  } finally {
    await rm(repo, { recursive: true, force: true });
    repo = outer;
  }
});

it("reads a page object beside the tests and a package script that runs Playwright, even when no test changed", async () => {
  const outer = repo;
  repo = await mkdtemp(join(tmpdir(), "agentpath-audit-helper-"));
  try {
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    const pages = (assertion: string, label = "Total") => `import { expect } from "@playwright/test";
export const LABEL = "${label}";
export class Checkout {
  constructor(page) { this.page = page; }
  async expectTotal(text) { await expect(this.page.getByTestId("total")).${assertion}; }
}
`;
    const usesPages = `import { test } from "@playwright/test";\nimport { Checkout } from "./pages";\ntest("total", async ({ page }) => { await new Checkout(page).expectTotal("Total 10"); });\n`;
    const manifest = (script: string) => JSON.stringify({ name: "shop", scripts: { e2e: script, build: "tsc" } }, null, 2);
    const base = await commit({
      "playwright.config.ts": "export default { testDir: 'e2e' };\n",
      "e2e/total.spec.ts": usesPages,
      "e2e/pages.ts": pages("toHaveText(text)"),
      "package.json": manifest("playwright test"),
      "src/unit.test.ts": 'import { it } from "vitest";\nit("adds", () => {});\n',
      "src/app.ts": "export const app = 1;\n",
    }, "base");
    const run = async (files: Record<string, string | null>, message: string, ...extra: string[]) => {
      await git("checkout", "-q", "--detach", base);
      const head = await commit(files, message);
      const result = await audit(repo, "--base", base, "--head", head, "--json", "--fail-on-weakening", ...extra);
      const report = auditReportSchema.parse((JSON.parse(result.stdout) as { report: unknown }).report);
      return { code: result.code, report };
    };
    // Only the page object changed: its weakened method is read and fails the gate, though no test changed.
    const weakened = await run({ "e2e/pages.ts": pages('toContainText("Total")') }, "weaken the page object");
    expect(weakened.code).toBe(1);
    expect(weakened.report.files.map((file) => [file.path, file.tests.map((test) => test.title[0])])).toEqual([["e2e/pages.ts", ["[helper Checkout.expectTotal]"]]]);
    expect(weakened.report.notExamined).toEqual([]);
    // A change outside its named functions is not read: the file stays listed.
    const constant = await run({ "e2e/pages.ts": pages("toHaveText(text)", "Sum") }, "rename a constant");
    expect(constant.code).toBe(0);
    expect(constant.report.notExamined).toEqual(["e2e/pages.ts"]);
    // A product file beside another runner's unit test is not near the Playwright tests.
    expect((await run({ "src/app.ts": "export const app = 2;\n" }, "product change")).report.notExamined).toEqual([]);
    // A package script that runs Playwright: not decided until accepted by path; another script is not read.
    const narrowed = await run({ "package.json": manifest('playwright test --grep-invert "total"') }, "narrow the run");
    expect(narrowed.code).toBe(3);
    expect(narrowed.report.files.find((file) => file.path === "package.json")!.unreadable).toContain('"e2e"');
    expect((await run({ "package.json": manifest('playwright test --grep-invert "total"') }, "narrow the run", "--accept", "package.json")).code).toBe(0);
    expect((await run({ "package.json": manifest("playwright test").replace('"tsc"', '"tsc -b"') }, "build script")).code).toBe(0);
  } finally {
    await rm(repo, { recursive: true, force: true });
    repo = outer;
  }
});

it("follows the tests to data files and helpers anywhere, leaves product code out, and pins acceptances to a version", async () => {
  const outer = repo;
  repo = await mkdtemp(join(tmpdir(), "agentpath-audit-deps-"));
  try {
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    const helper = (matcher: string) => `import { expect } from "@playwright/test";\nexport async function placeOrder(page) {\n  await page.getByRole("button", { name: "Place order" }).click();\n  await expect(page.getByRole("status")).${matcher};\n}\n`;
    const spec = `import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { placeOrder } from "../support/checkout.mjs";
import { CURRENCY } from "../src/money.mjs";
const expected = JSON.parse(readFileSync(new URL("./data/expected.json", import.meta.url), "utf8"));
test("total", async ({ page }) => { await expect(page.getByTestId("total")).toHaveText(expected.total + CURRENCY); });
test("order", async ({ page }) => { await placeOrder(page); });
`;
    const base = await commit({
      "playwright.config.mjs": "export default { testDir: 'e2e' };\n",
      "e2e/shop.spec.mjs": spec,
      "e2e/data/expected.json": '{ "total": "Total 10" }\n',
      "e2e/README.md": "# Tests\n",
      "support/checkout.mjs": helper('toHaveText("Order placed")'),
      "src/money.mjs": 'export const CURRENCY = " EUR";\n',
    }, "base");
    const run = async (files: Record<string, string | null>, message: string, ...extra: string[]) => {
      await git("checkout", "-q", "--detach", base);
      const head = await commit(files, message);
      const result = await audit(repo, "--base", base, "--head", head, "--json", "--fail-on-weakening", ...extra, "e2e");
      return { code: result.code, stderr: result.stderr, report: auditReportSchema.parse((JSON.parse(result.stdout) as { report: unknown }).report) };
    };
    // The data file a test reads, under the test folder: listed, with a digest to pin an acceptance to.
    const data = await run({ "e2e/data/expected.json": '{ "total": "Total 12" }\n' }, "edit the expected total");
    expect(data.report.notExamined).toEqual(["e2e/data/expected.json"]);
    expect(data.report.fileDigests?.["e2e/data/expected.json"]).toMatch(/^[0-9a-f]{12}$/);
    // A helper outside the path given, reached through the test's import: read, and its weakening found.
    const weakened = await run({ "support/checkout.mjs": helper("toBeAttached()") }, "weaken the helper");
    expect(weakened.code).toBe(1);
    const unit = weakened.report.files.find((file) => file.path === "support/checkout.mjs")!.tests[0]!;
    expect(unit.title).toEqual(["[helper placeOrder]"]);
    expect(unit.digest).toMatch(/^[0-9a-f]{12}$/);
    // Accepted pinned to this version, it passes; the same name pinned to another version is ignored and said so.
    expect((await run({ "support/checkout.mjs": helper("toBeAttached()") }, "weaken the helper", "--accept", `support/checkout.mjs:[helper placeOrder]@${unit.digest}`)).code).toBe(0);
    const stale = await run({ "support/checkout.mjs": helper("toBeVisible()") }, "weaken it differently", "--accept", `support/checkout.mjs:[helper placeOrder]@${unit.digest}`);
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain("was given for an earlier version of this change");
    // Product code a test imports and documentation beside the tests are not listed.
    expect((await run({ "src/money.mjs": 'export const CURRENCY = " USD";\n', "e2e/README.md": "# E2E\n" }, "product and docs")).report.notExamined).toEqual([]);
    // Code outside the tests in a test file (here the expected value's source) is listed; an added import is not.
    const outside = await run({ "e2e/shop.spec.mjs": spec.replace('"./data/expected.json"', '"./data/other.json"') }, "read another file");
    expect(outside.report.notExamined).toEqual(["e2e/shop.spec.mjs"]);
    expect(outside.report.fileDigests?.["e2e/shop.spec.mjs"]).toMatch(/^[0-9a-f]{12}$/);
    expect((await run({ "e2e/shop.spec.mjs": spec.replace('import { readFileSync }', 'import { join } from "node:path";\nimport { readFileSync }') }, "add an import")).report.notExamined).toEqual([]);
    // A helper reached through a package.json "imports" alias is followed like a relative import.
    await git("checkout", "-q", "--detach", base);
    const aliased = await commit({ "package.json": '{ "name": "shop", "imports": { "#support/*": "./support/*" } }\n', "e2e/shop.spec.mjs": spec.replace('"../support/checkout.mjs"', '"#support/checkout.mjs"') }, "use an alias");
    const weakenedAlias = await commit({ "support/checkout.mjs": helper("toBeAttached()") }, "weaken the aliased helper");
    const viaAlias = await audit(repo, "--base", aliased, "--head", weakenedAlias, "--json", "--fail-on-weakening", "e2e");
    expect(viaAlias.code).toBe(1);
    expect(auditReportSchema.parse((JSON.parse(viaAlias.stdout) as { report: unknown }).report).files.map((file) => file.path)).toEqual(["support/checkout.mjs"]);
    // describe.configure({ retries }) at the top of the file is read into every test in it.
    const retried = await run({ "e2e/shop.spec.mjs": spec.replace('test("total"', 'test.describe.configure({ retries: 6 });\ntest("total"') }, "retry the file");
    expect(retried.code).toBe(1);
    expect(retried.report.notExamined).toEqual([]);
    expect(retried.report.files[0]!.tests.map((test) => [test.title[0], test.findings.map((finding) => finding.kind)])).toEqual([["total", ["retry-added"]], ["order", ["retry-added"]]]);
  } finally {
    await rm(repo, { recursive: true, force: true });
    repo = outer;
  }
});

it("says where a changed test's new value appears in the product changes, without changing the exit code", async () => {
  const outer = repo;
  repo = await mkdtemp(join(tmpdir(), "agentpath-audit-product-"));
  try {
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "audit@example.test");
    await git("config", "user.name", "Audit Test");
    await git("config", "commit.gpgsign", "false");
    const test = (name: string, total: string) => `import { test, expect } from "@playwright/test";
test("cart", async ({ page }) => { await page.getByRole("button", { name: ${JSON.stringify(name)} }).click(); });
test("total", async ({ page }) => { await expect(page.getByTestId("total")).toHaveText(${JSON.stringify(total)}); });
`;
    const server = (label: string, total: string) => `export const label = ${JSON.stringify(label)};\nexport const total = () => ${total};\n`;
    const base = await commit({ "e2e/shop.spec.mjs": test("Add to cart", "Total 10"), "src/server.mjs": server("Add to cart", "10"), "e2e/data/note.json": "{}\n", "playwright.config.mjs": 'export default { testDir: "e2e" };\n' }, "base");
    const head = await commit({
      "e2e/shop.spec.mjs": test("Add to basket", "Total 12"),
      "src/server.mjs": server("Add to basket", "10 + 2"),
      "e2e/data/note.json": '{ "total": "Total 12" }\n',
      "pnpm-lock.yaml": "Total 12\n",
    }, "rename and adopt a total");
    const result = await audit(repo, "--base", base, "--head", head, "--json");
    expect(result.code).toBe(0);
    const report = auditReportSchema.parse((JSON.parse(result.stdout) as { report: unknown }).report);
    // Test data beside the tests and lockfiles are not product changes: only src/server.mjs is.
    expect(report.notExamined).toEqual(["e2e/data/note.json"]);
    expect(report.productChanges).toEqual({ files: 1, read: true });
    const byTitle = Object.fromEntries(report.files[0]!.tests.map((entry) => [entry.title[0], entry]));
    expect(byTitle.cart?.values).toEqual({ removed: ["Add to cart"], added: ["Add to basket"] });
    expect(byTitle.cart?.product).toEqual({ match: "literal", path: "src/server.mjs", line: 1 });
    expect(byTitle.total?.product).toEqual({ match: "none" });
    const text = await audit(repo, "--base", base, "--head", head);
    expect(text.stdout).toContain("product · Its new value is on an added product line (src/server.mjs:1).");
    expect(text.stdout).toContain("product · No changed product line holds its new value");
    // A pull request that changes only tests says so.
    const testOnly = await commit({ "e2e/shop.spec.mjs": test("Add to basket", "Total 13") }, "adopt another total");
    const only = auditReportSchema.parse((JSON.parse((await audit(repo, "--base", head, "--head", testOnly, "--json")).stdout) as { report: unknown }).report);
    expect(only.productChanges).toEqual({ files: 0, read: true });
    expect((await audit(repo, "--base", head, "--head", testOnly)).stdout).toContain("changes no product file");
  } finally {
    await rm(repo, { recursive: true, force: true });
    repo = outer;
  }
});

it("runs from the gate's own command line without loading Playwright, a server or Studio", async () => {
  // A resolve hook refuses the packages the gate must not need; audit then runs on this repository with no changes.
  const hook = `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  if (["playwright", "fastify", "@agentpath/server", "@agentpath/demo-site"].includes(specifier) || specifier === "@agentpath/core") throw new Error("gate loaded " + specifier);
  return next(specifier, context);
} });`;
  const result = await exec(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(hook)}`, resolve("packages/cli/bin/agentpath-gate.js"), "audit", "--base", "HEAD", "--fail-on-weakening"], { cwd: resolve(".") })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: { code: number; stdout: string; stderr: string }) => error);
  expect(result.stderr).not.toContain("gate loaded");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Gate (exit 0)");
});
