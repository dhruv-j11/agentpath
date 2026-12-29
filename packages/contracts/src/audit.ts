import { z } from "zod";

/** The kinds of test change `agentpath audit` reports, fixed in docs/audit.md before any measurement. */
export const testChangeKindSchema = z.enum([
  "skip-added", "fixme-added", "conditional-skip-added", "fail-added", "only-added", "test-removed",
  "assertion-removed", "assertion-soft", "assertion-made-conditional", "first-added", "action-removed",
  "expected-changed", "negation-changed", "target-changed", "timeout-raised", "action-added",
  "test-added", "assertion-added",
  // Added on 5 December 2026, after the table was fixed (docs/audit.md).
  "target-message-key",
  // Added on 5 December 2026 from newcomer reviews, after the table was fixed (docs/audit.md).
  "network-stubbed", "expected-loosened", "body-changed", "init-script-added",
  // Added on 6 December 2026 from newcomer reviews, after the table was fixed (docs/audit.md).
  "retry-added", "page-edited",
  // Added on 7 December 2026 from a newcomer review, after the table was fixed (docs/audit.md).
  "negation-added",
  // Added on 29 December 2026 from a hand-check of real pull requests, after the table was fixed (docs/audit.md).
  "assertion-retargeted", "navigation-changed",
  // Added on 29 December 2026 with the reading of Vitest and Jest tests, after the table was fixed (docs/audit.md).
  "mock-added",
]);
export type TestChangeKind = z.infer<typeof testChangeKindSchema>;

export const testChangeEffectSchema = z.enum(["weakens", "changes", "neutral"]);
export type TestChangeEffect = z.infer<typeof testChangeEffectSchema>;

const WEAKENS = new Set<TestChangeKind>([
  "skip-added", "fixme-added", "conditional-skip-added", "fail-added", "only-added", "test-removed",
  "assertion-removed", "assertion-made-conditional", "first-added", "action-removed", "target-message-key",
  "network-stubbed", "expected-loosened", "init-script-added", "retry-added", "page-edited", "negation-added",
  "assertion-retargeted", "navigation-changed", "mock-added",
]);
const CHANGES = new Set<TestChangeKind>(["expected-changed", "negation-changed", "assertion-soft", "target-changed", "timeout-raised", "action-added", "body-changed"]);

export function testChangeEffect(kind: TestChangeKind): TestChangeEffect {
  return WEAKENS.has(kind) ? "weakens" : CHANGES.has(kind) ? "changes" : "neutral";
}

const shortText = z.string().max(2000);

export const testChangeFindingSchema = z.strictObject({
  kind: testChangeKindSchema,
  effect: testChangeEffectSchema,
  /** One plain sentence. Quoted values come from the repository and are untrusted. */
  detail: shortText,
  baseLine: z.int().positive().optional(),
  headLine: z.int().positive().optional(),
});
export type TestChangeFinding = z.infer<typeof testChangeFindingSchema>;

/** One version of a test in a rerun on the head build: "absent" when that version does not exist. */
export const rerunSideSchema = z.enum(["passed", "failed", "skipped", "not-run", "absent"]);
export type RerunSide = z.infer<typeof rerunSideSchema>;

/**
 * `agentpath audit --rerun`: the base version of a flagged test, run against the head build next to the head version.
 * - change-needed: the old version failed at a locator or assertion, again on a second run, and the new version
 *   passed; or it was skipped or is gone while an unchanged test of the same old file passed in the same run. The
 *   change is what makes the test pass on this build.
 * - not-needed: the old version still passes on this build.
 * - inconclusive: anything else, with a reason (both fail, a failure outside a locator or assertion, a flaky
 *   result, not run).
 * - not-applicable: there is no old version (a new test).
 */
export const testRerunSchema = z.strictObject({
  outcome: z.enum(["change-needed", "not-needed", "inconclusive", "not-applicable"]),
  old: rerunSideSchema,
  new: rerunSideSchema,
  /** The Playwright project the outcome comes from, when the configuration names one. */
  project: shortText.optional(),
  reason: shortText.optional(),
  /** What explain's engine read from the old version's failure. Page-provided text is quoted and untrusted. */
  statements: z.array(z.strictObject({ pointsTo: z.enum(["task", "site", "unclear"]), statement: shortText })).max(20).optional(),
});
export type TestRerun = z.infer<typeof testRerunSchema>;

