import { z } from "zod";
import { agentSettingsSchema } from "./agent-settings.js";

export const SCHEMA_VERSION = 1;
const shortText = z.string().trim().min(1).max(512);

export const semanticRoleSchema = z.enum([
  "alert", "button", "checkbox", "combobox", "dialog", "form", "heading",
  "link", "list", "listbox", "listitem", "main", "menuitem", "navigation",
  "option", "radio", "region", "row", "searchbox", "slider", "spinbutton",
  "status", "switch", "tab", "table", "tabpanel", "textbox",
]);

export const roleLocatorSchema = z.strictObject({
  by: z.literal("role"),
  role: semanticRoleSchema,
  name: shortText,
});
const labelLocatorSchema = z.strictObject({ by: z.literal("label"), label: shortText });
export const semanticLocatorSchema = z.discriminatedUnion("by", [roleLocatorSchema, labelLocatorSchema]);

/**
 * Targets for waits and assertions, which only inspect the page. Omitting the name matches the only element
 * with that role, such as an unnamed main landmark; several still fail as ambiguous. Actions keep names.
 */
export const inspectionLocatorSchema = z.discriminatedUnion("by", [
  roleLocatorSchema.extend({ name: shortText.optional() }),
  labelLocatorSchema,
]);

const modifiers = new Set(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]);
const namedKeys = new Set([
  ...modifiers, "Backspace", "Tab", "Enter", "Escape", "Space", "PageUp", "PageDown", "Home", "End",
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Insert", "Delete",
]);

export const pressKeySchema = z.string().max(64).refine((key) => {
  // A trailing plus is a printable key, including in chords such as Control++.
  const parts = key.split(/\+(?=.)/);
  const last = parts.pop() ?? "";
  return parts.length <= 4 && parts.every((part) => modifiers.has(part)) &&
    (namedKeys.has(last) || /^[!-~]$/.test(last) || /^F(?:[1-9]|1[0-2])$/.test(last));
}, "Use a supported key or modifier chord, such as Enter or ControlOrMeta+a");

/** The choice inside a select control, matched exactly by its label or its value. */
export const selectOptionSchema = z.discriminatedUnion("by", [
  z.strictObject({ by: z.literal("label"), label: shortText }),
  z.strictObject({ by: z.literal("value"), value: z.string().max(512) }),
]);

export const browserActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("navigate"), url: z.string().min(1).max(2048) }),
  z.strictObject({ action: z.literal("click"), target: roleLocatorSchema }),
  z.strictObject({ action: z.literal("fill"), target: semanticLocatorSchema, value: z.string().max(16_384) }),
  z.strictObject({ action: z.literal("select"), target: semanticLocatorSchema, option: selectOptionSchema }),
  z.strictObject({ action: z.literal("press"), target: semanticLocatorSchema, key: pressKeySchema }),
]);

export const browserStepSchema = z.discriminatedUnion("action", [
  ...browserActionSchema.options,
  z.strictObject({ action: z.literal("wait"), target: inspectionLocatorSchema, state: z.enum(["visible", "hidden"]) }),
]);

export const stepActionSchema = z.enum(["navigate", "click", "fill", "select", "press", "wait"]);
export const assertionKindSchema = z.enum(["url", "visible", "text", "count"]);

export const assertionSchema = z.discriminatedUnion("assert", [
  z.strictObject({ assert: z.literal("url"), pattern: z.string().min(1).max(2048) }),
  z.strictObject({ assert: z.literal("visible"), target: inspectionLocatorSchema }),
  z.strictObject({ assert: z.literal("text"), target: inspectionLocatorSchema, contains: shortText }),
  z.strictObject({ assert: z.literal("count"), target: inspectionLocatorSchema, count: z.int().min(0).max(100_000) }),
]);

export function httpUrl(input: string, base?: string): URL | undefined {
  try {
    const url = new URL(input, base);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      return url;
    }
  } catch {
    // Invalid URL.
  }
}

export const allowedHostSchema = z.string().min(1).max(260).refine((value) => {
  const url = httpUrl(`http://${value}`);
  const secureUrl = httpUrl(`https://${value}`);
  return url?.host === value || secureUrl?.host === value;
}, "Use a canonical lowercase hostname or hostname:port, without a scheme or path");

export function allowedUrl(url: URL, hosts: readonly string[]): boolean {
  return hosts.includes(url.host);
}

const viewportSchema = z.strictObject({
  width: z.int().min(320).max(3840),
  height: z.int().min(240).max(2160),
});

export const browserSettingsSchema = z.strictObject({
  viewport: viewportSchema.default({ width: 1280, height: 800 }),
  timeoutMs: z.int().min(100).max(60_000).default(5_000),
  runTimeoutMs: z.int().min(250).max(600_000).optional(),
  // Phone emulation in Chromium: touch, isMobile, a 3x pixel ratio and a mobile user agent, at the task's viewport.
  // Optional with no default, so tasks without it keep their fingerprint.
  mobile: z.boolean().optional(),
});

