import { describe, expect, it } from "vitest";
import { comparableTarget, failedLocatorLine, parseLocatorChain } from "../../packages/core/dist/playwright-live.js";
import { explainFailedTest, readLiveFinding } from "../../packages/core/dist/playwright-results.js";

const context = (error: string) => `# Test info\n\n- Name: repos.spec.ts >> archive\n- Location: repos.spec.ts:4:1\n\n# Error details\n\n\`\`\`\n${error}\n\`\`\`\n`;
const steps = (text: string) => {
  const parsed = parseLocatorChain(text);
  if ("reason" in parsed) throw new Error(parsed.reason);
  return parsed.steps;
};

describe("parseLocatorChain", () => {
  it("reads the chains Playwright prints, step by step, as literals", () => {
    expect(steps("locator('#settings').getByRole('button', { name: 'Save', exact: true }).first()").map((step) => [step.method, step.args, step.code])).toEqual([
      ["locator", ["#settings"], "locator('#settings')"],
      ["getByRole", ["button", { name: "Save", exact: true }], "getByRole('button', { name: 'Save', exact: true })"],
      ["first", [], "first()"],
    ]);
    expect(steps("getByPlaceholder('Search repos…')")[0]!.args).toEqual(["Search repos…"]);
    expect(steps("locator('.ui.list > .item').filter({ hasText: 'Done' }).nth(2)").map((step) => step.method)).toEqual(["locator", "filter", "nth"]);
    expect(steps("locator('iframe.markup').contentFrame().locator('svg')").map((step) => step.method)).toEqual(["locator", "contentFrame", "locator"]);
    expect(steps("getByTestId('relative-time-now')")[0]!.args).toEqual(["relative-time-now"]);
  });

  it("reads escapes and regular expressions without evaluating anything", () => {
    expect(steps(String.raw`getByText('It\'s done')`)[0]!.args).toEqual(["It's done"]);
    expect(steps(String.raw`locator('input[name="repo_name"]')`)[0]!.args).toEqual(['input[name="repo_name"]']);
    const [regex] = steps(String.raw`getByRole('link', { name: /^Issues \(\d+\)$/i })`)[0]!.args.slice(1) as [{ name: RegExp }];
    expect(regex.name).toBeInstanceOf(RegExp);
    expect(regex.name.flags).toBe("i");
    expect(regex.name.test("issues (12)")).toBe(true);
    // Code-looking text inside a string is only text.
    expect(steps("getByText('${process.exit(1)}')")[0]!.args).toEqual(["${process.exit(1)}"]);
  });

  it("refuses what it does not rebuild instead of guessing", () => {
    for (const text of [
      "locator('.row').filter({ has: locator('.ok') })",
      "getByRole('button').and(getByTitle('Save'))",
      "getByRole('button').or(getByText('Save'))",
      "frameLocator('#f').locator('a')",
      "getByRole('button', { name: 'Save' }).evaluate(() => 1)",
      "getByRole('button', { name: 'Save'",
      "getByText('unterminated)",
      "locator(window.secret)",
      `event "response"`,
      "first()".repeat(1) + ".last()".repeat(12),
      "x".repeat(2_001),
    ]) {
      expect("reason" in parseLocatorChain(text), text).toBe(true);
    }
  });

  it("compares only role targets with a string name and label targets with a string", () => {
    expect(comparableTarget(steps("getByRole('button', { name: 'Save' })")[0]!)).toEqual({ by: "role", role: "button", name: "Save", exact: false });
    expect(comparableTarget(steps("getByLabel('Email', { exact: true })")[0]!)).toEqual({ by: "label", label: "Email", exact: true });
    for (const text of ["getByRole('button', { name: /Save/ })", "getByRole('button')", "getByRole('img', { name: 'Logo' })",
      "getByRole('button', { name: 'Save', pressed: true })", "getByPlaceholder('Title')", "locator('#save')", "getByText('Save')"]) {
      expect(comparableTarget(steps(text)[0]!), text).toBeUndefined();
    }
  });
});

describe("failedLocatorLine", () => {
  it("tells a missing element from a strict-mode failure and an element that resolved", () => {
    expect(failedLocatorLine("TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Svae' })\n"))
      .toEqual({ line: "getByRole('button', { name: 'Svae' })", action: "click", missing: true, strict: false, timeoutMs: 1500 });
    expect(failedLocatorLine("Error: expect(locator).toBeVisible() failed\n\nLocator: getByLabel('Email')\nExpected: visible\nTimeout: 5000ms\nError: element(s) not found\n"))
      .toMatchObject({ line: "getByLabel('Email')", action: "expect", missing: true, timeoutMs: 5000 });
    expect(failedLocatorLine("Error: locator.click: Error: strict mode violation: getByRole('button') resolved to 2 elements:\n  - waiting for getByRole('button')\n"))
      .toMatchObject({ missing: false, strict: true });
    // The element was found but never became clickable: not missing, so the late check does not repeat a lookup.
    expect(failedLocatorLine("TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Save' })\n    - locator resolved to <button disabled>Save</button>\n  - element is not enabled\n"))
      .toMatchObject({ missing: false });
    expect(failedLocatorLine("Test timeout of 30000ms exceeded.")).toEqual({ missing: false, strict: false });
  });
});