export const auditedTestSchema = z.strictObject({
  /** The describe path and title, or a hook label such as "[beforeEach 1]". */
  title: z.array(shortText).min(1).max(64),
  baseLine: z.int().positive().optional(),
  headLine: z.int().positive().optional(),
  findings: z.array(testChangeFindingSchema).max(500),
  /**
   * Where the old test's failure on the new build points, from explain's engine. Set only with a rerun whose
   * outcome is change-needed; never inferred from source.
   */
  direction: z.enum(["task", "site", "unclear"]).optional(),
  /** Present only with `--rerun`. */
  rerun: testRerunSchema.optional(),
  /**
   * A short digest of this change (both versions' titles, modifiers and code). `--accept "<file>:<title>@<digest>"`
   * accepts only this change. Optional: reports from before this field have none.
   */
  digest: z.string().regex(/^[0-9a-f]{12}$/).optional(),
  /**
   * The literal values the new version asks for that the old did not (`added`), and the reverse (`removed`): expected
   * values of assertions and names in locators, never typed values. Quoted from the repository and untrusted.
   * Optional: added in December 2026, and absent when no literal value changed.
   */
  values: z.strictObject({ removed: z.array(shortText).max(20), added: z.array(shortText).max(20) }).optional(),
  /**
   * Where the pull request's product changes hold the new values (docs/audit.md, "Product changes"). Evidence for a
   * reviewer, never a verdict: no exit code depends on it. Optional: absent when the product changes were not compared.
   */
  product: z.discriminatedUnion("match", [
    z.strictObject({ match: z.enum(["literal", "pieces"]), path: shortText, line: z.int().positive() }),
    z.strictObject({ match: z.enum(["none", "no-literal"]) }),
  ]).optional(),
});
export type AuditedTest = z.infer<typeof auditedTestSchema>;

export const auditedFileSchema = z.strictObject({
  path: shortText,
  previousPath: shortText.optional(),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  /**
   * Set for a Vitest or Jest test file read with `audit --unit`: compared from source like a Playwright test, never
   * rerun. Optional: absent for Playwright tests and in reports from before December 2026.
   */
  runner: z.enum(["vitest", "jest"]).optional(),
  /** Set when the file, at base or head, could not be read or was past a listing limit; then tests lists only what was read. */
  unreadable: shortText.optional(),
  /** Tests whose titles are not literals, by line, at base or head. */
  unreadableTests: z.array(z.strictObject({ side: z.enum(["base", "head"]), line: z.int().positive() })).max(2000),
  tests: z.array(auditedTestSchema).max(2000),
});
export type AuditedFile = z.infer<typeof auditedFileSchema>;

export const auditReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The merge base of --base and --head: where head left base. */
  base: z.string().regex(/^[0-9a-f]{40,64}$/),
  head: z.string().regex(/^[0-9a-f]{40,64}$/),
  files: z.array(auditedFileSchema).max(5000),
  /** Changed files near the tests that were not read: data files, snapshots, assets, playwright.config.* and similar. */
  notExamined: z.array(shortText).max(5000),
  /**
   * The head blob of each changed file a reviewer can accept by path (not examined, a configuration, a package
   * manifest), as 12 hex digits, or "deleted". `--accept "<path>@<digest>"` accepts only that version. Optional: reports
   * from before this field have none.
   */
  fileDigests: z.record(shortText, z.string().regex(/^(?:[0-9a-f]{12}|deleted)$/)).optional(),
  /**
   * Changed files named as tests that import another test runner (vitest, Jest, mocha, node:test and the like) and no
   * Playwright module on every side that exists: base and head. Listed, never read, and never counted by a gate. With
   * `audit --unit`, Vitest and Jest files are read instead and not listed here.
   * Optional: reports from before this field have none.
   */
  otherRunner: z.array(shortText).max(5000).optional(),
  /**
   * With paths given: changed test files outside them, other runners' files left out. Listed, never read or gated, so
   * a path that leaves out a suite shows. Optional: absent without paths or when there are none.
   */
  outsidePaths: z.array(shortText).max(5000).optional(),
  /**
   * The pull request's product changes, which changed test values are compared with: changed files that are not tests,
   * helpers, data near the tests, configurations or lockfiles. `read` is false when they were past the bound (2000
   * files or 8 MiB of diff) or git could not show them. Optional: reports from before December 2026 have none.
   */
  productChanges: z.strictObject({ files: z.int().min(0), read: z.boolean() }).optional(),
  /** Present only with `--rerun`: facts about the rerun as a whole. */
  rerun: z.strictObject({
    /** Paths whose git status differed after the rerun. Each one makes --fail-on-change-needed exit 3. */
    treeChanged: z.array(shortText).max(200),
    timedOut: z.boolean(),
  }).optional(),
  totals: z.strictObject({
    /** Changed test files, including any past the listing limit. */
    testFiles: z.int().min(0),
    testsChanged: z.int().min(0),
    weakened: z.int().min(0),
    changed: z.int().min(0),
    /** Files and tests not read, including changed test files past the listing limit. */
    unreadable: z.int().min(0),
    /** All changed files near the tests that were not read; `notExamined` lists at most 5000. */
    notExamined: z.int().min(0),
    /** All changed test files of another runner; `otherRunner` lists at most 5000. Optional, as that list is. */
    otherRunner: z.int().min(0).optional(),
    /** All changed test files outside the paths given; `outsidePaths` lists at most 5000. */
    outsidePaths: z.int().min(0).optional(),
  }),
});
export type AuditReport = z.infer<typeof auditReportSchema>;
