import { z } from "zod";

const shortText = z.string().max(2000);
const sha = z.string().regex(/^[0-9a-f]{40,64}$/);

/** How a test is turned off: test.skip / test.fixme (not run) or test.fail (run, and passes only when it fails). */
export const disabledHowSchema = z.enum(["skip", "fixme", "fail"]);
export type DisabledHow = z.infer<typeof disabledHowSchema>;

/** One commit on the first-parent history, as far as the ledger reports it. Commit text is repository-provided. */
export const ledgerCommitSchema = z.strictObject({
  commit: sha,
  /** The committer date, ISO 8601, as git records it. */
  date: z.string().max(64),
  /** The first line of the commit message, control characters replaced. Untrusted. */
  subject: shortText,
  /** The commit's author is a bot account, or a co-author trailer names a bot or noreply address. */
  automated: z.boolean(),
  /** The commit message mentions flakiness ("flaky", "flake", "flakey", "flakiness"). */
  saysFlaky: z.boolean(),
});
export type LedgerCommit = z.infer<typeof ledgerCommitSchema>;

/** A test turned off at head. */
export const disabledTestSchema = z.strictObject({
  path: shortText,
  line: z.int().positive(),
  title: z.array(shortText).min(1).max(64),
  how: disabledHowSchema,
  /** "group" when the modifier comes from an enclosing describe or a group-level call, not the test itself. */
  scope: z.enum(["test", "group"]),
  /** The commit that turned it off, when the history read shows one. */
  since: ledgerCommitSchema.optional(),
  /**
   * `since` added the test already turned off: a new or copied file, a new test, or a renamed test whose body also
   * changed. An earlier commit, not paired with this one, may have turned it off.
   */
  appearedOff: z.boolean().optional(),
  /** Days from `since` to the head commit, by committer dates. */
  ageDays: z.int().min(0).optional(),
});
export type DisabledTest = z.infer<typeof disabledTestSchema>;

/** A test that was turned off and later turned back on, both inside the window. */
export const reenabledTestSchema = z.strictObject({
  path: shortText,
  title: z.array(shortText).min(1).max(64),
  how: disabledHowSchema,
  disabled: ledgerCommitSchema,
  /** `disabled` added the test already turned off, so it may have been off before (see appearedOff). */
  disabledAppeared: z.boolean().optional(),
  enabled: ledgerCommitSchema,
  days: z.int().min(0),
  /** Files outside the test suite that the re-enabling commit changed: product code changed with the re-enable. */
  productFiles: z.int().min(0),
});
export type ReenabledTest = z.infer<typeof reenabledTestSchema>;

export const ledgerReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  head: sha,
  /** History events are reported from this date (ISO 8601) to the head commit's date. */
  since: z.string().max(64),
  /**
   * The suite directories read, from each playwright.config.*'s literal testDir (or its directory). Empty when paths
   * were given or the repository has no configuration: then every *.spec.* and *.test.* file in scope is read.
   */
  suites: z.array(shortText).max(200),
  disabled: z.array(disabledTestSchema).max(5000),
  reenabled: z.array(reenabledTestSchema).max(5000),
  /** Files or history the ledger could not read, with the reason. Untrusted paths. */
  unreadable: z.array(z.strictObject({ path: shortText, reason: shortText })).max(5000),
  totals: z.strictObject({
    testFiles: z.int().min(0),
    tests: z.int().min(0),
    disabled: z.int().min(0),
    /** Tests with a conditional skip or fixme (for example, a browser-specific skip). Counted, not listed. */
    conditional: z.int().min(0),
    /** Turning-off commits that say flaky, or come from a bot or agent. A commit that only added the test already off is not counted. */
    disabledSaysFlaky: z.int().min(0),
    disabledAutomated: z.int().min(0),
    /** Disabled tests whose turning-off commit the history read does not show. */
    disabledSinceUnknown: z.int().min(0),
    /** Disabled tests whose `since` commit added them already turned off (`appearedOff`). Optional: reports written before it was added lack it. */
    disabledAppearedOff: z.int().min(0).optional(),
    reenabled: z.int().min(0),
    reenabledWithProduct: z.int().min(0),
    unreadable: z.int().min(0),
  }),
});
export type LedgerReport = z.infer<typeof ledgerReportSchema>;
