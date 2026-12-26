import { FAILED_REQUEST_LIMIT, FAILED_REQUEST_PATH_LIMIT, LIVE_LABEL_LIMIT, LIVE_STEP_LIMIT, NEAR_MATCH_LIMIT, PLAYWRIGHT_LIVE_VERSION, semanticRoleSchema } from "@agentpath/contracts";
import type { BrowserObservations, LiveFinding, NearMatch, SemanticRole } from "@agentpath/contracts";
import type { FrameLocator, Locator, Page, Request, Response } from "playwright";
import { boundedText, lateWindow, visibleTextMatches } from "./evidence.js";
import { findNearMatches, NAME_LIMIT, similarValues, snapshotTargets } from "./locators.js";
import { Deadline } from "./timing.js";

/**
 * Observation of a failed Playwright test's live page, for the AgentPath fixture. It rebuilds the failed
 * locator from Playwright's printed form with a fixed grammar of literals (never by evaluating the text, which
 * can carry page or test strings), counts each step of the chain on the page, searches near matches only inside
 * the scope that resolved, and repeats the failed lookup without acting. Nothing here acts on the page, and
 * nothing changes the test's result: every failure of the observation itself is swallowed.
 */

type Literal = string | number | boolean | RegExp | { [key: string]: Literal };
export type ChainStep = { method: string; args: Literal[]; code: string };

const roles = new Set<string>(semanticRoleSchema.options);
const TEXT_METHODS = new Set(["getByText", "getByLabel", "getByPlaceholder", "getByAltText", "getByTitle"]);
const ROLE_OPTIONS = new Set(["name", "exact", "checked", "disabled", "expanded", "includeHidden", "level", "pressed", "selected"]);

class ParseError extends Error {}

/** Parses the locator chain Playwright prints in its errors, such as `locator('#main').getByRole('button', { name: 'Save' }).first()`. */
export function parseLocatorChain(text: string): { steps: ChainStep[] } | { reason: string } {
  if (text.length > 2_000) return { reason: "The locator is longer than AgentPath reads." };
  let position = 0;
  const peek = () => text[position];
  const space = () => { while (position < text.length && /\s/.test(text[position]!)) position++; };
  const expect = (character: string) => {
    space();
    if (text[position] !== character) throw new ParseError(`expected ${character}`);
    position++;
  };
  const string = (): string => {
    const quote = text[position]!;
    position++;
    let value = "";
    while (position < text.length && text[position] !== quote) {
      let character = text[position++]!;
      if (character === "\\") {
        const next = text[position++];
        if (next === undefined) throw new ParseError("unterminated string");
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(position, position + 4))) {
          character = String.fromCharCode(parseInt(text.slice(position, position + 4), 16));
          position += 4;
        } else character = next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
      }
      value += character;
    }
    if (text[position] !== quote) throw new ParseError("unterminated string");
    position++;
    return value;
  };
  const regex = (): RegExp => {
    position++;
    let body = "";
    let inClass = false;
    while (position < text.length) {
      const character = text[position]!;
      if (character === "\\") { body += character + (text[position + 1] ?? ""); position += 2; continue; }
      if (character === "[") inClass = true;
      else if (character === "]") inClass = false;
      else if (character === "/" && !inClass) break;
      body += character;
      position++;
    }
    if (text[position] !== "/") throw new ParseError("unterminated regular expression");
    position++;
    const flags = /^[dgimsuyv]*/.exec(text.slice(position))![0];
    position += flags.length;
    try { return new RegExp(body, flags); } catch { throw new ParseError("invalid regular expression"); }
  };
  const value = (): Literal => {
    space();
    const character = peek();
    if (character === "'" || character === "\"") return string();
    if (character === "/") return regex();
    if (character === "{") return object();
    const word = /^(?:-?\d+(?:\.\d+)?|true|false)/.exec(text.slice(position))?.[0];
    if (!word) throw new ParseError("unsupported argument");
    position += word.length;
    return word === "true" ? true : word === "false" ? false : Number(word);
  };
  const object = (): { [key: string]: Literal } => {
    expect("{");
    const result: { [key: string]: Literal } = {};
    space();
    if (peek() === "}") { position++; return result; }
    for (;;) {
      space();
      const key = /^[A-Za-z]+/.exec(text.slice(position))?.[0];
      if (!key) throw new ParseError("unsupported option");
      position += key.length;
      expect(":");
      result[key] = value();
      space();
      if (peek() === ",") { position++; continue; }
      expect("}");
      return result;
    }
  };
  const steps: ChainStep[] = [];
  try {
    space();
    if (text.startsWith("page.", position)) position += 5;
    for (;;) {
      space();
      const start = position;
      const method = /^[A-Za-z]+/.exec(text.slice(position))?.[0];
      if (!method) throw new ParseError("expected a locator method");
      position += method.length;
      expect("(");
      const args: Literal[] = [];
      space();
      if (peek() !== ")") {
        for (;;) {
          args.push(value());
          space();
          if (peek() === ",") { position++; continue; }
          break;
        }
      }
      expect(")");
      steps.push({ method, args, code: text.slice(start, position) });
      if (steps.length > LIVE_STEP_LIMIT) return { reason: "The locator chain has more steps than AgentPath reads." };
      space();
      if (position >= text.length) break;
      expect(".");
    }
  } catch (error) {
    // A nested locator (`filter({ has: … })`, `and(…)`, `or(…)`) arrives here as an unsupported argument.
    return { reason: `The locator could not be read (${error instanceof ParseError ? error.message : "unexpected text"}).` };
  }
  for (const step of steps) {
    const problem = checkStep(step);
    if (problem) return { reason: problem };
  }
  return { steps };
}

