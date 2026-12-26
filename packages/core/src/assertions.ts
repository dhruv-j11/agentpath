import type { Assertion, Observation } from "@agentpath/contracts";
import { errors } from "playwright";
import type { Page } from "playwright";
import { RunFailure } from "./diagnostics.js";
import { embeddedFrameCount, observeTarget, semanticLocator } from "./locators.js";
import { Deadline } from "./timing.js";

// Match the entire value. The only special character is *, which matches any string.
export function urlMatches(url: string, pattern: string): boolean {
  const parts = pattern.split("*");
  const first = parts.shift() ?? "";
  if (!parts.length) return url === first;
  const last = parts.pop() ?? "";
  if (url.length < first.length + last.length || !url.startsWith(first) || !url.endsWith(last)) return false;
  const middle = url.slice(first.length, url.length - last.length);
  let position = 0;
  for (const part of parts) {
    const found = middle.indexOf(part, position);
    if (found === -1) return false;
    position = found + part.length;
  }
  return true;
}

const NOT_VISIBLE = "The matched element was not visible.";

function assertionFailure(expected: string, observed: string, matchCount?: number): RunFailure {
  return new RunFailure({
    category: "ASSERTION_FAILED",
    expected,
    observed,
    observation: matchCount === undefined ? {} : { matchCount },
  });
}

async function checkAssertion(page: Page, assertion: Assertion, deadline: Deadline, onObservation?: (observation: Observation) => void): Promise<RunFailure | undefined> {
  if (assertion.assert === "url") {
    return urlMatches(page.url(), assertion.pattern) ? undefined
      : assertionFailure("The current URL matches the configured pattern.", "The current URL did not match.");
  }

  const locator = semanticLocator(page, assertion.target);
  const count = await deadline.observe(() => locator.count());
  onObservation?.({ matchCount: count });
  if (assertion.assert === "count") {
    return count === assertion.count ? undefined
      : assertionFailure(`Exactly ${assertion.count} matching elements.`, `Observed ${count} matching elements.`, count);
  }

  const expected = assertion.assert === "visible"
    ? "One matching element is visible."
    : "One visible matching element contains the configured text.";
  if (count !== 1) return assertionFailure(expected, `Observed ${count} matching elements.`, count);

  // DOM changes between observations can invalidate this sample. Retry within the assertion deadline.
  try {
    const visible = await deadline.observe(() => locator.isVisible());
    onObservation?.({ matchCount: count, visible });
    if (!visible) return assertionFailure(expected, NOT_VISIBLE, count);
    if (assertion.assert === "visible") return;
    const text = await deadline.observe(() => locator.innerText({ timeout: Math.min(100, deadline.remaining()) }));
    const normalized = (value: string) => value.replace(/\s+/g, " ").trim();
    return normalized(text).includes(normalized(assertion.contains)) ? undefined
      : assertionFailure(expected, "The visible text did not contain the expected substring.", count);
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("strict mode violation"))) {
      throw error;
    }
    return assertionFailure(expected, "The matching element changed while the assertion was sampled.");
  }
}

/** Whether the assertion holds right now. Observation only; used for the late check. */
export async function assertionHolds(page: Page, assertion: Assertion, deadline: Deadline): Promise<boolean> {
  try {
    return await checkAssertion(page, assertion, deadline) === undefined;
  } catch {
    return false;
  }
}

export async function verifyAssertion(
  page: Page, assertion: Assertion, deadline: Deadline, onObservation?: (observation: Observation) => void, timeoutMs?: number,
): Promise<void> {
  let failure: RunFailure | undefined;
  try {
    do {
      deadline.remaining();
      failure = await checkAssertion(page, assertion, deadline, onObservation);
      if (!failure) return;
    } while (await deadline.pause());
  } catch (error) {
    if (!(error instanceof errors.TimeoutError) || !failure) throw error;
  }
  // For a text assertion on one element that was not visible, whether it had any text (never the text itself): an
  // element with no text often has no size either. Read once after the last sample, with its own small budget, so a
  // sample cut short by the deadline does not lose it. Form controls keep their value outside their text.
  if (assertion.assert === "text" && failure.details.observed === NOT_VISIBLE) {
    const empty = await new Deadline(1_000, deadline.signal).observe(() => semanticLocator(page, assertion.target).evaluate((element) =>
      !["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName) && !(element.textContent ?? "").trim(), undefined, { timeout: 1_000 })).catch(() => undefined);
    if (empty) failure = new RunFailure({ ...failure.details, observed: "The matched element was not visible, and it had no text." });
  }
  // Assertions run after every action, so similar targets only explain the stored result and never reach a model.
  const frames = embeddedFrameCount(page);
  if (frames > 0 && "target" in assertion && failure.details.observation.matchCount !== 0) {
    // Text or visibility failed on a matched element; content inside embedded frames is not part of its text.
    failure = new RunFailure({ ...failure.details, observation: { ...failure.details.observation, embeddedFrames: frames } });
  }
  if ("target" in assertion && failure.details.observation.matchCount === 0 && !(assertion.assert === "count" && assertion.count === 0)) {
    const near = await observeTarget(page, assertion.target, new Deadline(300, deadline.signal), false, new Deadline(1_000, deadline.signal));
    failure = new RunFailure({
      ...failure.details,
      observation: {
        ...failure.details.observation,
        ...(near.nearMatches ? { nearMatches: near.nearMatches } : {}),
        ...(near.embeddedFrames ? { embeddedFrames: near.embeddedFrames } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    });
  }
  throw failure;
}
