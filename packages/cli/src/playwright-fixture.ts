import { writeFile } from "node:fs/promises";
import { PLAYWRIGHT_LIVE_VERSION } from "@agentpath/contracts";
import type { LiveFinding } from "@agentpath/contracts";
import { observeLiveFailure, watchFailedRequests } from "@agentpath/core/explain";
import type { Page } from "playwright";

/**
 * The AgentPath Playwright fixture. It wraps the project's own `test`, so the project keeps its Playwright
 * version and no second copy of the test runner is loaded:
 *
 *   import { test as base } from "@playwright/test";
 *   import { withAgentPath } from "agentpath/playwright-fixture";
 *   export const test = withAgentPath(base);
 *
 * When a test fails, the fixture reads the still-open page without acting: it rebuilds the failed locator step
 * by step, searches near matches in the scope that resolved, lists labels that label no control, and repeats the
 * failed lookup. It writes what it saw to `agentpath-live.json` in the test's output directory, where
 * `agentpath explain` and the AgentPath reporter read it. It never changes a result and does nothing for a test
 * that passed.
 *
 * It reads the page in one of three places:
 * - Playwright's own `page`, when that fixture is torn down (after `afterEach` hooks);
 * - a page the test opened itself (`browser.newPage()`, `browser.newContext()`), just before the test's own code
 *   closes it or its context, when the test has already failed;
 * - a page the test opened itself that is still open when the test's fixtures are torn down.
 * The last two run inside the test's own code or teardown, so each reading is bounded by the time that is surely
 * left in the test's timeout (8 s at most) and skipped when that is under 1.5 s.
 */
type FixtureInfo = {
  status?: string; expectedStatus: string; errors: { message?: string }[]; outputPath: (...segments: string[]) => string;
  timeout?: number; project?: { use?: { testIdAttribute?: string } };
};
type Extendable<T> = { extend: (fixtures: Record<string, unknown>) => T };
type Requests = () => ReturnType<ReturnType<typeof watchFailedRequests>>;
type ContextLike = { pages: () => Page[]; on: (event: "page", listener: (page: Page) => void) => unknown; close: (...args: unknown[]) => Promise<void> };
type BrowserLike = { newContext: (...args: unknown[]) => Promise<ContextLike> };

/** One test in this worker; Playwright runs a worker's tests one at a time. */
type CurrentTest = { info: FixtureInfo; started: number; pages: Set<Page>; written: boolean; skippedForTime?: boolean };
let current: CurrentTest | undefined;
/** Pages observed already, so a `test` wrapped twice (a shared fixtures file and a spec file) observes once. */
const observed = new WeakSet<Page>();
/** Request watchers for the pages the fixture tracks. */
const watchers = new WeakMap<Page, Requests>();
/**
 * Pages opened outside any test (in `beforeAll`) and still open, so a test also knows the pages it may use from
 * before it started. A page an earlier test left open is not counted for later tests.
 */
const suitePages = new Set<Page>();
const patched = new WeakSet<object>();

/**
 * Playwright gives `afterEach` hooks and fixture teardown their own time slot, equal to the test's timeout, once the
 * test body has ended (checked on 1.61.1 and 1.65.1). A reading can also run inside the body, when a soft assertion
 * has already failed the test. The fixture cannot see which slot it is in or when that slot began, so it assumes the
 * earliest start: the test's own start, or for a test that timed out, one timeout after it. That never overstates
 * the time left, whether the test's code is in its body or its hooks, or has spent part of a hook before closing.
 */
const RESERVE_MS = 2_000;
const MIN_BUDGET_MS = 1_500;
const DEFAULT_BUDGET_MS = 8_000;

const failedStatus = (status: string | undefined): status is "failed" | "timedOut" | "interrupted" =>
  status === "failed" || status === "timedOut" || status === "interrupted";
const testFailed = (test: CurrentTest | undefined): test is CurrentTest & { info: { status: "failed" | "timedOut" | "interrupted" } } =>
  Boolean(test && test.info.expectedStatus === "passed" && failedStatus(test.info.status));

/** The budget for a reading inside the test's own code or teardown, or undefined when too little time is left. */
function budgetLeft(test: CurrentTest): number | undefined {
  const timeout = test.info.timeout ?? 0;
  if (!timeout) return DEFAULT_BUDGET_MS; // no test timeout
  const elapsed = Date.now() - test.started;
  const inSlot = test.info.status === "timedOut" ? elapsed - timeout : elapsed;
  const budget = Math.min(DEFAULT_BUDGET_MS, timeout - inSlot - RESERVE_MS);
  return budget < MIN_BUDGET_MS ? undefined : budget;
}

async function write(test: CurrentTest, finding: LiveFinding): Promise<void> {
  test.written = true;
  await writeFile(test.info.outputPath("agentpath-live.json"), `${JSON.stringify(finding, null, 2)}\n`);
}

