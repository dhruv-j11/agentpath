/**
 * Plain-language wording for recorded run data. Every sentence here is composed from stored fields:
 * the verdict, the failure record, the planned intent and the capture-state record. Nothing is inferred
 * from page content, and nothing here claims a root cause the evidence cannot establish.
 */
import type { CaptureEntry, Failure, FailureCategory, IntegrityReport, RunDetail, RunOutcomes } from "@agentpath/contracts";

export const categoryLabel: Record<FailureCategory, string> = {
  TARGET_NOT_FOUND: "Target not found",
  TARGET_AMBIGUOUS: "Ambiguous target",
  TARGET_NOT_INTERACTABLE: "Target not interactable",
  NAVIGATION_FAILURE: "Navigation failed",
  ASSERTION_FAILED: "Assertion not satisfied",
  TIMEOUT: "Timed out",
  BROWSER_ERROR: "Browser error",
  UNKNOWN: "Unclassified failure",
  AGENT_RESPONSE_INVALID: "Invalid model response",
  AGENT_BUDGET_EXHAUSTED: "Agent budget exhausted",
  AGENT_STOPPED: "Agent stopped",
  PROVIDER_ERROR: "Model provider error",
  OPTION_NOT_FOUND: "Option not found",
  TARGET_STALE: "Stale or unissued target",
  UNSUPPORTED_CONTROL: "Unsupported control",
  POLICY_BLOCKED: "Blocked by action policy",
};

export function locationLabel(location: Failure["location"]) {
  switch (location.phase) {
    case "startup": return "Run startup";
    case "agent": return `Model decision ${location.index + 1}`;
    case "step": return `Step ${location.index + 1}`;
    case "assertion": return `Assertion ${location.index + 1}`;
  }
}

export type Headline = { tone: "good" | "bad" | "warn" | "info"; kicker: string; title: string; detail?: string };

/** Intent recorded in the run plan for a step or assertion, when the plan exists. */
export function plannedIntent(detail: RunDetail, phase: "step" | "assertion", index: number) {
  return (phase === "step" ? detail.plan?.steps : detail.plan?.assertions)?.[index]?.intent;
}

/**
 * The run's answer to "what happened", from the finalized result and the derived task outcome.
 * A step failure leaves the goal unverified ("incomplete"); only an evaluated assertion can fail the goal.
 */
export function runHeadline(detail: RunDetail, outcomes?: RunOutcomes): Headline {
  const { summary, result } = detail;
  if (!result) {
    switch (summary.status) {
      case "running": return { tone: "info", kicker: "In progress", title: "Chromium run in progress.", detail: "Results and evidence appear when the run is finalized." };
      case "stale": return { tone: "warn", kicker: "Liveness uncertain", title: "No verdict recorded yet, and the owner stopped renewing its heartbeat.", detail: "The process may still be running. This is not reported as a crash or a failed assertion." };
      case "abandoned": return { tone: "warn", kicker: "Abandoned", title: "The run ended without recording a verdict.", detail: "No assertion outcome is implied." };
      default: return { tone: "warn", kicker: "Incomplete", title: "The recording ended without a finalized verdict.", detail: "Showing the recorded events only. No assertion outcome is implied." };
    }
  }
  const steps = result.steps.length;
  const assertions = result.assertions.length;
  const plannedAssertions = detail.plan?.assertions.length ?? assertions;
  if (result.status === "passed") {
    const actions = result.mode === "autonomous" ? `${detail.agent?.actionCount ?? steps} browser actions chosen by the model` : `${steps} ${steps === 1 ? "action" : "actions"}`;
    return {
      tone: "good", kicker: "Goal verified",
      title: "All recorded actions and independent assertions passed.",
      detail: `${actions} completed, then ${assertions} of ${plannedAssertions} independent ${plannedAssertions === 1 ? "assertion" : "assertions"} checked the page and passed.`,
    };
  }
  if (result.status === "cancelled") {
    return { tone: "warn", kicker: "Cancelled", title: "The run was cancelled before verification completed.", detail: `${steps} ${steps === 1 ? "action was" : "actions were"} recorded before it stopped. No goal verdict is implied.` };
  }
  const failure = result.failure;
  const where = locationLabel(failure.location);
  const intent = failure.location.phase === "step" || failure.location.phase === "assertion"
    ? plannedIntent(detail, failure.location.phase, failure.location.index) : undefined;
  return {
    tone: "bad",
    kicker: `${categoryLabel[failure.category]} · ${where}`,
    title: intent ? `${where} failed: ${intent}` : `${where} failed`,
    detail: outcomes?.task.reason,
  };
}

