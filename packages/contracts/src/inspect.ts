import { z } from "zod";
import { BLOCKED_HOST_LIMIT } from "./local.js";
import { allowedHostSchema, allowedUrl, httpUrl, semanticRoleSchema } from "./task.js";

/**
 * `agentpath inspect` output, version 1. Every name and label is page-provided, untrusted text: control and
 * format characters are removed and lengths and counts are bounded before it is reported.
 */
export const INSPECTION_VERSION = 1;
export const INSPECTION_LIMITS = { targets: 200, labels: 100, text: 160, allowedHosts: 50 } as const;

export const inspectionRequestSchema = z.strictObject({
  url: z.string().min(1).max(2048),
  allowedHosts: z.array(allowedHostSchema).min(1).max(INSPECTION_LIMITS.allowedHosts),
}).superRefine((request, context) => {
  const url = httpUrl(request.url);
  if (!url) context.addIssue({ code: "custom", path: ["url"], message: "Use an absolute HTTP(S) URL without credentials" });
  else if (!allowedUrl(url, request.allowedHosts)) {
    context.addIssue({ code: "custom", path: ["url"], message: `The URL host ${JSON.stringify(url.host)} is not an allowed host. Hosts match exactly, including any port: --allow ${url.host}` });
  }
});

/**
 * How the exact locator AgentPath uses resolved the entry when it was confirmed:
 * `unique` (one match, usable), `ambiguous` (several, a step would fail), `not-matched` (none, for example
 * after control characters were removed from the name) or `unconfirmed` (the inspection deadline ran out first).
 */
export const inspectionMatchSchema = z.enum(["unique", "ambiguous", "not-matched", "unconfirmed"]);
const pageText = z.string().min(1).max(INSPECTION_LIMITS.text);
const count = z.int().min(0).max(1_000_000);

export const pageInspectionSchema = z.strictObject({
  schemaVersion: z.literal(INSPECTION_VERSION),
  /** The final page URL as origin and path. Query strings and fragments are never reported. */
  url: z.string().max(4096),
  /** Named elements with a role a task can target, in document order, one entry per role and name pair. */
  targets: z.array(z.strictObject({
    role: semanticRoleSchema,
    name: pageText,
    /** The accessible name was longer than the limit; `name` is its prefix and cannot be used verbatim. */
    nameTruncated: z.literal(true).optional(),
    match: inspectionMatchSchema,
    matches: count.optional(),
  })).max(INSPECTION_LIMITS.targets),
  targetsTruncated: z.boolean(),
  /** Elements with a targetable role and an empty accessible name. They cannot be targeted by name. */
  unnamed: z.array(z.strictObject({
    role: semanticRoleSchema,
    count: count.min(1),
    /** All elements with this role, named or not. A name-less wait or assertion target needs exactly one. */
    roleMatches: count.optional(),
  })).max(semanticRoleSchema.options.length),
  /** Text that labels a form control, usable as `{ "by": "label" }` when its match is `unique`. */
  labels: z.array(z.strictObject({
    label: pageText,
    labelTruncated: z.literal(true).optional(),
    match: inspectionMatchSchema,
    matches: count.optional(),
  })).max(INSPECTION_LIMITS.labels),
  labelsTruncated: z.boolean(),
  /** Child frames on the page. Targets inside frames are neither listed nor searched by runs. */
  embeddedFrames: count,
  /** Hosts outside the allowlist whose requests were blocked, most requested first. */
  blockedHosts: z.array(z.strictObject({ host: z.string().min(1).max(260), requests: z.int().min(1) })).max(BLOCKED_HOST_LIMIT),
  blockedHostsTruncated: z.boolean(),
});

export type InspectionRequest = z.output<typeof inspectionRequestSchema>;
export type PageInspection = z.output<typeof pageInspectionSchema>;
export type InspectionMatch = z.output<typeof inspectionMatchSchema>;
