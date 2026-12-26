import { OBSERVATION_LIMITS } from "@agentpath/contracts";
import type { AgentControl, AgentObservation } from "@agentpath/contracts";
import type { CDPSession } from "playwright";
import { inspectControlFacts } from "./control-state.js";
import { RunFailure } from "./diagnostics.js";
import type { Deadline } from "./timing.js";

type AXValue = { value?: unknown };
type AXNode = {
  nodeId: string; ignored?: boolean; role?: AXValue; name?: AXValue; childIds?: string[];
  backendDOMNodeId?: number; properties?: { name: string; value: AXValue }[];
};
type DOMNode = { nodeName: string; nodeValue?: string; backendNodeId: number; attributes?: string[]; children?: DOMNode[] };

/** Host-side binding of an observation-local reference. Never sent to the model. */
export type ControlRef = Omit<AgentControl, "choices" | "choiceCount"> & {
  backendNodeId: number;
  /** The unredacted accessible name, used only to build the exact semantic locator. */
  locatorName: string;
  choices: { label: string; value: string; disabled: boolean }[];
  choicesComplete: boolean;
  selectedOptions?: boolean[];
};

const candidateRoles = new Set(["combobox", "listbox", "textbox", "searchbox", "spinbutton", "checkbox", "radio"]);
export type SeenTarget = { id: number; role: string; name: string; locatorName: string; enabled: boolean };
const actionableRoles = new Set(["button", "link", "checkbox", "combobox", "listbox", "menuitem",
  "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox"]);
export type ObservationSnapshot = {
  observation: AgentObservation;
  refs: Map<string, ControlRef>;
  targets: SeenTarget[];
  statuses: Map<number, { role: string; name: string; text?: string }>;
  statusesLimited: boolean;
  staticTextWithheld: boolean;
  navigation: number;
};
const property = (node: AXNode, name: string) => node.properties?.find((entry) => entry.name === name)?.value?.value;
const text = (value: unknown) => typeof value === "string" ? value : "";
const attributes = (node: DOMNode) => {
  const map = new Map<string, string>();
  const list = node.attributes ?? [];
  for (let index = 0; index + 1 < list.length; index += 2) map.set(list[index]!, list[index + 1]!);
  return map;
};
const textContent = (node: DOMNode): string => node.nodeName === "#text" ? node.nodeValue ?? ""
  : (node.children ?? []).map(textContent).join("");

/**
 * Collects a bounded, control-aware observation. Relationships come from Chromium's accessibility tree and
 * read-only DOM descriptions: a native select's choices are its own option elements, never inferred from
 * nearby text. Custom comboboxes are reported with the click/press affordances they actually support.
 */