/** Reads one page for the current, failed test, once per test. Never throws. */
async function observe(page: Page, observedAt: "page-close" | "test-teardown"): Promise<void> {
  const test = current;
  try {
    if (!testFailed(test) || test.written || observed.has(page) || page.isClosed()) return;
    const budgetMs = budgetLeft(test);
    if (budgetMs === undefined) { test.skippedForTime = true; return; }
    observed.add(page);
    const testIdAttribute = test.info.project?.use?.testIdAttribute;
    const finding = await observeLiveFailure(page, test.info.status, test.info.errors.map((error) => error.message ?? ""), watchers.get(page) ?? (() => []),
      { budgetMs, observedAt, otherPages: test.pages.size > 1, ...(typeof testIdAttribute === "string" ? { testIdAttribute } : {}) });
    await write(test, finding);
  } catch {
    // The fixture must never change a test's result; without a record, explain reads Playwright's files alone.
  }
}

function track(page: Page): void {
  try {
    if (current) current.pages.add(page);
    if (watchers.has(page)) return;
    let requests: Requests = () => [];
    try { requests = watchFailedRequests(page); } catch { /* observation is optional */ }
    watchers.set(page, requests);
    if (!current) {
      suitePages.add(page);
      page.once("close", () => suitePages.delete(page));
    }
    // The test's own afterEach usually closes the page it opened; read it first if the test has failed.
    const close = page.close.bind(page);
    page.close = async (...args: Parameters<Page["close"]>) => {
      await observe(page, "page-close");
      return close(...args);
    };
  } catch { /* untracked */ }
}

function trackContext(context: ContextLike): void {
  try {
    if (patched.has(context)) return;
    patched.add(context);
    for (const page of context.pages()) track(page);
    context.on("page", track);
    const close = context.close.bind(context);
    context.close = async (...args: unknown[]) => {
      for (const page of context.pages()) await observe(page, "page-close");
      return close(...args);
    };
  } catch { /* untracked */ }
}

/** Tracks the contexts and pages a test opens itself. `browser.newPage()` opens its page through `newContext`. */
function trackBrowser(browser: BrowserLike): void {
  try {
    if (patched.has(browser)) return;
    patched.add(browser);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args: unknown[]) => {
      const context = await newContext(...args);
      trackContext(context);
      return context;
    };
  } catch { /* untracked */ }
}

export function withAgentPath<T extends Extendable<T>>(test: T): T {
  return test.extend({
    // Worker-scoped and lazy: a test that never asks for a browser does not start one because of the fixture.
    browser: [async ({ browser }: { browser: BrowserLike }, use: (browser: BrowserLike) => Promise<void>) => {
      trackBrowser(browser);
      await use(browser);
    }, { scope: "worker" }],
    // Automatic and without dependencies, so every test is known to the fixture and nothing extra is started.
    agentpathTest: [async ({}, use: (value: undefined) => Promise<void>, testInfo: FixtureInfo) => {
      const test: CurrentTest = { info: testInfo, started: Date.now(), pages: new Set(suitePages), written: false };
      current = test;
      try {
        await use(undefined);
        // Fixtures are torn down in reverse order, so Playwright's own page has been read by now.
        if (testFailed(test)) {
          for (const page of test.pages) if (!page.isClosed()) await observe(page, "test-teardown");
          if (!test.written) {
            await write(test, {
              version: PLAYWRIGHT_LIVE_VERSION, observedAt: "test-teardown", status: test.info.status, noPage: true,
              reason: test.skippedForTime
                ? "A page was open, but too little of the test's timeout was left to read it."
                : "The fixture found no open page of this test to read.",
              lateCheck: { outcome: "not-run", reason: "No page was read." },
            });
          }
        }
      } catch {
        // Never changes a result.
      } finally {
        if (current === test) current = undefined;
      }
    }, { auto: true }],
    page: async ({ page }: { page: Page }, use: (page: Page) => Promise<void>, testInfo: FixtureInfo) => {
      track(page);
      // A locator on a popup or second page fails with the same error text; this page must then not be compared.
      let otherPages = false;
      try {
        otherPages = page.context().pages().length > 1;
        page.context().on("page", () => { otherPages = true; });
      } catch { /* assume one page */ }
      await use(page);
      const test = current;
      const status = testInfo.status;
      if (testInfo.expectedStatus !== "passed" || !failedStatus(status)) return;
      try {
        if (page.isClosed() || observed.has(page) || test?.written) return;
        observed.add(page);
        const testIdAttribute = testInfo.project?.use?.testIdAttribute;
        const finding = await observeLiveFailure(page, status, testInfo.errors.map((error) => error.message ?? ""), watchers.get(page) ?? (() => []),
          { otherPages: otherPages || (test?.pages.size ?? 1) > 1, ...(typeof testIdAttribute === "string" ? { testIdAttribute } : {}) });
        if (test) await write(test, finding);
        else await writeFile(testInfo.outputPath("agentpath-live.json"), `${JSON.stringify(finding, null, 2)}\n`);
      } catch {
        // The fixture must never change a test's result; without a record, explain reads Playwright's files alone.
      }
    },
  });
}
