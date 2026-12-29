import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { FAILED_REQUEST_LIMIT, FAILED_REQUEST_PATH_LIMIT, guidanceFor } from "@agentpath/contracts";
import type { BrowserObservations, Failure, FailureGuidance, GuidanceFinding, GuidanceOperation, InspectionLocator, LiveFinding, NearMatch, SemanticRole } from "@agentpath/contracts";
import { liveFindingSchema, messageKey, nameDifference, SCHEMA_VERSION, semanticRoleSchema } from "@agentpath/contracts";
import { findNearMatches, snapshotRoleEntries, snapshotTargets } from "./locators.js";

/**
 * Explains failures of an existing Playwright suite from the files Playwright already writes to its output
 * directory: `error-context.md` (written for every failed test) and, when the suite records traces,
 * `trace.zip`. Nothing is re-run and the page is not visited, so there is no late check and no egress
 * sinkhole; the result says so. Both files are undocumented formats; anything that does not parse is
 * reported as unreadable instead of guessed.
 */
export type PlaywrightLocator = InspectionLocator & { exact: boolean };

export type PlaywrightExplanation = {
  /** Directory of the failed test's output, relative to the results directory. */
  directory: string;
  test?: string;
  location?: string;
  status: "explained" | "unsupported-locator" | "no-locator" | "unreadable" | "several-pages";
  locator?: PlaywrightLocator;
  /** The failure kind as Playwright's error text states it. */
  errorKind?: "missing" | "strict" | "expect" | "other";
  /** Whether a target matching the locator appears in Playwright's page snapshot taken at the failure. */
  presentInSnapshot?: boolean;
  nearMatches?: NearMatch[];
  failedRequests?: BrowserObservations["failedRequests"];
  trace: "read" | "absent" | "unreadable";
  guidance?: FailureGuidance;
  /** Suggested Playwright locators, from the guidance; never applied. */
  suggestedLocators?: string[];
  reason?: string;
  /** Whether the AgentPath fixture recorded the live page for this test (`agentpath-live.json`). */
  /** "no-page": the fixture ran for the failed test but read no page of it; `liveReason` says why. */
  live: "read" | "absent" | "unreadable" | "no-page";
  liveReason?: string;
  /** The failed locator chain as the fixture rebuilt it on the live page, with each step's match count. */
  chain?: NonNullable<LiveFinding["chain"]>;
  /** The fixture's repeat of the failed lookup, without acting. */
  lateCheck?: NonNullable<LiveFinding["lateCheck"]>;
  /**
   * For an explained failure: "compared" when the failing locator (or the chain step that matched nothing) was
   * compared with names or values on the page; "located-only" when the fixture only counted the chain's steps.
   */
  comparison?: "compared" | "located-only";
};

/** Reads the fixture's file for one test; anything that does not parse is "unreadable", never trusted. */
export function readLiveFinding(text: string): LiveFinding | "unreadable" {
  try {
    const parsed = liveFindingSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : "unreadable";
  } catch {
    return "unreadable";
  }
}

const FILE_LIMIT = 2 * 1024 * 1024;
const TRACE_LIMIT = 512 * 1024 * 1024;
const ENTRY_LIMIT = 64 * 1024 * 1024;
/** Total inflated bytes across the entries read from one trace, so many large entries cannot add up unbounded. */
const INFLATED_LIMIT = 128 * 1024 * 1024;
const DIRECTORY_LIMIT = 5_000;
/**
 * Trace format versions whose network entries were checked field by field (the fields read below): 10 is
 * Playwright 1.65, 8 is Playwright 1.61. A version not checked, 9 included, is reported as unreadable.
 */
const TRACE_VERSIONS = new Set([8, 10]);
const roles = new Set<string>(semanticRoleSchema.options);

const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "");

/**
 * The fenced blocks of a markdown section, as the pattern /```([a-z]*)\n([\s\S]*?)\n```/g would find them, in
 * linear time. Page text reaches these sections (a failed expect() prints what it received), and the regular
 * expression backtracks quadratically on many unclosed fences: 2 MiB took about two minutes.
 */
