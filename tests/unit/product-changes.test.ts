import { describe, expect, it } from "vitest";
import type { AuditReport, AuditedTest } from "../../packages/contracts/dist/index.js";
import { acceptableNames, changeNeededVerdict, ownAcceptNames } from "../../packages/cli/dist/audit.js";
import { changedValues, compareTestFiles, matchProductValues, parseUnifiedDiff, readTests, valueLiterals } from "../../packages/core/dist/index.js";

const wrap = (body: string) => `import { test, expect } from "@playwright/test";\ntest("total", async ({ page }) => {\n  await page.goto("/checkout");\n${body}\n});\n`;
const unit = (body: string) => readTests(wrap(body)).tests[0]!;
const diff = (path: string, start: number, removed: string[], added: string[]) =>
  `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -${start},${removed.length} +${start},${added.length} @@\n${removed.map((line) => `-${line}`).join("\n")}${removed.length ? "\n" : ""}${added.map((line) => `+${line}`).join("\n")}\n`;

describe("changed values", () => {
  it("reads assertion values and locator names, never typed values", () => {
    const values = valueLiterals(unit(`  await page.getByLabel("Email").fill("secret@example.test");\n  await page.getByRole("button", { name: "Place order" }).click();\n  await expect(page.getByTestId("total")).toHaveText("Total 12");\n  await expect(page.getByRole("listitem")).toHaveCount(3);`));
    expect(values).toEqual(expect.arrayContaining(["Total 12", "3", "Email", "Place order"]));
    expect(values).not.toContain("secret@example.test");
    // A value built at run time is not a literal: neither its template pieces nor the strings joined to it count.
    expect(valueLiterals(unit("  await expect(page.getByTestId(\"total\")).toHaveText(`Total ${total}`);\n  await expect(page.getByTestId(\"tax\")).toHaveText(\"Tax \" + tax);"))).toEqual([]);
  });

  it("lists what the new version asks for that the old did not, and the reverse", () => {
    expect(changedValues(unit(`  await expect(page.getByTestId("total")).toHaveText("Total 10");`), unit(`  await expect(page.getByTestId("total")).toHaveText("Total 12");`)))
      .toEqual({ removed: ["Total 10"], added: ["Total 12"] });
    const [test] = compareTestFiles(readTests(wrap(`  await expect(page.getByTestId("total")).toHaveText("Total 10");`)), readTests(wrap(`  await expect(page.getByTestId("total")).toHaveText("Total 12");`)));
    expect(test?.values).toEqual({ removed: ["Total 10"], added: ["Total 12"] });
  });
});

