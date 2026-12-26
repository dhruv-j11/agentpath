import { OBSERVATION_LIMITS } from "@agentpath/contracts";
import type { AgentActionFeedback } from "@agentpath/contracts";
import type { ControlRef, ObservationSnapshot, SeenTarget } from "./observation.js";

function controlChanges(before: ControlRef, after: ControlRef) {
  const changed: NonNullable<AgentActionFeedback["controls"]>[number]["changed"] = [];
  for (const key of ["hasValue", "isChecked", "enabled", "expanded"] as const) {
    if (before[key] !== undefined && after[key] !== undefined && before[key] !== after[key]) changed.push(key);
  }
  const previous = before.selectedOptions;
  const current = after.selectedOptions;
  const sameChoices = before.choices.length === after.choices.length && before.choices.every((choice, index) =>
    choice.label === after.choices[index]?.label && choice.value === after.choices[index]?.value);
  if (sameChoices && previous && current && previous.length === current.length && previous.some((selected, index) => current[index] !== selected)) {
    changed.push("selection");
  }
  return changed;
}

const targetKey = (target: SeenTarget) => JSON.stringify([target.role, target.name]);

/** Multiset subtraction preserves duplicates and ignores ordering and equivalent node replacements. */
function differences(left: string[], right: string[]) {
  const counts = new Map<string, number>();
  for (const key of left) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const key of right) counts.set(key, (counts.get(key) ?? 0) - 1);
  let appeared = 0;
  let disappeared = 0;
  for (const delta of counts.values()) {
    if (delta > 0) disappeared += delta;
    else appeared -= delta;
  }
  return { appeared, disappeared };
}

export function observationGaps(snapshot: ObservationSnapshot): NonNullable<AgentActionFeedback["gaps"]> {
  const gaps: NonNullable<AgentActionFeedback["gaps"]> = [];
  if (snapshot.staticTextWithheld) gaps.push("privacy");
  if (snapshot.observation.truncated || snapshot.statusesLimited) gaps.push("truncated");
  if (!snapshot.targets.length && !snapshot.statuses.size &&
      !snapshot.observation.accessibility.some((node) => node.name && node.role !== "RootWebArea")) gaps.push("empty");
  return gaps;
}

export function actionFeedback(before: ObservationSnapshot, after: ObservationSnapshot, feedback: AgentActionFeedback, target?: SeenTarget): AgentActionFeedback {
  if (feedback.outcome !== "completed") return feedback;
  const navigated = before.navigation !== after.navigation;
  const statusTextWithheld = before.staticTextWithheld || after.staticTextWithheld;
  const gaps = navigated ? observationGaps(after) : [...new Set([...observationGaps(before), ...observationGaps(after)])];
  const limited = before.observation.truncated || after.observation.truncated;
  const canCompareStatuses = !limited && !before.statusesLimited && !after.statusesLimited;
  const statusKey = (status: ObservationSnapshot["statuses"] extends Map<number, infer S> ? S : never) =>
    JSON.stringify([status.role, statusTextWithheld ? "" : status.name, statusTextWithheld ? "" : status.text]);
  const oldStatuses = [...before.statuses].filter(([id]) => navigated || !after.statuses.has(id)).map(([, status]) => statusKey(status));
  const newStatuses = [...after.statuses].filter(([id]) => navigated || !before.statuses.has(id)).map(([, status]) => statusKey(status));
  const statuses = differences(navigated ? [] : oldStatuses, newStatuses);
  const statusUpdated = navigated || statusTextWithheld ? 0 : [...after.statuses].filter(([id, status]) => {
    const previous = before.statuses.get(id);
    return previous?.text !== undefined && status.text !== undefined && statusKey(previous) !== statusKey(status);
  }).length;
  const statusAppeared = canCompareStatuses ? statuses.appeared : 0;
  const statusDisappeared = canCompareStatuses ? statuses.disappeared : 0;
  const statusChanged = statusUpdated + statusAppeared;

  const previous = new Map([...before.refs.values()].map((control) => [control.backendNodeId, control]));
  const controls: NonNullable<AgentActionFeedback["controls"]> = [];
  if (!navigated) for (const current of after.refs.values()) {
    const prior = previous.get(current.backendNodeId);
    if (!prior) continue;
    const changed = controlChanges(prior, current);
    if (changed.length) controls.push({ ref: current.ref, changed });
    if (controls.length >= OBSERVATION_LIMITS.feedbackControls) break;
  }
  const actions = limited || navigated ? { appeared: 0, disappeared: 0 } :
    differences(before.targets.filter((node) => node.enabled).map(targetKey), after.targets.filter((node) => node.enabled).map(targetKey));
  const headings = (sample: ObservationSnapshot) => sample.observation.accessibility
    .filter((node) => node.role === "heading").map((node) => node.name);
  const headingDelta = limited || navigated || statusTextWithheld ? undefined : differences(headings(before), headings(after));
  const headingsChanged = headingDelta && (headingDelta.appeared > 0 || headingDelta.disappeared > 0);
  const targetAbsent = !limited && !navigated && target && !after.targets.some((node) => node.id === target.id);
  const targetReplaced = targetAbsent && before.targets.filter((node) => targetKey(node) === targetKey(target)).length === 1 &&
    after.targets.filter((node) => targetKey(node) === targetKey(target)).length === 1;
  const changed = navigated || controls.length > 0 || statusChanged > 0 || statusDisappeared > 0 ||
    actions.appeared > 0 || actions.disappeared > 0 || headingsChanged;
  const urlChanged = before.observation.url !== after.observation.url && !statusTextWithheld;
  return {
    ...feedback, change: changed || urlChanged ? "observed" : gaps.length ? "unknown" : "none-observed", navigated,
    ...(urlChanged ? { urlChanged: true } : {}),
    ...(targetAbsent ? targetReplaced ? { targetReplaced: true } : { targetDisappeared: true } : {}),
    ...(actions.appeared ? { actionsAppeared: actions.appeared } : {}),
    ...(actions.disappeared ? { actionsDisappeared: actions.disappeared } : {}),
    ...(headingsChanged ? { headingsChanged: true } : {}),
    ...(statusAppeared ? { statusAppeared } : {}),
    ...(statusDisappeared ? { statusDisappeared } : {}),
    ...(statusChanged ? { statusChanged } : {}),
    ...(statusTextWithheld && (before.statuses.size || after.statuses.size) ? { statusTextWithheld: true } : {}),
    ...(gaps.length ? { gaps } : {}),
    ...(controls.length ? { controls } : {}),
  };
}