function fencedBlocks(text: string, limit = Infinity): { language: string; body: string }[] {
  const blocks: { language: string; body: string }[] = [];
  let from = 0;
  while (blocks.length < limit) {
    const open = text.indexOf("```", from);
    if (open < 0) break;
    let newline = open + 3;
    while (newline < text.length && text.charCodeAt(newline) >= 97 && text.charCodeAt(newline) <= 122) newline++;
    if (text[newline] !== "\n") { from = open + 1; continue; }
    const close = text.indexOf("\n```", newline + 1);
    // No closing fence after this opening means none after any later one either.
    if (close < 0) break;
    blocks.push({ language: text.slice(open + 3, newline), body: text.slice(newline + 1, close) });
    from = close + 4;
  }
  return blocks;
}

/** Sections of an `error-context.md`, by heading. */
export function parseErrorContext(markdown: string): { test?: string; location?: string; error?: string; snapshot?: string } {
  const text = stripAnsi(markdown);
  const section = (heading: string) => {
    const start = text.indexOf(`\n# ${heading}\n`);
    if (start < 0) return undefined;
    const rest = text.slice(start + heading.length + 4);
    const next = rest.search(/\n# [A-Z]/);
    return next < 0 ? rest : rest.slice(0, next);
  };
  // The error details can hold several blocks, such as a test timeout followed by the locator error it cut
  // short. A failed expect() adds a yaml block there: the aria snapshot it took, in place of a Page snapshot.
  const details = fencedBlocks(section("Error details") ?? "");
  const errors = details.filter((block) => block.language !== "yaml").map((block) => block.body);
  const expectSnapshot = details.find((block) => block.language === "yaml")?.body;
  const info = section("Test info") ?? "";
  return {
    test: /^- Name: (.+)$/m.exec(info)?.[1]?.trim(),
    location: /^- Location: (.+)$/m.exec(info)?.[1]?.trim(),
    error: errors.length ? errors.join("\n") : undefined,
    snapshot: fencedBlocks(section("Page snapshot") ?? "", 1)[0]?.body ?? expectSnapshot,
  };
}

// A JavaScript single- or double-quoted string literal as Playwright prints it.
const literal = String.raw`'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"`;
const unquote = (value: string) => {
  const body = value.slice(1, -1);
  return body.replace(/\\(.)/g, (_, character: string) => character);
};

/**
 * The failed locator from Playwright's error text. Only a page-level `getByRole` with a string name or a
 * `getByLabel` with a string label is supported: a chained, scoped, regular-expression or other locator
 * returns undefined with the reason, because AgentPath would otherwise compare a different target.
 */
export function parseFailedLocator(error: string): { locator?: PlaywrightLocator; reason?: string; text?: string } {
  const text = stripAnsi(error);
  const line = /(?:waiting for |Locator: )(\S.*)$/m.exec(text)?.[1]?.trim();
  if (!line) return { reason: "The error text names no locator." };
  const role = new RegExp(String.raw`^getByRole\((${literal})(?:, \{ name: (${literal})(, exact: true)? \})?\)$`).exec(line);
  if (role) {
    const roleName = unquote(role[1]!);
    if (!roles.has(roleName)) return { text: line, reason: `The role ${JSON.stringify(roleName)} is not one AgentPath targets.` };
    if (role[2] === undefined) return { text: line, reason: "A role without a name cannot be compared with names on the page." };
    return { text: line, locator: { by: "role", role: roleName as SemanticRole, name: unquote(role[2]), exact: Boolean(role[3]) } };
  }
  const label = new RegExp(String.raw`^getByLabel\((${literal})(, \{ exact: true \})?\)$`).exec(line);
  if (label) return { text: line, locator: { by: "label", label: unquote(label[1]!), exact: Boolean(label[2]) } };
  return { text: line, reason: "Only a page-level getByRole with a string name, or getByLabel with a string, is supported; chained, scoped and regular-expression locators are not." };
}

function errorKind(error: string): PlaywrightExplanation["errorKind"] {
  if (/strict mode violation/i.test(error)) return "strict";
  if (/Timeout \d+ms exceeded|Test timeout of \d+ms exceeded/i.test(error)) return "missing";
  if (/expect\(/.test(error) || /element\(s\) not found/i.test(error)) return "expect";
  return "other";
}

const LABELLED = new Set<string>(["textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "spinbutton", "slider"]);
/** What getByLabel can find besides those controls: a labelled <output>, whose role is status. */
const LABEL_TARGETS = new Set<string>([...LABELLED, "status"]);

/** Whether Playwright's own matching rule would find the locator among the snapshot's targets. */
export function matchesInSnapshot(locator: PlaywrightLocator, snapshot: string): boolean {
  const wanted = locator.by === "role" ? locator.name! : locator.label;
  const same = (name: string) => locator.exact ? name === wanted : fold(name).includes(fold(wanted));
  // getByLabel finds labelled controls, so a heading or button that contains the label text does not count.
  return snapshotRoleEntries(snapshot).some((entry) => entry.name !== undefined
    && (locator.by === "label" ? LABEL_TARGETS.has(entry.role) : entry.role === locator.role) && same(entry.name));
}

// ---- trace.zip: only the network log is read ------------------------------------------------------------

/** Entries of a zip archive whose names pass `wanted`, inflated with a size limit. Zip64 is not supported. */
export function readZipEntries(archive: Buffer, wanted: (name: string) => boolean): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  let inflated = 0;
  let end = -1;
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 65_557); i--) {
    if (archive.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("not a zip archive");
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== 0x02014b50) throw new Error("bad central directory");
    const method = archive.readUInt16LE(offset + 10);
    const compressed = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;
    if (!wanted(name)) continue;
    if (local + 30 > archive.length || archive.readUInt32LE(local) !== 0x04034b50) throw new Error("bad local header");
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + compressed);
    const content = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: ENTRY_LIMIT }) : undefined;
    if (!content) throw new Error("unsupported compression");
    inflated += content.length;
    if (inflated > INFLATED_LIMIT) throw new Error("trace entries too large");
    result.set(name, content);
  }
  return result;
}