export const captureText: Record<CaptureEntry["state"], string> = {
  captured: "Captured",
  "privacy-suppressed": "Withheld for privacy",
  "not-requested": "Not requested",
  "not-attempted": "Not attempted",
  "capture-failed": "Capture failed",
  "capture-interrupted": "Capture interrupted",
  "missing-or-invalid": "Missing or invalid",
};
export const reasonText: Partial<Record<NonNullable<CaptureEntry["reason"]>, string>> = {
  "capture-disabled": "capture is off for this task",
  "failure-only": "captured only on failure",
  "post-input-screenshot-policy": "screenshots stop after a fill or keypress",
  "operation-not-run": "the operation did not run",
  "browser-unavailable": "no browser page was available",
  "capture-error": "the browser could not produce it",
  "trace-start-failed": "tracing could not start",
  "trace-stop-failed": "the trace could not be written",
  "run-aborted": "the run was stopped",
  "page-closed": "the page had closed",
  "file-missing": "the recorded file is absent",
  "file-invalid": "the recorded file failed validation",
  "digest-mismatch": "the file differs from its recorded digest",
};

/** Applies read-time integrity results: a recorded capture whose file is absent or changed is not "captured". */
export function effectiveCapture(entry: CaptureEntry, integrity?: IntegrityReport): CaptureEntry {
  const issue = entry.state === "captured" && entry.path ? integrity?.issues.find((item) => item.path === entry.path) : undefined;
  if (!issue) return entry;
  return { ...entry, state: "missing-or-invalid", reason: issue.problem === "missing" ? "file-missing" : issue.problem === "unreadable" ? "file-invalid" : "digest-mismatch" };
}

export type SlotState = { tone: "warn" | "bad" | "neutral"; title: string; detail: string };

/**
 * Why an evidence slot is empty, from the capture-state record. Absence of a file never implies that the
 * operation did not happen; an operation with no record at all is described as unknown, not as "nothing".
 */
export function emptySlot(kind: "screenshot" | "accessibility", entries: CaptureEntry[]): SlotState {
  const noun = kind === "screenshot" ? "Screenshot" : "Accessibility snapshot";
  const latest = entries.filter((entry) => entry.kind === kind).at(-1);
  if (!latest) return { tone: "neutral", title: `No ${kind === "screenshot" ? "screenshot" : "snapshot"} record`, detail: "This operation has no capture-state entry (older recording or unfinalized run). The evidence cannot say whether a capture was attempted." };
  const reason = latest.reason && reasonText[latest.reason];
  switch (latest.state) {
    case "privacy-suppressed": return { tone: "warn", title: `${noun} withheld`, detail: `Privacy policy: ${reason ?? "capture was suppressed"}. The operation still ran; only the image was not kept.` };
    case "not-requested": return { tone: "neutral", title: `${noun} not requested`, detail: reason ? `The task's evidence settings: ${reason}.` : "The task's evidence settings did not request it." };
    case "not-attempted": return { tone: "neutral", title: `${noun} not attempted`, detail: reason ? `Because ${reason}.` : "No capture was attempted." };
    case "missing-or-invalid": return { tone: "bad", title: `${noun} file unavailable`, detail: `A capture was recorded, but ${reason ?? "the file cannot be read"}. Check Evidence integrity for the affected file. Restore the original from a backup, or rerun the task to get a new recording.` };
    case "capture-failed":
    case "capture-interrupted": return { tone: "bad", title: `${noun} not captured`, detail: reason ? `Because ${reason}.` : "The capture did not complete." };
    case "captured": return { tone: "bad", title: `${noun} file unavailable`, detail: "A capture was recorded but is not in the finalized artifact manifest." };
  }
}
