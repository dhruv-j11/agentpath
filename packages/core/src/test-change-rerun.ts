// Classification for `agentpath audit --rerun` (docs/audit.md). Pure: the CLI runs Playwright and passes the results in.
import { evidenceDirection, failedRequestFindings } from "@agentpath/contracts";
import type { GuidanceFinding, TestRerun } from "@agentpath/contracts";
import type { PlaywrightExplanation } from "./playwright-results.js";
import { plainText } from "./test-changes.js";

/** One version of a test in one Playwright project. */
export interface RerunSideResult {
  status: "passed" | "failed" | "skipped" | "not-run";
  /** The failure was at a locator or an assertion on a page, as explain's engine read it. */
  pageFailure?: boolean;
  findings?: GuidanceFinding[];
}

const STATEMENT_LIMIT = 2000;
const TEST_FILE = /^(.*?)(\.(?:spec|test)\.(?:ts|mts|cts|js|mjs|cjs))$/;
/**
 * The name of a copy written by a rerun. A file with this shape left in a checkout is stale. The second form is the
 * one earlier versions wrote ("cart.agentpath-base-<token>.spec.ts"), still recognised so an old copy is not missed.
 */
export const RERUN_COPY = /(?:^|\/)agentpath-base-[0-9a-f]{8}-[^/]*\.[cm]?[jt]sx?$|\.agentpath-base-[0-9a-f]{8}\.[^/]*[cm]?[jt]sx?$/;

/**
 * The copy's file name: beside the original, with the token in front, so the whole original name stays its ending.
 * A testMatch that selects by an ending ("*.spec.ts", "*e2e.spec.ts", /.*\.e2e\.ts/) then selects the copy too:
 * "e2e.spec.ts" becomes "agentpath-base-<token>-e2e.spec.ts". Only a name with a test ending is copied.
 */
export function rerunCopyName(fileName: string, token: string): string | undefined {
  if (!/^[0-9a-f]{8}$/.test(token)) throw new Error("A copy token is eight hexadecimal digits.");
  if (!TEST_FILE.test(fileName) && !/^[^.]+\..*\.[cm]?[jt]sx?$/.test(fileName)) return undefined;
  return `agentpath-base-${token}-${fileName}`;
}

/** A side's result from Playwright's JSON outcome and, for a failure, explain's reading of it. */
export function rerunSide(outcome: string, lastStatus: string, explanation?: PlaywrightExplanation): RerunSideResult {
  if (outcome === "skipped") return { status: "skipped" };
  if (outcome === "expected") return { status: lastStatus === "skipped" ? "skipped" : "passed" };
  if (outcome !== "unexpected" || lastStatus === "interrupted") return { status: "not-run" };
  // A timeout counts only when it waited on a locator: a slow navigation or a hung helper has none.
  const pageFailure = explanation !== undefined && explanation.status !== "unreadable"
    && (explanation.errorKind === "strict" || explanation.errorKind === "expect"
      || (explanation.errorKind === "missing" && explanation.status !== "no-locator"));
  // Without guidance (a locator explain does not read), the failed requests still say what the trace recorded.
  const findings = explanation?.guidance?.findings ?? failedRequestFindings(explanation?.failedRequests ?? []);
  return { status: "failed", pageFailure, ...(findings.length ? { findings } : {}) };
}

type ProjectResults = ReadonlyMap<string, RerunSideResult>;

const statementsOf = (side: RerunSideResult | undefined) => (side?.findings ?? []).slice(0, 20).map((finding) => {
  const statement = plainText(finding.statement);
  return { pointsTo: finding.pointsTo, statement: statement.length > STATEMENT_LIMIT ? `${statement.slice(0, STATEMENT_LIMIT - 1)}…` : statement };
});

