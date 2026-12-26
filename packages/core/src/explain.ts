/**
 * Reading Playwright's own output offline (explain, the reporter and a rerun) and a failed test's open page (the
 * fixture). These load Playwright's error classes, so the gate's commands import them only when they need them.
 */
export { explainFailedTest, explainPlaywrightResults, matchesInSnapshot, parseErrorContext, parseFailedLocator, readLiveFinding, readZipEntries, traceFailedRequests } from "./playwright-results.js";
export type { PlaywrightExplanation, PlaywrightLocator } from "./playwright-results.js";
export { comparableTarget, failedLocatorLine, observeLiveFailure, parseLocatorChain, valueTarget, watchFailedRequests } from "./playwright-live.js";
export type { ChainStep } from "./playwright-live.js";
