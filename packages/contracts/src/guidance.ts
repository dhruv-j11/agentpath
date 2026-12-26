import type { BrowserObservations, RunPlan } from "./local.js";
import type { Failure } from "./run.js";
import type { DeterministicTask, Task } from "./task.js";

/**
 * Failure guidance: derived on demand from a stored failure, the failed operation and browser
 * observations. Pure and dependency-free, so the CLI, the local API and Studio derive the same guidance.
 * It is never stored, never sent to an autonomous adapter and never applied. Every statement is tied to a
 * recorded fact; with no qualifying fact, the guidance says nothing.
 */
export type SuggestedChange = {
  /** RFC 6902 operation on the task file. */
  op: "replace" | "add";
  path: string;
  value: unknown;
  /** The recorded fact the change follows from. */
  because: string;
};

export type GuidanceFinding = {
  /** Where the recorded evidence points. "unclear" findings state a fact without a direction. */
  pointsTo: "task" | "site" | "unclear";
  statement: string;
};

/** Where a set of findings points: the site if any finding does, else the task if any does, else unclear. */
export function evidenceDirection(findings: readonly { pointsTo: GuidanceFinding["pointsTo"] }[]): GuidanceFinding["pointsTo"] {
  if (findings.some((finding) => finding.pointsTo === "site")) return "site";
  return findings.some((finding) => finding.pointsTo === "task") ? "task" : "unclear";
}

/**
 * Findings from failed requests. Only failures the site owns point to the site: a network error, a server error
 * (5xx), or a missing resource (404, 410). A refused sign-in (401, 403, 407) or rate limit (429) usually means the
 * test environment lacks credentials or quota, and other 4xx can answer input the task sent, so those are facts.
 */
export function failedRequestFindings(failed: NonNullable<BrowserObservations["failedRequests"]>): GuidanceFinding[] {
  const findings: GuidanceFinding[] = [];
  const listed = (entries: typeof failed) => entries.slice(0, 3)
    .map((entry) => `${entry.method} ${entry.host}${entry.path} → ${entry.status ?? "network error"}`).join("; ");
  const siteOwned = failed.filter((entry) => entry.status === undefined || entry.status >= 500 || entry.status === 404 || entry.status === 410);
  const refused = failed.filter((entry) => entry.status !== undefined && [401, 403, 407, 429].includes(entry.status));
  const rejected = failed.filter((entry) => !siteOwned.includes(entry) && !refused.includes(entry));
  if (siteOwned.length) findings.push({ pointsTo: "site", statement: `Requests to allowed hosts failed: ${listed(siteOwned)}.` });
  if (refused.length) {
    findings.push({ pointsTo: "unclear", statement: `Requests to allowed hosts were refused for sign-in, permission or rate limits: ${listed(refused)}. The test environment may need credentials or quota; this alone does not show the site is broken.` });
  }
  if (rejected.length) {
    findings.push({ pointsTo: "unclear", statement: `Requests to allowed hosts were rejected: ${listed(rejected)}. This can answer input the task sent, or be a site defect.` });
  }
  return findings;
}

export type FailureGuidance = {
  /** JSON Pointer of the failed operation in the task file, such as /steps/2 or /assertions/0. */
  taskPath?: string;
  findings: GuidanceFinding[];
  suggestedChanges: SuggestedChange[];
};

const quote = (value: string) => JSON.stringify(value);
const relationText = {
  "same-name-other-role": "has the same name with a different role",
  "case-or-spacing": "differs only in case, spacing or punctuation",
  "similar-name": "has a similar name",
  "accessible-name-matches-label": "is a control whose accessible name equals the requested label",
  "visible-text-matches": "shows the requested name as its visible text but has a different accessible name",
} as const;

const tokens = (value: string) => value.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/**
 * How a similar name differs from the requested one, word by word. A near match that differs by an
 * identifier (a word containing a digit, such as an invoice number), or that drops or replaces a whole
 * requested word, is likely a different record on a page of repeated controls, not a misspelling of the
 * requested one. Words that differ by a small edit (a typo, a plural) pair up and do not count. A name that
 * keeps every requested word and adds words without digits ("Email address" for "Email") is not flagged.
 */
