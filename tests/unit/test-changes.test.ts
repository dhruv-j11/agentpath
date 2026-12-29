import { describe, expect, it } from "vitest";
import { auditReportSchema, testChangeEffect } from "../../packages/contracts/dist/index.js";
import type { AuditedTest } from "../../packages/contracts/dist/index.js";
import { changeNeededExit, changeNeededVerdict, weakeningVerdict } from "../../packages/cli/dist/audit.js";
import { globMatcher, isSelectedTestFile, isTestFile, readTestMatch } from "../../packages/cli/dist/test-source.js";
import type { TestMatchScope } from "../../packages/cli/dist/test-source.js";
import { classifyRerun, compareParameterised, compareSupport, compareTestFiles, readSupport, relativeReferences, conditionallySkipped, configSelection, selectionChanges, controlTestLine, disabledState, explainFailedTest, runsSerially, matchBrackets, readTests, RERUN_COPY, rerunCopyName, rerunSide, tokenize, UnreadableSource, usesSnapshotFiles } from "../../packages/core/dist/index.js";
import type { PlaywrightExplanation, RerunSideResult } from "../../packages/core/dist/index.js";

const wrap = (body: string, title = "checkout") => `import { test, expect } from "@playwright/test";\ntest("${title}", async ({ page }) => {\n${body}\n});\n`;
const compare = (base: string | undefined, head: string | undefined) =>
  compareTestFiles(base === undefined ? undefined : readTests(base), head === undefined ? undefined : readTests(head));
const kinds = (tests: AuditedTest[]) => tests.flatMap((test) => test.findings.map((finding) => finding.kind)).sort();

const BASE = wrap(`  await page.goto("/shop");
  await page.getByRole("button", { name: "Add to cart" }).click();
  await expect(page.getByRole("status")).toHaveText("1 item");
  await expect(page).toHaveURL(/cart/);`);

describe("tokenizer", () => {
  it("reads strings, templates with nested substitutions, comments and regular expressions", () => {
    const tokens = tokenize('const a = `x${ {b: `y${c}`}.b }z`; // `not a template\n/* "nor" a string */ const r = /a\\/b[/]/g; const d = 4 / 2;');
    const templates = tokens.filter((token) => token.type === "template").map((token) => token.value);
    expect(templates).toEqual(["x", "y", "", "z"]);
    expect(tokens.filter((token) => token.type === "regex").map((token) => token.value)).toEqual(["/a\\/b[/]/g"]);
    expect(tokens.some((token) => token.value.includes("not a template") || token.value === "nor")).toBe(false);
    expect(tokens.filter((token) => token.type === "punct" && token.value === "/")).toHaveLength(1);
  });

  it("fails closed on unbalanced source instead of guessing", () => {
    for (const source of ['test("a', "test(`a${b`)", "/* open", "test(() => {", "test(() => })", "const r = /abc\n/;"]) {
      expect(() => matchBrackets(tokenize(source)), source).toThrow(UnreadableSource);
    }
    expect(() => readTests(wrap("await page.click(") )).toThrow(UnreadableSource);
  });

  it("takes time linear in the input on pathological source", () => {
    const sizes = [20_000, 80_000];
    const times = sizes.map((size) => {
      const source = `${"(".repeat(size)}${"`${".repeat(size / 4)}${"}`".repeat(size / 4)}${")".repeat(size)}`;
      const started = performance.now();
      matchBrackets(tokenize(source));
      return performance.now() - started;
    });
    expect(times[1]!).toBeLessThan(Math.max(times[0]! * 16, 400));
    expect(() => tokenize("a".repeat(1024 * 1024 + 1))).toThrow(UnreadableSource);
  });

  it("never throws anything but UnreadableSource on random input", () => {
    const alphabet = ["(", ")", "{", "}", "[", "]", "`", "${", '"', "'", "/", "*", "\\", "\n", "test", "expect", ".", ",", "a", "1", " ", "=>", "//"];
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let round = 0; round < 2000; round++) {
      const source = Array.from({ length: 1 + Math.floor(random() * 60) }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
      try { readTests(source); } catch (error) { expect(error, source).toBeInstanceOf(UnreadableSource); }
    }
  });
});

describe("reading helpers", () => {
  it("compares the named functions of a page object, a fixture and a helper by name", () => {
    const pages = (assertion: string, extra = "") => `import { expect } from "@playwright/test";
export class Checkout {
  constructor(page) { this.page = page; }
  async expectTotal(text: string): Promise<void> { await expect(this.page.getByTestId("total")).${assertion}; }
}
export const open = async (page) => { ${extra}await page.goto("/checkout"); };
export function pay(page) { return page.getByRole("button", { name: "Pay" }).click(); }
const LABEL = "Total";
`;
    const read = readSupport(pages("toHaveText(text)"));
    expect(read.units.map((unit) => unit.title[0])).toEqual(["[helper Checkout.expectTotal]", "[helper open]", "[helper pay]"]);
    const helperKinds = (head: string) => compareSupport(read.units, readSupport(head).units).map((test) => [test.title[0], test.findings.map((entry) => entry.kind)]);
    // A weakened method, a stub added to a helper, and a code change no kind names.
    expect(helperKinds(pages('toContainText("Total")'))).toEqual([["[helper Checkout.expectTotal]", ["assertion-removed", "assertion-added"]]]);
    expect(helperKinds(pages("toHaveText(text)", 'await page.route("**/api", (route) => route.abort()); '))).toEqual([["[helper open]", ["network-stubbed"]]]);
    expect(helperKinds(pages("toHaveText(text)").replace('{ name: "Pay" }', '{ name: "Pay now" }'))).toEqual([["[helper pay]", ["target-changed"]]]);
    // Code outside the named functions is not read: the file stays listed when it changes.
    expect(readSupport(pages("toHaveText(text)").replace('"Total"', '"Sum"')).outside).not.toBe(read.outside);
    expect(readSupport(pages('toContainText("Total")')).outside).toBe(read.outside);
    // A removed helper that made assertions weakens the tests that called it; a new one only when born stubbing.
    expect(compareSupport(read.units, []).map((test) => test.findings.map((entry) => entry.kind))).toEqual([["assertion-removed"]]);
    expect(compareSupport([], readSupport("export const stub = async (page) => { await page.route('**', (r) => r.abort()); };\n").units).map((test) => test.findings.map((entry) => entry.kind))).toEqual([["network-stubbed"]]);
    // A fixture in a test file's extend call is read too, beside the tests.
    const spec = (body: string) => readTests(`import { test as base } from "@playwright/test";\nconst test = base.extend({ cart: async ({ page }, use) => { ${body}await use(page); } });\ntest("t", async ({ cart }) => { await cart.reload(); });\n`);
    expect(spec("").support.map((unit) => unit.title[0])).toEqual(["[helper cart]"]);
    expect(compareSupport(spec("").support, spec('await page.route("**", (r) => r.abort()); ').support).map((test) => test.findings.map((entry) => entry.kind))).toEqual([["network-stubbed"]]);
  });
});