describe("product changes", () => {
  it("reads hunks with their added line numbers, including new and deleted files", () => {
    const text = diff("server.mjs", 23, ["  <button>Add to cart</button>"], ["  <button>Add to basket</button>"])
      + "diff --git a/new.js b/new.js\nnew file mode 100644\n--- /dev/null\n+++ b/new.js\n@@ -0,0 +1,2 @@\n+a\n+b\n"
      + "diff --git a/old.js b/old.js\ndeleted file mode 100644\n--- a/old.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n"
      + "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n";
    expect(parseUnifiedDiff(text)).toEqual([
      { path: "server.mjs", removed: ["  <button>Add to cart</button>"], added: [{ line: 23, text: "  <button>Add to basket</button>" }] },
      { path: "new.js", removed: [], added: [{ line: 1, text: "a" }, { line: 2, text: "b" }] },
      { path: "old.js", removed: ["gone"], added: [] },
    ]);
  });

  it("finds a renamed label as a literal, and a typo the same way: a match is not intent", () => {
    const rename = parseUnifiedDiff(diff("server.mjs", 23, ["<button>Add to cart</button>"], ["<button>Add to basket</button>"]));
    expect(matchProductValues({ removed: ["Add to cart"], added: ["Add to basket"] }, rename)).toEqual({ match: "literal", path: "server.mjs", line: 23 });
    const typo = parseUnifiedDiff(diff("server.mjs", 23, ["<button>Add to cart</button>"], ["<button>Add to crat</button>"]));
    expect(matchProductValues({ removed: ["Add to cart"], added: ["Add to crat"] }, typo)).toEqual({ match: "literal", path: "server.mjs", line: 23 });
  });

  it("finds the part of a value that changed beside the old part, and nothing for a computed value", () => {
    const price = parseUnifiedDiff(diff("server.mjs", 5, ["return res.end(JSON.stringify({ total: 10 }));"], ["return res.end(JSON.stringify({ total: 12 }));"]));
    expect(matchProductValues({ removed: ["Total 10"], added: ["Total 12"] }, price)).toEqual({ match: "pieces", path: "server.mjs", line: 5 });
    const computed = parseUnifiedDiff(diff("server.mjs", 5, ["return res.end(JSON.stringify({ total: 10 }));"], ["return res.end(JSON.stringify({ total: 10 + 2 }));"]));
    expect(matchProductValues({ removed: ["Total 10"], added: ["Total 12"] }, computed)).toEqual({ match: "none" });
    // A short number needs the old number gone from the same hunk: "12" alone on some added line is not enough.
    const elsewhere = parseUnifiedDiff(diff("styles.css", 3, ["margin: 4px;"], ["margin: 12px;"]));
    expect(matchProductValues({ removed: ["Total 10"], added: ["Total 12"] }, elsewhere)).toEqual({ match: "none" });
    expect(matchProductValues({ removed: [], added: ["3"] }, price)).toEqual({ match: "none" });
    expect(matchProductValues({ removed: ["Total 10"], added: [] }, price)).toEqual({ match: "no-literal" });
  });

  it("looks for the specific new words of a value that only adds words", () => {
    const status = parseUnifiedDiff(diff("server.mjs", 30, ['textContent = count + (count === 1 ? " item" : " items");'], ['textContent = count + (count === 1 ? " item in your cart" : " items");']));
    expect(matchProductValues({ removed: ["1 item"], added: ["1 item in your cart"] }, status)).toEqual({ match: "pieces", path: "server.mjs", line: 30 });
    expect(matchProductValues({ removed: ["1 item"], added: ["1 item in it"] }, status)).toEqual({ match: "none" });
  });

  it("matches whole words only", () => {
    const hunks = parseUnifiedDiff(diff("server.mjs", 5, ["total: 10"], ["total: 120"]));
    expect(matchProductValues({ removed: ["Total 10"], added: ["Total 12"] }, hunks)).toEqual({ match: "none" });
  });
});

