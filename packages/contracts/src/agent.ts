import { z } from "zod";
import { browserActionSchema, pressKeySchema, roleLocatorSchema, selectOptionSchema, semanticLocatorSchema } from "./task.js";

import { agentSettingsSchema } from "./agent-settings.js";
export { agentSettingsSchema } from "./agent-settings.js";
export type { AgentSettings } from "./agent-settings.js";

const shortText = z.string().trim().min(1).max(512);
/** An observation-local control reference. It is only valid for the observation that issued it. */
export const controlRefSchema = z.strictObject({ by: z.literal("ref"), ref: z.string().regex(/^c[1-9][0-9]{0,3}$/) });
export const agentTargetSchema = z.discriminatedUnion("by", [...semanticLocatorSchema.options, controlRefSchema]);

/**
 * Model-facing action protocol v2. A select names the control to operate on (`control`) separately from the
 * choice inside it (`option`), so an option label can never be proposed as the control itself.
 */
const navigate = z.strictObject({ action: z.literal("navigate"), url: z.string().min(1).max(2048) });
const click = z.strictObject({ action: z.literal("click"), target: z.discriminatedUnion("by", [roleLocatorSchema, controlRefSchema]) });
const fill = z.strictObject({ action: z.literal("fill"), target: agentTargetSchema, value: z.string().max(16_384) });
const select = z.strictObject({ action: z.literal("select"), control: agentTargetSchema, option: selectOptionSchema });
const press = z.strictObject({ action: z.literal("press"), target: agentTargetSchema, key: pressKeySchema });
export const agentActionSchema = z.discriminatedUnion("action", [navigate, click, fill, select, press]);
const tools = z.enum(["observe", "complete", "unable"]);
/** The current decision protocol, advertised to providers and used for schema-constrained decoding. */
export const agentDecisionV2Schema = z.union([
  z.strictObject({ schemaVersion: z.literal(2), tool: z.literal("act"), action: agentActionSchema }),
  z.strictObject({ schemaVersion: z.literal(2), tool: tools }),
]);
/** The first decision protocol (v1). Still accepted at runtime; its select `target` is the control. */
export const agentDecisionV1Schema = z.union([
  z.strictObject({ schemaVersion: z.literal(1), tool: z.literal("act"), action: browserActionSchema }),
  z.strictObject({ schemaVersion: z.literal(1), tool: tools }),
]);
export const agentDecisionSchema = z.union([agentDecisionV2Schema, agentDecisionV1Schema]);
// Runtime validation remains authoritative, including key/chord refinements.
export const agentDecisionJsonSchema = z.toJSONSchema(agentDecisionV2Schema);

/**
 * Decoder-only constraints. Legacy and unstructured replies still go through the shared runtime
 * parser and the browser's independent binding and action checks.
 */
export function scopedAgentDecisionJsonSchema(controls: readonly AgentControl[]) {
  const targetFor = (action: "click" | "fill" | "select" | "press") => {
    const semantic = action === "click" ? roleLocatorSchema : semanticLocatorSchema;
    const refs = controls.filter((control) => control.enabled && control.supports.includes(action)).map((control) => control.ref);
    return refs.length ? z.union([semantic, controlRefSchema.extend({ ref: z.enum(refs) })]) : semantic;
  };
  const action = z.discriminatedUnion("action", [
    navigate,
    click.extend({ target: targetFor("click") }),
    fill.extend({ target: targetFor("fill") }),
    select.extend({ control: targetFor("select") }),
    press.extend({ target: targetFor("press") }),
  ]);
  return z.toJSONSchema(z.union([agentDecisionV2Schema.options[0].extend({ action }), agentDecisionV2Schema.options[1]]));
}

/**
 * Observation bounds. `bytes` keeps the worst-case decision request inside an 8192-token local context with the
 * system prompt, history and output reserve; a 40 kB observation measured about 12k prompt tokens with qwen3.5:4b.
 */