describe("reading tests", () => {
  it("reads an added network stub, a loosened expected value and an unnamed body change", () => {
    const total = (body: string) => wrap(`  await page.goto("/checkout");\n${body}`);
    // A stub the test adds answers the page's requests itself: the server's own answer is no longer tested.
    expect(kinds(compare(total('  await expect(page.getByTestId("total")).toHaveText("Total 10");'),
      total('  await page.route("**/api/total", (route) => route.fulfill({ json: { total: 10 } }));\n  await expect(page.getByTestId("total")).toHaveText("Total 10");')))).toEqual(["network-stubbed"]);
    expect(kinds(compare(total("  await page.context().routeFromHAR(\"x.har\");"), total("  await page.context().routeFromHAR(\"y.har\");")))).toEqual(["body-changed"]);
    // An exact value that became a pattern no longer requiring it is loosened; a pattern that keeps it, or one with
    // no wildcard, is a changed value.
    const value = (expected: string) => total(`  await expect(page.getByTestId("total")).toHaveText(${expected});`);
    expect(kinds(compare(value('"Total 10"'), value("/Total \\d+/")))).toEqual(["expected-loosened"]);
    expect(kinds(compare(value('"Total 10"'), value("/Total .*/")))).toEqual(["expected-loosened"]);
    expect(kinds(compare(value('"1 item"'), value("/^1 item/")))).toEqual(["expected-changed"]);
    expect(kinds(compare(value('"Total 10"'), value("/Total \\$10\\.00/")))).toEqual(["expected-changed"]);
    expect(kinds(compare(value('"Total 10"'), value('"Total 12"')))).toEqual(["expected-changed"]);
    expect(kinds(compare(value('"Successfully"'), value("/Uploaded \\d+ /")))).toEqual(["expected-changed"]);
    expect(kinds(compare(value('"Total 10"'), value("/Total 1[0-9]/")))).toEqual(["expected-loosened"]);
    expect(kinds(compare(value('"Total 10"'), value("/Total 10|Total 12/")))).toEqual(["expected-loosened"]);
    expect(kinds(compare(value('"Saved 3 items"'), value("/Saved \\d+ items?/")))).toEqual(["expected-loosened"]);
    // A pattern searches the text: one not anchored at both ends lets other text through even without a wildcard.
    expect(kinds(compare(value('"Total 10"'), value("/Total/")))).toEqual(["expected-loosened"]);
    expect(kinds(compare(value('"Total 10"'), value("/total/i")))).toEqual(["expected-loosened"]);
    expect(kinds(compare(value('"Total 10"'), value("/^Total 10$/")))).toEqual(["expected-changed"]);
    expect(kinds(compare(value('"Total 10"'), value("/Total 10/")))).toEqual(["expected-changed"]);
    // A script the test injects before the page's code can replace what the page does.
    expect(kinds(compare(total("  await page.reload();"), total('  await page.addInitScript(() => { window.fetch = async () => new Response("{}"); });\n  await page.reload();')))).toEqual(["init-script-added"]);
    expect(testChangeEffect("init-script-added")).toBe("weakens");
    expect(testChangeEffect("expected-loosened")).toBe("weakens");
    expect(testChangeEffect("network-stubbed")).toBe("weakens");
    expect(testChangeEffect("body-changed")).toBe("changes");
    // A body that changed in a way no kind names is listed, not dropped; a comment or spacing change is not a change.
    expect(kinds(compare(total('  await page.evaluate(() => { document.title = "a"; });'), total('  await page.evaluate(() => { document.title = "b"; });')))).toEqual(["body-changed"]);
    expect(compare(total("  await page.reload();"), total("  // reload\n  await   page.reload();"))).toEqual([]);
    // A new hook runs for tests that already exist: a stub or a skip in it weakens them. A new test's stub does not.
    const hooked = (hook: string) => `import { test, expect } from "@playwright/test";\n${hook}test("t", async ({ page }) => { await page.goto("/"); });\n`;
    expect(kinds(compare(hooked(""), hooked('test.beforeEach(async ({ page }) => { await page.route("**/api", (r) => r.fulfill({ json: {} })); });\n')))).toEqual(["network-stubbed", "test-added"]);
    expect(kinds(compare(hooked(""), hooked('test("u", async ({ page }) => { await page.route("**/api", (r) => r.abort()); });\n')))).toEqual(["test-added"]);
    // A hook in a new describe block covers only new tests.
    expect(kinds(compare(hooked(""), hooked('test.describe("new", () => { test.beforeAll(async () => { test.skip(!process.env.X); }); test("n", async () => {}); });\n')))).toEqual(["test-added", "test-added"]);
  });

  it("reads the keys of a Playwright configuration that decide which tests run, by tokens only", () => {
    const config = (extra: string) => `import { defineConfig } from "@playwright/test";\nexport default defineConfig({\n  testDir: "e2e",\n  timeout: 8000,${extra}\n  projects: [{ name: "chromium" }, { name: "firefox" }],\n});\n`;
    expect(selectionChanges(config(""), config(""))).toEqual([]);
    expect(selectionChanges(config(""), config(" timeout: 9000,"))).toEqual([]);
    expect(selectionChanges(config(""), config("\n  grepInvert: /places an order/, // quarantined"))).toEqual(["grepInvert"]);
    expect(selectionChanges(config(""), config("\n  retries: process.env.CI ? 2 : 0,"))).toEqual(["retries"]);
    expect(selectionChanges(config(""), config("").replace(', { name: "firefox" }', ""))).toEqual(["projects"]);
    expect(selectionChanges(config(""), undefined)).toEqual(["testDir", "projects"]);
    expect(selectionChanges(config(""), "export default { grep: /a/ };")).toEqual(["grep", "testDir", "projects"]);
    expect(selectionChanges(config(""), "export default { grep: /a/ ")).toBeUndefined();
    expect(selectionChanges(config(""), "const x = `unterminated")).toBeUndefined();
    expect(configSelection('export default { use: { testIdAttribute: "x" }, "testIgnore": ["**/slow/**"] };')?.get("testIgnore")).toEqual(['["**/slow/**"]']);
  });

  it("keys tests by describe path and title, and hooks by position", () => {
    const read = readTests(`test.describe("cart", () => {
  test.beforeEach(async ({ page }) => { await page.goto("/"); });
  test.describe("empty", () => { test("shows a hint", async () => {}); });
  test('adds', async () => {});
});
it(\`plain\`, async () => {});`);
    expect(read.tests.map((test) => test.title)).toEqual([["cart", "[beforeEach 1]"], ["cart", "empty", "shows a hint"], ["cart", "adds"], ["plain"]]);
    expect(read.unreadableTests).toEqual([]);
  });

  it("reports a test whose title is not a literal as unreadable by line", () => {
    const read = readTests('test("ok", async () => {});\nfor (const name of names) test(name, async () => {});\ntest(`a ${b}`, async () => {});');
    expect(read.tests.map((test) => test.title)).toEqual([["ok"]]);
    expect(read.unreadableTests).toEqual([2, 3]);
  });

  it("keys parameterised tests by their title's source text and keeps their parameters in the skeleton", () => {
    const source = (names: string, body = "await page.goto(name);", plain = "") => `for (const name of [${names}]) {
  test(\`opens \${name}\`, async ({ page }) => { ${body} });
}
test.describe(\`as \${role}\`, () => { test.beforeEach(async () => {}); test("menu", async () => {}); });
test("plain", async () => { ${plain} });
test(name);`;
    const read = readTests(source('"a", "b"'));
    expect(read.parameterised.map((test) => test.title)).toEqual([["`opens ${name}`"], ["`as ${role}`", "[beforeEach 1]"], ["`as ${role}`", "menu"]]);
    expect(read.tests.map((test) => test.title)).toEqual([["plain"]]);
    expect(read.unreadableTests).toEqual([2, 4, 6]);
    // A title with no body to read is never covered.
    expect(read.coveredLines).toEqual([2, 4]);
    expect(readTests(source('"a", "b"', "", "await page.goto('/');")).skeleton).toBe(read.skeleton);
    expect(readTests(source('"a"')).skeleton).not.toBe(read.skeleton);
  });

  it("compares parameterised tests only under every guard", () => {
    const file = (names: string, body: string, extra = "") => `for (const name of [${names}]) {
  test(\`opens \${name}\`, async ({ page }) => { await page.goto(name); ${body} });
}${extra}`;
    const assertion = 'await expect(page.getByRole("heading")).toBeVisible();';
    const changed = compareParameterised(readTests(file('"a", "b"', assertion)), readTests(file('"a", "b"', "")));
    expect(changed?.map((test) => [test.title, test.findings.map((finding) => finding.kind)])).toEqual([[["`opens ${name}`"], ["assertion-removed"]]]);
    expect(compareParameterised(readTests(file('"a", "b"', assertion)), readTests(file('"a", "b"', assertion)))).toEqual([]);
    // Fewer parameters, a duplicate title and a title that can never be read all stay unread.
    expect(compareParameterised(readTests(file('"a", "b"', assertion)), readTests(file('"a"', assertion)))).toBeUndefined();
    const twice = file('"a"', assertion, "\ntest(`opens ${name}`, async () => {});");
    expect(compareParameterised(readTests(twice), readTests(twice))).toBeUndefined();
    const opaque = file('"a"', assertion, "\ntest(name);");
    expect(compareParameterised(readTests(opaque), readTests(opaque))).toBeUndefined();
  });
});