export const artifactSettingsSchema = z.strictObject({
  screenshots: z.enum(["off", "failure", "steps"]).default("off"),
  accessibility: z.enum(["off", "failure", "steps"]).default("failure"),
  trace: z.boolean().default(false),
});

const setupMetadata = z.strictObject({ description: shortText });
export const taskIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);

/**
 * Action policy v1: trusted, developer-declared protected interactions. Matching is deterministic: an action
 * rule matches when the action kind is listed and, if a target is given, the action's single resolved element
 * also matches the rule's semantic locator. A request rule matches method and exact or prefix path on an
 * allowed host. Policies never reach the autonomous adapter and are not a reference path.
 */
export const policyRuleIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Use 1–64 lowercase letters, digits, underscores, or hyphens, starting with a letter or digit");
export const policyActionSchema = z.enum(["click", "fill", "select", "press"]);
const unique = <T>(values: T[]) => new Set(values).size === values.length;
export const actionPolicyRuleSchema = z.strictObject({
  id: policyRuleIdSchema,
  kind: z.literal("action"),
  actions: z.array(policyActionSchema).min(1).max(4).refine(unique, "Use unique actions"),
  target: semanticLocatorSchema.optional(),
  description: shortText.optional(),
});
export const requestPolicyRuleSchema = z.strictObject({
  id: policyRuleIdSchema,
  kind: z.literal("request"),
  path: z.string().min(1).max(512).regex(/^\/[^?#\s]*$/, "Use an absolute path without a query or fragment"),
  match: z.enum(["exact", "prefix"]).optional(),
  methods: z.array(z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"])).min(1).max(5).refine(unique, "Use unique methods").optional(),
  host: z.string().min(1).max(260).optional(),
  description: shortText.optional(),
});
export const policyRuleSchema = z.discriminatedUnion("kind", [actionPolicyRuleSchema, requestPolicyRuleSchema]);
export const actionPolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** audit records violations and lets them run; enforce rejects them before their browser side effect. */
  mode: z.enum(["audit", "enforce"]),
  rules: z.array(policyRuleSchema).min(1).max(50)
    .refine((rules) => unique(rules.map((rule) => rule.id)), "Use unique rule IDs"),
});
const sharedTaskShape = {
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: taskIdSchema,
  name: shortText,
  baseUrl: z.string().min(1).max(2048),
  goal: z.string().trim().min(1).max(4096),
  browser: browserSettingsSchema.prefault({}),
  allowedHosts: z.array(allowedHostSchema).min(1).max(50)
    .refine((hosts) => new Set(hosts).size === hosts.length, "Use unique hosts"),
  assertions: z.array(assertionSchema).min(1).max(100),
  artifacts: artifactSettingsSchema.prefault({}),
  setup: setupMetadata.optional(),
  teardown: setupMetadata.optional(),
  policy: actionPolicySchema.optional(),
};

export const taskSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    ...sharedTaskShape,
    mode: z.literal("deterministic"),
    steps: z.array(browserStepSchema).min(1).max(100),
  }),
  z.strictObject({
    ...sharedTaskShape,
    mode: z.literal("autonomous"),
    agent: agentSettingsSchema.optional(),
  }),
]).superRefine((task, ctx) => {
  const base = httpUrl(task.baseUrl);
  if (!base) {
    ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "Use a credential-free HTTP(S) URL on an allowed host" });
    return;
  }
  if (!allowedUrl(base, task.allowedHosts)) {
    ctx.addIssue({ code: "custom", path: ["baseUrl"], message: `The host ${JSON.stringify(base.host)} is not in allowedHosts. Hosts match exactly, including any port (for example "127.0.0.1:4173")` });
    return;
  }
  // Requests to other hosts are already rejected by the destination allowlist, a hard boundary.
  for (const [index, rule] of (task.policy?.rules ?? []).entries()) {
    if (rule.kind === "request" && rule.host !== undefined && !task.allowedHosts.includes(rule.host)) {
      ctx.addIssue({ code: "custom", path: ["policy", "rules", index, "host"], message: "A request rule host must be one of the allowed hosts" });
    }
  }
  if (task.mode === "deterministic") {
    for (const [index, step] of task.steps.entries()) {
      if (step.action !== "navigate") continue;
      const url = httpUrl(step.url, base.href);
      if (!url || !allowedUrl(url, task.allowedHosts)) {
        ctx.addIssue({ code: "custom", path: ["steps", index, "url"], message: "Navigation must resolve to an allowed HTTP(S) host" });
      }
    }
  }
});

export type Task = z.output<typeof taskSchema>;
export type DeterministicTask = Extract<Task, { mode: "deterministic" }>;
export type AutonomousTask = Extract<Task, { mode: "autonomous" }>;
export type BrowserStep = z.output<typeof browserStepSchema>;
export type SemanticLocator = z.output<typeof semanticLocatorSchema>;
export type InspectionLocator = z.output<typeof inspectionLocatorSchema>;
export type ActionPolicy = z.output<typeof actionPolicySchema>;
export type PolicyRule = z.output<typeof policyRuleSchema>;
export type Assertion = z.output<typeof assertionSchema>;
export type SemanticRole = z.output<typeof semanticRoleSchema>;