export function nameDifference(requested: string, candidate: string): "identifier" | "word" | undefined {
  // The same letters split differently ("E-mail" and "Email") cannot be a different word, but the same digits
  // grouped differently ("Room 1-23" and "Room 12-3") are a different identifier.
  if (tokens(requested).join("") === tokens(candidate).join("")) {
    const groups = (value: string) => (value.normalize("NFKC").match(/\p{N}+/gu) ?? []).join(" ");
    return groups(requested) === groups(candidate) ? undefined : "identifier";
  }
  const left = tokens(requested);
  const right = tokens(candidate);
  for (const word of [...left]) {
    const index = right.indexOf(word);
    if (index >= 0) { right.splice(index, 1); left.splice(left.indexOf(word), 1); }
  }
  let identifier = false;
  let word = false;
  for (const wanted of left) {
    const index = right.findIndex((other) => editDistance(wanted, other) <= (Math.min(wanted.length, other.length) >= 4 ? 2 : 1));
    if (index < 0) { word = true; identifier ||= /\p{N}/u.test(wanted); continue; }
    const [paired] = right.splice(index, 1);
    if (/\p{N}/u.test(wanted) || /\p{N}/u.test(paired!)) identifier = true;
  }
  // Extra words on the page's side keep every requested word (a fuller label, such as "Email address" for
  // "Email"); they count only when they carry an identifier.
  if (right.some((other) => /\p{N}/u.test(other))) identifier = true;
  return identifier ? "identifier" : word ? "word" : undefined;
}

/**
 * A name shaped like a message key ("settings.update_profile", "auth.login"): lowercase segments joined by
 * dots, with no spaces, and an underscore, a second dot or a long last segment, so a file name such as
 * "main.go" or "index.html" is not one. Shown where a translated name belongs, it may be a missing translation
 * rather than a rename, so it is never suggested in place of a name that is not itself shaped like one. The
 * shape alone cannot tell a key from a file or host name ("vite.config.ts"), so it is reported as a fact.
 */
export function messageKey(name: string): boolean {
  if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(name)) return false;
  const segments = name.split(".");
  return name.includes("_") || segments.length > 2 || segments.at(-1)!.length >= 5;
}

/** Roles a user operates. A near match outside them cannot stand in for one of them, and the reverse. */
const WIDGETS = new Set(["button", "checkbox", "combobox", "link", "listbox", "menuitem", "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox"]);
/** Roles an action that types or chooses can operate; other actions on a control take any widget role. */
const ACCEPTS: Record<string, ReadonlySet<string>> = {
  fill: new Set(["textbox", "searchbox", "combobox", "spinbutton"]),
  select: new Set(["combobox", "listbox"]),
};

/**
 * Whether a near match of the given role could replace the requested target in the failed operation. A
 * suggestion to click a form, or to assert on a heading where a button was named, would change what the
 * operation does, not fix its target. A label target always names a control.
 */
function canStandIn(where: GuidanceOperation, role: string): boolean {
  const accepts = where.action ? ACCEPTS[where.action] : undefined;
  if (accepts) return accepts.has(role);
  if (where.action === "click" || where.action === "press") return WIDGETS.has(role);
  const target = where.target;
  if (!target) return true;
  return (target.by === "label" || WIDGETS.has(target.role)) === WIDGETS.has(role);
}

/** The failed operation, as a task file or a recorded run plan describes it. */
export type GuidanceOperation = {
  /** JSON Pointer of the operation in the task file. */
  path: string;
  kind: "step" | "assertion";
  action?: string;
  target?: { by: "role"; role: string; name?: string } | { by: "label"; label: string };
  optionBy?: "label" | "value";
};

export function taskOperation(task: Task, failure: Failure): GuidanceOperation | undefined {
  const { location } = failure;
  if (location.phase === "step" && task.mode === "deterministic") {
    const step = (task as DeterministicTask).steps[location.index];
    if (!step) return undefined;
    return { path: `/steps/${location.index}`, kind: "step", action: step.action,
      ...("target" in step ? { target: step.target } : {}), ...(step.action === "select" ? { optionBy: step.option.by } : {}) };
  }
  if (location.phase === "assertion") {
    const assertion = task.assertions[location.index];
    if (!assertion) return undefined;
    return { path: `/assertions/${location.index}`, kind: "assertion", ...("target" in assertion ? { target: assertion.target } : {}) };
  }
  return undefined;
}

