import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  explainFailedTest, matchesInSnapshot, parseErrorContext, parseFailedLocator, readZipEntries, traceFailedRequests, unnamedFieldBesideText,
} from "../../packages/core/dist/playwright-results.js";

const context = (error: string, snapshot: string) => `# Instructions

- Following Playwright test failed.

# Test info

- Name: cart.spec.ts >> checkout
- Location: cart.spec.ts:4:1

# Error details

\`\`\`
${error}
\`\`\`

# Page snapshot

\`\`\`yaml
${snapshot}
\`\`\`

# Test source

\`\`\`ts
  1 | test('checkout', async ({ page }) => {});
\`\`\`
`;

const timeout = (locator: string) => `TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for ${locator}\n`;

/** A minimal zip archive with deflated entries, as Playwright writes trace.zip. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text));
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(text.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(text.length, 24); central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const resource = (url: string, status: number, type = "fetch", extra: Record<string, unknown> = {}) => JSON.stringify({
  type: "resource-snapshot", snapshot: { request: { method: "GET", url }, response: { status, ...extra }, _resourceType: type },
});

describe("Playwright error-context.md", () => {
  it("reads the test, location, error and page snapshot", () => {
    const parsed = parseErrorContext(context(timeout("getByRole('button', { name: 'Log in' })"), '- button "Sign in" [ref=e5]'));
    expect(parsed).toMatchObject({ test: "cart.spec.ts >> checkout", location: "cart.spec.ts:4:1", snapshot: '- button "Sign in" [ref=e5]' });
    expect(parsed.error).toContain("waiting for getByRole");
  });

  it("joins several error blocks, so a test-timeout death still names its locator", () => {
    const markdown = context("Test timeout of 2000ms exceeded.\n```\n\n```\nError: locator.click: Test timeout of 2000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Log in' })", "- button \"Sign in\"");
    expect(parseFailedLocator(parseErrorContext(markdown).error!).locator).toEqual({ by: "role", role: "button", name: "Log in", exact: false });
  });

  it("takes the snapshot a failed expect() writes inside the error details", () => {
    const markdown = `# Test info\n\n- Name: t\n\n# Error details\n\n\`\`\`\nError: expect(locator).toBeVisible() failed\n\nLocator: getByRole('textbox', { name: 'What need to be done?' })\n\`\`\`\n\n\`\`\`yaml\n- textbox "What needs to be done?"\n\`\`\`\n\n# Test source\n`;
    const parsed = parseErrorContext(markdown);
    expect(parsed.snapshot).toBe('- textbox "What needs to be done?"');
    expect(parsed.error).not.toContain("textbox \"What");
    expect(explainFailedTest("t", markdown).suggestedLocators).toEqual(["getByRole('textbox', { name: 'What needs to be done?', exact: true })"]);
  });

  it("finds fenced blocks as the old pattern did, in linear time on crafted input", () => {
    // The pattern parseErrorContext used before: it backtracked quadratically on many unclosed fences.
    const pattern = /```([a-z]*)\n([\s\S]*?)\n```/g;
    const expected = (body: string) => [...body.matchAll(pattern)];
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pieces = ["```", "`", "\n", "a", "yaml", "X", " ", "\n```", "```\n", "b"];
    for (let round = 0; round < 2000; round++) {
      const body = Array.from({ length: Math.floor(random() * 24) }, () => pieces[Math.floor(random() * pieces.length)]).join("");
      const old = expected(body);
      const parsed = parseErrorContext(`\n# Error details\n${body}`);
      const errors = old.filter((match) => match[1] !== "yaml").map((match) => match[2]);
      expect(parsed.error, body).toBe(errors.length ? errors.join("\n") : undefined);
    }
    const crafted = `\n# Error details\n${"```\na".repeat(400_000)}\n# Page snapshot\n${"```\na".repeat(400_000)}`;
    const started = performance.now();
    expect(parseErrorContext(crafted)).toMatchObject({ error: undefined, snapshot: undefined });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("parses page-level role and label locators and refuses every other form", () => {
    expect(parseFailedLocator(timeout("getByRole('button', { name: 'It\\'s done', exact: true })")).locator)
      .toEqual({ by: "role", role: "button", name: "It's done", exact: true });
    expect(parseFailedLocator(timeout("getByLabel('Email', { exact: true })")).locator).toEqual({ by: "label", label: "Email", exact: true });
    expect(parseFailedLocator("Locator: getByRole('link', { name: 'Docs' })\nExpected: visible").locator).toMatchObject({ role: "link", name: "Docs" });
    for (const unsupported of [
      "locator('#cart').getByRole('button', { name: 'Pay' })",
      "getByRole('button', { name: /pay/i })",
      "getByRole('button', { name: 'Pay' }).first()",
      "getByText('Pay')",
      "getByRole('listitem')",
      "getByRole('marquee', { name: 'News' })",
    ]) {
      const parsed = parseFailedLocator(timeout(unsupported));
      expect(parsed.locator, unsupported).toBeUndefined();
      expect(parsed.reason).toBeTruthy();
    }
    expect(parseFailedLocator("Error: page.goto: net::ERR_CONNECTION_REFUSED").reason).toBe("The error text names no locator.");
  });

  it("applies Playwright's matching rule: substring and case-insensitive unless exact", () => {
    const snapshot = '- button "Sign in now" [ref=e1]\n- textbox "Email address" [ref=e2]';
    expect(matchesInSnapshot({ by: "role", role: "button", name: "sign in", exact: false }, snapshot)).toBe(true);
    expect(matchesInSnapshot({ by: "role", role: "button", name: "sign in", exact: true }, snapshot)).toBe(false);
    expect(matchesInSnapshot({ by: "role", role: "link", name: "Sign in now", exact: false }, snapshot)).toBe(false);
    expect(matchesInSnapshot({ by: "label", label: "Email", exact: false }, snapshot)).toBe(true);
    expect(matchesInSnapshot({ by: "label", label: "Email", exact: false }, '- heading "Email settings" [level=2]')).toBe(false);
    // A labelled <output> is found by its label too, so a value mismatch there is not a near match.
    expect(matchesInSnapshot({ by: "label", label: "Total", exact: false }, '- status "Order total": 12 items [ref=e3]')).toBe(true);
  });
});

describe("explaining a failed Playwright test", () => {
  it("suggests a close name as a Playwright locator that is never applied", () => {
    const result = explainFailedTest("cart-checkout", context(timeout("getByRole('button', { name: 'Proceed to checkot' })"),
      '- heading "Cart" [level=1]\n- button "Proceed to checkout" [ref=e3]'));
    expect(result).toMatchObject({ status: "explained", presentInSnapshot: false, trace: "absent" });
    expect(result.suggestedLocators).toEqual(["getByRole('button', { name: 'Proceed to checkout', exact: true })"]);
    expect(result.guidance?.findings.map((finding) => finding.pointsTo)).toEqual(["task"]);
  });

  it("does not suggest another record whose name differs by an identifier", () => {
    const result = explainFailedTest("invoices", context(timeout("getByRole('button', { name: 'Pay INV-1187', exact: true })"),
      '- button "Pay INV-1181"\n- button "Pay INV-1188"'));
    expect(result.suggestedLocators).toBeUndefined();
    expect(result.guidance?.findings[0]?.statement).toMatch(/different record/);
  });

  it("states a target present in the snapshot as a fact and offers no rename", () => {
    const result = explainFailedTest("slow", context(timeout("getByRole('button', { name: 'Checkout' })"), '- button "Checkout" [ref=e7]'));
    expect(result).toMatchObject({ status: "explained", presentInSnapshot: true });
    expect(result.nearMatches).toBeUndefined();
    expect(result.suggestedLocators).toBeUndefined();
  });

  it("reads failed requests on the test's own page hosts from trace.zip and withholds suggestions on a server error", () => {
    const network = [
      resource("http://shop.test/cart", 200, "document"),
      resource("http://shop.test/api/cart?session=secret", 500),
      resource("http://shop.test/api/cart?session=other", 500),
      resource("http://ads.example/pixel", 404, "image"),
      resource("http://shop.test/api/stream", -1, "fetch", { _failureText: "net::ERR_FAILED" }),
      resource("http://shop.test/api/poll", -1, "fetch", { _failureText: "net::ERR_ABORTED" }),
      resource("http://shop.test/api/pending", -1, "fetch"),
      resource("http://shop.test/app.js", 500, "script", { _failureText: "net::ERR_ABORTED" }),
    ].join("\n");
    const trace = zip({ "test.trace": '{"version":10,"type":"context-options"}', "0-trace.network": network });
    expect([...readZipEntries(trace, (name) => name.endsWith(".network")).keys()]).toEqual(["0-trace.network"]);
    expect(traceFailedRequests(trace)).toEqual([
      { host: "shop.test", path: "/api/cart", method: "GET", resourceType: "fetch", status: 500, count: 2 },
      { host: "shop.test", path: "/api/stream", method: "GET", resourceType: "fetch", failure: "network", count: 1 },
      { host: "shop.test", path: "/app.js", method: "GET", resourceType: "script", status: 500, count: 1 },
    ]);
    const result = explainFailedTest("cart", context(timeout("getByRole('button', { name: 'Proceed to checkot' })"),
      '- button "Proceed to checkout"'), trace);
    expect(result.trace).toBe("read");
    expect(result.guidance?.findings.some((finding) => finding.pointsTo === "site")).toBe(true);
    expect(result.suggestedLocators).toBeUndefined();
  });

  it("reads the network log of a Playwright 1.61 trace (format 8), whose entries have the same fields", () => {
    const network = [resource("http://shop.test/", 200, "document"), resource("http://shop.test/static/index.js", 404, "script", { _failureText: "net::ERR_ABORTED" })].join("\n");
    const trace = zip({ "test.trace": '{"version":8,"type":"context-options","origin":"testRunner"}', "0-trace.network": network });
    expect(traceFailedRequests(trace)).toEqual([{ host: "shop.test", path: "/static/index.js", method: "GET", resourceType: "script", status: 404, count: 1 }]);
  });

  it("reports an unreadable trace and missing error details instead of guessing", () => {
    const newer = zip({ "test.trace": '{"version":11}', "0-trace.network": resource("http://shop.test/api", 500) });
    expect(explainFailedTest("x", context(timeout("getByRole('button', { name: 'Pay' })"), ""), newer).trace).toBe("unreadable");
    const unchecked = zip({ "test.trace": '{"version":9}', "0-trace.network": resource("http://shop.test/api", 500) });
    expect(explainFailedTest("x", context(timeout("getByRole('button', { name: 'Pay' })"), ""), unchecked).trace).toBe("unreadable");
    expect(explainFailedTest("x", context(timeout("getByRole('button', { name: 'Pay' })"), ""), Buffer.from("not a zip")).trace).toBe("unreadable");
    expect(explainFailedTest("x", "# Test info\n\n- Name: t\n").status).toBe("unreadable");
  });

  it("points to the site when the label text sits beside a field with no accessible name", () => {
    const page = "- main [ref=e2]:\n  - heading \"Sign in\" [level=1] [ref=e3]\n  - text: Email\n  - textbox [ref=e4]\n  - button \"Sign in\" [ref=e5]";
    const result = explainFailedTest("x", context("Error: locator.fill: Test timeout of 8000ms exceeded.\nCall log:\n  - waiting for getByLabel('Email')\n", page));
    expect(result.guidance?.findings[0]).toMatchObject({ pointsTo: "site" });
    expect(result.guidance?.findings[0]!.statement).toContain("no accessible name");
    expect(result.suggestedLocators).toBeUndefined();
    // A checkbox's text comes after it.
    expect(unnamedFieldBesideText("I accept the terms", false, "- checkbox [ref=e1]\n- text: I accept the terms")).toBe(true);
    // Not when the field has a name, the text differs, the text is only part of a longer one, or they are at different depths.
    expect(unnamedFieldBesideText("Email", false, "- text: Email\n- textbox \"Email\" [ref=e4]")).toBe(false);
    expect(unnamedFieldBesideText("Email", false, "- text: Phone\n- textbox [ref=e4]")).toBe(false);
    expect(unnamedFieldBesideText("Email", false, "- text: Email or phone\n- textbox [ref=e4]")).toBe(false);
    expect(unnamedFieldBesideText("Email", false, "- text: Email\n- group:\n  - textbox [ref=e4]")).toBe(false);
    expect(unnamedFieldBesideText("Email", false, "- textbox [ref=e4]\n- text: Email")).toBe(false);
    expect(unnamedFieldBesideText("Email", true, "- text: email\n- textbox [ref=e4]")).toBe(false);
    // A field whose name is present elsewhere on the page is present: no finding.
    const named = explainFailedTest("x", context(timeout("getByLabel('Email')"), "- text: Email\n- textbox \"Email\" [ref=e4]"));
    expect(named.guidance?.findings.some((finding) => finding.pointsTo === "site")).toBe(false);
  });
});