export const OBSERVATION_LIMITS = {
  nodes: 200, nameLength: 500, controls: 25, choices: 25, controlNameLength: 200, choiceLength: 120, bytes: 16_000,
  stateEvidence: 8, feedbackControls: 4, feedbackStatuses: 6, repetitionWindow: 8,
} as const;
export const agentChoiceSchema = z.strictObject({
  label: z.string().max(OBSERVATION_LIMITS.choiceLength),
  value: z.string().max(OBSERVATION_LIMITS.choiceLength).optional(),
  group: z.string().max(OBSERVATION_LIMITS.choiceLength).optional(),
  selected: z.literal(true).optional(),
  disabled: z.literal(true).optional(),
});
const valueFreeState = {
  hasValue: z.boolean().optional(),
  wasChangedByAgent: z.literal(true).optional(),
  isChecked: z.boolean().optional(),
};
const supportedAction = z.enum(["click", "fill", "select", "press"]);
export const agentControlSchema = z.strictObject({
  ref: controlRefSchema.shape.ref,
  role: z.string().max(100),
  name: z.string().max(OBSERVATION_LIMITS.controlNameLength),
  /** native-select is a real <select>; custom-combobox is any other combobox and does not support select. */
  kind: z.enum(["native-select", "custom-combobox", "text-input", "checkable"]),
  enabled: z.boolean(),
  supports: z.array(supportedAction).max(4),
  ...valueFreeState,
  expanded: z.boolean().optional(),
  multiple: z.literal(true).optional(),
  choices: z.array(agentChoiceSchema).max(OBSERVATION_LIMITS.choices).optional(),
  /** Present when the control has more choices than were included. */
  choiceCount: z.int().nonnegative().optional(),
});
// Only structured, value-free evidence is saved in the trace. Control names stay in the request observation.
export const agentControlStateEvidenceSchema = agentControlSchema.pick({
  ref: true, role: true, kind: true, enabled: true, supports: true,
}).extend({
  ...valueFreeState, expanded: z.boolean().optional(),
  selectedCount: z.int().min(0).max(OBSERVATION_LIMITS.choices).optional(),
});

const feedbackCount = z.int().min(1).max(OBSERVATION_LIMITS.nodes + OBSERVATION_LIMITS.controls);
const observationGap = z.enum(["privacy", "truncated", "empty"]);

export const agentActionFeedbackSchema = z.strictObject({
  action: z.enum(["navigate", "click", "fill", "select", "press"]),
  outcome: z.enum(["completed", "rejected", "failed"]),
  change: z.enum(["observed", "none-observed", "unknown"]).optional(),
  target: z.strictObject({ role: z.string().max(100).optional(), ref: controlRefSchema.shape.ref.optional() }).optional(),
  navigated: z.boolean().optional(),
  urlChanged: z.literal(true).optional(),
  targetDisappeared: z.literal(true).optional(),
  targetReplaced: z.literal(true).optional(),
  actionsAppeared: feedbackCount.optional(),
  actionsDisappeared: feedbackCount.optional(),
  headingsChanged: z.literal(true).optional(),
  statusAppeared: feedbackCount.optional(),
  statusDisappeared: feedbackCount.optional(),
  statusChanged: z.int().min(1).max(OBSERVATION_LIMITS.feedbackStatuses * 2).optional(),
  statusTextWithheld: z.literal(true).optional(),
  gaps: z.array(observationGap).max(3).optional(),
  controls: z.array(z.strictObject({
    ref: controlRefSchema.shape.ref,
    changed: z.array(z.enum(["hasValue", "isChecked", "enabled", "selection", "expanded"])).max(5),
  })).max(OBSERVATION_LIMITS.feedbackControls).optional(),
});
export type AgentActionFeedback = z.output<typeof agentActionFeedbackSchema>;