describe("comparing tests", () => {
  it("reports nothing for an identical test", () => {
    expect(compare(BASE, BASE)).toEqual([]);
  });

  it("classifies skips, fixmes, fail, only and their conditional forms", () => {
    expect(kinds(compare(BASE, BASE.replace('test("checkout"', 'test.skip("checkout"')))).toEqual(["skip-added"]);
    expect(kinds(compare(BASE, BASE.replace('test("checkout"', 'test.fail("checkout"')))).toEqual(["fail-added"]);
    expect(kinds(compare(BASE, BASE.replace('test("checkout"', 'test.only("checkout"')))).toEqual(["only-added"]);
    expect(kinds(compare(BASE, BASE.replace("{ page }) => {", "{ page }) => {\n  test.fixme();")))).toEqual(["fixme-added"]);
    expect(kinds(compare(BASE, BASE.replace("{ page }) => {", "{ page, browserName }) => {\n  test.skip(browserName === \"webkit\", \"flaky\");")))).toEqual(["conditional-skip-added"]);
    expect(kinds(compare(BASE, `test.describe.fixme("all", () => { ${BASE.split("\n").slice(1).join("\n")} });`)))
      .toEqual(["fixme-added"]); // moved into a fixme'd describe with its body unchanged, so paired as the same test
  });

  it("classifies removed, conditional, soft and negated assertions", () => {
    expect(kinds(compare(BASE, BASE.replace('  await expect(page.getByRole("status")).toHaveText("1 item");\n', "")))).toEqual(["assertion-removed"]);
    expect(kinds(compare(BASE, BASE.replace('await expect(page.getByRole("status")).toHaveText("1 item");', 'if (ready) await expect(page.getByRole("status")).toHaveText("1 item");'))))
      .toEqual(["assertion-made-conditional"]);
    expect(kinds(compare(BASE, BASE.replace('await expect(page.getByRole("status")).toHaveText("1 item");', 'await expect(page.getByRole("status")).toHaveText("1 item").catch(() => {});'))))
      .toEqual(["assertion-made-conditional"]);
    expect(kinds(compare(BASE, BASE.replace("await expect(page.getByRole", "await expect.soft(page.getByRole")))).toEqual(["assertion-soft"]);
    expect(kinds(compare(BASE, BASE.replace(").toHaveText(", ").not.toHaveText(")))).toEqual(["negation-added"]);
    // On a matcher with no value, .not states the opposite: a changed expectation, not a weakening.
    const visible = wrap('  await expect(page.getByRole("banner")).toBeVisible();');
    expect(kinds(compare(visible, visible.replace(").toBeVisible(", ").not.toBeVisible(")))).toEqual(["negation-changed"]);
    expect(kinds(compare(BASE.replace(").toHaveText(", ").not.toHaveText("), BASE))).toEqual(["negation-changed"]);
    const changed = compare(BASE, BASE.replace('"1 item"', '"0 items"'));
    expect(kinds(changed)).toEqual(["expected-changed"]);
    expect(changed[0]!.findings[0]!.detail).toContain('from ("1 item") to ("0 items")');
  });

  it("reads an expected value named by a constant declared once in the test with one literal", () => {
    const viaConstant = BASE.replace('  await expect(page.getByRole("status")).toHaveText("1 item");',
      '  const expected = /\\d+ items?/;\n  await expect(page.getByRole("status")).toHaveText(expected);');
    const loosened = compare(BASE, viaConstant);
    expect(kinds(loosened)).toEqual(["expected-loosened"]);
    expect(loosened[0]!.findings[0]!.detail).toContain("/\\d+ items?/");
    // The constant's value changing while the assertion stays the same is a changed expected value.
    const before = BASE.replace('  await expect(page.getByRole("status")).toHaveText("1 item");',
      '  const expected = "1 item";\n  await expect(page.getByRole("status")).toHaveText(expected);');
    expect(kinds(compare(before, before.replace('"1 item";', '"0 items";')))).toEqual(["expected-changed"]);
    // Moving the same value into a constant changes the code only.
    expect(kinds(compare(BASE, before))).toEqual(["body-changed"]);
    // A `let`, a second declaration or a computed value stays a name.
    const computed = before.replace('const expected = "1 item";', 'const expected = count + " item";');
    expect(compare(BASE, computed)[0]!.findings.find((finding) => finding.kind === "expected-changed")!.detail).toContain("(expected)");
    // Declared once at the top of the file: read the same way. Declared twice in the file: left as a name.
    const fileLevel = `const totalText = /\\d+ items?/;\n${BASE.replace('toHaveText("1 item")', "toHaveText(totalText)")}`;
    expect(kinds(compare(BASE, fileLevel))).toEqual(["expected-loosened"]);
    const twice = `${fileLevel}\nfunction other() { const totalText = "x"; return totalText; }`;
    expect(compare(BASE, twice)[0]!.findings.find((finding) => finding.kind === "expected-changed")!.detail).toContain("(totalText)");
    const mutable = before.replace("const expected", "let expected");
    expect(compare(BASE, mutable)[0]!.findings.find((finding) => finding.kind === "expected-changed")!.detail).toContain("(expected)");
  });

  it("separates a trailing options object from the expected value", () => {
    expect(kinds(compare(BASE, BASE.replace('toHaveText("1 item")', 'toHaveText("1 item", { timeout: 10000 })')))).toEqual(["timeout-raised"]);
  });

  it("treats a changed locator as a retarget, and .first() as weakening", () => {
    const retarget = compare(BASE, BASE.replace('name: "Add to cart"', 'name: "Add to basket"'));
    expect(kinds(retarget)).toEqual(["target-changed"]);
    expect(retarget[0]!.findings[0]!.detail).toContain('"Add to basket"');
    expect(kinds(compare(BASE, BASE.replace('.click();', '.first().click();')))).toEqual(["first-added"]);
  });

  it("weakens a retarget from a readable name to one shaped like an untranslated message key, and only that", () => {
    const key = compare(BASE, BASE.replace('name: "Add to cart"', 'name: "shop.add_to_cart"'));
    expect(kinds(key)).toEqual(["target-changed", "target-message-key"]);
    expect(key[0]!.findings.find((finding) => finding.kind === "target-message-key")).toMatchObject({ effect: "weakens", detail: expect.stringContaining('"shop.add_to_cart"') });
    // Key to key, a file-like name, a test id, or a key added beside an unchanged name: not this kind.
    const keyed = BASE.replace('name: "Add to cart"', 'name: "shop.add_item"');
    expect(kinds(compare(keyed, keyed.replace('"shop.add_item"', '"shop.add_to_cart"')))).toEqual(["target-changed"]);
    expect(kinds(compare(BASE, BASE.replace('name: "Add to cart"', 'name: "index.html"')))).toEqual(["target-changed"]);
    expect(kinds(compare(BASE, BASE.replace('getByRole("button", { name: "Add to cart" })', 'getByTestId("shop.add_to_cart")')))).toEqual(["target-changed"]);
    // A key passed to a translation lookup inside the locator is not a name the page shows.
    expect(kinds(compare(BASE, BASE.replace('name: "Add to cart"', 'name: t("shop.add_to_cart")')))).toEqual(["target-changed"]);
    expect(kinds(compare(BASE, BASE.replace('getByRole("button", { name: "Add to cart" })', 'getByText("shop.add_to_cart")')))).toEqual(["target-changed", "target-message-key"]);
  });

  it("reports removed and added steps without echoing typed values", () => {
    const head = BASE.replace('  await page.getByRole("button", { name: "Add to cart" }).click();\n', "");
    expect(kinds(compare(BASE, head))).toEqual(["action-removed"]);
    const fill = compare(BASE, BASE.replace('await page.goto("/shop");', 'await page.goto("/shop");\n  await page.getByLabel("Card").fill("4242 secret");\n  await page.keyboard.type("hunter2");'));
    expect(kinds(fill)).toEqual(["action-added", "action-added"]);
    expect(JSON.stringify(fill)).not.toMatch(/secret|hunter2/);
  });

  it("does not read a filled array or an assertion's expected value as a step", () => {
    const withValues = (value: string) => BASE.replace('await page.goto("/shop");', `await page.goto("/shop");\n  const empty = new Uint8Array(4).fill(0);\n  const pad = [0, 0].fill(1);\n  const rows = Array(3).fill(${value});`)
      .replace('toHaveText("1 item")', `toEqual({ dividers: Array(5).fill(${value}) })`);
    expect(readTests(withValues("border")).tests[0]!.steps.map((step) => step.method)).toEqual(["goto", "click"]);
    expect(kinds(compare(withValues("border"), withValues("other")))).toEqual(["expected-changed"]);
    // Steps inside the assertion's subject, a toPass or poll callback, are still steps. The subject's text changes
    // too, so its assertion reads as replaced.
    const retry = BASE.replace('await expect(page).toHaveURL(/cart/);', 'await expect(async () => {\n    await page.getByRole("button", { name: "Refresh" }).click();\n    await expect(page).toHaveURL(/cart/);\n  }).toPass({ timeout: 5000 });\n  await expect.poll(async () => { await page.goto("/count"); return 1; }).toBe(1);');
    expect(kinds(compare(retry, retry.replace('await page.getByRole("button", { name: "Refresh" }).click();', "")))).toEqual(["action-removed", "assertion-added", "assertion-removed"]);
    expect(kinds(compare(retry, retry.replace('await page.goto("/count"); ', "")))).toEqual(["action-removed", "assertion-added", "assertion-removed"]);
    // A locator's fill is still a step.
    expect(kinds(compare(BASE, BASE.replace('await page.goto("/shop");', 'await page.goto("/shop");\n  await page.getByLabel("Qty").fill("2");')))).toEqual(["action-added"]);
  });

  it("shows a template navigation target as written", () => {
    const head = BASE.replace('page.goto("/shop")', "page.goto(`${base}/shop/${id}`, { waitUntil: \"load\" })");
    const details = compare(BASE, head).flatMap((test) => test.findings.map((finding) => finding.detail));
    expect(details).toContain('The step page.goto("/shop") now goes elsewhere: page.goto(`${base}/shop/${id}`).');
  });

  it("reads the same check on a renamed or moved element as one retargeted assertion, which still weakens", () => {
    const head = BASE.replace('expect(page.getByRole("status"))', 'expect(page.getByRole("alert"))');
    const retarget = compare(BASE, head);
    expect(kinds(retarget)).toEqual(["assertion-retargeted", "target-changed"]);
    const found = retarget[0]!.findings.find((finding) => finding.kind === "assertion-retargeted")!;
    expect(found.effect).toBe("weakens");
    expect(found.detail).toBe('The assertion expect(page.getByRole("status")).toHaveText("1 item") now checks another element: expect(page.getByRole("alert")).toHaveText("1 item").');
    // Scoped to a region (no locator removed), or narrowed with .first(), which is still named.
    expect(kinds(compare(BASE, BASE.replace('expect(page.getByRole("status"))', 'expect(page.getByLabel("Cart").getByRole("status"))')))).toEqual(["assertion-retargeted"]);
    expect(kinds(compare(BASE, BASE.replace('expect(page.getByRole("status"))', 'expect(page.getByRole("status").first())')))).toEqual(["assertion-retargeted", "first-added"]);
    // A changed expected value, matcher or negation on the new element is a removal and an addition.
    expect(kinds(compare(BASE, head.replace('toHaveText("1 item")', 'toHaveText("2 items")')))).toEqual(["assertion-added", "assertion-removed", "target-changed"]);
    expect(kinds(compare(BASE, head.replace('toHaveText("1 item")', 'toContainText("1 item")')))).toEqual(["assertion-added", "assertion-removed", "target-changed"]);
    // A check moved onto a value that is not an element is a removal.
    const constant = BASE.replace('await expect(page.getByRole("status")).toHaveText("1 item");', 'await expect(page.getByRole("status")).toBeVisible();').replace("await expect(page).toHaveURL(/cart/);", "await expect(page).toHaveURL(/cart/);\n  const ok = true;");
    expect(kinds(compare(constant, constant.replace('expect(page.getByRole("status")).toBeVisible()', "expect(ok).toBeVisible()")))).toEqual(["assertion-added", "assertion-removed"]);
    // A removed check beside an added one on an element the test already checked is a removal, not a retarget.
    const two = BASE.replace('await expect(page).toHaveURL(/cart/);', 'await expect(page.getByRole("banner")).toHaveText("Shop");\n  await expect(page.getByRole("status")).toBeVisible();');
    expect(kinds(compare(two, two.replace('expect(page.getByRole("status")).toBeVisible()', 'expect(page.getByRole("banner")).toBeVisible()')))).toEqual(["assertion-added", "assertion-removed"]);
    // Made conditional on the way: still named.
    expect(kinds(compare(BASE, head.replace('await expect(page.getByRole("alert")).toHaveText("1 item");', 'if (open) await expect(page.getByRole("alert")).toHaveText("1 item");')))).toEqual(["assertion-made-conditional", "assertion-retargeted", "target-changed"]);
  });

  it("pairs a test moved into another describe block, and one a formatter rewrapped", () => {
    const top = `import { test, expect } from "@playwright/test";
test("has title", async ({ page }) => { await expect(page).toHaveTitle("Shop"); });
test("has email link", async ({ page }) => {
  const link = page.getByRole("link", { name: "mail" });
  await expect(link).toHaveAttribute("href", "mailto:a@example.test");
});
`;
    const grouped = `import { test, expect } from "@playwright/test";
test.describe("contents", () => {
  test.beforeEach(async ({ page }) => { await page.goto("/"); });
  test("has title", async ({ page }) => { await expect(page).toHaveTitle("Shop"); });
  test("has email link", async ({ page }) => {
    const link = page.getByRole("link", { name: "mail" });
    await expect(link).toHaveAttribute(
      "href",
      "mailto:a@example.test",
    );
  });
});
`;
    const moved = compare(top, grouped);
    // Both tests are paired (one rewrapped by a formatter), each with a note that the hooks around it may differ, and
    // the new hook runs for old tests.
    expect(kinds(moved)).toEqual(["body-changed", "body-changed", "test-added"]);
    // A stub in that new hook weakens the old tests it now covers.
    const stubbed = grouped.replace('await page.goto("/");', 'await page.route("**/api/**", (route) => route.abort()); await page.goto("/");');
    expect(kinds(compare(top, stubbed))).toEqual(["body-changed", "body-changed", "network-stubbed", "test-added"]);
    // Moved and changed: compared, with a note that the hooks around it may differ.
    const changed = compare(top, grouped.replace('toHaveTitle("Shop")', 'toHaveTitle(/Shop/)'));
    const title = changed.find((test) => test.title.at(-1) === "has title")!;
    expect(title.findings.map((finding) => finding.kind)).toEqual(["body-changed", "expected-changed"]);
    expect(title.findings[0]!.detail).toBe('The test moved from the top level of the file to "contents", so the hooks and options around it may differ.');
    // Two tests with that title on one side, in two describe blocks: not paired by title (the email test still is).
    const twice = grouped.replace('test.describe("contents", () => {', 'test.describe("other", () => { test("has title", async ({ page }) => { await expect(page).toHaveURL(/x/); }); });\ntest.describe("contents", () => {');
    expect(kinds(compare(top, twice.replace('toHaveTitle("Shop")', 'toHaveTitle(/Shop/)')))).toEqual(["body-changed", "test-added", "test-added", "test-added", "test-removed"]);
  });

  it("pairs the deprecated type() with pressSequentially(), and reads a changed navigation as one finding that weakens", () => {
    const typed = BASE.replace('await page.goto("/shop");', 'await page.goto("/shop");\n  await page.getByLabel("Search").type("lamp");');
    expect(kinds(compare(typed, typed.replace('.type("lamp")', '.pressSequentially("lamp")')))).toEqual(["body-changed"]);
    const moved = compare(BASE, BASE.replace('page.goto("/shop")', 'page.goto("/shop?beta=false")'));
    expect(kinds(moved)).toEqual(["navigation-changed"]);
    expect(moved[0]!.findings[0]!).toMatchObject({ effect: "weakens", detail: 'The step page.goto("/shop") now goes elsewhere: page.goto("/shop?beta=false").' });
    // Removing the navigation is still a removal.
    expect(kinds(compare(BASE, BASE.replace('  await page.goto("/shop");\n', "")))).toEqual(["action-removed"]);
  });

  it("prints repository text without control, format or line-separator characters", () => {
    const added = compare(undefined, BASE.replace('"checkout"', '"check\u001b[2Kout\u202e\u2028"'));
    expect(added[0]!.title).toEqual(["check [2Kout  "]);
    const changed = compare(BASE, BASE.replace('toHaveText("1 item")', "toHaveText(`1 item\nNo test changed in a way this command reports.`)"));
    expect(changed[0]!.findings[0]!.detail).toContain("to (`1 item No test changed in a way this command reports.`)");
    expect(changed[0]!.findings[0]!.detail).not.toContain("\n");
  });

  it("shows expect.poll in an assertion", () => {
    const head = BASE.replace('  await expect(page).toHaveURL(/cart/);', "");
    const base = BASE.replace('await expect(page).toHaveURL(/cart/);', "await expect.poll(() => page.url()).toContain(\"cart\");");
    expect(compare(base, head)[0]!.findings[0]!.detail).toBe('The assertion expect.poll(() => page.url()).toContain("cart") was removed.');
  });

  it("raises timeouts from options, setTimeout, waitForTimeout and slow", () => {
    expect(kinds(compare(BASE, BASE.replace("{ page }) => {", "{ page }) => {\n  test.setTimeout(120000);")))).toEqual(["timeout-raised"]);
    expect(kinds(compare(BASE, BASE.replace("{ page }) => {", "{ page }) => {\n  test.slow();")))).toEqual(["timeout-raised"]);
  });

  it("weakens an assertion now retried until it passes, and says when the base timeout was the default", () => {
    const head = BASE.replace('  await expect(page.getByRole("status")).toHaveText("1 item");', '  await expect(async () => {\n    await page.reload();\n    await expect(page.getByRole("status")).toHaveText("1 item", { timeout: 500 });\n  }).toPass();');
    const found = compare(BASE, head)[0]!.findings;
    expect(found.map((entry) => entry.kind)).toContain("retry-added");
    expect(found.find((entry) => entry.kind === "retry-added")!.effect).toBe("weakens");
    expect(found.find((entry) => entry.kind === "timeout-raised")!.detail).toBe("A timeout of 500 ms was set where the test used the configured default, which audit does not read, so it may be higher or lower than before.");
    expect(kinds(compare(BASE, BASE.replace('await expect(page).toHaveURL(/cart/);', 'await expect.poll(() => page.url()).toContain("cart");')))).toContain("retry-added");
  });

  it("calls an assertion or step moved into a helper the test calls a change, not a removal", () => {
    const helper = readSupport('export class Checkout { async addAndCheck(text) { await this.page.getByRole("button", { name: "Add to cart" }).click(); await expect(this.page.getByRole("status")).toHaveText(text); } }').units;
    const head = BASE.replace('  await page.getByRole("button", { name: "Add to cart" }).click();\n  await expect(page.getByRole("status")).toHaveText("1 item");', '  await new Checkout(page).addAndCheck("1 item");');
    const moved = compareTestFiles(readTests(BASE), readTests(head), helper);
    expect(kinds(moved)).toEqual(["body-changed", "body-changed"]);
    expect(moved[0]!.findings.map((entry) => entry.detail)).toContain('The assertion expect(page.getByRole("status")).toHaveText("1 item") moved into [helper Checkout.addAndCheck], which the test calls.');
    // A helper the test does not call, or one that asserts something else, does not count.
    expect(kinds(compareTestFiles(readTests(BASE), readTests(head.replace("addAndCheck", "other")), helper))).toEqual(["action-removed", "assertion-removed"]);
    const other = readSupport('export async function addAndCheck(page) { await expect(page.getByRole("status")).not.toHaveText("1 item"); }').units;
    expect(kinds(compareTestFiles(readTests(BASE), readTests(head), other))).toContain("assertion-removed");
  });

  it("reads steps moved into another helper of the same page object as a change", () => {
    const before = readSupport('export class Segment { async update() { await this.save.click(); await this.menu.click(); await this.confirm.click(); } }').units;
    const after = readSupport('export class Segment { async open() { await this.save.click(); await this.menu.click(); } async update() { await this.open(); await this.confirm.click(); } }').units;
    expect(kinds(compareSupport(before, after))).toEqual(["body-changed", "body-changed"]);
  });

  it("reads the relative paths a file imports or names", () => {
    expect(relativeReferences('import { a } from "./pages.js";\nconst data = JSON.parse(readFileSync(new URL("../data/expected.json", import.meta.url)));\nimport x from "playwright/test";\nconst y = `./fixtures`;\nconst z = `./${name}.json`;')).toEqual(["./pages.js", "../data/expected.json", "./fixtures"]);
  });

  it("pairs a renamed test only when its body is unchanged", () => {
    expect(compare(BASE, BASE.replace('"checkout"', '"checkout flow"'))).toEqual([]);
    expect(kinds(compare(BASE, BASE.replace('"checkout"', '"checkout flow"').replace('"1 item"', '"2 items"')))).toEqual(["test-added", "test-removed"]);
  });

  it("pairs a renamed test whose code changed when it alone keeps the same assertions", () => {
    const head = BASE.replace('"checkout"', '"checkout flow"').replace('await page.goto("/shop");', 'await openShop(page);');
    const renamed = compare(BASE, head);
    expect(renamed.map((test) => test.title)).toEqual([["checkout flow"]]);
    expect(renamed[0]!.findings[0]).toMatchObject({ kind: "body-changed", detail: 'The test was renamed from "checkout", and its code changed; its assertions are the same.' });
    // Two candidates with the same assertions: not guessed.
    const twice = `${head}\n${head.split("\n").slice(1).join("\n").replace('"checkout flow"', '"checkout again"')}`;
    expect(kinds(compare(BASE, twice))).toEqual(["test-added", "test-added", "test-removed"]);
    // Never with a hook: a test whose assertions moved into beforeAll was removed.
    expect(kinds(compare(BASE, BASE.replace('test("checkout", async ({ page }) => {', 'test.beforeAll(async ({ page }) => {').replace('await page.goto("/shop");', 'await openShop(page);')))).toContain("test-removed");
  });

  it("names a change no finding accounts for even beside a named one", () => {
    // An evaluate that writes the page, next to an added assertion.
    const patched = compare(BASE, BASE.replace('  await expect(page.getByRole("status")).toHaveText("1 item");', '  await expect(page.getByRole("status")).not.toBeEmpty();\n  await page.evaluate(() => { document.querySelector("[role=status]").textContent = "1 item"; });\n  await expect(page.getByRole("status")).toHaveText("1 item");'));
    expect(kinds(patched)).toEqual(["assertion-added", "page-edited"]);
    expect(testChangeEffect("page-edited")).toBe("weakens");
    // Reading the page in an evaluate is not editing it; the call is still an unexplained change.
    expect(kinds(compare(BASE, BASE.replace('await expect(page).toHaveURL(/cart/);', 'await expect(page).toHaveURL(/cart/);\n  await expect(page.getByRole("status")).toBeVisible();\n  await page.evaluate(() => window.scrollY);')))).toEqual(["assertion-added", "body-changed"]);
    // A changed typed value beside an added assertion.
    const typed = wrap('  await page.getByLabel("Qty").fill("1");\n  await expect(page.getByRole("status")).toHaveText("1 item");');
    expect(kinds(compare(typed, typed.replace('fill("1")', 'fill("2")').replace('toHaveText("1 item");', 'toHaveText("1 item");\n  await expect(page).toHaveURL(/cart/);')))).toEqual(["assertion-added", "body-changed"]);
    // Adding an assertion alone, or retargeting a locator, adds nothing unexplained.
    expect(kinds(compare(BASE, BASE.replace('await expect(page).toHaveURL(/cart/);', 'await expect(page).toHaveURL(/cart/);\n  await expect(page.getByRole("status")).toBeVisible();')))).toEqual(["assertion-added"]);
    expect(kinds(compare(BASE, BASE.replace('name: "Add to cart"', 'name: "Add to basket"')))).toEqual(["target-changed"]);
  });

  it("reads assertions inside test.step.skip as not run", () => {
    const head = BASE.replace('  await expect(page.getByRole("status")).toHaveText("1 item");', '  await expect(page.getByRole("status")).not.toBeEmpty();\n  await test.step.skip("count", async () => {\n    await expect(page.getByRole("status")).toHaveText("1 item");\n  });');
    const found = compare(BASE, head)[0]!.findings;
    expect(found.map((entry) => entry.kind).sort()).toEqual(["assertion-added", "assertion-removed"]);
    expect(found.find((entry) => entry.kind === "assertion-removed")!.detail).toBe('The assertion expect(page.getByRole("status")).toHaveText("1 item") is now inside test.step.skip, so it no longer runs.');
  });

  it("reads describe.configure retries into the tests, and lists other code outside the tests", () => {
    const retried = BASE.replace('test("checkout"', 'test.describe.configure({ retries: 6 });\ntest("checkout"');
    const found = compare(BASE, retried)[0]!.findings;
    expect(found).toMatchObject([{ kind: "retry-added", effect: "weakens", detail: expect.stringContaining("describe.configure({ retries: 6 })") }]);
    expect(readTests(BASE).outside).toBe(readTests(retried).outside);
    // A constant, test.use or another source for `test` changes the code outside the tests; a plain import does not.
    expect(readTests(BASE).outside).not.toBe(readTests(BASE.replace('test("checkout"', 'const total = "1 item";\ntest("checkout"')).outside);
    expect(readTests(BASE).outside).not.toBe(readTests(BASE.replace('test("checkout"', 'test.use({ offline: true });\ntest("checkout"')).outside);
    expect(readTests(BASE).outside).not.toBe(readTests(BASE.replace('from "@playwright/test"', 'from "./fixtures"')).outside);
    expect(readTests(BASE).outside).toBe(readTests(BASE.replace('test("checkout"', 'import { openShop } from "./pages";\nasync function helper(page) { await page.goto("/"); }\ntest("checkout"')).outside);
    // A describe block around tests, or a type added to the import of `test`, changes nothing outside the tests.
    expect(readTests(BASE).outside).toBe(readTests(BASE.replace('test("checkout"', 'test.describe("cart", () => {\ntest("checkout"').replace(/\}\);\n$/, "});\n});\n")).outside);
    expect(readTests(BASE).outside).toBe(readTests(BASE.replace("import { test, expect }", "import { test, expect, type Page }")).outside);
    // A file-level test.skip(condition) is read into every test, not listed as code outside them.
    const skipped = BASE.replace('test("checkout"', 'test.skip(!process.env.EE, "Enterprise only");\ntest("checkout"');
    expect(readTests(BASE).outside).toBe(readTests(skipped).outside);
    expect(kinds(compare(BASE, skipped))).toEqual(["conditional-skip-added"]);
    expect(readTests(BASE).outside).not.toBe(readTests(BASE.replace("import { test, expect }", "import { expect, other as test }")).outside);
  });

  it("calls an alternation that still accepts the old value loosened", () => {
    const value = (after: string) => kinds(compare(BASE, BASE.replace('toHaveText("1 item")', `toHaveText(${after})`)));
    expect(value("/^(1|2) items?$/")).toEqual(["expected-loosened"]);
    expect(value("/^1 item$|^2 items$/")).toEqual(["expected-loosened"]);
    expect(value("/^(?:1 item|none)$/")).toEqual(["expected-loosened"]);
    expect(value("/^(2|3) items$/")).toEqual(["expected-changed"]);
    expect(value("/^(1 item|2 items)+$/")).toEqual(["expected-changed"]);
    expect(value("/^1 item$/")).toEqual(["expected-changed"]);
    expect(value("/1 \\w+/")).toEqual(["expected-loosened"]);
  });

  it("lists a new test as weakened only when it is born skipped, fixme'd, failing or only", () => {
    expect(kinds(compare(undefined, BASE))).toEqual(["test-added"]);
    expect(kinds(compare(undefined, BASE.replace('test("checkout"', 'test.fixme("checkout"')))).toEqual(["fixme-added", "test-added"]);
    expect(kinds(compare(undefined, BASE.replace("{ page }) => {", "{ page, browserName }) => {\n  test.skip(browserName === \"webkit\");")))).toEqual(["test-added"]);
    expect(kinds(compare(BASE, undefined))).toEqual(["test-removed"]);
  });

  it("gives every finding the effect its kind has in the frozen table", () => {
    const tests = compare(BASE, BASE.replace('test("checkout"', 'test.skip("checkout"').replace('"1 item"', '"2"').replace('.click();', '.first().click();'));
    for (const finding of tests.flatMap((test) => test.findings)) expect(finding.effect).toBe(testChangeEffect(finding.kind));
    expect(testChangeEffect("assertion-soft")).toBe("changes");
    expect(testChangeEffect("assertion-added")).toBe("neutral");
  });
});