describe("the gate's words", () => {
  const report = (test: AuditedTest, productChanges: AuditReport["productChanges"]): AuditReport => ({
    schemaVersion: 1, base: "a".repeat(40), head: "b".repeat(40), notExamined: [], productChanges,
    files: [{ path: "e2e/shop.spec.mjs", status: "modified", unreadableTests: [], tests: [test] }],
    totals: { testFiles: 1, testsChanged: 1, weakened: 0, changed: 1, unreadable: 0, notExamined: 0 },
  });
  const needed = (product: AuditedTest["product"]): AuditedTest => ({
    title: ["shows the order total"], findings: [{ kind: "expected-changed", effect: "changes", detail: "changed" }],
    rerun: { outcome: "change-needed", old: "failed", new: "passed" }, direction: "unclear", digest: "0123456789ab",
    values: { removed: ["Total 10"], added: ["Total 12"] }, ...(product ? { product } : {}),
  });

  it("names where the new value is, or that nothing holds it, and never changes the exit code", () => {
    const none = report(needed({ match: "none" }), { files: 1, read: true });
    const literal = report(needed({ match: "literal", path: "server.mjs", line: 23 }), { files: 1, read: true });
    for (const strict of [false, true]) {
      const [a, b] = [changeNeededVerdict(none, { strict }), changeNeededVerdict(literal, { strict })];
      expect(a.code).toBe(strict ? 1 : 0);
      expect(b.code).toBe(a.code);
      expect(a.reason).toContain("no changed product line holds its new value");
      expect(b.reason).toContain("its new value is on an added product line (server.mjs:23)");
      expect(b.reason).toContain("not that the change was intended");
    }
    expect(changeNeededVerdict(report(needed(undefined), { files: 0, read: true })).reason).toContain("changes no product file");
    expect(changeNeededVerdict(report(needed(undefined), { files: 3000, read: false })).reason).toContain("too large to compare");
    expect(changeNeededVerdict(report(needed(undefined), undefined)).reason).not.toContain("product");
  });

  it("lists every pinned name a reviewer could accept, leaving out accepted ones and .only", () => {
    const only: AuditedTest = { title: ["focused"], findings: [{ kind: "only-added", effect: "weakens", detail: "only" }], digest: "aaaaaaaaaaaa" };
    const passing: AuditedTest = { title: ["unchanged need"], findings: [{ kind: "assertion-added", effect: "neutral", detail: "added" }], rerun: { outcome: "not-needed", old: "passed", new: "passed" }, digest: "bbbbbbbbbbbb" };
    const full: AuditReport = {
      ...report(needed({ match: "none" }), { files: 1, read: true }),
      notExamined: ["e2e/data/expected.json"], fileDigests: { "e2e/data/expected.json": "cccccccccccc", "playwright.config.ts": "dddddddddddd" },
    };
    full.files = [...full.files, { path: "e2e/other.spec.mjs", status: "modified", unreadableTests: [], tests: [only, passing] },
      { path: "playwright.config.ts", status: "modified", unreadable: "Not read: retries changed.", unreadableTests: [], tests: [] }];
    expect(acceptableNames(full)).toEqual(["playwright.config.ts@dddddddddddd", "e2e/shop.spec.mjs:shows the order total@0123456789ab", "e2e/data/expected.json@cccccccccccc"]);
    expect(acceptableNames(full, { accepted: new Set(["e2e/shop.spec.mjs:shows the order total@0123456789ab"]) })).toEqual(["playwright.config.ts@dddddddddddd", "e2e/data/expected.json@cccccccccccc"]);
  });

  // One approval meant for a routine rename must not clear a weakening: a stub in a helper, a negation, a loosened value.
  it("leaves every weakening to its own acceptance, and names what an acceptance cleared", () => {
    const stub: AuditedTest = {
      title: ["[helper page]"], findings: [{ kind: "network-stubbed", effect: "weakens", detail: "stubbed" }],
      rerun: { outcome: "inconclusive", old: "not-run", new: "not-run", reason: "A helper cannot be rerun on its own." }, digest: "eeeeeeeeeeee",
    };
    const negated: AuditedTest = {
      title: ["adds an item"], findings: [{ kind: "negation-added", effect: "weakens", detail: "negated" }],
      rerun: { outcome: "not-needed", old: "passed", new: "passed" }, digest: "ffffffffffff",
    };
    const full = report(needed({ match: "literal", path: "server.mjs", line: 23 }), { files: 1, read: true });
    full.files = [...full.files, { path: "e2e/fixtures.mjs", status: "added", unreadableTests: [], tests: [stub] },
      { path: "e2e/cart.spec.mjs", status: "modified", unreadableTests: [], tests: [negated] }];
    const listed = acceptableNames(full, { strict: true });
    expect(listed).toEqual(expect.arrayContaining(["e2e/fixtures.mjs:[helper page]@eeeeeeeeeeee", "e2e/cart.spec.mjs:adds an item@ffffffffffff", "e2e/shop.spec.mjs:shows the order total@0123456789ab"]));
    expect(ownAcceptNames(full, { strict: true }).sort()).toEqual(["e2e/cart.spec.mjs:adds an item@ffffffffffff", "e2e/fixtures.mjs:[helper page]@eeeeeeeeeeee"]);
    const all = new Set(listed);
    const verdict = changeNeededVerdict(full, { strict: true, accepted: all });
    expect(verdict.code).toBe(0);
    expect(verdict.reason).toContain("was accepted by the operator");
    expect(verdict.reason).toContain("[helper page]");
    expect(verdict.reason).not.toContain("no test change was needed");
  });
});
