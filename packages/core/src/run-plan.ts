import { createHash } from "node:crypto";
import { runPlanSchema, SCHEMA_VERSION } from "@agentpath/contracts";
import type { DeterministicTask, InspectionLocator } from "@agentpath/contracts";
import type { ArtifactRecorder } from "./artifacts.js";

export function recordPlan(task: DeterministicTask, recorder: ArtifactRecorder) {
  function describe<T extends string>(kind: T, locator?: InspectionLocator, suffix = "") {
    const target = locator?.by === "role"
      ? locator.name === undefined ? `the only ${locator.role}` : `${locator.role} “${recorder.redact(locator.name)}”`
      : locator ? `label “${recorder.redact(locator.label)}”` : "";
    const key = createHash("sha256").update(JSON.stringify([kind, locator ?? null])).digest("hex");
    const recordedTarget = locator && {
      by: locator.by, role: locator.by === "role" ? locator.role : undefined,
      // An empty name without a name state means the target named no accessible name.
      name: recorder.redact(locator.by === "role" ? locator.name ?? "" : locator.label),
      nameState: recorder.redact(locator.by === "role" ? locator.name ?? "" : locator.label) === "[redacted]" ? "redacted" : undefined,
    };
    return { kind, key, expectation: kind === "count" ? `Exactly ${suffix} matching elements.`
      : kind === "text" ? "One visible matching element contains the configured text."
      : kind === "url" ? "The current URL matches the configured pattern."
      : kind === "visible" ? "One matching element is visible."
      : kind === "wait" ? `The semantic target reaches the ${suffix} state.`
      : kind === "navigate" ? "Load the configured destination."
      : "Complete the configured action on one exact semantic target.", target: recordedTarget, intent: [kind, target, suffix].filter(Boolean).join(" · ") };
  }
  return runPlanSchema.parse({
    schemaVersion: SCHEMA_VERSION, identityVersion: 2,
    steps: task.steps.map((step) => describe(
      step.action, "target" in step ? step.target : undefined,
      step.action === "wait" ? step.state : "",
    )),
    assertions: task.assertions.map((assertion) => describe(
      assertion.assert, "target" in assertion ? assertion.target : undefined,
      assertion.assert === "count" ? String(assertion.count) : "",
    )),
  });
}