const isText = (value: Literal | undefined): value is string | RegExp => typeof value === "string" || value instanceof RegExp;
const isOptions = (value: Literal | undefined): value is { [key: string]: Literal } =>
  typeof value === "object" && value !== null && !(value instanceof RegExp);
function onlyKeys(options: Literal | undefined, allowed: Set<string>): boolean {
  if (options === undefined) return true;
  return isOptions(options) && Object.entries(options).every(([key, value]) => allowed.has(key) && !isOptions(value));
}

/** Checks one step against the methods and arguments AgentPath rebuilds; returns why not, if it is unsupported. */
function checkStep({ method, args }: ChainStep): string | undefined {
  const [first, second] = args;
  const ok = (() => {
    if (method === "locator") return typeof first === "string" && args.length <= 2 && onlyKeys(second, new Set(["hasText", "hasNotText"]));
    if (method === "getByRole") return typeof first === "string" && args.length <= 2 && onlyKeys(second, ROLE_OPTIONS);
    if (TEXT_METHODS.has(method)) return isText(first) && args.length <= 2 && onlyKeys(second, new Set(["exact"]));
    if (method === "getByTestId") return isText(first) && args.length === 1;
    if (method === "first" || method === "last" || method === "contentFrame") return args.length === 0;
    if (method === "nth") return args.length === 1 && typeof first === "number" && Number.isInteger(first);
    if (method === "filter") return args.length === 1 && onlyKeys(first, new Set(["hasText", "hasNotText", "visible"]));
    return false;
  })();
  return ok ? undefined : `The locator step ${method}(…) is not one AgentPath rebuilds.`;
}

type Scope = Page | Locator | FrameLocator;
const isFrame = (scope: Scope): scope is FrameLocator => typeof (scope as FrameLocator).owner === "function" && typeof (scope as Locator).count !== "function";

function applyStep(scope: Scope, { method, args }: ChainStep): Scope {
  const target = scope as unknown as Record<string, (...values: unknown[]) => Scope>;
  // The method name was checked against a fixed list in checkStep; arguments are parsed literals only.
  if (method === "contentFrame") return (scope as Locator).contentFrame();
  if ((method === "first" || method === "last" || method === "nth" || method === "filter") && (scope as Page).goto) {
    throw new Error("positional step on a page");
  }
  return target[method]!.apply(scope, args);
}

async function countOf(scope: Scope, deadline: Deadline): Promise<number | undefined> {
  if (isFrame(scope)) return deadline.observe(() => scope.owner().count());
  if ((scope as Page).goto) return undefined;
  return deadline.observe(() => (scope as Locator).count());
}

const VALUE_METHODS = ["getByPlaceholder", "getByTestId", "getByTitle", "getByAltText", "getByText"] as const;
type ValueMethod = typeof VALUE_METHODS[number];

/** A step that names a value with a string: the value-based near-match search applies to it. */
export function valueTarget(step: ChainStep): NonNullable<LiveFinding["valueTarget"]> | undefined {
  const [first, second] = step.args;
  if (!(VALUE_METHODS as readonly string[]).includes(step.method) || typeof first !== "string" || !first.trim()) return undefined;
  return { method: step.method as ValueMethod, value: first.slice(0, NAME_LIMIT), exact: isOptions(second) && second.exact === true };
}