type NetworkEntry = { snapshot?: { request?: { method?: string; url?: string }; response?: { status?: number; _failureText?: string };
  _resourceType?: string } };

/**
 * Failed requests from a trace's network log, limited to the hosts of the test's own page loads (document
 * requests), so third-party noise does not point at the site under test. Paths exclude the query.
 */
export function traceFailedRequests(archive: Buffer): BrowserObservations["failedRequests"] {
  // The format is undocumented; a version this reader was not written for is reported, not parsed. The
  // version is on the first line of every trace file; the test runner's own file is the small one.
  const files = readZipEntries(archive, (name) => name.endsWith(".network") || name === "test.trace" || name === "0-trace.trace");
  const header = files.get("test.trace") ?? files.get("0-trace.trace");
  const firstLine = header?.subarray(0, header.indexOf("\n") < 0 ? header.length : header.indexOf("\n")).toString("utf8");
  if (!firstLine || !TRACE_VERSIONS.has((JSON.parse(firstLine) as { version?: unknown }).version as number)) throw new Error("unsupported trace version");
  const entries: NetworkEntry[] = [];
  for (const [name, data] of files) {
    if (!name.endsWith(".network")) continue;
    for (const line of data.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line) as NetworkEntry); } catch { /* one bad line does not hide the rest */ }
    }
  }
  const url = (value: string | undefined) => { try { return value ? new URL(value) : undefined; } catch { return undefined; } };
  const appHosts = new Set(entries.filter((entry) => entry.snapshot?._resourceType === "document")
    .map((entry) => url(entry.snapshot?.request?.url)?.host).filter((host): host is string => Boolean(host)));
  const failed = new Map<string, NonNullable<BrowserObservations["failedRequests"]>[number]>();
  for (const entry of entries) {
    const snapshot = entry.snapshot;
    const target = url(snapshot?.request?.url);
    if (!snapshot || !target || !appHosts.has(target.host)) continue;
    const status = snapshot.response?.status ?? 0;
    const failureText = snapshot.response?._failureText ?? "";
    // A received HTTP status decides, even when the body was then aborted (Chromium aborts a script after a
    // 500, for example). Without a status, as in task runs: navigations and teardown abort in-flight requests,
    // which are not failures of the site, and a request with no failure text was still pending at the end.
    let network = false;
    if (status > 0) {
      if (status < 400) continue;
    } else {
      if (!failureText || /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(failureText)) continue;
      network = true;
    }
    const method = (snapshot.request?.method ?? "GET").slice(0, 16);
    const path = target.pathname.slice(0, FAILED_REQUEST_PATH_LIMIT) || "/";
    const resourceType = (snapshot._resourceType ?? "other").slice(0, 32);
    const key = `${method} ${target.host}${path} ${network ? "network" : status}`;
    const known = failed.get(key);
    if (known) known.count++;
    else failed.set(key, { host: target.host, path, method, resourceType, ...(network ? { failure: "network" as const } : { status: Math.min(status, 599) }), count: 1 });
  }
  return [...failed.values()].slice(0, FAILED_REQUEST_LIMIT);
}

