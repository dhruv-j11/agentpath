import { z } from "zod";
import { browserObservationsSchema } from "./local.js";
import { NEAR_MATCH_LIMIT, nearMatchSchema } from "./run.js";
import { semanticRoleSchema } from "./task.js";

/**
 * What the AgentPath Playwright fixture observed on the live page when a test failed, written as
 * `agentpath-live.json` in the test's output directory, next to Playwright's `error-context.md`. It is read
 * by `agentpath explain` and the reporter as untrusted data: anything that does not parse is ignored.
 */
export const PLAYWRIGHT_LIVE_VERSION = "agentpath-live/1";
export const LIVE_STEP_LIMIT = 12;
export const LIVE_LABEL_LIMIT = 20;
const name = z.string().min(1).max(160);
const count = z.int().min(0).max(100_000);

export const liveFindingSchema = z.strictObject({
  version: z.literal(PLAYWRIGHT_LIVE_VERSION),
  /**
   * Where the fixture read the page. "page-teardown": Playwright's own `page`, as it is torn down after the test and
   * its afterEach hooks. "page-close": a page the test opened itself, just before the test's own code closed it
   * or its context. "test-teardown": a page the test opened itself and left open, as the test's fixtures are torn
   * down, or no page at all (`noPage`). Added values are read as unreadable by builds that predate them.
   */
  observedAt: z.enum(["page-teardown", "page-close", "test-teardown"]),
  /** The fixture ran for the failed test but found no open page of the test to read. */
  noPage: z.literal(true).optional(),
  /** Playwright's status for the test. */
  status: z.enum(["failed", "timedOut", "interrupted"]),
  /** The failed action as Playwright named it (`click`, `fill`, `expect`), when the error says. */
  action: z.string().min(1).max(32).optional(),
  /**
   * The failed locator as Playwright printed it, rebuilt step by step on the live page. Each step's count is the
   * number of elements the chain matched up to and including that step. Absent when the error names no locator
   * (a test timeout reports the pending locator only after the page is gone) or the chain is not supported.
   */
  chain: z.strictObject({
    text: z.string().min(1).max(2_000),
    steps: z.array(z.strictObject({ code: z.string().min(1).max(1_000), count: count.optional() })).min(1).max(LIVE_STEP_LIMIT),
    /** Index of the first step that matched nothing; absent when every step matched. */
    stoppedAt: z.int().min(0).max(LIVE_STEP_LIMIT - 1).optional(),
  }).optional(),
  /** The test opened more than one page, so the error cannot say which page the locator ran on. Nothing is compared. */
  otherPages: z.literal(true).optional(),
  /** Why the chain could not be rebuilt. */
  reason: z.string().min(1).max(300).optional(),
  /** The step that matched nothing, when it is a getByRole with a string name or a getByLabel with a string. */
  target: z.discriminatedUnion("by", [
    z.strictObject({ by: z.literal("role"), role: semanticRoleSchema, name, exact: z.boolean() }),
    z.strictObject({ by: z.literal("label"), label: name, exact: z.boolean() }),
  ]).optional(),
  /**
   * For a step that names a value rather than a role or label (`getByPlaceholder`, `getByTestId`, `getByTitle`,
   * `getByAltText`, `getByText` with a string), the requested value and values in the resolved scope that resemble it.
   */
  valueTarget: z.strictObject({
    method: z.enum(["getByPlaceholder", "getByTestId", "getByTitle", "getByAltText", "getByText"]),
    value: name,
    exact: z.boolean(),
  }).optional(),
  similarValues: z.array(z.strictObject({ value: name, relation: z.enum(["case-or-spacing", "similar-name"]) })).max(NEAR_MATCH_LIMIT).optional(),
  /** Targets in the step's resolved scope that resemble it. */
  nearMatches: z.array(nearMatchSchema).max(NEAR_MATCH_LIMIT).optional(),
  /** Own texts of <label> elements on the page that label no control. */
  detachedLabels: z.array(name).max(LIVE_LABEL_LIMIT).optional(),
  /**
   * The failed locator re-checked without acting. "passed-later": it matched `afterMs` after the fixture began
   * observing. "not-run" says why no check was possible.
   */
  lateCheck: z.strictObject({
    outcome: z.enum(["passed-later", "still-failing", "not-run"]),
    afterMs: z.int().min(0).max(600_000).optional(),
    windowMs: z.int().min(0).max(600_000).optional(),
    reason: z.string().min(1).max(200).optional(),
  }).optional(),
  /** Failed requests to the hosts of the test's own page loads, seen while the test ran. */
  failedRequests: browserObservationsSchema.shape.failedRequests,
});

export type LiveFinding = z.infer<typeof liveFindingSchema>;