/** Values of the given kind on the elements inside a scope. A fixed, read-only inspection; bounded. */
async function valuesIn(page: Page, scope: Scope, method: ValueMethod, testIdAttribute: string, deadline: Deadline): Promise<string[]> {
  const collect = (roots: Element[], options: { method: string; attribute: string }) => {
    const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
    const found: string[] = [];
    for (const root of roots.slice(0, 10)) {
      const elements = [root, ...Array.from(root.querySelectorAll("*")).slice(0, 5_000)];
      for (const element of elements) {
        if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(element.tagName)) continue;
        const visible = (element as Element & { checkVisibility?: () => boolean }).checkVisibility;
        if (visible && !visible.call(element)) continue;
        let value: string | null = null;
        if (options.method === "getByPlaceholder") value = element.getAttribute("placeholder");
        else if (options.method === "getByTestId") value = element.getAttribute(options.attribute);
        else if (options.method === "getByTitle") value = element.getAttribute("title");
        else if (options.method === "getByAltText") value = ["IMG", "AREA", "INPUT"].includes(element.tagName) ? element.getAttribute("alt") : null;
        else if (Array.from(element.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && normalize(node.textContent ?? ""))) {
          const text = normalize(element.textContent ?? "");
          value = text.length <= 80 ? text : null;
        }
        if (value && normalize(value) && !found.includes(normalize(value))) found.push(normalize(value));
        if (found.length >= 500) return found;
      }
    }
    return found;
  };
  const options = { method, attribute: testIdAttribute };
  try {
    let values: string[];
    if ((scope as Page).goto) values = await deadline.observe(() => page.locator("body").evaluateAll(collect, options));
    else if (isFrame(scope)) values = await deadline.observe(() => scope.locator("body").evaluateAll(collect, options));
    else values = await deadline.observe(() => (scope as Locator).evaluateAll(collect, options));
    return values.map((value) => boundedText(value, NAME_LIMIT).text).filter(Boolean);
  } catch {
    return [];
  }
}

/** The comparable AgentPath target of a step: getByRole with a string name, or getByLabel with a string. */
export function comparableTarget(step: ChainStep): NonNullable<LiveFinding["target"]> | undefined {
  const [first, second] = step.args;
  const exact = isOptions(second) && second.exact === true;
  if (step.method === "getByRole" && typeof first === "string" && roles.has(first) && isOptions(second) && typeof second.name === "string" && second.name) {
    const extra = Object.keys(second).filter((key) => key !== "name" && key !== "exact");
    if (extra.length) return undefined;
    return { by: "role", role: first as SemanticRole, name: second.name.slice(0, NAME_LIMIT), exact };
  }
  if (step.method === "getByLabel" && typeof first === "string" && first) return { by: "label", label: first.slice(0, NAME_LIMIT), exact };
  return undefined;
}

const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "");