// ---- the explanation ---------------------------------------------------------------------------------

const js = (value: string) => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
function locatorCode(target: { by: "role"; role: string; name?: string } | { by: "label"; label: string }): string {
  return target.by === "label" ? `getByLabel(${js(target.label)}, { exact: true })`
    : `getByRole(${js(target.role)}${target.name === undefined ? "" : `, { name: ${js(target.name)}, exact: true }`})`;
}

/** Playwright's action names, as far as which roles can stand in for the target is concerned. */
function guidanceAction(action: string | undefined): string | undefined {
  if (!action) return undefined;
  if (["fill", "type", "pressSequentially", "clear"].includes(action)) return "fill";
  if (action === "selectOption") return "select";
  if (["click", "dblclick", "tap", "check", "uncheck", "setChecked", "press"].includes(action)) return "click";
  return undefined;
}
const fold = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
/** A label with the requested text that labels nothing. Only a label whose own text is the requested text counts: one that merely contains it may be another label. */
function labelDetached(label: string, exact: boolean, detached: readonly string[] | undefined): boolean {
  return (detached ?? []).some((text) => exact ? text === label : fold(text) === fold(label));
}

/**
 * Whether Playwright's page snapshot shows the requested label text as a plain text entry directly beside a form
 * field that has no accessible name: before any field, or after a checkbox, radio or switch, at the same depth.
 * The snapshot cannot say whether the text is a <label> element, so the finding says what it shows: a field with
 * no name next to the text the test reads as its label. Only text equal to the requested label counts.
 */
export function unnamedFieldBesideText(label: string, exact: boolean, snapshot: string): boolean {
  const entries = snapshot.split("\n").map((raw) => /^(\s*)- (.*)$/.exec(raw)).filter((match) => match !== null)
    .map((match) => ({ depth: match[1]!.length, line: match[2]! }));
  const textOf = (line: string) => {
    const match = /^text: (.*)$/.exec(line);
    if (!match) return undefined;
    const value = match[1]!.trim();
    if (value.startsWith('"')) { try { return JSON.parse(value) as string; } catch { return undefined; } }
    return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1).replaceAll("''", "'") : value;
  };
  const unnamed = (line: string) => /^([a-z]+)(?: \[[^\]]*\])*:?$/.exec(line)?.[1];
  const same = (text: string) => exact ? text === label : fold(text) === fold(label);
  for (let index = 0; index + 1 < entries.length; index++) {
    const [first, second] = [entries[index]!, entries[index + 1]!];
    if (first.depth !== second.depth) continue;
    const before = textOf(first.line);
    const field = unnamed(second.line);
    if (before !== undefined && field && LABELLED.has(field) && same(before)) return true;
    const after = textOf(second.line);
    const box = unnamed(first.line);
    if (after !== undefined && box && ["checkbox", "radio", "switch"].includes(box) && same(after)) return true;
  }
  return false;
}