export async function collectObservation(session: CDPSession, deadline: Deadline, options: {
  url: string; redact: (value: string) => string; suppressStaticText: boolean; navigation: number;
  nextRef: () => string; agentChanged: ReadonlySet<number>;
}): Promise<ObservationSnapshot> {
  const { nodes } = await deadline.observe(() => session.send("Accessibility.getFullAXTree")) as { nodes: AXNode[] };
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const byBackend = new Map(nodes.flatMap((node) => node.backendDOMNodeId === undefined ? [] : [[node.backendDOMNodeId, node] as const]));
  const skip = new Set<string>();
  const exclude = (node: AXNode, depth = 0) => {
    if (skip.size > 5000 || depth > 6) return;
    skip.add(node.nodeId);
    for (const id of node.childIds ?? []) { const child = byId.get(id); if (child) exclude(child, depth + 1); }
  };
  const controls: AgentControl[] = [];
  const refs = new Map<string, ControlRef>();
  let truncated = false;
  let described = 0;
  let staticTextWithheld = options.suppressStaticText;
  const inspect = inspectControlFacts(session, deadline, OBSERVATION_LIMITS.choices);

  for (const node of nodes) {
    const role = text(node.role?.value);
    if (node.ignored || skip.has(node.nodeId) || !candidateRoles.has(role) || node.backendDOMNodeId === undefined) continue;
    if (controls.length >= OBSERVATION_LIMITS.controls || described >= OBSERVATION_LIMITS.controls * 2) {
      truncated = true;
      staticTextWithheld = true;
      continue;
    }
    described++;
    const facts = await inspect(node.backendDOMNodeId);
    if (!facts) {
      truncated = true;
      staticTextWithheld = true;
      continue;
    }
    staticTextWithheld ||= facts.omitStaticText === true;
    const native = facts.nativeSelect === true;
    const kind: AgentControl["kind"] | undefined = native ? "native-select"
      : role === "combobox" ? "custom-combobox"
      : facts.checkable ? "checkable" : facts.textInput ? "text-input" : undefined;
    // A custom listbox and its options remain ordinary click targets in the flat list.
    const locatorName = text(node.name?.value).trim();
    if (!kind || !locatorName || locatorName.length > 512) continue;
    const enabled = property(node, "disabled") !== true;
    const readonly = property(node, "readonly") === true;
    const supports: AgentControl["supports"] = !enabled ? [] : kind === "native-select" ? ["select"]
      : kind === "custom-combobox" || kind === "checkable" ? ["click", "press"] : readonly ? [] : ["fill", "press"];
    const ref = options.nextRef();
    const control: AgentControl = {
      ref, role, name: options.redact(locatorName).slice(0, OBSERVATION_LIMITS.controlNameLength), kind, enabled, supports,
      ...(kind === "custom-combobox" && typeof property(node, "expanded") === "boolean" ? { expanded: property(node, "expanded") as boolean } : {}),
      ...(facts.multiple ? { multiple: true as const } : {}),
      ...(facts.hasValue === undefined ? {} : { hasValue: facts.hasValue }),
      ...(facts.hasValue !== undefined && options.agentChanged.has(node.backendDOMNodeId) ? { wasChangedByAgent: true as const } : {}),
      ...(facts.isChecked === undefined ? {} : { isChecked: facts.isChecked }),
    };
    const binding: ControlRef = { ...control, backendNodeId: node.backendDOMNodeId, locatorName, choices: [], choicesComplete: true };
    if (native) {
      let dom: DOMNode;
      try {
        dom = (await deadline.observe(() => session.send("DOM.describeNode", { backendNodeId: node.backendDOMNodeId!, depth: 3 })) as { node: DOMNode }).node;
      } catch {
        truncated = true;
        continue;
      }
      const all: { label: string; value: string; disabled: boolean; selected: boolean; group?: string }[] = [];
      for (const child of dom.children ?? []) {
        const entries = child.nodeName === "OPTGROUP" ? (child.children ?? []).map((option) => [option, attributes(child).get("label")] as const)
          : [[child, undefined] as const];
        for (const [option, group] of entries) {
          if (option.nodeName !== "OPTION") continue;
          const optionAttrs = attributes(option);
          const ax = byBackend.get(option.backendNodeId);
          const label = text(ax?.name?.value) || optionAttrs.get("label") || textContent(option).replace(/\s+/g, " ").trim();
          all.push({
            label, value: optionAttrs.get("value") ?? label, group,
            disabled: facts.disabledOptions?.[all.length] ?? (ax ? property(ax, "disabled") === true : optionAttrs.has("disabled")),
            selected: facts.selected?.[all.length] ?? (ax ? property(ax, "selected") === true : false),
          });
        }
      }
      const shown = all.slice(0, OBSERVATION_LIMITS.choices);
      control.choices = shown.map((choice) => {
        const label = options.redact(choice.label).slice(0, OBSERVATION_LIMITS.choiceLength);
        const value = options.redact(choice.value);
        return {
          label,
          ...(choice.value !== choice.label && value.length <= OBSERVATION_LIMITS.choiceLength ? { value } : {}),
          ...(choice.group ? { group: options.redact(choice.group).slice(0, OBSERVATION_LIMITS.choiceLength) } : {}),
          ...(choice.selected ? { selected: true as const } : {}),
          ...(choice.disabled ? { disabled: true as const } : {}),
        };
      });
      if (all.length > shown.length) control.choiceCount = all.length;
      binding.choices = shown.map(({ label, value, disabled }) => ({ label, value, disabled }));
      binding.choicesComplete = all.length === shown.length;
      binding.selectedOptions = facts.selected?.slice(0, shown.length);
    }
    controls.push(control);
    refs.set(ref, binding);
    exclude(node);
  }

  const hidden = new Set(["InlineTextBox", "generic", ...(staticTextWithheld ? ["StaticText"] : [])]);
  const flat = nodes.filter((node) => !node.ignored && !skip.has(node.nodeId) && node.role?.value && !hidden.has(text(node.role.value)));
  if (flat.length > OBSERVATION_LIMITS.nodes) truncated = true;
  const label = (node: AXNode) => ({
    role: text(node.role?.value).slice(0, 100),
    name: staticTextWithheld && ["status", "alert", "paragraph"].includes(text(node.role?.value))
      ? "" : options.redact(text(node.name?.value)).slice(0, OBSERVATION_LIMITS.nameLength),
  });
  const observation: AgentObservation = {
    url: options.url,
    accessibility: flat.slice(0, OBSERVATION_LIMITS.nodes).map(label),
    ...(controls.length ? { controls } : {}),
  };
  // Bound the whole observation so the decision request fits the model's context window. Trim in a fixed order:
  // flat nodes down to a floor, then long choice lists, then the remaining flat nodes, then trailing controls.
  const size = () => Buffer.byteLength(JSON.stringify(observation));
  const over = () => size() > OBSERVATION_LIMITS.bytes - 1024; // Reserve room for the bounded post-action feedback.
  const trimNodes = (floor: number) => {
    while (over() && observation.accessibility.length > floor) {
      observation.accessibility = observation.accessibility.slice(0, Math.max(floor, observation.accessibility.length - 10));
      truncated = true;
    }
  };
  trimNodes(50);
  for (const control of observation.controls ?? []) {
    if (!over()) break;
    if (control.choices && control.choices.length > 5) {
      control.choiceCount ??= control.choices.length;
      control.choices = control.choices.slice(0, 5);
      const binding = refs.get(control.ref)!;
      binding.choices = binding.choices.slice(0, 5);
      binding.selectedOptions = binding.selectedOptions?.slice(0, 5);
      binding.choicesComplete = false;
      truncated = true;
    }
  }
  trimNodes(0);
  while (over() && observation.controls?.length) {
    // A dropped control's reference is withdrawn too, so it can never be used without being observed.
    refs.delete(observation.controls.pop()!.ref);
    truncated = true;
  }
  if (observation.controls && !observation.controls.length) delete observation.controls;
  if (truncated) observation.truncated = true;
  const visible = flat.slice(0, observation.accessibility.length);
  const targets: SeenTarget[] = [...refs.values()].map((control) => ({
    id: control.backendNodeId, role: control.role, name: control.name, locatorName: control.locatorName, enabled: control.enabled,
  }));
  for (const [index, node] of visible.entries()) {
    const safe = observation.accessibility[index]!;
    const locatorName = text(node.name?.value).trim();
    if (node.backendDOMNodeId !== undefined && actionableRoles.has(safe.role) && locatorName && locatorName.length <= 512) {
      targets.push({ id: node.backendDOMNodeId, ...safe, locatorName, enabled: property(node, "disabled") !== true });
    }
  }
  const statuses: ObservationSnapshot["statuses"] = new Map();
  let statusesLimited = false;
  for (const node of visible) {
    if (!["status", "alert"].includes(text(node.role?.value)) || node.backendDOMNodeId === undefined) continue;
    if (statuses.size >= OBSERVATION_LIMITS.feedbackStatuses) { statusesLimited = true; break; }
    const queue = [node];
    const pieces: string[] = [];
    let complete = !staticTextWithheld;
    for (let index = 0; complete && index < queue.length; index++) {
      const child = queue[index]!;
      if (!child.ignored && child.role?.value === "StaticText") pieces.push(label(child).name);
      const ids = (child.childIds ?? []).filter((id) => byId.get(id)?.role?.value !== "InlineTextBox");
      if (ids.length + queue.length > 24) { complete = false; statusesLimited = true; break; }
      for (const id of ids) {
        const descendant = byId.get(id);
        if (descendant) queue.push(descendant);
      }
    }
    const message = pieces.join(" ").replace(/\s+/g, " ").trim();
    if (message.length >= OBSERVATION_LIMITS.nameLength) { complete = false; statusesLimited = true; }
    statuses.set(node.backendDOMNodeId, {
      ...label(node), ...(complete ? { text: message } : {}),
    });
  }
  return { observation, refs, targets, statuses, statusesLimited, staticTextWithheld, navigation: options.navigation };
}