export const agentObservationSchema = z.strictObject({
  url: z.string().max(2048),
  accessibility: z.array(z.strictObject({ role: z.string().max(100), name: z.string().max(OBSERVATION_LIMITS.nameLength) })).max(OBSERVATION_LIMITS.nodes),
  controls: z.array(agentControlSchema).max(OBSERVATION_LIMITS.controls).optional(),
  truncated: z.literal(true).optional(),
  lastAction: agentActionFeedbackSchema.optional(),
});
export type AgentDecision = z.output<typeof agentDecisionSchema>;
export type AgentAction = z.output<typeof agentActionSchema>;
export type AgentTarget = z.output<typeof agentTargetSchema>;
export type AgentObservation = z.output<typeof agentObservationSchema>;
export type AgentControl = z.output<typeof agentControlSchema>;

/** Normalizes either protocol version to the v2 action shape. */
export function normalizeAgentAction(decision: AgentDecision): AgentAction | undefined {
  if (decision.tool !== "act") return undefined;
  if (decision.schemaVersion === 2) return decision.action;
  const action = decision.action;
  if (action.action === "select") return { action: "select", control: action.target, option: action.option };
  return action as AgentAction;
}

export const agentTraceSchema = z.strictObject({
  schemaVersion: z.literal(1), runId: z.uuid(),
  provider: z.enum(["openai-compatible", "ollama"]), model: z.string(),
  endpointOrigin: z.string(),
  inference: agentSettingsSchema.pick({ temperature: true, ollamaThink: true, ollamaFormat: true }).optional(),
  limits: agentSettingsSchema.pick({ maxActions: true, maxDecisions: true, maxOutputTokens: true, maxTokenBudget: true, requestTimeoutMs: true }),
  /** Absent in older recordings, which used flat observations and decision protocol v1. */
  observationVersion: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional(),
  declaredCompletion: z.boolean(), verifiedCompletion: z.boolean(),
  actionCount: z.int().nonnegative(), decisionCount: z.int().nonnegative(), chargedTokens: z.int().nonnegative(),
  failureKind: z.string().optional(),
  termination: z.strictObject({
    kind: z.enum(["verified", "premature-completion", "verification-unavailable", "unable", "budget-exhausted", "repetition", "action-failure", "cancelled", "unknown"]),
    verification: z.enum(["passed", "failed", "unavailable", "not-run"]),
  }).optional(),
  entries: z.array(z.strictObject({
    sequence: z.int().nonnegative(), url: z.string(), nodeCount: z.int().nonnegative(),
    controlCount: z.int().nonnegative().optional(),
    proposalDigest: z.string(), observationDigest: z.string(), tool: z.enum(["act", "observe", "complete", "unable", "invalid"]),
    action: z.string().optional(),
    targetRef: controlRefSchema.shape.ref.optional(),
    repeated: z.literal(true).optional(),
    repetition: z.strictObject({
      previousDecision: z.int().nonnegative(),
      priorNoChange: z.int().min(1).max(OBSERVATION_LIMITS.repetitionWindow),
      stopped: z.literal(true).optional(),
    }).optional(),
    completion: z.strictObject({
      actionableCount: feedbackCount.or(z.literal(0)),
      statusCount: z.int().min(0).max(OBSERVATION_LIMITS.feedbackStatuses),
      gaps: z.array(observationGap).max(3),
      previousAction: agentActionFeedbackSchema.optional(),
    }).optional(),
    controlStates: z.array(agentControlStateEvidenceSchema).max(OBSERVATION_LIMITS.stateEvidence).optional(),
    feedback: agentActionFeedbackSchema.optional(), stepIndex: z.int().nonnegative().optional(), message: z.string().optional(),
    /** Host policy decision for this proposal. A blocked proposal has no stepIndex: it never executed. */
    policy: z.strictObject({ decision: z.enum(["blocked", "permitted-violation"]), ruleIds: z.array(shortText).max(50) }).optional(),
  })).max(150),
});
export type AgentTrace = z.output<typeof agentTraceSchema>;