/** The locator line and failed action from a Playwright error message. */
export function failedLocatorLine(message: string): { line?: string; action?: string; missing: boolean; strict: boolean; timeoutMs?: number } {
  const text = stripAnsi(message);
  const line = /(?:waiting for |Locator: )(\S.*)$/m.exec(text)?.[1]?.trim();
  const action = /\blocator\.([A-Za-z]+):/.exec(text)?.[1] ?? (/expect\(/.test(text) ? "expect" : undefined);
  const strict = /strict mode violation/i.test(text);
  // A missing target: an expect that found no element, or an action that timed out before the locator resolved.
  const missing = !strict && (/element\(s\) not found/i.test(text) ||
    (/Timeout \d+ms exceeded/.test(text) && /\blocator\.[A-Za-z]+:/.test(text) && !/locator resolved to|resolved to \d+ element/.test(text)));
  const timeout = /Timeout:? (\d+)ms/.exec(text)?.[1];
  return { ...(line ? { line } : {}), ...(action ? { action } : {}), missing, strict, ...(timeout ? { timeoutMs: Number(timeout) } : {}) };
}

type FailedRequest = NonNullable<BrowserObservations["failedRequests"]>[number];

/**
 * Records failed requests to the hosts of the page's own document loads while the test runs, as the trace
 * reader does: HTTP 400 and above, or a network failure that is not an abort. Paths exclude the query.
 */
export function watchFailedRequests(page: Page): () => FailedRequest[] {
  const documentHosts = new Set<string>();
  const seen: { url: URL; method: string; resourceType: string; status?: number }[] = [];
  const parse = (value: string) => { try { return new URL(value); } catch { return undefined; } };
  const add = (request: Request, status?: number) => {
    const url = parse(request.url());
    if (url && seen.length < 500) seen.push({ url, method: request.method(), resourceType: request.resourceType(), ...(status ? { status } : {}) });
  };
  page.on("response", (response: Response) => {
    const request = response.request();
    if (request.resourceType() === "document") { const url = parse(request.url()); if (url) documentHosts.add(url.host); }
    if (response.status() >= 400) add(request, response.status());
  });
  page.on("requestfailed", (request: Request) => {
    const reason = request.failure()?.errorText ?? "";
    if (!reason || /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(reason)) return;
    add(request);
  });
  return () => {
    const failed = new Map<string, FailedRequest>();
    for (const entry of seen) {
      if (!documentHosts.has(entry.url.host)) continue;
      const method = entry.method.slice(0, 16);
      const path = entry.url.pathname.slice(0, FAILED_REQUEST_PATH_LIMIT) || "/";
      const key = `${method} ${entry.url.host}${path} ${entry.status ?? "network"}`;
      const known = failed.get(key);
      if (known) known.count++;
      else failed.set(key, { host: entry.url.host, path, method, resourceType: entry.resourceType.slice(0, 32),
        ...(entry.status ? { status: Math.min(entry.status, 599) } : { failure: "network" as const }), count: 1 });
    }
    return [...failed.values()].slice(0, FAILED_REQUEST_LIMIT);
  };
}

/** Own texts of <label> elements that label no control. A fixed, read-only inspection. */
async function detachedLabels(page: Page, deadline: Deadline): Promise<string[]> {
  try {
    const texts = await deadline.observe(() => page.evaluate((limit) => {
      const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
      const found: string[] = [];
      for (const element of Array.from(document.querySelectorAll("label"))) {
        if ((element as HTMLLabelElement).control !== null) continue;
        const own = normalize(Array.from(element.childNodes).filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? "").join(" "));
        if (own && !found.includes(own)) found.push(own);
        if (found.length >= limit) break;
      }
      return found;
    }, LIVE_LABEL_LIMIT));
    return texts.map((text) => boundedText(text, NAME_LIMIT).text).filter(Boolean);
  } catch {
    return [];
  }
}

async function nearMatchesIn(page: Page, scope: Scope, target: NonNullable<LiveFinding["target"]>, deadline: Deadline): Promise<NearMatch[]> {
  const snapshots: string[] = [];
  try {
    if ((scope as Page).goto) snapshots.push(await deadline.observe(() => page.locator("body").ariaSnapshot({ timeout: deadline.remaining() })));
    else if (isFrame(scope)) snapshots.push(await deadline.observe(() => scope.locator("body").ariaSnapshot({ timeout: deadline.remaining() })));
    else {
      const locator = scope as Locator;
      const count = Math.min(await deadline.observe(() => locator.count()), 10);
      for (let index = 0; index < count; index++) {
        snapshots.push(await deadline.observe(() => locator.nth(index).ariaSnapshot({ timeout: deadline.remaining() })));
      }
    }
  } catch {
    // Near matches are optional context; a slow or changing page records what was read.
  }
  const inspection = target.by === "role" ? { by: "role" as const, role: target.role, name: target.name } : { by: "label" as const, label: target.label };
  let matches = findNearMatches(inspection, snapshots.flatMap((snapshot) => snapshotTargets(snapshot)));
  if (target.by === "role" && (scope as Page).goto && matches.length < NEAR_MATCH_LIMIT) {
    const shown = await visibleTextMatches(page, target.role, target.name, deadline);
    matches = [...shown.map((entry) => ({ ...entry, relation: "visible-text-matches" as const })),
      ...matches.filter((match) => !shown.some((entry) => entry.role === match.role && entry.name === match.name))].slice(0, NEAR_MATCH_LIMIT);
  }
  return matches;
}

/**
 * Observes a failed test's page. `errors` are the messages of Playwright's test errors; `failedRequests` comes
 * from `watchFailedRequests`. Bounded by `budgetMs` overall; it never throws.
 */