export function staleReference(ref: string, state: "never-issued" | "expired" | "node-changed" = "node-changed"): RunFailure {
  const observed = state === "never-issued"
    ? `The latest observation listed no control with reference ${ref}. That reference was never issued.`
    : state === "expired" ? `Control reference ${ref} was issued for an earlier observation and has expired.`
    : "The referenced control is no longer present with the observed role and name.";
  return new RunFailure({
    category: "TARGET_STALE",
    expected: `Control reference ${ref} identifies a control listed in the latest observation.`,
    observed,
    investigation: "Use a reference from the current observation or an exact semantic target.",
    observation: { errorKind: "stale_reference", referenceState: state },
  });
}

/** Confirms the observed AX node, excluding detached, hidden or renamed nodes. */
export async function confirmTarget(session: CDPSession, target: SeenTarget, deadline: Deadline): Promise<boolean | undefined> {
  const { nodes } = await deadline.observe(() => session.send("Accessibility.getPartialAXTree", {
    backendNodeId: target.id, fetchRelatives: false,
  })) as { nodes: AXNode[] };
  const node = nodes.find((entry) => entry.backendDOMNodeId === target.id);
  if (!node || node.ignored || text(node.role?.value) !== target.role || text(node.name?.value).trim() !== target.locatorName) return undefined;
  return property(node, "disabled") !== true;
}

export async function confirmControl(session: CDPSession, binding: ControlRef, deadline: Deadline): Promise<boolean> {
  const enabled = await confirmTarget(session, { ...binding, id: binding.backendNodeId }, deadline).catch(() => undefined);
  if (enabled === undefined) throw staleReference(binding.ref);
  return enabled;
}