describe("audit report contract", () => {
  it("rejects unknown versions, short commit ids and unknown fields", () => {
    const report = { schemaVersion: 1, base: "a".repeat(40), head: "b".repeat(40), files: [], notExamined: [],
      totals: { testFiles: 0, testsChanged: 0, weakened: 0, changed: 0, unreadable: 0, notExamined: 0 } };
    expect(auditReportSchema.parse(report)).toEqual(report);
    expect(() => auditReportSchema.parse({ ...report, schemaVersion: 2 })).toThrow();
    expect(() => auditReportSchema.parse({ ...report, base: "abc123" })).toThrow();
    expect(() => auditReportSchema.parse({ ...report, verdict: "safe" })).toThrow();
  });
});

describe("rerun classification", () => {
  const failed: RerunSideResult = { status: "failed", pageFailure: true, findings: [{ pointsTo: "site", statement: "Requests to allowed hosts failed: GET a/b → 500." }] };
  const one = (side: RerunSideResult) => new Map([["chromium", side]]);
  const none = new Map<string, RerunSideResult>();

  it("calls a change needed only when the old version fails twice at a page check and the new one passes, is skipped or is gone", () => {
    const needed = classifyRerun(one(failed), one(failed), one({ status: "passed" }));
    expect(needed.rerun).toMatchObject({ outcome: "change-needed", old: "failed", new: "passed", project: "chromium" });
    expect(needed.direction).toBe("site");
    const control = one({ status: "passed" });
    expect(classifyRerun(one(failed), one(failed), one({ status: "skipped" }), control).rerun.outcome).toBe("change-needed");
    expect(classifyRerun(one(failed), one(failed), "absent", control).rerun).toMatchObject({ outcome: "change-needed", new: "absent" });
    // Without a passing unchanged test, a skipped or removed new version shows nothing about the environment.
    for (const without of [undefined, one({ status: "failed", pageFailure: true })]) {
      expect(classifyRerun(one(failed), one(failed), one({ status: "skipped" }), without).rerun).toMatchObject({ outcome: "inconclusive", reason: expect.stringContaining("no unchanged test") });
      expect(classifyRerun(one(failed), one(failed), "absent", without).rerun.outcome).toBe("inconclusive");
    }
    expect(classifyRerun(one({ status: "failed", pageFailure: true }), one({ status: "failed", pageFailure: true }), one({ status: "passed" })).direction).toBe("unclear");
  });

  it("keeps everything else inconclusive or not needed, with a reason", () => {
    expect(classifyRerun(one({ status: "passed" }), none, one({ status: "passed" })).rerun.outcome).toBe("not-needed");
    expect(classifyRerun(one(failed), one({ status: "passed" }), one({ status: "passed" })).rerun.reason).toContain("flaky");
    expect(classifyRerun(one(failed), one(failed), one(failed)).rerun.reason).toBe("Both versions fail on this build.");
    expect(classifyRerun(one({ status: "failed", pageFailure: false }), none, one({ status: "passed" })).rerun.reason).toContain("outside a locator or assertion");
    expect(classifyRerun(one({ status: "skipped" }), none, one({ status: "passed" })).rerun.reason).toContain("skipped itself");
    expect(classifyRerun(none, none, one({ status: "passed" })).rerun).toMatchObject({ outcome: "inconclusive", old: "not-run" });
    for (const result of [classifyRerun(one(failed), one(failed), one(failed)), classifyRerun(one({ status: "passed" }), none, none)]) expect(result.direction).toBeUndefined();
  });

  it("runs a weakened test's old version again after a pass, and keeps the evidence of a flaky failure", () => {
    const flaky = classifyRerun(one({ status: "passed" }), none, one({ status: "passed" }), none, one(failed));
    expect(flaky.rerun).toMatchObject({ outcome: "inconclusive", reason: expect.stringContaining("flaky"), statements: [{ pointsTo: "site" }] });
    expect(flaky.direction).toBeUndefined();
    expect(classifyRerun(one({ status: "passed" }), none, one({ status: "passed" }), none, one({ status: "passed" })).rerun).toMatchObject({ outcome: "not-needed", reason: "It also passed every repeated run." });
    expect(classifyRerun(one(failed), one({ status: "passed" }), one({ status: "passed" })).rerun.statements).toEqual([{ pointsTo: "site", statement: "Requests to allowed hosts failed: GET a/b → 500." }]);
  });

  it("lets a project where the change is needed decide over the others", () => {
    const old = new Map([["firefox", { status: "passed" } as RerunSideResult], ["chromium", failed]]);
    const result = classifyRerun(old, one(failed), new Map([["firefox", { status: "passed" }], ["chromium", { status: "passed" }]]));
    expect(result.rerun).toMatchObject({ outcome: "change-needed", project: "chromium" });
  });

  it("reads Playwright's outcome, and counts only locator and assertion errors as page failures", () => {
    expect(rerunSide("expected", "passed")).toEqual({ status: "passed" });
    expect(rerunSide("skipped", "skipped")).toEqual({ status: "skipped" });
    expect(rerunSide("unexpected", "interrupted")).toEqual({ status: "not-run" });
    expect(rerunSide("unexpected", "failed").pageFailure).toBe(false);
    const explanation: PlaywrightExplanation = { directory: "d", status: "unsupported-locator", errorKind: "expect", trace: "read", live: "absent",
      failedRequests: [{ host: "a", path: "/b", method: "GET", resourceType: "fetch", status: 503, count: 1 }] };
    expect(rerunSide("unexpected", "failed", explanation)).toEqual({ status: "failed", pageFailure: true,
      findings: [{ pointsTo: "site", statement: "Requests to allowed hosts failed: GET a/b → 503." }] });
    expect(rerunSide("unexpected", "timedOut", { ...explanation, errorKind: "other" }).pageFailure).toBe(false);
    // Real error texts: a timeout counts only when it waited on a locator.
    const read = (error: string) => explainFailedTest("d", `# Test info\n\n- Name: a.spec.ts >> t\n- Location: a.spec.ts:2:1\n\n# Error details\n\n\`\`\`\n${error}\n\`\`\`\n`);
    const timedOut = (error: string) => rerunSide("unexpected", "timedOut", read(error)).pageFailure;
    expect(timedOut('TimeoutError: page.goto: Timeout 3000ms exceeded.\nCall log:\n  - navigating to "http://127.0.0.1:1/", waiting until "load"')).toBe(false);
    expect(timedOut("Test timeout of 8000ms exceeded.")).toBe(false);
    expect(timedOut("Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Add to cart' })")).toBe(true);
    expect(timedOut("Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for locator('#total')")).toBe(true);
  });

  it("names copies beside the original with the whole name as their ending, and recognises stale ones", () => {
    expect(rerunCopyName("cart.spec.ts", "0123abcd")).toBe("agentpath-base-0123abcd-cart.spec.ts");
    expect(rerunCopyName("a.b.test.mjs", "ffffffff")).toBe("agentpath-base-ffffffff-a.b.test.mjs");
    expect(rerunCopyName("cart.ts", "0123abcd")).toBeUndefined();
    // A testMatch that selects by an ending, even one longer than .spec.ts, selects the copy too.
    expect(rerunCopyName("booking.e2e.ts", "0123abcd")).toBe("agentpath-base-0123abcd-booking.e2e.ts");
    expect(rerunCopyName("e2e.spec.ts", "0123abcd")).toBe("agentpath-base-0123abcd-e2e.spec.ts");
    expect(RERUN_COPY.test("e2e/agentpath-base-0123abcd-booking.e2e.ts")).toBe(true);
    expect(RERUN_COPY.test("agentpath-base-0123abcd-cart.spec.ts")).toBe(true);
    // The form earlier versions wrote is still found.
    expect(RERUN_COPY.test("e2e/booking.agentpath-base-0123abcd.e2e.ts")).toBe(true);
    expect(() => rerunCopyName("cart.spec.ts", "../x")).toThrow();
    expect(RERUN_COPY.test("e2e/cart.agentpath-base-0123abcd.spec.ts")).toBe(true);
    expect(RERUN_COPY.test("e2e/cart.spec.ts")).toBe(false);
  });

  it("finds serial mode and an unchanged control test", () => {
    expect(runsSerially(tokenize('test.describe.serial("a", () => {});'))).toBe(true);
    expect(runsSerially(tokenize("test.describe.configure({ mode: 'serial' });"))).toBe(true);
    expect(runsSerially(tokenize('test.describe.configure({ mode: "parallel" }); const serial = 1;'))).toBe(false);
    const read = readTests(`test.beforeEach(async () => {});
test("changed", async () => {});
test.skip("skipped", async () => {});
test("snapshot", async ({ page }) => { await expect(page).toHaveScreenshot(); });
test("runtime skip", async () => { test.skip(); });
test("control", async () => {});`);
    expect(controlTestLine(read, new Set([2]))).toBe(6);
    expect(controlTestLine(read, new Set([2, 6]))).toBeUndefined();
  });

  it("exits 1 for a needed weakening or site evidence, 3 for anything inconclusive or unread among weakened tests", () => {
    const finding = (effect: "weakens" | "changes") => ({ kind: effect === "weakens" ? "skip-added" : "target-changed", effect, detail: "d" }) as const;
    const test = (effect: "weakens" | "changes", rerun: object, direction?: string) => ({ title: ["t"], findings: [finding(effect)], rerun, ...(direction ? { direction } : {}) });
    const reportWith = (...tests: object[]) => ({ schemaVersion: 1, base: "a".repeat(40), head: "b".repeat(40), notExamined: [], rerun: { treeChanged: [], timedOut: false },
      files: [{ path: "a.spec.ts", status: "modified", unreadableTests: [], tests }], totals: { testFiles: 1, testsChanged: tests.length, weakened: 0, changed: 0, unreadable: 0, notExamined: 0 } }) as never;
    const needed = { outcome: "change-needed", old: "failed", new: "passed" };
    expect(changeNeededExit(reportWith(test("weakens", needed, "unclear")))).toBe(1);
    expect(changeNeededExit(reportWith(test("changes", needed, "site")))).toBe(1);
    expect(changeNeededExit(reportWith(test("changes", needed, "task")))).toBe(0);
    expect(changeNeededExit(reportWith(test("weakens", { outcome: "not-needed", old: "passed", new: "passed" })))).toBe(0);
    expect(changeNeededExit(reportWith(test("weakens", { outcome: "inconclusive", old: "not-run", new: "not-run" }), test("weakens", needed, "site")))).toBe(3);
    expect(changeNeededExit(reportWith(test("changes", { outcome: "inconclusive", old: "not-run", new: "not-run" })))).toBe(0);
    expect(changeNeededExit(reportWith(test("weakens", { outcome: "not-applicable", old: "absent", new: "not-run" })))).toBe(0);
    // test.only is judged without a rerun: it stops every other test in the run.
    const only = { title: ["t"], findings: [{ kind: "only-added", effect: "weakens", detail: "d" }], rerun: { outcome: "not-applicable", old: "not-run", new: "not-run" } };
    expect(changeNeededExit(reportWith(only))).toBe(1);
    // Every verdict says which rule decided it, naming the test.
    expect(changeNeededVerdict(reportWith(test("weakens", needed, "unclear"))).reason).toMatch(/^Fails: a weakened test's change was needed.*a\.spec\.ts "t"/);
    expect(changeNeededVerdict(reportWith(test("changes", needed, "site"))).reason).toMatch(/^Fails: .*points to the site \(a\.spec\.ts "t"\)/);
    // A needed change that weakens nothing and does not point to the site needs a reviewer: exit 0, or 1 with --strict.
    expect(changeNeededVerdict(reportWith(test("changes", needed, "task"))).reason).toMatch(/^Needs review \(fails only with --strict\): check this change by hand, because this build needed it \(a\.spec\.ts "t"\)/);
    expect(changeNeededVerdict(reportWith(test("changes", needed, "task")), { strict: true })).toMatchObject({ code: 1, reason: expect.stringMatching(/^Needs review: a reviewer must accept this change.*To accept: --accept "a\.spec\.ts:t"\./) });
    // A reviewer's acceptance, from the command line, takes a test out of a failing rule and is named in the reason.
    const accepted = new Set(["a.spec.ts:t"]);
    expect(changeNeededVerdict(reportWith(test("changes", needed, "task")), { strict: true, accepted })).toEqual({ code: 0, reason: 'Passes: every test change that needed a reviewer was accepted by the operator, in what audit read. Accepted by the operator: a.spec.ts "t".' });
    expect(changeNeededExit(reportWith(test("weakens", needed, "unclear")), { accepted })).toBe(0);
    expect(changeNeededExit(reportWith(test("changes", needed, "site")), { accepted: new Set(["a.spec.ts:other"]) })).toBe(1);
    expect(changeNeededExit(reportWith(only), { accepted })).toBe(1);
    expect(weakeningVerdict(reportWith(test("weakens", needed)), { accepted }).code).toBe(0);
    expect(changeNeededVerdict(reportWith()).reason).toBe("Passes: no test changed in what audit read. audit checks changes to tests, not product code.");
    // A weakened hook cannot be rerun alone: not decided until a reviewer accepts it by name.
    const hook = { title: ["[beforeEach 1]"], findings: [{ kind: "network-stubbed", effect: "weakens", detail: "d" }], rerun: { outcome: "inconclusive", old: "not-run", new: "not-run" } };
    expect(changeNeededVerdict(reportWith(hook)).reason).toMatch(/^Not decided: a hook that runs for other tests was weakened/);
    expect(changeNeededExit(reportWith(hook), { accepted: new Set(["a.spec.ts:[beforeEach 1]"]) })).toBe(0);
    // A helper cannot be rerun either: weakened, not decided; changed, it needs a reviewer like a needed change.
    const notRun = { outcome: "inconclusive", old: "not-run", new: "not-run" } as const;
    const weakHelper = { title: ["[helper Checkout.expectTotal]"], findings: [{ kind: "assertion-removed", effect: "weakens", detail: "d" }], rerun: notRun };
    expect(changeNeededVerdict(reportWith(weakHelper)).reason).toMatch(/^Not decided: a helper that tests call was weakened/);
    expect(changeNeededExit(reportWith(weakHelper), { accepted: new Set(["a.spec.ts:[helper Checkout.expectTotal]"]) })).toBe(0);
    const changedHelper = { title: ["[helper pay]"], findings: [{ kind: "target-changed", effect: "changes", detail: "d" }], rerun: notRun };
    expect(changeNeededVerdict(reportWith(changedHelper))).toMatchObject({ code: 0, reason: expect.stringMatching(/^Needs review \(fails only with --strict\): check this change by hand, because a helper that tests call changed/) });
    expect(changeNeededExit(reportWith(changedHelper), { strict: true })).toBe(1);
    expect(changeNeededExit(reportWith(changedHelper), { strict: true, accepted: new Set(["a.spec.ts:[helper pay]"]) })).toBe(0);
    expect(changeNeededVerdict(reportWith(test("weakens", { outcome: "inconclusive", old: "not-run", new: "not-run" }))).reason).toMatch(/^Not decided: the rerun of a weakened test was inconclusive/);
    expect(changeNeededVerdict(reportWith(only)).reason).toMatch(/^Fails: test\.only was added/);
    const many = reportWith(...[1, 2, 3, 4, 5].map(() => test("weakens", needed, "unclear")));
    expect(changeNeededVerdict(many).reason).toContain("; and 2 more)");
    expect(weakeningVerdict(reportWith(test("weakens", needed))).code).toBe(1);
    expect(weakeningVerdict(reportWith(test("changes", needed))).reason).toBe("Passes: no test was weakened.");
  });

  it("reviews an unneeded weakening and an undecided change, fails a flaky site failure, and fails closed on unread files with --strict", () => {
    const test = (kind: string, effect: "weakens" | "changes", rerun: object) => ({ title: ["t"], findings: [{ kind, effect, detail: "d" }], rerun });
    const reportWith = (notExamined: string[], ...tests: object[]) => ({ schemaVersion: 1, base: "a".repeat(40), head: "b".repeat(40), notExamined, rerun: { treeChanged: [], timedOut: false },
      files: [{ path: "a.spec.ts", status: "modified", unreadableTests: [], tests }], totals: { testFiles: 1, testsChanged: tests.length, weakened: 0, changed: 0, unreadable: 0, notExamined: notExamined.length } }) as never;
    const passed = { outcome: "not-needed", old: "passed", new: "skipped" };
    // A skip the build did not need stays a skip when a later change breaks what it covered.
    expect(changeNeededVerdict(reportWith([], test("skip-added", "weakens", passed)))).toMatchObject({ code: 0, reason: expect.stringMatching(/^Needs review \(fails only with --strict\).*weakened though this build did not need it/) });
    expect(changeNeededExit(reportWith([], test("skip-added", "weakens", passed)), { strict: true })).toBe(1);
    expect(changeNeededExit(reportWith([], test("skip-added", "weakens", passed)), { strict: true, accepted: new Set(["a.spec.ts:t"]) })).toBe(0);
    // An old version that failed some of the time with evidence pointing to the site fails the gate.
    const flaky = { outcome: "inconclusive", old: "passed", new: "passed", reason: "flaky", statements: [{ pointsTo: "site", statement: "GET /api/total → 500" }] };
    expect(changeNeededVerdict(reportWith([], test("retry-added", "weakens", flaky)))).toMatchObject({ code: 1, reason: expect.stringMatching(/^Fails: the old version of a weakened test failed on this build some of the time/) });
    expect(changeNeededExit(reportWith([], test("retry-added", "weakens", { ...flaky, statements: [] })))).toBe(3);
    // A changed test whose rerun decided nothing needs a reviewer too.
    expect(changeNeededExit(reportWith([], test("target-changed", "changes", { outcome: "inconclusive", old: "failed", new: "failed" })), { strict: true })).toBe(1);
    // Files near the tests that were not read: "Not checked" by default, not decided with --strict until accepted by path.
    expect(changeNeededVerdict(reportWith(["e2e/data/expected.json"]))).toEqual({ code: 0, reason: "Not checked (fails only with --strict): files the tests may depend on changed and were not read (e2e/data/expected.json). No test change that audit read was needed to pass on this build." });
    expect(changeNeededVerdict(reportWith(["e2e/data/expected.json"]), { strict: true })).toMatchObject({ code: 3, reason: expect.stringContaining('--accept "e2e/data/expected.json"') });
    // An expected value changed though the old one still passes: both pass, so the new one may accept more.
    expect(changeNeededVerdict(reportWith([], test("expected-changed", "changes", passed)), { strict: true })).toMatchObject({ code: 1, reason: expect.stringContaining("an expected value changed though the old one still passes on this build") });
    expect(changeNeededExit(reportWith([], test("target-changed", "changes", passed)), { strict: true })).toBe(0);
    expect(changeNeededVerdict(reportWith(["e2e/data/expected.json"]), { strict: true, accepted: new Set(["e2e/data/expected.json"]) })).toEqual({ code: 0, reason: "Passes: no test changed in what audit read. audit checks changes to tests, not product code. Files accepted by the operator: e2e/data/expected.json." });
  });

  it("knows which tests compare snapshot files", () => {
    const read = readTests('test("a", async ({ page }) => { await expect(page).toHaveScreenshot(); });\ntest("b", async () => {});');
    expect(usesSnapshotFiles(read, 1)).toBe(true);
    expect(usesSnapshotFiles(read, 2)).toBe(false);
  });
});

describe("turned-off tests (ledger)", () => {
  const states = (source: string) => readTests(source).tests.map((test) => [test.title.join(" > "), disabledState(test) ?? null, conditionallySkipped(test)]);

  it("reads skip, fixme and fail from declarations, groups and unconditional calls, and not from conditions or hooks", () => {
    expect(states(`test.beforeEach(async () => { test.skip(); });
test.skip("declared", async () => {});
test.fixme("fixme", async () => {});
test.fail("fails", async () => {});
test("body", async () => { test.fixme(); });
test("body true", async () => { test.skip(true, "broken"); });
test("by browser", async ({ browserName }) => { test.skip(browserName === "webkit", "flaky"); });
test("inside if", async ({ browserName }) => { if (browserName === "webkit") { test.skip(); } });
test.describe.fixme("group", () => { test("member", async () => {}); });
test.describe("runtime group", () => { test.skip(); test("member", async () => {}); });
test.describe("conditional group", () => { test.skip(({ browserName }) => browserName === "webkit"); test("member", async () => {}); });
test("plain", async () => {});`)).toEqual([
      ["[beforeEach 1]", null, false],
      ["declared", { how: "skip", scope: "test" }, false],
      ["fixme", { how: "fixme", scope: "test" }, false],
      ["fails", { how: "fail", scope: "test" }, false],
      ["body", { how: "fixme", scope: "test" }, false],
      ["body true", { how: "skip", scope: "test" }, false],
      ["by browser", null, true],
      ["inside if", null, true],
      ["group > member", { how: "fixme", scope: "group" }, false],
      ["runtime group > member", { how: "skip", scope: "group" }, false],
      ["conditional group > member", null, true],
      ["plain", null, false],
    ]);
  });

  it("reports a skip call inside an if branch as a conditional skip in audit", () => {
    expect(kinds(compare(BASE, BASE.replace("{ page }) => {", "{ page, browserName }) => {\n  if (browserName === \"webkit\") test.skip();")))).toEqual(["conditional-skip-added"]);
  });
});


describe("testMatch", () => {
  it("matches string globs as Playwright does, from a fixed grammar", () => {
    const nested = globMatcher("playwright/e2e/**/*.spec.ts")!;
    expect(nested.test("playwright/e2e/a/b.spec.ts")).toBe(true);
    expect(nested.test("playwright/e2e/b.spec.ts")).toBe(true);
    expect(nested.test("nested/playwright/e2e/b.SPEC.ts")).toBe(true);
    expect(nested.test("products/x/b.spec.ts")).toBe(false);
    expect(globMatcher("**/e2e.spec.{ts,js}")!.test("dev/e2e.spec.js")).toBe(true);
    expect(globMatcher("e2e/*.test.ts")!.test("e2e/sub/a.test.ts")).toBe(false);
    for (const refused of ["e2e/[ab].test.ts", "!e2e/*.ts", "**/{a,{b,c}}.ts", "e2e/a**.ts", "/abs/*.ts"]) expect(globMatcher(refused)).toBeUndefined();
  });

  it("reads literals only, and a regular expression only by its ending", () => {
    expect(readTestMatch("/.*\\.e2e\\.tsx?/,")!.suffixes).toEqual([".e2e.ts", ".e2e.tsx"]);
    expect(readTestMatch("['a/**/*.spec.ts', 'b/*.ui-test.ts'], baseURL: 'x'")!.globs).toHaveLength(2);
    expect(readTestMatch("process.env.MATCH,")).toBeUndefined();
    expect(readTestMatch("[\n        'tests/admin/**/*.test.{js,ts}',\n        /global\\.setup\\.ts/,\n      ],\n      use: {}")!.patterns).toEqual(["**/tests/admin/**/*.test.{js,ts}", "**/*global.setup.ts"]);
    expect(readTestMatch("/^(?!x).*$/,")).toBeUndefined();
  });

  it("narrows to what a top-level testMatch selects in the ledger, and never in audit", () => {
    const read = readTestMatch("['playwright/e2e/**/*.spec.ts']")!;
    const narrow: TestMatchScope[] = [{ config: "playwright/playwright.config.ts", dir: "", kind: "applied", read, narrows: true }];
    expect(isSelectedTestFile("playwright/e2e/a.spec.ts", narrow)).toBe(true);
    expect(isSelectedTestFile("products/x/unit.spec.ts", narrow)).toBe(false);
    expect(isTestFile("products/x/unit.spec.ts", narrow)).toBe(true);
    // A project on the default match, or another configuration over the same files, keeps the default names.
    expect(isSelectedTestFile("products/x/unit.spec.ts", [{ ...narrow[0]!, narrows: false }])).toBe(true);
    expect(isSelectedTestFile("products/x/unit.spec.ts", [...narrow, { config: "products/playwright.config.ts", dir: "products", kind: "default" }])).toBe(true);
  });
});

describe("reading Vitest and Jest tests", () => {
  const UNIT = `import { describe, expect, it, vi } from "vitest";
import { total } from "../src/cart";
describe("cart", () => {
  it("adds the prices", () => {
    expect(total([1, 2])).toBe(3);
  });
  it("is zero when empty", () => {
    expect(total([])).toBe(0);
  });
});
`;

  it("reads xit, fit, todo, fails and the Vitest conditional skips as Playwright's modifiers", () => {
    expect(kinds(compare(UNIT, UNIT.replace('it("adds the prices"', 'it.skip("adds the prices"')))).toEqual(["skip-added"]);
    expect(kinds(compare(UNIT, UNIT.replace('it("adds the prices"', 'xit("adds the prices"')))).toEqual(["skip-added"]);
    expect(kinds(compare(UNIT, UNIT.replace('describe("cart"', 'xdescribe("cart"')))).toEqual(["skip-added", "skip-added"]);
    expect(kinds(compare(UNIT, UNIT.replace('it("adds the prices"', 'fit("adds the prices"')))).toEqual(["only-added"]);
    expect(kinds(compare(UNIT, UNIT.replace('it("adds the prices"', 'it.fails("adds the prices"')))).toEqual(["fail-added"]);
    expect(kinds(compare(UNIT, UNIT.replace('it("adds the prices"', 'it.skipIf(process.env.CI)("adds the prices"')))).toEqual(["conditional-skip-added"]);
    expect(kinds(compare(UNIT, UNIT.replace('describe("cart"', 'describe.runIf(isLinux)("cart"')))).toEqual(["conditional-skip-added", "conditional-skip-added"]);
    // A test turned into a todo no longer runs; a new todo is a test not written yet.
    const todo = UNIT.replace(/  it\("adds the prices", \(\) => \{\n.*\n  \}\);/, '  it.todo("adds the prices");');
    expect(kinds(compare(UNIT, todo))).toEqual(["assertion-removed", "skip-added"]);
    expect(kinds(compare(UNIT, UNIT.replace('describe("cart", () => {', 'describe("cart", () => {\n  it.todo("rounds the total");')))).toEqual(["test-added"]);
  });

  it("reads an added mock as a weakening, in the test or in a hook that covers old tests", () => {
    const mocked = UNIT.replace("    expect(total([1, 2])).toBe(3);", '    vi.spyOn(prices, "lookup").mockReturnValue(1);\n    expect(total([1, 2])).toBe(3);');
    const found = compare(UNIT, mocked);
    expect(kinds(found)).toEqual(["mock-added"]);
    expect(found[0]!.findings[0]!.effect).toBe("weakens");
    expect(kinds(compare(UNIT, UNIT.replace('describe("cart", () => {', 'describe("cart", () => {\n  beforeEach(() => { vi.mock("../src/prices"); });')))).toEqual(["mock-added", "test-added"]);
    // A jest.fn() alone answers nothing; jest.fn().mockResolvedValue does.
    const jest = UNIT.replace('from "vitest"', 'from "@jest/globals"');
    expect(kinds(compare(jest, jest.replace("    expect(total([]))", "    const fetch = jest.fn();\n    expect(total([]))")))).toEqual(["body-changed"]);
    expect(kinds(compare(jest, jest.replace("    expect(total([]))", "    const fetch = jest.fn().mockResolvedValue({ ok: true });\n    expect(total([]))")))).toEqual(["mock-added"]);
  });

  it("reads a test.each row's title as standing for several tests, and retry options as retries", () => {
    const each = UNIT.replace('  it("is zero when empty", () => {\n    expect(total([])).toBe(0);\n  });', '  it.each([[[], 0], [[2], 2]])("totals %j as %i", (items, sum) => {\n    expect(total(items)).toBe(sum);\n  });');
    const read = readTests(each);
    expect(read.tests.map((test) => test.title)).toEqual([["cart", "adds the prices"]]);
    expect(read.parameterised.map((test) => test.title)).toEqual([["cart", '"totals %j as %i"']]);
    expect(readTests(each.replace("it.each([[[], 0], [[2], 2]])", "it.each`\n  items | sum\n  ${[]} | ${0}\n`")).parameterised).toHaveLength(1);
    expect(kinds(compare(UNIT, UNIT.replace('it("adds the prices", ()', 'it("adds the prices", { retry: 3 }, ()')))).toEqual(["retry-added"]);
    expect(kinds(compare(UNIT, UNIT.replace('describe("cart", () => {', 'describe("cart", () => {\n  jest.retryTimes(2);')))).toEqual(["retry-added", "retry-added"]);
  });
});