/**
 * What a failed assertion asked for, quoted from the task file itself (operator data, not page data).
 * The stored record says only "the configured text" or "the configured pattern", so this is shown only
 * when the task file is at hand, and nothing new is stored.
 */
export function configuredExpectation(task: Task, failure: Failure): string | undefined {
  if (failure.location.phase !== "assertion") return undefined;
  const assertion = task.assertions[failure.location.index];
  // Text that contains a value the task types is not repeated, as the stored plan does not repeat it.
  const typed = task.mode === "deterministic"
    ? (task as DeterministicTask).steps.flatMap((step) => step.action === "fill" && step.value.trim() ? [step.value.trim().toLowerCase()] : []) : [];
  const typesInto = (value: string) => typed.some((entry) => value.toLowerCase().includes(entry));
  if (assertion?.assert === "text") {
    return typesInto(assertion.contains) ? "Expected text (task file): not shown, because it contains a value the task types."
      : `Expected text (task file): contains ${JSON.stringify(assertion.contains)}`;
  }
  if (assertion?.assert === "url") {
    return typesInto(assertion.pattern) ? "Expected URL (task file): not shown, because it contains a value the task types."
      : `Expected URL (task file): ${JSON.stringify(assertion.pattern)}`;
  }
  return undefined;
}

/** The failed operation as a stored run plan recorded it, for guidance on a run whose task file is not at hand. */
export function planOperation(plan: RunPlan | undefined, failure: Failure): GuidanceOperation | undefined {
  const { location } = failure;
  if (location.phase !== "step" && location.phase !== "assertion") return undefined;
  const entry = location.phase === "step" ? plan?.steps[location.index] : plan?.assertions[location.index];
  const path = `/${location.phase === "step" ? "steps" : "assertions"}/${location.index}`;
  const recorded = entry?.target;
  const target = !recorded || recorded.nameState ? undefined
    : recorded.by === "label" ? { by: "label" as const, label: recorded.name }
    : recorded.role ? { by: "role" as const, role: recorded.role, ...(recorded.name ? { name: recorded.name } : {}) } : undefined;
  return { path, kind: location.phase, ...(location.phase === "step" ? { action: location.action } : {}), ...(target ? { target } : {}) };
}

/** Rounds a needed timeout up with headroom: 1.5 times the observed time, in whole half-seconds. */
export function suggestedTimeout(afterMs: number, currentMs: number): number {
  return Math.min(60_000, Math.max(currentMs + 500, Math.ceil((afterMs * 1.5) / 500) * 500));
}

/**
 * The suggested changes made applicable to the task file as written. RFC 6902 `replace` needs the member to
 * exist and `add` needs its parent, so a change under a member the file leaves to its default (such as
 * `/browser/timeoutMs` in a file without `browser`) becomes an `add` of the missing member.
 */