export async function observeLiveFailure(
  page: Page, status: LiveFinding["status"], errors: readonly string[], failedRequests: () => FailedRequest[],
  options: { budgetMs?: number; testIdAttribute?: string; otherPages?: boolean; observedAt?: LiveFinding["observedAt"] } = {},
): Promise<LiveFinding> {
  const budgetMs = options.budgetMs ?? 8_000;
  const signal = new AbortController().signal;
  const overall = new Deadline(budgetMs, signal);
  const quick = () => new Deadline(Math.min(1_500, Math.max(1, overall.remaining() - 100)), signal);
  const finding: LiveFinding = { version: PLAYWRIGHT_LIVE_VERSION, observedAt: options.observedAt ?? "page-teardown", status };
  try {
    const requests = failedRequests();
    if (requests.length) finding.failedRequests = requests;
  } catch { /* none recorded */ }
  if (options.otherPages) {
    // The error does not say which page the locator ran on; comparing this one could name a look-alike from it.
    finding.otherPages = true;
    finding.reason = "The test used more than one page, and the error does not say which one the locator ran on, so no page is compared.";
    finding.lateCheck = { outcome: "not-run", reason: "The failed locator may belong to another page." };
    return finding;
  }
  try {
    const located = errors.map(failedLocatorLine).find((entry) => entry.line);
    if (located?.action) finding.action = located.action.slice(0, 32);
    if (!located?.line) {
      finding.reason = status === "timedOut"
        ? "The test timed out; Playwright reports the pending locator only after the page is closed."
        : "The error names no locator.";
      finding.lateCheck = { outcome: "not-run", reason: "No locator was known while the page was open." };
      const labels = await detachedLabels(page, quick());
      if (labels.length) finding.detachedLabels = labels;
      return finding;
    }
    const parsed = parseLocatorChain(located.line);
    if ("reason" in parsed) {
      finding.reason = parsed.reason.slice(0, 300);
      finding.lateCheck = { outcome: "not-run", reason: "The locator could not be rebuilt." };
      return finding;
    }
    const steps: { code: string; count?: number }[] = [];
    const scopes: Scope[] = [page];
    let stoppedAt: number | undefined;
    for (const [index, step] of parsed.steps.entries()) {
      const scope = applyStep(scopes.at(-1)!, step);
      scopes.push(scope);
      let count: number | undefined;
      try { count = await countOf(scope, quick()); } catch { /* unknown */ }
      steps.push({ code: step.code.slice(0, 1_000), ...(count === undefined ? {} : { count: Math.min(count, 100_000) }) });
      if (count === 0 && stoppedAt === undefined) stoppedAt = index;
    }
    finding.chain = { text: located.line.slice(0, 2_000), steps, ...(stoppedAt === undefined ? {} : { stoppedAt }) };
    if (stoppedAt !== undefined) {
      const target = comparableTarget(parsed.steps[stoppedAt]!);
      if (target) {
        finding.target = target;
        const matches = await nearMatchesIn(page, scopes[stoppedAt]!, target, new Deadline(Math.min(2_500, Math.max(1, overall.remaining() - 100)), signal));
        if (matches.length) finding.nearMatches = matches;
      }
      const value = target ? undefined : valueTarget(parsed.steps[stoppedAt]!);
      if (value) finding.valueTarget = value;
      // Short texts on a whole page are too many, and of any kind, to compare without a role: a page-wide
      // getByText is stated as facts only. Inside a resolved scope the candidates are that scope's texts.
      if (value && !(value.method === "getByText" && stoppedAt === 0)) {
        const values = await valuesIn(page, scopes[stoppedAt]!, value.method, options.testIdAttribute ?? "data-testid", quick());
        const similar = similarValues(value.value, values);
        if (similar.length) finding.similarValues = similar;
      }
      if (target?.by === "label" || parsed.steps[stoppedAt]!.method === "getByLabel") {
        const labels = await detachedLabels(page, quick());
        if (labels.length) finding.detachedLabels = labels;
      }
    }
    // The late check repeats only a lookup that found nothing; a failed state or text check is not repeated.
    const full = scopes.at(-1)!;
    if (!located.missing || isFrame(full) || (full as Page).goto) {
      finding.lateCheck = { outcome: "not-run", reason: located.strict ? "The locator matched more than one element." : "The failure was not a missing element." };
    } else {
      let windowMs = 0;
      try { windowMs = lateWindow(located.timeoutMs ?? 5_000, overall.remaining()); } catch { /* no time left */ }
      if (windowMs <= 0) finding.lateCheck = { outcome: "not-run", reason: "No time was left in the teardown budget." };
      else {
        const started = performance.now();
        const deadline = new Deadline(windowMs, signal);
        const locator = full as Locator;
        let passedAfter: number | undefined;
        try {
          do {
            if (await deadline.observe(() => locator.count()) > 0 && await deadline.observe(() => locator.first().isVisible())) {
              passedAfter = Math.round(performance.now() - started);
              break;
            }
          } while (await deadline.pause());
        } catch { /* window over or page gone */ }
        finding.lateCheck = passedAfter === undefined ? { outcome: "still-failing", windowMs } : { outcome: "passed-later", afterMs: passedAfter, windowMs };
      }
    }
  } catch {
    finding.reason ??= "The page could not be observed.";
  }
  return finding;
}