describe("explain with the fixture's record", () => {
  const error = "TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator('#alpha').getByRole('button', { name: 'Strr' })\n";
  const record = {
    version: "agentpath-live/1", observedAt: "page-teardown", status: "failed", action: "click",
    chain: { text: "locator('#alpha').getByRole('button', { name: 'Strr' })", steps: [{ code: "locator('#alpha')", count: 1 }, { code: "getByRole('button', { name: 'Strr' })", count: 0 }], stoppedAt: 1 },
    target: { by: "role", role: "button", name: "Strr", exact: false },
    nearMatches: [{ role: "button", name: "Star", relation: "similar-name" }],
    lateCheck: { outcome: "still-failing", windowMs: 2000 },
  };

  it("explains a chained locator the file reader alone refuses, and suggests the fix inside its scope", () => {
    const result = explainFailedTest("archive", context(error), undefined, readLiveFinding(JSON.stringify(record)));
    expect(result).toMatchObject({ status: "explained", live: "read", suggestedLocators: ["locator('#alpha').getByRole('button', { name: 'Star', exact: true })"] });
    expect(result.guidance!.findings.map((finding) => finding.pointsTo)).toEqual(["unclear", "unclear", "task"]);
    expect(explainFailedTest("archive", context(error))).toMatchObject({ status: "unsupported-locator", live: "absent" });
  });

  it("suggests nothing when the fixture saw the site fail", () => {
    const failedRequests = [{ host: "127.0.0.1:3000", path: "/assets/index.js", method: "GET", resourceType: "script", status: 404, count: 1 }];
    const result = explainFailedTest("archive", context(error), undefined, readLiveFinding(JSON.stringify({ ...record, failedRequests })));
    expect(result.suggestedLocators).toBeUndefined();
    expect(result.guidance!.findings.some((finding) => finding.pointsTo === "site")).toBe(true);
  });

  it("does not let a control that cannot stand in for the action be suggested", () => {
    const fill = { ...record, action: "fill", nearMatches: [{ role: "button", name: "Star", relation: "same-name-other-role" }],
      target: { by: "role", role: "textbox", name: "Star", exact: false } };
    expect(explainFailedTest("archive", context(error), undefined, readLiveFinding(JSON.stringify(fill))).suggestedLocators).toBeUndefined();
  });

  it("treats a record that does not parse as unreadable, never as evidence", () => {
    for (const text of ["{", JSON.stringify({ ...record, version: "agentpath-live/9" }), JSON.stringify({ ...record, extra: true }),
      JSON.stringify({ ...record, nearMatches: Array(6).fill(record.nearMatches[0]) })]) {
      expect(readLiveFinding(text)).toBe("unreadable");
      expect(explainFailedTest("archive", context(error), undefined, readLiveFinding(text))).toMatchObject({ status: "unsupported-locator", live: "unreadable" });
    }
  });

  it("states that the fixture found no page, and explains from Playwright's files alone", () => {
    const noPage = { version: "agentpath-live/1", observedAt: "test-teardown", status: "failed", noPage: true,
      reason: "The fixture found no open page of this test to read.", lateCheck: { outcome: "not-run", reason: "No page was read." } };
    const simple = "TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Strr' })\n";
    const result = explainFailedTest("archive", `${context(simple)}\n# Page snapshot\n\n\`\`\`yaml\n- button "Star"\n\`\`\`\n`, undefined, readLiveFinding(JSON.stringify(noPage)));
    expect(result).toMatchObject({ status: "explained", live: "no-page", liveReason: noPage.reason, lateCheck: { outcome: "not-run" } });
    expect(result.suggestedLocators).toEqual(["getByRole('button', { name: 'Star', exact: true })"]);
    // Readers accept the three places a page is read, and nothing else.
    for (const observedAt of ["page-close", "test-teardown"]) expect(readLiveFinding(JSON.stringify({ ...record, observedAt }))).not.toBe("unreadable");
    expect(readLiveFinding(JSON.stringify({ ...record, observedAt: "afterEach" }))).toBe("unreadable");
  });

  it("uses the fixture's list of labels that label nothing when the test timed out before a locator was known", () => {
    const timedOut = { version: "agentpath-live/1", observedAt: "page-teardown", status: "timedOut",
      reason: "The test timed out; Playwright reports the pending locator only after the page is closed.",
      lateCheck: { outcome: "not-run", reason: "No locator was known while the page was open." }, detachedLabels: ["Email address"] };
    const markdown = context("Test timeout of 30000ms exceeded.\n```\n\n```\nError: locator.fill: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByLabel('Email address')\n");
    const result = explainFailedTest("signup", markdown, undefined, readLiveFinding(JSON.stringify(timedOut)));
    expect(result).toMatchObject({ status: "explained", live: "read", lateCheck: { outcome: "not-run" } });
    expect(result.guidance!.findings[0]).toMatchObject({ pointsTo: "site" });
    expect(result.suggestedLocators).toBeUndefined();
  });
});

describe("a misspelled scope", () => {
  it("is compared as a scope, not as the control the test clicks", () => {
    const error = "TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByRole('navigation', { name: 'Dfeault workflows' }).getByRole('link', { name: 'Item added' })\n";
    const record = {
      version: "agentpath-live/1", observedAt: "page-teardown", status: "failed", action: "click",
      chain: { text: "getByRole('navigation', { name: 'Dfeault workflows' }).getByRole('link', { name: 'Item added' })",
        steps: [{ code: "getByRole('navigation', { name: 'Dfeault workflows' })", count: 0 }, { code: "getByRole('link', { name: 'Item added' })", count: 0 }], stoppedAt: 0 },
      target: { by: "role", role: "navigation", name: "Dfeault workflows", exact: false },
      nearMatches: [{ role: "navigation", name: "Default workflows", relation: "similar-name" }, { role: "link", name: "Default workflows", relation: "same-name-other-role" }],
    };
    const result = explainFailedTest("workflows", context(error), undefined, readLiveFinding(JSON.stringify(record)));
    // The navigation can stand in for the navigation; a link cannot stand in for a scope that is not a widget.
    expect(result.suggestedLocators).toEqual(["getByRole('navigation', { name: 'Default workflows', exact: true }).getByRole('link', { name: 'Item added' })"]);
  });
});
