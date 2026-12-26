/**
 * The merge gate's engine without a browser: reading and comparing test source, product changes and rerun outcomes.
 * Nothing here loads Playwright, so `audit` and `ledger` run where no browser is installed. Reading Playwright's own
 * output is in `./explain.js`, which a rerun loads only when it runs.
 */
export { changedValues, valueLiterals, compareParameterised, compareSupport, compareTest, compareTestFiles, isHelper, readSupport, relativeReferences, aliasReferences, configSelection, isHook, selectionChanges, conditionallySkipped, isParameterised, disabledState, matchBrackets, MAX_SOURCE_BYTES, plainText, readTests, runsSerially, controlTestLine, tokenize, UnreadableSource, usesSnapshotFiles } from "./test-changes.js";
export type { DisabledState, ReadSupport, ReadTests, TestUnit, Token } from "./test-changes.js";
export { matchProductValues, parseUnifiedDiff } from "./product-changes.js";
export type { ProductHunk, ProductMatch } from "./product-changes.js";
export { classifyRerun, RERUN_COPY, rerunCopyName, rerunSide } from "./test-change-rerun.js";
export type { RerunSideResult } from "./test-change-rerun.js";
export type { PlaywrightExplanation, PlaywrightLocator } from "./playwright-results.js";