/** Explanation from the fixture's record of the live page: the chain as rebuilt, step counts and the late check. */
function explainLive(base: Pick<PlaywrightExplanation, "directory" | "test" | "location">, live: LiveFinding, chain: NonNullable<LiveFinding["chain"]>,
  kind: PlaywrightExplanation["errorKind"], failedRequests: BrowserObservations["failedRequests"], traceState: PlaywrightExplanation["trace"]): PlaywrightExplanation {
  const stopped = chain.stoppedAt;
  const finalCount = chain.steps.at(-1)?.count;
  const target = stopped !== undefined ? live.target : undefined;
  const locator: PlaywrightLocator | undefined = target
    ? target.by === "role" ? { by: "role", role: target.role, name: target.name, exact: target.exact } : { by: "label", label: target.label, exact: target.exact }
    : undefined;
  const detached = target?.by === "label" && labelDetached(target.label, target.exact, live.detachedLabels);
  const failure: Failure = {
    category: kind === "strict" ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND",
    location: { phase: "step", index: 0, action: "click" },
    expected: "a target matching the locator", observed: stopped !== undefined ? "no element matched the locator" : "see the Playwright error",
    observation: { ...(stopped !== undefined ? { matchCount: 0 } : {}), ...(live.nearMatches?.length ? { nearMatches: live.nearMatches } : {}),
      ...(detached ? { labelState: "detached" as const } : {}) },
    evidence: [{ kind: "failure", path: "agentpath-live.json" }],
  };
  const browser = failedRequests?.length
    ? { schemaVersion: SCHEMA_VERSION, pageErrors: 0, consoleErrors: 0, failedRequests } satisfies BrowserObservations : undefined;
  // The action and assertion apply to the chain's last step. A step before it is a scope: its stand-in only
  // has to be the same kind of element (a widget or not), whatever the test then does inside it.
  const last = stopped === chain.steps.length - 1 || chain.steps.slice((stopped ?? 0) + 1).every((step) => /^(?:first|last|nth|filter)\(/.test(step.code));
  const action = last ? guidanceAction(live.action) : undefined;
  const where: GuidanceOperation | undefined = target
    ? { path: "/locator", kind: last && live.action === "expect" ? "assertion" : "step", ...(action ? { action } : {}),
      target: target.by === "role" ? { by: "role", role: target.role, name: target.name } : { by: "label", label: target.label } }
    : undefined;
  const guidance = guidanceFor(where, failure, browser);
  const facts: GuidanceFinding[] = [];
  if (stopped !== undefined) {
    const step = chain.steps[stopped]!;
    const before = stopped > 0 ? chain.steps[stopped - 1] : undefined;
    facts.push({ pointsTo: "unclear", statement: before
      ? `The chain matched ${before.count ?? "an unknown number of"} element${before.count === 1 ? "" : "s"} up to ${before.code}, and nothing from ${step.code} on, at the end of the test.`
      : `Nothing on the page matched ${step.code} at the end of the test.` });
  } else if (kind === "strict" && finalCount !== undefined) {
    facts.push({ pointsTo: "unclear", statement: `The locator matched ${finalCount} elements at the end of the test, where one was required.` });
  } else if (finalCount !== undefined && finalCount > 0) {
    facts.push({ pointsTo: "unclear", statement: `The locator matched ${finalCount} element${finalCount === 1 ? "" : "s"} at the end of the test, so the failure concerns its state or text, which AgentPath does not check here.` });
  }
  const late = live.lateCheck;
  if (late?.outcome === "passed-later") {
    facts.push({ pointsTo: "task", statement: `Without acting, the locator matched a visible element ${late.afterMs ?? 0} ms after AgentPath began observing at the end of the test. The page was slower than the test's timeout allowed.` });
  } else if (late?.outcome === "still-failing") {
    facts.push({ pointsTo: "unclear", statement: `Without acting, the locator still matched no visible element during a further ${late.windowMs ?? 0} ms. A longer timeout alone is unlikely to fix this.` });
  }
  const stepCode = (replacement: Parameters<typeof locatorCode>[0]) => chain.steps.map((step, index) => index === stopped ? locatorCode(replacement) : step.code).join(".");
  // A step that names a value (placeholder, test id, title, alt text, text): the same guards as for names. A value
  // that differs by an identifier or a whole word, or is shaped like a message key, is a fact; evidence that points
  // to the site suppresses every suggestion.
  const valueSuggestions: string[] = [];
  const value = stopped !== undefined && !target ? live.valueTarget : undefined;
  if (value && live.similarValues?.length) {
    const others: string[] = [];
    const keys: string[] = [];
    for (const match of live.similarValues) {
      if (nameDifference(value.value, match.value)) { others.push(JSON.stringify(match.value)); continue; }
      if (messageKey(match.value) && !messageKey(value.value)) { keys.push(JSON.stringify(match.value)); continue; }
      const exact = value.method === "getByTestId" ? "" : ", { exact: true }";
      valueSuggestions.push(chain.steps.map((step, index) => index === stopped ? `${value.method}(${js(match.value)}${exact})` : step.code).join("."));
    }
    if (others.length) facts.push({ pointsTo: "unclear", statement: `The page has ${others.join(", ")}, which ${others.length === 1 ? "differs" : "differ"} from the requested value by an identifier or a whole word, so ${others.length === 1 ? "it is" : "they are"} not suggested.` });
    if (keys.length) facts.push({ pointsTo: "unclear", statement: `The page has ${keys.join(", ")}, shaped like an untranslated message key where a readable value is requested, so ${keys.length === 1 ? "it is" : "they are"} not suggested.` });
    if (valueSuggestions.length && !guidance.findings.some((finding) => finding.pointsTo === "site")) {
      facts.push({ pointsTo: "task", statement: "The page has a target close to the requested one. If the page's current naming is intended, the test's locator is out of date; if not, the page changed." });
    } else valueSuggestions.length = 0;
  }
  const suggestedLocators = locator && stopped !== undefined ? guidance.suggestedChanges.flatMap((change) => {
    if (change.path === "/locator/target") return [stepCode(change.value as Parameters<typeof locatorCode>[0])];
    if (change.path === "/locator/target/name" && locator.by === "role") return [stepCode({ by: "role", role: locator.role, name: String(change.value) })];
    if (change.path === "/locator/target/role" && locator.by === "role") return [stepCode({ by: "role", role: String(change.value), name: locator.name })];
    return [];
  }) : [];
  suggestedLocators.push(...valueSuggestions.slice(0, 3));
  const compared = Boolean(locator) || Boolean(value && live.similarValues !== undefined) || Boolean(value && !(value.method === "getByText" && stopped === 0));
  return { ...base, status: "explained", comparison: compared ? "compared" : "located-only", ...(locator ? { locator } : {}), errorKind: kind, chain, ...(late ? { lateCheck: late } : {}),
    ...(live.nearMatches?.length && locator ? { nearMatches: live.nearMatches } : {}), ...(failedRequests?.length ? { failedRequests } : {}), trace: traceState, live: "read",
    guidance: { ...guidance, findings: [...facts, ...guidance.findings] }, ...(suggestedLocators.length ? { suggestedLocators } : {}) };
}

/**
 * Explains one failed test from its `error-context.md` text and, when present, its trace archive and the
 * AgentPath fixture's record of the live page. The fixture's chain, when it rebuilt one, takes precedence.
 */
export function explainFailedTest(directory: string, markdown: string, trace?: Buffer | "unreadable", liveRecord?: LiveFinding | "unreadable"): PlaywrightExplanation {
  const result = explainOne(directory, markdown, trace, liveRecord);
  return liveRecord !== "unreadable" && liveRecord?.noPage && liveRecord.reason ? { ...result, liveReason: liveRecord.reason } : result;
}

function explainOne(directory: string, markdown: string, trace?: Buffer | "unreadable", liveRecord?: LiveFinding | "unreadable"): PlaywrightExplanation {
  const context = parseErrorContext(markdown);
  const base = { directory, ...(context.test ? { test: context.test } : {}), ...(context.location ? { location: context.location } : {}) };
  const liveState: PlaywrightExplanation["live"] = liveRecord === undefined ? "absent" : liveRecord === "unreadable" ? "unreadable" : liveRecord.noPage ? "no-page" : "read";
  const live = liveRecord === "unreadable" ? undefined : liveRecord;
  let failedRequests: BrowserObservations["failedRequests"];
  let traceState: PlaywrightExplanation["trace"] = trace === undefined ? "absent" : "read";
  if (trace === "unreadable") traceState = "unreadable";
  else if (trace) {
    try { failedRequests = traceFailedRequests(trace); } catch { traceState = "unreadable"; }
  }
  // The trace sees every page of the test; the fixture sees its page. Use the fixture's only without a trace.
  if (traceState !== "read" && live?.failedRequests?.length) failedRequests = live.failedRequests;
  if (!context.error) return { ...base, status: "unreadable", trace: traceState, live: liveState, reason: "error-context.md has no error details." };
  const kind = errorKind(context.error);
  if (live?.chain) return explainLive(base, live, live.chain, kind, failedRequests, traceState);
  // Playwright's snapshot shows one page; with several, it may not be the page the locator ran on.
  if (live?.otherPages) {
    return { ...base, status: "several-pages", errorKind: kind, trace: traceState, live: liveState, ...(live.lateCheck ? { lateCheck: live.lateCheck } : {}),
      ...(failedRequests?.length ? { failedRequests } : {}), reason: live.reason ?? "The test used more than one page." };
  }
  const lateCheck = live?.lateCheck ? { lateCheck: live.lateCheck } : {};
  const parsed = parseFailedLocator(context.error);
  if (!parsed.locator) {
    return { ...base, status: parsed.text ? "unsupported-locator" : "no-locator", errorKind: kind, trace: traceState, live: liveState, ...lateCheck,
      ...(failedRequests?.length ? { failedRequests } : {}), reason: live?.reason && parsed.text ? `${parsed.reason} ${live.reason}` : parsed.reason };
  }
  const locator = parsed.locator;
  const snapshot = context.snapshot;
  const present = snapshot === undefined ? undefined : matchesInSnapshot(locator, snapshot);
  // Near matches explain a missing target only. A present one, or a strict-mode failure, has other causes.
  const nearMatches = snapshot !== undefined && !present && kind !== "strict" ? findNearMatches(locator, snapshotTargets(snapshot)) : [];
  // A test that timed out has no locator while the page is open, but the fixture lists labels that label nothing.
  const detached = locator.by === "label" && present !== true && labelDetached(locator.label, locator.exact, live?.detachedLabels);
  const failure: Failure = {
    category: kind === "strict" ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND",
    location: { phase: "step", index: 0, action: "click" },
    expected: "a target matching the locator", observed: present === false ? "no matching target in the page snapshot" : "see the Playwright error",
    observation: { ...(present === false ? { matchCount: 0 } : {}), ...(nearMatches.length ? { nearMatches } : {}), ...(detached ? { labelState: "detached" as const } : {}) },
    evidence: [{ kind: "failure", path: "error-context.json" }],
  };
  const browser = failedRequests?.length
    ? { schemaVersion: SCHEMA_VERSION, pageErrors: 0, consoleErrors: 0, failedRequests } satisfies BrowserObservations : undefined;
  const target = locator.by === "role" ? { by: "role" as const, role: locator.role, name: locator.name } : { by: "label" as const, label: locator.label };
  const computed = guidanceFor({ path: "/locator", kind: "step", target }, failure, browser);
  // Without the fixture, the snapshot can still show the field the label text sits beside, with no accessible name.
  const unnamed = !detached && locator.by === "label" && present === false && snapshot !== undefined && unnamedFieldBesideText(locator.label, locator.exact, snapshot);
  const guidance = unnamed ? { ...computed, suggestedChanges: [], findings: [{ pointsTo: "site" as const,
    statement: `The page shows the text ${JSON.stringify(locator.label)} directly beside a form field that has no accessible name, so nothing on the page is labelled ${JSON.stringify(locator.label)}. The field lost its accessible label.` }, ...computed.findings] } : computed;
  const suggestedLocators = guidance.suggestedChanges.flatMap((change) => {
    if (change.path === "/locator/target") return [locatorCode(change.value as Parameters<typeof locatorCode>[0])];
    if (change.path === "/locator/target/name" && locator.by === "role") return [locatorCode({ by: "role", role: locator.role, name: String(change.value) })];
    if (change.path === "/locator/target/role" && locator.by === "role") return [locatorCode({ by: "role", role: String(change.value), name: locator.name })];
    return [];
  });
  return { ...base, status: "explained", comparison: "compared", locator, errorKind: kind, ...(present === undefined ? {} : { presentInSnapshot: present }),
    ...(nearMatches.length ? { nearMatches } : {}), ...(failedRequests?.length ? { failedRequests } : {}), trace: traceState, live: liveState, ...lateCheck,
    guidance, ...(suggestedLocators.length ? { suggestedLocators } : {}) };
}

/**
 * Explains every failed test under a Playwright output directory (`test-results` by default). Symbolic
 * links are not followed; each directory is read on its own, so one unreadable file is reported, not fatal.
 */
export async function explainPlaywrightResults(root: string): Promise<PlaywrightExplanation[]> {
  const results: PlaywrightExplanation[] = [];
  const pending = [""];
  let visited = 0;
  while (pending.length && visited < DIRECTORY_LIMIT) {
    const relative = pending.shift()!;
    visited++;
    let entries;
    try {
      entries = await readdir(join(root, relative), { withFileTypes: true });
    } catch (error) {
      if (!relative) throw error;
      results.push({ directory: relative, status: "unreadable", trace: "absent", live: "absent", reason: "The directory could not be read." });
      continue;
    }
    for (const entry of entries) if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(relative ? join(relative, entry.name) : entry.name);
    if (!entries.some((entry) => entry.isFile() && entry.name === "error-context.md")) continue;
    const directory = relative || ".";
    try {
      const file = join(root, relative, "error-context.md");
      if ((await lstat(file)).size > FILE_LIMIT) throw new Error("too large");
      const markdown = await readFile(file, "utf8");
      let trace: Buffer | "unreadable" | undefined;
      const tracePath = join(root, relative, "trace.zip");
      if (entries.some((entry) => entry.isFile() && entry.name === "trace.zip")) {
        try {
          const handle = await open(tracePath, "r");
          try {
            const { size } = await handle.stat();
            trace = size > TRACE_LIMIT ? "unreadable" : await handle.readFile();
          } finally { await handle.close(); }
        } catch { trace = "unreadable"; }
      }
      let live: LiveFinding | "unreadable" | undefined;
      if (entries.some((entry) => entry.isFile() && entry.name === "agentpath-live.json")) {
        try {
          const file = join(root, relative, "agentpath-live.json");
          live = (await lstat(file)).size > FILE_LIMIT ? "unreadable" : readLiveFinding(await readFile(file, "utf8"));
        } catch { live = "unreadable"; }
      }
      results.push(explainFailedTest(directory, markdown, trace, live));
    } catch {
      results.push({ directory, status: "unreadable", trace: "absent", live: "absent", reason: "error-context.md could not be read." });
    }
  }
  return results.sort((a, b) => a.directory.localeCompare(b.directory));
}