export function fitChanges(document: unknown, changes: readonly SuggestedChange[]): SuggestedChange[] {
  const unescape = (segment: string) => segment.replace(/~1/g, "/").replace(/~0/g, "~");
  const escape = (segment: string) => segment.replace(/~/g, "~0").replace(/\//g, "~1");
  return changes.map((change) => {
    const segments = change.path.split("/").slice(1).map(unescape);
    let node: unknown = document;
    let depth = 0;
    for (const segment of segments) {
      if (typeof node !== "object" || node === null || !Object.hasOwn(node, segment)) break;
      node = (node as Record<string, unknown>)[segment];
      depth++;
    }
    if (depth === segments.length) return change;
    if (depth === segments.length - 1) return change.op === "add" ? change : { ...change, op: "add" };
    let value = change.value;
    for (let index = segments.length - 1; index > depth; index--) value = { [segments[index]!]: value };
    return { ...change, op: "add", path: `/${segments.slice(0, depth + 1).map(escape).join("/")}`, value };
  });
}

/** Guidance for a failure of a task. With the task file as written, its changes apply to that file as they stand. */
export function failureGuidance(task: Task, failure: Failure, browser?: BrowserObservations, document?: unknown): FailureGuidance {
  const guidance = guidanceFor(taskOperation(task, failure), failure, browser, task.browser.timeoutMs);
  return document === undefined ? guidance : { ...guidance, suggestedChanges: fitChanges(document, guidance.suggestedChanges) };
}

/** Guidance for an operation described by a task file or by a recorded run plan. */
export function guidanceFor(where: GuidanceOperation | undefined, failure: Failure, browser?: BrowserObservations, timeoutMs?: number): FailureGuidance {
  const findings: GuidanceFinding[] = [];
  const suggestedChanges: SuggestedChange[] = [];
  const { observation } = failure;
  const target = where?.target;

  if (observation.labelState === "detached" && target?.by === "label") {
    findings.push({ pointsTo: "site", statement: `A <label> with the text ${quote(target.label)} is on the page but is not associated with any control (no matching for= and no nested control). The control lost its accessible label.` });
  }

  const otherRecords: string[] = [];
  const cannotStandIn: string[] = [];
  const messageKeys: string[] = [];
  for (const match of observation.nearMatches ?? []) {
    if (!where) break;
    // A similar name that differs by an identifier or a whole word may be another record: a fact, never a fix.
    const requested = match.role === "option" ? undefined : target?.by === "role" ? target.name : target?.label;
    // Names with the same letters (case, spacing or punctuation, or another role) are checked too: their digits can regroup.
    if (match.relation !== "accessible-name-matches-label" && match.relation !== "visible-text-matches" && requested !== undefined &&
      match.name !== requested && nameDifference(requested, match.name)) {
      otherRecords.push(`${match.role} ${quote(match.name)}`);
      continue;
    }
    if (match.role === "option" && where.action === "select" && where.optionBy === "label") {
      suggestedChanges.push({ op: "replace", path: `${where.path}/option/label`, value: match.name,
        because: `The control has the option ${quote(match.name)}, which ${relationText[match.relation]}.` });
      continue;
    }
    if (!target) continue;
    if (requested !== undefined && messageKey(match.name) && !messageKey(requested)) {
      messageKeys.push(`${match.role} ${quote(match.name)}`);
      continue;
    }
    if (!canStandIn(where, match.role)) {
      cannotStandIn.push(`${match.role} ${quote(match.name)}`);
      continue;
    }
    const relation = match.relation === "same-name-other-role" && match.name !== requested
      ? "has a different role, and a name that differs only in case, spacing or punctuation" : relationText[match.relation];
    const because = `The page has ${match.role} ${quote(match.name)}, which ${relation}.`;
    if (target.by === "label") {
      // Label targets only appear where role targets are also accepted, so the role and name can replace it.
      suggestedChanges.push({ op: "replace", path: `${where.path}/target`, value: { by: "role", role: match.role, name: match.name }, because });
      continue;
    }
    if (match.relation === "same-name-other-role") {
      if (match.name === target.name) suggestedChanges.push({ op: "replace", path: `${where.path}/target/role`, value: match.role, because });
      else suggestedChanges.push({ op: "replace", path: `${where.path}/target`, value: { by: "role", role: match.role, name: match.name }, because });
    } else {
      suggestedChanges.push({ op: "replace", path: `${where.path}/target/name`, value: match.name, because });
    }
  }
  if (otherRecords.length) {
    const one = otherRecords.length === 1;
    findings.push({ pointsTo: "unclear", statement: `The page has ${otherRecords.join(", ")}, whose ${one ? "name differs" : "names differ"} from the requested one by an identifier or a whole word. ${one ? "It is" : "They are"} likely ${one ? "a different record" : "different records"}, so ${one ? "it is" : "they are"} not suggested.` });
  }
  if (messageKeys.length) {
    const one = messageKeys.length === 1;
    // A fact, not a direction: a file name or host name can have the same shape as a message key.
    findings.push({ pointsTo: "unclear", statement: `The page has ${messageKeys.join(", ")}, ${one ? "a name" : "names"} shaped like an untranslated message key where a readable name is requested. If ${one ? "it is one" : "they are"}, the page is missing a translation, and changing the target to ${one ? "it" : "them"} would hide that, so ${one ? "it is" : "they are"} not suggested.` });
  }
  if (cannotStandIn.length) {
    const one = cannotStandIn.length === 1;
    const operation = where?.action && where.kind === "step" ? `a ${where.action}` : "the requested target";
    findings.push({ pointsTo: "unclear", statement: `The page has ${cannotStandIn.join(", ")}, with a similar name, but ${one ? "its role cannot" : "their roles cannot"} stand in for ${operation}, so ${one ? "it is" : "they are"} not suggested.` });
  }
  if (suggestedChanges.length && !observation.labelState) {
    findings.push({ pointsTo: "task", statement: "The page has a target close to the requested one. If the page's current naming is intended, the task's target is out of date; if not, the page changed." });
  }
  if (observation.nearMatchesRedacted && !observation.labelState) {
    const one = observation.nearMatchesRedacted === 1;
    findings.push({ pointsTo: "unclear", statement: `${observation.nearMatchesRedacted} similar ${one ? "target was" : "targets were"} on the page, but ${one ? "its name contains" : "their names contain"} a value the task types, so ${one ? "it is" : "they are"} not recorded, even with text capture.` });
  }
  if (observation.nearMatchesWithheld && !observation.labelState) {
    // A fact, not a direction: the names that would say which way it points were not recorded.
    findings.push({ pointsTo: "unclear", statement: `${observation.nearMatchesWithheld} similar ${observation.nearMatchesWithheld === 1 ? "target was" : "targets were"} on the page, but ${observation.nearMatchesWithheld === 1 ? "its name was" : "their names were"} withheld because input had been typed. A run with text capture lists them with typed values redacted.` });
  }

  const late = observation.lateCheck;
  if (late?.outcome === "passed-later" && late.afterMs !== undefined) {
    const timeout = observation.timeoutMs ?? timeoutMs ?? 5_000;
    findings.push({ pointsTo: "task", statement: `The same check passed ${late.afterMs} ms after the operation started, later than the ${timeout} ms operation timeout. The page is slower than the timeout allows.` });
    suggestedChanges.push({ op: "replace", path: "/browser/timeoutMs", value: suggestedTimeout(late.afterMs, timeout),
      because: `The condition held after ${late.afterMs} ms.` });
  } else if (late?.outcome === "still-failing") {
    findings.push({ pointsTo: "unclear", statement: `The same check still failed after a further ${late.windowMs} ms of observation without acting. A longer timeout alone is unlikely to fix this.` });
  }

  const blocked = browser?.blockedHosts ?? [];
  if (blocked.length && failure.category !== "NAVIGATION_FAILURE") {
    for (const { host } of blocked.slice(0, 3)) {
      if (host.startsWith("[")) continue;
      suggestedChanges.push({ op: "add", path: "/allowedHosts/-", value: host,
        because: `The page requested ${quote(host)}, which is outside allowedHosts and was blocked. Add it only if the page needs it.` });
    }
    findings.push({ pointsTo: "unclear", statement: "The page requested hosts outside allowedHosts, and they were blocked. If the page needs them (scripts, styles, APIs), allowedHosts is incomplete." });
  }

  findings.push(...failedRequestFindings(browser?.failedRequests ?? []));

  const alerts = observation.pageMessages?.filter((message) => message.role === "alert") ?? [];
  if (alerts.length) {
    const text = alerts.find((message) => message.text)?.text;
    findings.push({ pointsTo: "unclear", statement: text ? `The page showed an alert at failure: ${quote(text)}.` : "The page showed an alert at failure (its text was not captured)." });
  }

  if (failure.category === "NAVIGATION_FAILURE" && observation.disallowedHost && !observation.disallowedHost.startsWith("[")) {
    findings.push({ pointsTo: "unclear", statement: `The page navigated to ${quote(observation.disallowedHost)}, outside allowedHosts. Either the site redirects somewhere it should not, or allowedHosts is missing a host the flow legitimately uses.` });
  }

  // Keep the list short and free of duplicates; the first changes come from the most specific facts.
  const seen = new Set<string>();
  const unique = suggestedChanges.filter((change) => {
    const key = `${change.op} ${change.path} ${JSON.stringify(change.value)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 5);
  // A site defect fact outranks every suggestion: no change is offered when evidence points to the site.
  const siteDefect = findings.some((finding) => finding.pointsTo === "site");
  return { ...(where ? { taskPath: where.path } : {}), findings, suggestedChanges: siteDefect ? [] : unique };
}