function classifyProject(old: RerunSideResult, confirm: RerunSideResult | undefined, head: RerunSideResult | "absent" | undefined, control: RerunSideResult | undefined, repeat: RerunSideResult | undefined): Omit<TestRerun, "project"> {
  const newSide = head === "absent" ? "absent" : head?.status ?? "not-run";
  const base = { old: old.status, new: newSide } as const;
  if (old.status === "passed") {
    // A weakened test's old version is run again when it passes: a failure the product shows only some of the time
    // can pass once. The failure's evidence is kept, so the gate can see where it points.
    if (repeat?.status === "failed" && repeat.pageFailure) {
      const statements = statementsOf(repeat);
      return { outcome: "inconclusive", ...base, reason: "The old version passed, then failed in a repeated run on this build: a flaky result.", ...(statements.length ? { statements } : {}) };
    }
    return { outcome: "not-needed", ...base, ...(repeat?.status === "passed" ? { reason: "It also passed every repeated run." } : {}) };
  }
  if (old.status !== "failed") return { outcome: "inconclusive", ...base, reason: `The old version ${old.status === "skipped" ? "skipped itself" : "did not run"} on this build.` };
  if (!old.pageFailure) {
    return { outcome: "inconclusive", ...base, reason: "The old version failed outside a locator or assertion, for example while loading the page or in a helper that changed." };
  }
  if (confirm?.status !== "failed" || !confirm.pageFailure) {
    const statements = confirm?.status === "passed" ? statementsOf(old) : [];
    return { outcome: "inconclusive", ...base, reason: confirm?.status === "passed" ? "The old version failed once, then passed: a flaky result." : "The old version's failure could not be confirmed by a second run.", ...(statements.length ? { statements } : {}) };
  }
  if (newSide === "failed") return { outcome: "inconclusive", ...base, reason: "Both versions fail on this build." };
  if (newSide === "not-run") return { outcome: "inconclusive", ...base, reason: "The new version did not run." };
  // A skipped or removed new version shows nothing about this run's environment; an unchanged test must.
  if (newSide !== "passed" && control?.status !== "passed") {
    return { outcome: "inconclusive", ...base, reason: "The new version is skipped or gone, and no unchanged test of the same file passed from the same copy, so the old failure may come from the environment (sign-in, setup, test order) rather than the build." };
  }
  const statements = statementsOf(old);
  return { outcome: "change-needed", ...base, ...(statements.length ? { statements } : {}) };
}

/**
 * The rerun outcome of one flagged test across Playwright projects. `control` is an unchanged test of the same old
 * file, run from the same copy: when the new version is skipped or gone, it must pass for the change to be needed. A project where the change is needed decides;
 * otherwise an inconclusive project; otherwise the old version passed everywhere. Returns the direction for a
 * change-needed outcome, by the same rule as `watch`.
 */
export function classifyRerun(old: ProjectResults, confirm: ProjectResults, head: ProjectResults | "absent", control: ProjectResults = new Map(), repeat: ProjectResults = new Map()):
  { rerun: TestRerun; direction?: GuidanceFinding["pointsTo"] } {
  if (!old.size) {
    return { rerun: { outcome: "inconclusive", old: "not-run", new: head === "absent" ? "absent" : "not-run",
      reason: "Playwright did not run the old version. Its testMatch, testIgnore or --project may exclude the copy." } };
  }
  const per = [...old].map(([project, result]) => ({
    project, ...classifyProject(result, confirm.get(project), head === "absent" ? "absent" : head.get(project), control.get(project), repeat.get(project)),
  }));
  const chosen = per.find((entry) => entry.outcome === "change-needed") ?? per.find((entry) => entry.outcome === "inconclusive") ?? per[0]!;
  const { project, ...rest } = chosen;
  const rerun: TestRerun = { ...rest, ...(project ? { project: plainText(project).slice(0, 200) } : {}) };
  return rerun.outcome === "change-needed" ? { rerun, direction: evidenceDirection(rerun.statements ?? []) } : { rerun };
}
