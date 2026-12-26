import type { Failure, Observation, RunLocation } from "@agentpath/contracts";
import { errors } from "playwright";

export type FailureDetails = Omit<Failure, "location" | "evidence">;

export class RunFailure extends Error {
  constructor(readonly details: FailureDetails) {
    super(details.observed);
  }
}

const INSPECT_TARGET = "Inspect the page state and the target's accessible role, name, or label.";
const IF_LATER = "If the target appears later, raise the operation timeout.";

/**
 * The advice to raise the timeout is written before the late check runs. When the late check then saw the
 * condition still failing, that advice contradicts the recorded fact, so it is dropped.
 */
export function afterLateCheck(failure: FailureDetails): FailureDetails {
  if (failure.observation.lateCheck?.outcome !== "still-failing" || failure.investigation !== `${INSPECT_TARGET} ${IF_LATER}`) return failure;
  return { ...failure, investigation: INSPECT_TARGET };
}

export function missingTarget(observation: Observation): RunFailure {
  const candidates = observation.roleCandidateCount ?? 0;
  const unnamed = candidates > 0 && observation.unnamedRoleCandidateCount === candidates;
  const within = observation.timeoutMs === undefined ? "within the timeout" : `within the ${observation.timeoutMs} ms operation timeout`;
  const role = observation.role ?? "element";
  return new RunFailure({
    category: "TARGET_NOT_FOUND",
    expected: observation.role
      ? `One ${observation.role} with the requested accessible name.`
      : "One control with the requested label.",
    observed: unnamed
      ? candidates === 1
        ? `No exact match. The only ${role} in scope had an empty accessible name.`
        : `No exact match. All ${candidates} ${role} elements in scope had an empty accessible name.`
      : observation.nearMatches?.length
        ? `No exact match ${within}. Similar targets were on the page.`
        : `No exact match ${within}. The cause is uncertain.`,
    investigation: unnamed
      ? "Check whether an unnamed control is the intended target and inspect how its label is associated."
      : observation.nearMatches?.length
        ? "Compare the requested role and name with the similar targets recorded on the page. Names match exactly, including case."
        : `${INSPECT_TARGET} ${IF_LATER}`,
    observation,
  });
}

export function ambiguousTarget(matchCount: number): RunFailure {
  return new RunFailure({
    category: "TARGET_AMBIGUOUS",
    expected: "One exact semantic match.",
    observed: `${matchCount} elements matched the same semantic locator.`,
    investigation: "Inspect the matching elements and give the intended control a distinct accessible name.",
    observation: { matchCount },
  });
}

export function navigationFailure(observation: Observation): RunFailure {
  return new RunFailure({
    category: "NAVIGATION_FAILURE",
    expected: "A successful HTTP(S) navigation on an allowed host.",
    observed: navigationObservation(observation),
    ...(observation.disallowedHost !== undefined ? {
      investigation: "If the site redirects to this host and you trust it, add it to allowedHosts or start from it directly.",
    } : {}),
    observation,
  });
}

function navigationObservation(observation: Observation): string {
  if (observation.disallowedHost !== undefined) return "The page attempted to navigate outside the allowed hosts.";
  if (observation.httpStatus !== undefined) return `The destination returned HTTP ${observation.httpStatus}.`;
  return "Chromium could not load the destination.";
}

export function classifyError(
  error: unknown,
  location: RunLocation,
  browserClosed: boolean,
  observation: Observation = {},
): FailureDetails {
  if (error instanceof RunFailure) return error.details;
  if (browserClosed || location.phase === "startup") {
    return {
      category: "BROWSER_ERROR",
      expected: "A usable Chromium session.",
      observed: browserClosed ? "The browser or page closed during execution." : "Chromium could not be initialized.",
      investigation: "Check the Chromium installation and whether the browser process exited.",
      observation: browserClosed ? { errorKind: "browser_closed" } : {},
    };
  }

  if (error instanceof Error && error.message.includes("strict mode violation")) {
    const count = observation.matchCount;
    if (count !== undefined && count > 1) return ambiguousTarget(count).details;
    return {
      category: "TARGET_AMBIGUOUS",
      expected: "One exact semantic match.",
      observed: "Playwright reported multiple matching targets while executing the action.",
      investigation: "Inspect how the matching controls are named during the action.",
      observation: { ...observation, errorKind: "strict" },
    };
  }

  if (error instanceof errors.TimeoutError) {
    const action = location.phase === "step" ? location.action : undefined;
    const interactable = action === "click" || action === "fill" || action === "select" || action === "press";
    if (interactable && observation.matchCount === 1 &&
        (observation.visible === false || observation.enabled === false || observation.editable === false)) {
      return {
        category: "TARGET_NOT_INTERACTABLE",
        expected: "The matched target can receive the requested action.",
        observed: "The action timed out. The target was then observed to be hidden, disabled, or read-only.",
        investigation: "Inspect the recorded target state and the conditions that enable the control.",
        observation: { ...observation, errorKind: "timeout", timeoutScope: "operation" },
      };
    }
    return {
      category: "TIMEOUT",
      expected: "The operation completes within the configured timeout.",
      observed: "The operation exceeded its timeout.",
      observation: { ...observation, errorKind: "timeout", timeoutScope: "operation" },
    };
  }

  if (location.phase === "step" && location.action === "navigate" &&
      error instanceof Error && error.message.includes("net::ERR_")) {
    return navigationFailure({ errorKind: "navigation" }).details;
  }

  if (error instanceof Error && /not an? (?:<input>.*<textarea>|<select>|input|select|editable)/i.test(error.message)) {
    return {
      category: "TARGET_NOT_INTERACTABLE",
      expected: "The target supports the requested action.",
      observed: "Playwright rejected the target's control type for this action.",
      observation: { ...observation, errorKind: "unsupported_target" },
    };
  }

  return {
    category: "UNKNOWN",
    expected: "The operation completes without an execution error.",
    observed: "The operation threw an error without sufficient evidence for a more specific category.",
    observation: { ...observation, errorKind: "unclassified" },
  };
}
