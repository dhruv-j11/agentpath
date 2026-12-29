import { createHash } from "node:crypto";
import { messageKey, testChangeEffect } from "@agentpath/contracts";
import type { AuditedTest, TestChangeFinding, TestChangeKind } from "@agentpath/contracts";

// Static reading of Playwright test source for `agentpath audit` (docs/audit.md). It never executes, imports or
// evaluates the source: a linear-time tokenizer, then fixed patterns over the tokens. Anything it cannot read
// fails closed as unreadable instead of being guessed.

export const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_LIST = 1000;
const DETAIL_LIMIT = 300;

export type TokenType = "ident" | "string" | "template" | "number" | "regex" | "punct";
export interface Token { type: TokenType; value: string; line: number; dynamic?: boolean; continued?: boolean }

export class UnreadableSource extends Error {}

const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);
const isIdentStart = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95 || code > 127;
const isIdentPart = (code: number) => isIdentStart(code) || (code >= 48 && code <= 57);
const isDigit = (code: number) => code >= 48 && code <= 57;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };

/** Tokenizes JavaScript or TypeScript source in one pass. Throws UnreadableSource on anything unbalanced. */
export function tokenize(source: string): Token[] {
  if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) throw new UnreadableSource("The file is larger than 1 MiB.");
  const tokens: Token[] = [];
  // Each entry is the brace depth inside a template substitution; the template resumes when its depth closes.
  const templates: number[] = [];
  let index = 0;
  let line = 1;
  const length = source.length;
  const regexAllowed = () => {
    const previous = tokens.at(-1);
    if (!previous) return true;
    if (previous.type === "punct") return ![")", "]", "}"].includes(previous.value);
    if (previous.type === "ident") return REGEX_KEYWORDS.has(previous.value);
    return false;
  };
  // Scans template text from `index` (just after "`" or a closing substitution "}") up to "`" or "${".
  const scanTemplate = (startLine: number, continued: boolean) => {
    let raw = "";
    while (index < length) {
      const char = source[index]!;
      if (char === "\\") { raw += source.slice(index, index + 2); if (source[index + 1] === "\n") line++; index += 2; continue; }
      if (char === "`") { index++; tokens.push({ type: "template", value: raw, line: startLine, ...(continued ? { continued } : {}) }); return; }
      if (char === "$" && source[index + 1] === "{") {
        index += 2;
        tokens.push({ type: "template", value: raw, line: startLine, dynamic: true, ...(continued ? { continued } : {}) });
        templates.push(0);
        return;
      }
      if (char === "\n") line++;
      raw += char;
      index++;
    }
    throw new UnreadableSource(`Unterminated template literal from line ${startLine}.`);
  };
  if (source.startsWith("#!")) { while (index < length && source[index] !== "\n") index++; }
  while (index < length) {
    const char = source[index]!;
    const code = source.charCodeAt(index);
    if (char === "\n") { line++; index++; continue; }
    if (char === " " || char === "\t" || char === "\r" || char === "\uFEFF" || char === "\u00A0" || char === "\u2028" || char === "\u2029" || char === "\f" || char === "\v") { index++; continue; }
    if (char === "/" && source[index + 1] === "/") { while (index < length && source[index] !== "\n") index++; continue; }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) throw new UnreadableSource(`Unterminated comment on line ${line}.`);
      for (let at = index; at < end; at++) if (source[at] === "\n") line++;
      index = end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const startLine = line;
      let value = "";
      index++;
      for (;;) {
        if (index >= length || source[index] === "\n") throw new UnreadableSource(`Unterminated string on line ${startLine}.`);
        const next = source[index]!;
        if (next === char) { index++; break; }
        if (next === "\\") {
          const escaped = source[index + 1] ?? "";
          if (escaped === "\n") { line++; index += 2; continue; }
          value += ESCAPES[escaped] ?? escaped;
          index += 2;
          continue;
        }
        value += next;
        index++;
      }
      tokens.push({ type: "string", value, line: startLine });
      continue;
    }
    if (char === "`") { index++; scanTemplate(line, false); continue; }
    if (isDigit(code) || (char === "." && isDigit(source.charCodeAt(index + 1)))) {
      const start = index;
      while (index < length && (isIdentPart(source.charCodeAt(index)) || source[index] === ".")) index++;
      tokens.push({ type: "number", value: source.slice(start, index).replace(/_/g, ""), line });
      continue;
    }
    if (isIdentStart(code) || char === "#") {
      const start = index;
      index++;
      while (index < length && isIdentPart(source.charCodeAt(index))) index++;
      tokens.push({ type: "ident", value: source.slice(start, index), line });
      continue;
    }
    if (char === "/" && regexAllowed()) {
      const start = index;
      let inClass = false;
      index++;
      for (;;) {
        if (index >= length || source[index] === "\n") throw new UnreadableSource(`Unterminated regular expression on line ${line}.`);
        const next = source[index]!;
        if (next === "\\") { index += 2; continue; }
        if (next === "[") inClass = true;
        else if (next === "]") inClass = false;
        else if (next === "/" && !inClass) { index++; break; }
        index++;
      }
      while (index < length && isIdentPart(source.charCodeAt(index))) index++;
      tokens.push({ type: "regex", value: source.slice(start, index), line });
      continue;
    }
    if (templates.length) {
      if (char === "{") templates[templates.length - 1]!++;
      else if (char === "}") {
        if (templates[templates.length - 1] === 0) { templates.pop(); index++; scanTemplate(line, true); continue; }
        templates[templates.length - 1]!--;
      }
    }
    if (char === "?" && source[index + 1] === "." && !isDigit(source.charCodeAt(index + 2))) { tokens.push({ type: "punct", value: ".", line }); index += 2; continue; }
    if (char === "=" && source[index + 1] === ">") { tokens.push({ type: "punct", value: "=>", line }); index += 2; continue; }
    if (char === "." && source[index + 1] === "." && source[index + 2] === ".") { tokens.push({ type: "punct", value: "...", line }); index += 3; continue; }
    tokens.push({ type: "punct", value: char, line });
    index++;
  }
  if (templates.length) throw new UnreadableSource("Unterminated template substitution.");
  return tokens;
}

/** For each opening bracket token, the index of its closing token (and the reverse). Throws when unbalanced. */
export function matchBrackets(tokens: readonly Token[]): Int32Array {
  const match = new Int32Array(tokens.length).fill(-1);
  const stack: number[] = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  tokens.forEach((token, index) => {
    if (token.type !== "punct") return;
    if (token.value === "(" || token.value === "[" || token.value === "{") stack.push(index);
    else if (token.value in pairs) {
      const open = stack.pop();
      if (open === undefined || tokens[open]!.value !== pairs[token.value]) throw new UnreadableSource(`Unbalanced "${token.value}" on line ${token.line}.`);
      match[open] = index;
      match[index] = open;
    }
  });
  if (stack.length) throw new UnreadableSource(`Unclosed "${tokens[stack.at(-1)!]!.value}" from line ${tokens[stack.at(-1)!]!.line}.`);
  return match;
}

// A template piece shows its own delimiters, so `a${x}b` reads back as written.
const display = (token: Token) => token.type === "string" ? JSON.stringify(token.value)
  : token.type === "template" ? `${token.continued ? "}" : "`"}${token.value}${token.dynamic ? "${" : "`"}` : token.value;
/** Compact code text for a token range, for keys and for details. */
function code(tokens: readonly Token[], from: number, to: number): string {
  let text = "";
  for (let index = from; index < to; index++) {
    const token = tokens[index]!;
    const previous = tokens[index - 1];
    const word = (candidate: Token | undefined) => candidate && (candidate.type === "ident" || candidate.type === "number");
    if (index > from && word(previous) && word(token)) text += " ";
    else if (index > from && token.type === "punct" && token.value === "=>") text += " ";
    text += display(token);
    if (token.type === "punct" && (token.value === "," || token.value === "=>")) text += " ";
  }
  return text.trim();
}
/** Repository text made safe to print: control, format and line-separator characters become spaces. */
export const plainText = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
const clip = (text: string) => { const plain = plainText(text); return plain.length > DETAIL_LIMIT ? `${plain.slice(0, DETAIL_LIMIT - 1)}…` : plain; };
const TITLE_LIMIT = 2000;
const plainTitle = (title: string[]) => title.map((part) => { const plain = plainText(part); return plain.length > TITLE_LIMIT ? `${plain.slice(0, TITLE_LIMIT - 1)}…` : plain; });

interface Expectation { key: string; subject: string; matcher: string; args: string; not: boolean; soft: boolean; poll: boolean; conditional: boolean; line: number }
interface Step { key: string; method: string; text: string; line: number }
interface RuntimeCall { modifier: "skip" | "fixme" | "fail" | "slow"; conditional: boolean; line: number; group?: true }
export interface TestUnit {
  title: string[];
  line: number;
  modifiers: Set<string>;
  /** The modifiers written on the test itself; `modifiers` adds those of enclosing describe blocks. */
  ownModifiers?: Set<string>;
  runtime: RuntimeCall[];
  expectations: Expectation[];
  steps: Step[];
  locators: string[];
  /** String literals inside locators that find an element by its accessible name or text, not by test id or selector. */
  names: string[];
  narrowing: number;
  /** Calls that answer the page's requests in place of the server: route, routeFromHAR, routeWebSocket. */
  stubs: number;
  /** addInitScript calls: scripts of the test's own that run in the page before the page's own code. */
  scripts: number;
  /**
   * Vitest and Jest calls that replace real code with the test's own: vi.mock, jest.mock, spyOn, stubGlobal and
   * stubEnv, and mockReturnValue, mockResolvedValue, mockImplementation and the like. Optional: absent is none.
   */
  mocks?: number;
  timeout: number;
  /** Names the body calls, as functions or methods (`expectTotal`, `placeOrder`): where a helper it uses is found. */
  calls: string[];
  bodyHash: string;
  /**
   * SHA-256 over the body's tokens that no fact above accounts for: everything but assertions, the receiver and method
   * of steps, locator calls, .first()/.last()/.nth() and test.skip-like calls. Typed values, options, variables,
   * helper calls, evaluate and stub callbacks stay in it, so a change there is never hidden by a named change beside it.
   */
  residualHash?: string;
  /** Assertions inside test.step.skip(…): written in the test, but they never run. */
  skipped?: Expectation[];
  /** The largest `retries` a describe.configure({ retries }) around the test sets. */
  retries?: number;
  /** page.evaluate and $eval calls whose script changes the page (assigns to it, removes, clicks or inserts elements). */
  edits?: number;
  /** bodyHash without trailing commas (`f(a,)` is `f(a)`): pairs a test a formatter rewrapped, never pins an acceptance. */
  shapeHash?: string;
}
export interface ReadTests {
  tests: TestUnit[];
  unreadableTests: number[];
  /**
   * Tests and hooks whose title, or an enclosing describe title, is built when the tests run (`${name}`): one
   * declaration may stand for several tests. Each is keyed by its title's source text. Audit compares them only under
   * the guards of `compareParameterised`; otherwise they stay in `unreadableTests`.
   */
  parameterised: TestUnit[];
  /** The `unreadableTests` lines that `parameterised` covers. A line outside it can never be read. */
  coveredLines: number[];
  /** Module specifiers the file imports directly (`from "x"`, `import("x")`, `require("x")`, `import "x"`). */
  imports: string[];
  /**
   * The file's tokens outside the bodies that audit compares: whole calls of literal tests and hooks are left out,
   * and only the body of a parameterised test. What remains holds loops, parameter lists, describe titles and imports.
   */
  skeleton: string;
  /**
   * The file's tokens outside its tests, hooks and named functions, without imports that bind neither `test` nor
   * `expect` and without describe.configure({ retries }) calls, which are read into the tests. A constant, a
   * test.use(…), a test.extend(…) or a new source for `test` changes it; audit then lists the file as not checked.
   */
  outside: string;
  /** Named functions outside the tests (helpers, fixtures in `test.extend`), as `supportUnits` reads them. */
  support: TestUnit[];
}

// `todo` is Vitest's and Jest's test.todo("title"): a test that does not run.
const DECLARATION_MODIFIERS = new Set(["skip", "fixme", "fail", "only", "slow", "todo"]);
const HOOKS = new Set(["beforeEach", "afterEach", "beforeAll", "afterAll"]);
/** Whether a read unit is a hook: its last title part is "[beforeEach 1]" and the like. */
export const isHook = (title: readonly string[]) => /^\[(?:beforeEach|afterEach|beforeAll|afterAll) \d+\]$/.test(title.at(-1) ?? "");
// Generic matchers take no options object: an object literal passed to them is the expected value.
const VALUE_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual", "toMatchObject", "toContain", "toContainEqual", "toHaveProperty", "toHaveLength", "toMatch", "toThrow", "toThrowError"]);
const NOT_A_TARGET = /^(?:\[|(?:new\s*)?(?:Array|[A-Z][A-Za-z0-9]*Array|Buffer)\b)/;
const ACTIONS = new Set(["click", "dblclick", "fill", "press", "pressSequentially", "type", "check", "uncheck", "setChecked", "selectOption", "hover", "tap", "setInputFiles", "dragTo", "goto", "focus", "clear", "selectText", "dispatchEvent"]);
const LOCATORS = new Set(["getByRole", "getByLabel", "getByText", "getByTestId", "getByPlaceholder", "getByAltText", "getByTitle", "locator", "frameLocator"]);
/** Locators that find an element by what a user reads: a name shaped like a message key there may be a missing translation. */
const NAMED = new Set(["getByRole", "getByLabel", "getByText", "getByPlaceholder", "getByAltText", "getByTitle"]);
const NARROWING = new Set(["first", "last", "nth"]);
const STUBS = new Set(["route", "routeFromHAR", "routeWebSocket"]);
/** Calls on `vi` or `jest` that replace a module, a function, a global or an environment variable. */
const MOCK_CALLS = new Set(["mock", "doMock", "spyOn", "stubGlobal", "stubEnv", "replaceProperty"]);
/** Methods of a mock that make it answer with the test's own value or code. */
const MOCK_ANSWERS = new Set(["mockReturnValue", "mockReturnValueOnce", "mockResolvedValue", "mockResolvedValueOnce", "mockRejectedValue",
  "mockRejectedValueOnce", "mockImplementation", "mockImplementationOnce", "mockReturnThis"]);
/**
 * Vitest and Jest names for a test or describe with a modifier: `xit` is `it.skip`, `fit` is `it.only`. Read in every
 * test file, since no Playwright test uses them.
 */
const DECLARATION_ALIASES: Record<string, [string, string]> = {
  xit: ["it", "skip"], xtest: ["test", "skip"], fit: ["it", "only"], xdescribe: ["describe", "skip"], fdescribe: ["describe", "only"],
};
/** Vitest's member name for Playwright's declaration modifier: `test.fails` is `test.fail`. */
const MODIFIER_ALIASES: Record<string, string> = { fails: "fail" };
const EVALUATE = new Set(["evaluate", "evaluateAll", "evaluateHandle", "$eval", "$$eval"]);
/** DOM methods that change the page or act on it without Playwright's checks that a user could. */
const PAGE_EDITS = new Set(["remove", "removeChild", "setAttribute", "removeAttribute", "toggleAttribute", "append", "appendChild", "prepend", "replaceWith", "replaceChildren", "insertBefore", "insertAdjacentHTML", "insertAdjacentText", "insertAdjacentElement", "click", "submit", "requestSubmit", "dispatchEvent", "write"]);
/**
 * Whether the arguments of an evaluate call change the page: an assignment to a member or an element
 * (`el.textContent = "Total 10"`, `x[i] += 1`) or a call to a DOM method in PAGE_EDITS. Read from tokens only.
 */
function editsPage(tokens: readonly Token[], from: number, to: number): boolean {
  for (let at = from; at < to; at++) {
    const token = tokens[at]!;
    if (token.type === "ident" && PAGE_EDITS.has(token.value) && isMember(tokens, at) && tokens[at + 1]?.value === "(") return true;
    if (token.type !== "punct" || token.value !== "=" || tokens[at + 1]?.value === "=") continue;
    let left = at - 1;
    // A compound assignment (+=, -=, ||=, ??=) has its operator before the "=".
    while (left >= from && tokens[left]!.type === "punct" && ["+", "-", "*", "/", "%", "|", "&", "?", "^"].includes(tokens[left]!.value)) left--;
    const target = tokens[left];
    if (!target || (target.type === "punct" && ["=", "!", "<", ">"].includes(target.value))) continue;
    if (target.type === "punct" && target.value === "]") return true;
    if (target.type === "ident" && isMember(tokens, left)) return true;
  }
  return false;
}
const STATEMENT_START = new Set([";", "{", "}", ",", "(", "[", "=", "=>", "?", ":", "&", "|", "!"]);

const literalTitle = (token: Token | undefined) => token && (token.type === "string" || (token.type === "template" && !token.dynamic)) ? token.value : undefined;
const isMember = (tokens: readonly Token[], index: number) => tokens[index - 1]?.type === "punct" && tokens[index - 1]!.value === ".";

/** Marks every token that runs only conditionally: inside if/else/try/catch blocks or single-statement branches. */
function conditionalTokens(tokens: readonly Token[], match: Int32Array, from: number, to: number): Uint8Array {
  const conditional = new Uint8Array(tokens.length);
  const conditionalOpen = new Set<number>();
  let depth = 0;
  const closeAt: number[] = [];
  let singleUntil = -1;
  // The end of a single statement starting at `start`: the next ";" outside brackets, or the block's end.
  const statementEnd = (start: number) => {
    for (let index = start; index < to; index++) {
      const token = tokens[index]!;
      if (token.type === "punct" && ["(", "[", "{"].includes(token.value)) { index = match[index]!; continue; }
      if (token.type === "punct" && (token.value === ";" || token.value === "}")) return index;
    }
    return to;
  };
  const branch = (next: number) => {
    const token = tokens[next];
    if (token?.type === "punct" && token.value === "{") conditionalOpen.add(next);
    else if (token && !(token.type === "ident" && token.value === "if")) singleUntil = Math.max(singleUntil, statementEnd(next));
  };
  for (let index = from; index < to; index++) {
    const token = tokens[index]!;
    if (token.type === "ident" && !isMember(tokens, index)) {
      if ((token.value === "if" || token.value === "catch") && tokens[index + 1]?.value === "(") branch(match[index + 1]! + 1);
      else if (token.value === "catch" && tokens[index + 1]?.value === "{") branch(index + 1);
      else if (token.value === "else" || token.value === "try") branch(index + 1);
    }
    if (token.type === "punct" && token.value === "{" && conditionalOpen.has(index)) { depth++; closeAt.push(match[index]!); }
    while (closeAt.length && closeAt.at(-1)! < index) { closeAt.pop(); depth--; }
    if (depth > 0 || index <= singleUntil) conditional[index] = 1;
  }
  return conditional;
}

/** hashTokens, skipping a comma just before a closing bracket: the same code after a formatter adds trailing commas. */
function shapeTokens(tokens: readonly Token[], from: number, to: number): string {
  const hash = createHash("sha256");
  for (let index = from; index < to; index++) {
    const token = tokens[index]!;
    const next = tokens[index + 1];
    if (token.type === "punct" && token.value === "," && next?.type === "punct" && (next.value === ")" || next.value === "]" || next.value === "}")) continue;
    hash.update(`${token.type}:${token.value}\u0000`);
  }
  return hash.digest("hex").slice(0, 32);
}

function hashTokens(tokens: readonly Token[], from: number, to: number): string {
  // SHA-256 over token values: pairs renamed tests, and pins an acceptance to the code a reviewer saw (changeDigest).
  const hash = createHash("sha256");
  for (let index = from; index < to; index++) hash.update(`${tokens[index]!.type}:${tokens[index]!.value}\u0000`);
  return hash.digest("hex").slice(0, 32);
}

/**
 * A short digest of one change: the base and head versions' titles, modifiers and code tokens. `--accept` with
 * `@<digest>` accepts only this change, so a later edit to the test needs a new acceptance.
 */
function changeDigest(base: TestUnit | undefined, head: TestUnit | undefined): string {
  const side = (unit: TestUnit | undefined) => unit ? JSON.stringify([unit.title, [...unit.modifiers].sort(), unit.bodyHash, ...(unit.retries ? [unit.retries] : [])]) : "-";
  return createHash("sha256").update(`${side(base)}|${side(head)}`).digest("hex").slice(0, 12);
}

function firstNumber(tokens: readonly Token[], from: number, to: number): number | undefined {
  const token = tokens[from];
  return from < to && token?.type === "number" && /^\d+(\.\d+)?$/.test(token.value) ? Number(token.value) : undefined;
}

/** The facts of one test or hook body, from its tokens only. */
function readBody(tokens: readonly Token[], match: Int32Array, from: number, to: number): Omit<TestUnit, "title" | "line" | "modifiers"> {
  const conditional = conditionalTokens(tokens, match, from, to);
  const expectations: Expectation[] = [];
  const steps: Step[] = [];
  const locators: string[] = [];
  const names: string[] = [];
  const runtime: RuntimeCall[] = [];
  let narrowing = 0;
  let stubs = 0;
  let mocks = 0;
  let scripts = 0;
  let timeout = 0;
  let edits = 0;
  const calls = new Set<string>();
  // Tokens a fact accounts for, left out of residualHash, and the ranges of test.step.skip calls.
  const explained = new Uint8Array(to - from);
  const explain = (start: number, end: number) => { for (let at = Math.max(start, from); at < Math.min(end, to); at++) explained[at - from] = 1; };
  const skippedRanges: Array<[number, number]> = [];
  const expectationAt: number[] = [];
  const stepAt: number[] = [];
  // The end of a statement from `at`: past its ";" when it ends there, before a closing bracket or a comma.
  const statementEnd = (at: number) => {
    for (; at < to; at++) {
      const value = tokens[at]!.type === "punct" ? tokens[at]!.value : "";
      if (value === "(" || value === "[" || value === "{") { at = match[at]!; continue; }
      if (value === ";") return at + 1;
      if (value === ")" || value === "]" || value === "}" || value === ",") return at;
    }
    return to;
  };
  const withAwait = (at: number) => tokens[at - 1]?.type === "ident" && tokens[at - 1]!.value === "await" ? at - 1 : at;
  // The argument ranges of assertion matchers: a call such as `Array(5).fill(x)` inside an expected value computes
  // a value and is never a browser step. The assertion's subject (a toPass or poll callback) is still read.
  const values: Array<[number, number]> = [];
  for (let index = from; index < to; index++) {
    const token = tokens[index]!;
    if (token.type !== "ident") continue;
    const next = tokens[index + 1];
    const member = isMember(tokens, index);
    if (next?.value === "(" && calls.size < MAX_LIST) calls.add(token.value);
    // test.step.skip(title, body): the steps and assertions in it are written but never run.
    if (!member && (token.value === "test" || token.value === "it") && next?.value === "." && tokens[index + 2]?.value === "step"
      && tokens[index + 3]?.value === "." && tokens[index + 4]?.value === "skip" && tokens[index + 5]?.value === "(") {
      skippedRanges.push([index, match[index + 5]!]);
      continue;
    }
    if (!member && (token.value === "test" || token.value === "it") && next?.value === "." && tokens[index + 3]?.value === "(") {
      const modifier = tokens[index + 2]!.value;
      const open = index + 3;
      if (modifier === "skip" || modifier === "fixme" || modifier === "fail" || modifier === "slow") {
        const close = match[open]!;
        const first = tokens[open + 1];
        const unconditional = close === open + 1 || (first?.type === "ident" && first.value === "true" && [",", ")"].includes(tokens[open + 2]?.value ?? ""));
        // A call inside an if, else, try or catch branch runs only sometimes, like one with a condition argument.
        runtime.push({ modifier, conditional: !unconditional || conditional[index] === 1, line: token.line });
        explain(withAwait(index), statementEnd(close + 1));
        index = close;
        continue;
      }
      if (modifier === "setTimeout") { const value = firstNumber(tokens, open + 1, match[open]!); if (value !== undefined) timeout = Math.max(timeout, value); }
      continue;
    }
    if (!member && token.value === "expect") {
      let cursor = index + 1;
      let soft = false;
      let poll = false;
      if (tokens[cursor]?.value === "." && (tokens[cursor + 1]?.value === "soft" || tokens[cursor + 1]?.value === "poll")) { soft = tokens[cursor + 1]!.value === "soft"; poll = !soft; cursor += 2; }
      if (tokens[cursor]?.value !== "(") continue;
      const subjectClose = match[cursor]!;
      const subject = code(tokens, cursor + 1, subjectClose);
      let not = false;
      let matcher: string | undefined;
      let args = "";
      let argsStop = -1;
      let argsEnd = -1;
      cursor = subjectClose + 1;
      while (tokens[cursor]?.value === "." && tokens[cursor + 1]?.type === "ident") {
        const name = tokens[cursor + 1]!.value;
        if (name === "not") { not = !not; cursor += 2; continue; }
        if (name === "resolves" || name === "rejects") { cursor += 2; continue; }
        if (tokens[cursor + 2]?.value === "(") {
          matcher = name;
          // A trailing options object ({ timeout }, { exact }) is not the expected value; its timeout counts separately.
          const argsClose = match[cursor + 2]!;
          argsEnd = argsClose;
          let lastComma = -1;
          for (let at = cursor + 3; at < argsClose; at++) {
            const inner = tokens[at]!;
            if (inner.type === "punct" && ["(", "[", "{"].includes(inner.value)) { at = match[at]!; continue; }
            if (inner.type === "punct" && inner.value === ",") lastComma = at;
          }
          const optionsStart = lastComma >= 0 ? lastComma + 1 : cursor + 3;
          if (!VALUE_MATCHERS.has(name) && tokens[optionsStart]?.value === "{" && match[optionsStart] === argsClose - 1 - (tokens[argsClose - 1]?.value === "," ? 1 : 0)) argsEnd = lastComma >= 0 ? lastComma : optionsStart;
          // A trailing comma a formatter adds is not part of the expected value.
          args = code(tokens, cursor + 3, tokens[argsEnd - 1]?.type === "punct" && tokens[argsEnd - 1]!.value === "," && argsEnd - 1 > cursor + 3 ? argsEnd - 1 : argsEnd);
          argsStop = argsClose;
          values.push([cursor + 2, argsClose]);
          cursor = argsClose + 1;
        }
        break;
      }
      if (!matcher) continue;
      // A `.catch(` later in the same statement swallows the assertion's failure.
      let swallowed = false;
      for (let at = cursor; at < to; at++) {
        const after = tokens[at]!;
        if (after.type === "punct" && ["(", "[", "{"].includes(after.value)) { at = match[at]!; continue; }
        if (after.type === "punct" && (after.value === ";" || after.value === "}")) break;
        if (after.type === "ident" && after.value === "catch" && isMember(tokens, at)) { swallowed = true; break; }
      }
      expectations.push({ key: `${subject}.${matcher}`, subject, matcher, args, not, soft, poll, conditional: swallowed || conditional[index] === 1, line: token.line });
      expectationAt.push(index);
      // The subject, matcher and expected value are compared; an options object other than its timeout is not.
      explain(withAwait(index), argsEnd);
      explain(argsStop, statementEnd(argsStop + 1));
      continue;
    }
    if (member && next?.value === "(") {
      const close = match[index + 1]!;
      if (ACTIONS.has(token.value) && values.some(([open, close]) => index > open && index < close)) {
        // Inside an assertion's expected value: not a step.
      } else if (ACTIONS.has(token.value)) {
        // The receiver: back from the "." to the start of the expression, stepping over bracketed groups.
        let start = index - 2;
        while (start >= from) {
          const back = tokens[start]!;
          if (back.type === "punct" && (back.value === ")" || back.value === "]")) { start = match[start]! - 1; continue; }
          if ((back.type === "punct" && STATEMENT_START.has(back.value)) || (back.type === "ident" && ["await", "return", "void"].includes(back.value))) break;
          start--;
        }
        const receiver = code(tokens, start + 1, index - 1);
        // `fill` on an array or buffer (`Array(5).fill(0)`, `new Uint8Array(4).fill(1)`, `[a, b].fill(c)`) is not a step.
        if (token.value === "fill" && NOT_A_TARGET.test(receiver)) continue;
        // Only a navigation target is part of the step; typed values, keys and options are never kept.
        let urlEnd = index + 2;
        while (urlEnd < close && !(tokens[urlEnd]!.type === "punct" && tokens[urlEnd]!.value === ",")) urlEnd = match[urlEnd]! > urlEnd ? match[urlEnd]! + 1 : urlEnd + 1;
        const target = token.value === "goto" ? `(${clip(code(tokens, index + 2, urlEnd))})` : "()";
        steps.push({ key: `${receiver}.${token.value}${target}`, method: token.value, text: `${receiver}.${token.value}${target}`, line: token.line });
        stepAt.push(index);
        // The receiver and method are compared, and a navigation's target; typed values and options are not.
        explain(withAwait(start + 1), token.value === "goto" ? close : index + 2);
        explain(close, statementEnd(close + 1));
      } else if (LOCATORS.has(token.value)) {
        locators.push(`${token.value}(${code(tokens, index + 2, close)})`);
        explain(index, close + 1);
        if (NAMED.has(token.value)) {
          // Only direct literals: the first argument, and the value of a `name:` option. A string passed to a call
          // inside the locator, such as a translation lookup t("nav.save"), is not the name the page shows.
          if (tokens[index + 2]?.type === "string") names.push(tokens[index + 2]!.value);
          for (let at = index + 3; at + 2 < close; at++) {
            if (tokens[at]!.type === "ident" && tokens[at]!.value === "name" && tokens[at + 1]!.value === ":" && tokens[at + 2]!.type === "string") names.push(tokens[at + 2]!.value);
          }
        }
      } else if (NARROWING.has(token.value)) {
        narrowing++;
        explain(index, close + 1);
      } else if (EVALUATE.has(token.value) && editsPage(tokens, index + 2, close)) {
        edits++;
      } else if (STUBS.has(token.value)) {
        stubs++;
      } else if (MOCK_ANSWERS.has(token.value) || (MOCK_CALLS.has(token.value) && (tokens[index - 2]?.value === "vi" || tokens[index - 2]?.value === "jest") && !isMember(tokens, index - 2))) {
        mocks++;
      } else if (token.value === "addInitScript") {
        scripts++;
      } else if (token.value === "waitForTimeout" || token.value === "setTimeout") {
        const value = firstNumber(tokens, index + 2, close);
        if (value !== undefined) timeout = Math.max(timeout, value);
      }
      continue;
    }
    if (token.value === "timeout" && next?.value === ":") {
      const value = firstNumber(tokens, index + 2, to);
      if (value !== undefined) timeout = Math.max(timeout, value);
    }
  }
  if (expectations.length > MAX_LIST || steps.length > MAX_LIST) throw new UnreadableSource("A test has more than 1000 assertions or steps.");
  // An expected value named by a constant declared once with one literal (`const expected = /Total \d+/`), in this body
  // or, when the body declares no such name, once in the whole file, is read as that literal, so a value changed or
  // widened through the constant is compared like one written in place.
  const declared = (name: string, start: number, end: number) => {
    const found: number[] = [];
    for (let at = start; at < end - 3; at++) {
      if (tokens[at]!.type === "ident" && ["const", "let", "var"].includes(tokens[at]!.value) && tokens[at + 1]!.type === "ident" && tokens[at + 1]!.value === name) found.push(at);
    }
    return found;
  };
  for (const entry of expectations) {
    if (!/^[A-Za-z_$][\w$]*$/.test(entry.args)) continue;
    const inBody = declared(entry.args, from, to);
    const declarations = inBody.length ? inBody : declared(entry.args, 0, tokens.length);
    const at = declarations[0];
    if (declarations.length !== 1 || at === undefined || tokens[at]!.value !== "const" || tokens[at + 2]!.value !== "=") continue;
    const literal = tokens[at + 3]!;
    const after = tokens[at + 4];
    const ends = !after || (inBody.length > 0 && at + 4 >= to) || (after.type === "punct" && [";", "}"].includes(after.value)) || (after.line > literal.line && after.type === "ident");
    if (!["string", "regex", "number"].includes(literal.type) && !(literal.type === "template" && !literal.dynamic && !literal.continued)) continue;
    if (!ends) continue;
    entry.args = code(tokens, at + 3, at + 4);
    if (inBody.length) explain(at, after?.value === ";" ? at + 5 : at + 4);
  }
  const inSkipped = (at: number) => skippedRanges.some(([open, close]) => at > open && at < close);
  const residual = createHash("sha256");
  for (let at = from; at < to; at++) if (!explained[at - from]) residual.update(`${tokens[at]!.type}:${tokens[at]!.value}\u0000`);
  return {
    runtime, expectations: expectations.filter((_, i) => !inSkipped(expectationAt[i]!)), steps: steps.filter((_, i) => !inSkipped(stepAt[i]!)),
    locators, names, narrowing, stubs, ...(mocks ? { mocks } : {}), scripts, timeout, calls: [...calls], bodyHash: hashTokens(tokens, from, to), shapeHash: shapeTokens(tokens, from, to),
    residualHash: residual.digest("hex").slice(0, 32), skipped: expectations.filter((_, i) => inSkipped(expectationAt[i]!)), edits,
  };
}

const NOT_A_NAME = new Set(["if", "for", "while", "switch", "catch", "with", "function", "return", "await", "typeof", "new", "delete", "void", "yield", "super", "import", "constructor"]);
const DECLARATION_WORDS = new Set(["function", "async", "const", "let", "var", "export", "default", "static", "get", "set", "public", "private", "protected", "readonly", "override", "*"]);
const METHOD_PREFIX = new Set(["{", "}", ";", ",", "async", "static", "get", "set", "*", "public", "private", "protected", "readonly", "override"]);
/** Whether a read unit is a helper: its last title part is "[helper name]". */
export const isHelper = (title: readonly string[]) => /^\[helper .+\]$/.test(title.at(-1) ?? "");

/**
 * The named functions of a file outside the given token ranges: function declarations, class methods, and arrow or
 * function expressions assigned to a name or a property (`const fill = async () => {}`, or `cart: async ({ page },
 * use) => {}` in a fixture). Each is read like a test body and titled "[helper Class.name]", with its body's token
 * range. A function inside another one is part of it.
 */
function supportUnits(tokens: readonly Token[], match: Int32Array, skip: ReadonlyArray<readonly [number, number]>): Array<{ unit: TestUnit; from: number; to: number; declaration: [number, number] }> {
  const units: Array<{ unit: TestUnit; from: number; to: number; declaration: [number, number] }> = [];
  const classes: Array<{ name: string; from: number; to: number }> = [];
  const seen = new Map<string, number>();
  const inClass = (index: number) => classes.find((entry) => index > entry.from && index < entry.to);
  const add = (name: string, nameIndex: number, from: number, to: number) => {
    const owner = inClass(nameIndex)?.name;
    const label = owner ? `${owner}.${name}` : name;
    const count = (seen.get(label) ?? 0) + 1;
    seen.set(label, count);
    // The whole declaration, from its keywords to its closing brace or ";": what `outside` leaves out.
    let start = nameIndex;
    while (start > 0 && DECLARATION_WORDS.has(tokens[start - 1]!.value)) start--;
    let end = tokens[to]?.value === "}" ? to + 1 : to;
    if (tokens[end]?.value === ";") end++;
    units.push({ unit: { title: [`[helper ${label}${count > 1 ? ` #${count}` : ""}]`], line: tokens[nameIndex]!.line, modifiers: new Set(), ...readBody(tokens, match, from, to) }, from, to, declaration: [start, end] });
  };
  const isOpen = (index: number) => tokens[index]?.type === "punct" && ["(", "[", "{"].includes(tokens[index]!.value);
  // The end of an arrow function's expression body: the first , ; ) ] } outside brackets.
  const expressionEnd = (start: number) => {
    for (let index = start; index < tokens.length; index++) {
      if (isOpen(index)) { index = match[index]!; continue; }
      if (tokens[index]!.type === "punct" && [",", ";", ")", "]", "}"].includes(tokens[index]!.value)) return index;
    }
    return tokens.length;
  };
  // After a parameter list's ")": the body's "{", over an optional return type (a "{" after ":", "<", "|" or "&" is a
  // type literal), or undefined.
  const bodyAfter = (close: number) => {
    if (tokens[close + 1]?.value === "{") return close + 1;
    if (tokens[close + 1]?.value !== ":") return undefined;
    for (let index = close + 2; index < Math.min(tokens.length, close + 60); index++) {
      const value = tokens[index]!.type === "punct" ? tokens[index]!.value : "";
      if (value === "{" && !["{", ":", "<", "|", "&", ","].includes(tokens[index - 1]?.value ?? "")) return index;
      if (isOpen(index)) { index = match[index]!; continue; }
      if (value === ";" || value === "=>" || value === "=") return undefined;
    }
    return undefined;
  };
  // After "=" or ":" and an optional "async": the arrow of `(params) =>`, `(params): T =>` or `param =>`.
  const arrowAfter = (cursor: number) => {
    if (tokens[cursor]?.type === "ident" && tokens[cursor + 1]?.value === "=>") return cursor + 1;
    if (tokens[cursor]?.value !== "(") return undefined;
    const close = match[cursor]!;
    if (tokens[close + 1]?.value === "=>") return close + 1;
    if (tokens[close + 1]?.value !== ":") return undefined;
    for (let at = close + 2; at < Math.min(tokens.length, close + 60); at++) {
      if (tokens[at]!.value === "=>") return at;
      if (isOpen(at)) { at = match[at]!; continue; }
      if ([";", ",", "="].includes(tokens[at]!.value)) return undefined;
    }
    return undefined;
  };
  let range = 0;
  for (let index = 0; index < tokens.length; index++) {
    while (range < skip.length && skip[range]![1] <= index) range++;
    if (range < skip.length && index >= skip[range]![0]) { index = skip[range]![1] - 1; continue; }
    const token = tokens[index]!;
    if (token.type !== "ident" || NOT_A_NAME.has(token.value)) continue;
    if (token.value === "class" && tokens[index + 1]?.type === "ident") {
      let open = index + 2;
      while (open < tokens.length && tokens[open]!.value !== "{") open++;
      if (open < tokens.length) classes.push({ name: tokens[index + 1]!.value, from: open, to: match[open]! });
      continue;
    }
    // function name(params) { … }, and a method name(params) { … } in a class or an object literal.
    if (!isMember(tokens, index) && tokens[index + 1]?.value === "(") {
      const declared = tokens[index - 1]?.value === "function";
      const method = !declared && (METHOD_PREFIX.has(tokens[index - 1]?.value ?? "") || inClass(index) !== undefined);
      const body = declared || method ? bodyAfter(match[index + 1]!) : undefined;
      if (body !== undefined) { add(token.value, index, body + 1, match[body]!); index = match[body]!; continue; }
    }
    // name = (params) => …, name: async (params) => …, name = function (params) { … }
    if (tokens[index + 1]?.value !== "=" && tokens[index + 1]?.value !== ":") continue;
    let cursor = index + 2;
    if (tokens[cursor]?.value === "async") cursor++;
    if (tokens[cursor]?.value === "function") {
      cursor++;
      if (tokens[cursor]?.type === "ident") cursor++;
      const body = tokens[cursor]?.value === "(" ? bodyAfter(match[cursor]!) : undefined;
      if (body !== undefined) { add(token.value, index, body + 1, match[body]!); index = match[body]!; }
      continue;
    }
    const arrow = arrowAfter(cursor);
    if (arrow === undefined) continue;
    if (tokens[arrow + 1]?.value === "{") { add(token.value, index, arrow + 2, match[arrow + 1]!); index = match[arrow + 1]!; }
    else { const end = expressionEnd(arrow + 1); add(token.value, index, arrow + 1, end); index = end - 1; }
  }
  if (units.length > 2000) throw new UnreadableSource("The file declares more than 2000 helpers.");
  return units;
}

/**
 * A file beside the tests that is not a test (a page object, a fixture, a helper): its named functions, and its
 * tokens outside them, so a change elsewhere (a constant, a selector map) keeps the file listed as not read.
 */
/** Module specifiers a file imports directly (`from "x"`, `import("x")`, `require("x")`, `import "x"`). */
function importSpecifiers(tokens: Token[]): string[] {
  const imports: string[] = [];
  tokens.forEach((token, index) => {
    if (token.type !== "ident" || isMember(tokens, index) || imports.length >= MAX_LIST) return;
    const next = tokens[index + 1];
    if (token.value === "from" && next?.type === "string") imports.push(next.value);
    else if (token.value === "import" && next?.type === "string") imports.push(next.value);
    else if ((token.value === "import" || token.value === "require") && next?.value === "(" && tokens[index + 2]?.type === "string") imports.push(tokens[index + 2]!.value);
  });
  return imports;
}

/** The token ranges of static import statements: from `import` to the module string, and a ";" after it. */
function importStatements(tokens: readonly Token[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  tokens.forEach((token, index) => {
    if (token.type !== "ident" || token.value !== "import" || isMember(tokens, index) || tokens[index + 1]?.value === "(" || tokens[index + 1]?.value === ".") return;
    let end = index + 1;
    while (end < tokens.length && tokens[end]!.type !== "string" && tokens[end]!.value !== ";") end++;
    if (tokens[end]?.type !== "string") return;
    end++;
    // An import attribute: with { type: "json" }.
    if ((tokens[end]?.value === "with" || tokens[end]?.value === "assert") && tokens[end + 1]?.value === "{") end += 2 + (tokens.slice(end + 2).findIndex((next) => next.value === "}") + 1);
    if (tokens[end]?.value === ";") end++;
    ranges.push([index, end]);
  });
  return ranges;
}

export interface ReadSupport { units: TestUnit[]; outside: string; imports: string[] }
export function readSupport(source: string): ReadSupport {
  const tokens = tokenize(source);
  const match = matchBrackets(tokens);
  const found = supportUnits(tokens, match, []);
  const kept: string[] = [];
  let at = 0;
  for (const { from, to } of found) {
    for (; at < from; at++) kept.push(`${tokens[at]!.type}:${tokens[at]!.value}`);
    at = Math.max(at, to);
  }
  for (; at < tokens.length; at++) kept.push(`${tokens[at]!.type}:${tokens[at]!.value}`);
  return { units: found.map((entry) => entry.unit), outside: kept.join("\u0000"), imports: importSpecifiers(tokens) };
}

/**
 * The relative path literals in a source file ("./pages", "../data/expected.json"): its relative imports and the files
 * it names by a literal path (readFileSync(new URL("./data.json", import.meta.url)), path.join(__dirname, "../x")). A
 * path built at run time is not seen. Throws UnreadableSource as tokenize does.
 */
export function relativeReferences(source: string): string[] {
  const found = new Set<string>();
  for (const token of tokenize(source)) {
    const literal = token.type === "string" || (token.type === "template" && !token.dynamic && !token.continued);
    if (literal && /^\.\.?\//.test(token.value)) found.add(token.value);
    if (found.size >= MAX_LIST) break;
  }
  return [...found];
}

/**
 * The module specifiers a source file imports that are not relative paths and look like an alias the project maps
 * itself: a package `imports` entry (`#support/checks`) or a tsconfig `paths` prefix (`@/pages`, `~/fixtures`). Throws
 * UnreadableSource as tokenize does.
 */
export function aliasReferences(source: string): string[] {
  return [...new Set(importSpecifiers(tokenize(source)).filter((specifier) => !/^\.\.?\//.test(specifier) && !specifier.startsWith("node:")))].slice(0, MAX_LIST);
}

/** Reads the tests, hooks and describe blocks of one file. Throws UnreadableSource when the file cannot be read. */
export function readTests(source: string): ReadTests {
  const tokens = tokenize(source);
  const match = matchBrackets(tokens);
  const tests: TestUnit[] = [];
  const unreadableTests: number[] = [];
  const parameterised: TestUnit[] = [];
  const coveredLines: number[] = [];
  // Token ranges [from, to) left out of the skeleton.
  const excluded: Array<[number, number]> = [];
  // describe.configure({ retries }) calls, read into the tests: left out of `outside`.
  const readSettings: Array<[number, number]> = [];
  const withSemicolon = (close: number) => tokens[close + 1]?.value === ";" ? close + 2 : close + 1;
  // The end of a call's first argument: the first comma at its own depth, or undefined.
  const firstComma = (open: number, close: number) => {
    for (let at = open + 1; at < close; at++) {
      const value = tokens[at]!.type === "punct" ? tokens[at]!.value : "";
      if (value === "(" || value === "[" || value === "{") at = match[at]!;
      else if (value === ",") return at;
    }
    return undefined;
  };
  const seen = new Map<string, number>();
  const uniqueTitle = (title: string[]) => {
    const key = title.join("\u0000");
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? title : [...title.slice(0, -1), `${title.at(-1)} #${count}`];
  };
  const scan = (from: number, to: number, path: string[], inherited: Set<string>, dynamic = false) => {
    const firstTest = tests.length;
    const firstParameterised = parameterised.length;
    const into = dynamic ? parameterised : tests;
    const groupRuntime: RuntimeCall[] = [];
    let groupRetries = 0;
    const hookCounts = new Map<string, number>();
    for (let index = from; index < to; index++) {
      const token = tokens[index]!;
      if (token.type !== "ident" || isMember(tokens, index)) continue;
      // jest.retryTimes(n) retries every test after it in its scope, as describe.configure({ retries }) does.
      if (token.value === "jest" && tokens[index + 1]?.value === "." && tokens[index + 2]?.value === "retryTimes" && tokens[index + 3]?.value === "(") {
        const close = match[index + 3]!;
        const value = firstNumber(tokens, index + 4, close);
        if (value !== undefined) groupRetries = Math.max(groupRetries, value);
        if (value !== undefined && close === index + 5) readSettings.push([index, withSemicolon(close)]);
        index = close;
        continue;
      }
      const alias = DECLARATION_ALIASES[token.value];
      const declared = alias ? alias[0] : token.value;
      const isTestName = declared === "test" || declared === "it";
      if (!isTestName && declared !== "describe" && !HOOKS.has(declared)) continue;
      const names = alias ? [...alias] : [token.value];
      let cursor = index + 1;
      while (tokens[cursor]?.value === "." && tokens[cursor + 1]?.type === "ident") { names.push(tokens[cursor + 1]!.value); cursor += 2; }
      // Vitest's test.skipIf(condition)("title", …) and test.runIf(condition)(…): a conditional skip on the call that
      // follows. test.each(table)("title %s", …), or with a tagged template table, declares one test per row.
      let conditionalSkip = false;
      let each = false;
      const last = names.at(-1);
      if ((last === "skipIf" || last === "runIf") && tokens[cursor]?.value === "(" && tokens[match[cursor]! + 1]?.value === "(") {
        conditionalSkip = true;
        cursor = match[cursor]! + 1;
      } else if (last === "each" && tokens[cursor]?.value === "(" && tokens[match[cursor]! + 1]?.value === "(") {
        each = true;
        cursor = match[cursor]! + 1;
      } else if (last === "each" && tokens[cursor]?.type === "template" && !tokens[cursor]!.continued) {
        // A tagged template table: past its last piece, stepping over nested template literals in substitutions.
        let end = cursor;
        for (let depth = tokens[cursor]!.dynamic ? 1 : 0; depth > 0 && end + 1 < to;) {
          const piece = tokens[++end]!;
          if (piece.type !== "template") continue;
          if (piece.continued && !piece.dynamic) depth--;
          else if (!piece.continued && piece.dynamic) depth++;
        }
        if (tokens[end + 1]?.value === "(") { each = true; cursor = end + 1; }
      }
      if (tokens[cursor]?.value !== "(") continue;
      const open = cursor;
      const close = match[open]!;
      const members = names.slice(1).map((name) => MODIFIER_ALIASES[name] ?? name).filter((name) => name !== "skipIf" && name !== "runIf" && name !== "each");
      // Vitest options before the body: test("title", { retry: 3 }, fn) and describe("title", { retry: 3 }, fn).
      let ownRetries = 0;
      if (tokens[open + 2]?.value === "," && tokens[open + 3]?.value === "{") {
        for (let at = open + 4; at + 2 < match[open + 3]!; at++) {
          if (tokens[at]!.type === "ident" && tokens[at]!.value === "retry" && tokens[at + 1]!.value === ":") ownRetries = Math.max(ownRetries, firstNumber(tokens, at + 2, match[open + 3]!) ?? 0);
        }
      }
      const groupStart = tests.length;
      const parameterisedStart = parameterised.length;
      const afterDeclaration = () => {
        for (const test of [...tests.slice(groupStart), ...parameterised.slice(parameterisedStart)]) {
          if (conditionalSkip) test.runtime.push({ modifier: "skip", conditional: true, line: token.line });
          if (ownRetries) test.retries = Math.max(test.retries ?? 0, ownRetries);
        }
      };
      if (members.includes("configure")) {
        // describe.configure({ retries: 3 }) retries every test in its scope; a call with only that is read, not listed.
        for (let at = open + 1; at + 2 < close; at++) {
          if (tokens[at]!.type === "ident" && tokens[at]!.value === "retries" && tokens[at + 1]!.value === ":") {
            const value = firstNumber(tokens, at + 2, close);
            if (value !== undefined) groupRetries = Math.max(groupRetries, value);
          }
        }
        const onlyRetries = tokens[open + 1]?.value === "{" && tokens[open + 2]?.value === "retries" && tokens[open + 3]?.value === ":"
          && tokens[open + 4]?.type === "number" && (tokens[open + 5]?.value === "}" || (tokens[open + 5]?.value === "," && tokens[open + 6]?.value === "}"))
          && match[open + 1] === close - 1;
        if (onlyRetries) readSettings.push([index, withSemicolon(close)]);
        index = close;
        continue;
      }
      if (members.includes("use") || members.includes("extend") || members.includes("step") || members.includes("info")) { index = close; continue; }
      const hook = HOOKS.has(names[0]!) ? names[0]! : members.find((name) => HOOKS.has(name));
      if (hook) {
        const count = (hookCounts.get(hook) ?? 0) + 1;
        hookCounts.set(hook, count);
        into.push({ title: [...path, `[${hook} ${count}]`], line: token.line, modifiers: new Set(inherited), ...readBody(tokens, match, open + 1, close) });
        excluded.push(dynamic ? [open + 1, close] : [index, withSemicolon(close)]);
        index = close;
        continue;
      }
      const isDescribe = names[0] === "describe" || members.includes("describe");
      const modifiers = new Set(members.filter((name) => DECLARATION_MODIFIERS.has(name)));
      // A title of a test.each row is a format ("adds %i"): it stands for one test per row, as a built title does.
      const title = each ? undefined : literalTitle(tokens[open + 1]);
      if (isDescribe) {
        const anonymous = tokens[open + 1]?.type === "ident" || tokens[open + 1]?.value === "(";
        if (title === undefined && (!anonymous || each)) {
          unreadableTests.push(token.line);
          const comma = firstComma(open, close);
          if (comma !== undefined) {
            coveredLines.push(token.line);
            scan(comma + 1, close, [...path, code(tokens, open + 1, comma)], new Set([...inherited, ...modifiers]), true);
          }
          afterDeclaration();
          index = close;
          continue;
        }
        // The describe call itself (its name, title and callback head) is read through the tests' titles and
        // modifiers, so it is left out of `outside`: a new or renamed describe block changes no code outside the tests.
        const comma = firstComma(open, close);
        if (comma !== undefined && title !== undefined) {
          let body = comma + 1;
          while (body < close && tokens[body]!.value !== "{") body = tokens[body]!.value === "(" ? match[body]! + 1 : body + 1;
          if (body < close && match[body]! < close) { readSettings.push([index, body + 1]); readSettings.push([match[body]!, withSemicolon(close)]); }
        }
        scan(open + 1, close, title === undefined ? path : [...path, title], new Set([...inherited, ...modifiers]), dynamic);
        afterDeclaration();
        index = close;
        continue;
      }
      if (!isTestName) continue;
      if (title === undefined) {
        // test.skip(condition) and friends at group level apply to every test in the group.
        const modifier = members[0];
        // A template literal first is a title built at run time (test.skip(`a ${b}`, ...)), never a condition.
        if (!each && !conditionalSkip && members.length === 1 && (modifier === "skip" || modifier === "fixme" || modifier === "fail" || modifier === "slow") && tokens[open + 1]?.type !== "template") {
          const first = tokens[open + 1];
          const unconditional = close === open + 1 || (first?.type === "ident" && first.value === "true" && [",", ")"].includes(tokens[open + 2]?.value ?? ""));
          groupRuntime.push({ modifier, conditional: !unconditional, line: token.line, group: true });
          // Read into every test in the group, so it is left out of `outside`.
          readSettings.push([index, withSemicolon(close)]);
        } else if (members.length === 0 || members.every((name) => DECLARATION_MODIFIERS.has(name))) {
          unreadableTests.push(token.line);
          const comma = firstComma(open, close);
          if (comma !== undefined) {
            coveredLines.push(token.line);
            parameterised.push({ title: [...path, code(tokens, open + 1, comma)], line: token.line, modifiers: new Set([...inherited, ...modifiers]), ownModifiers: modifiers, ...readBody(tokens, match, comma + 1, close) });
            excluded.push([comma + 1, close]);
          }
        }
        afterDeclaration();
        index = close;
        continue;
      }
      if (dynamic) {
        // A literal title inside a parameterised describe still stands for one test per parameter.
        parameterised.push({ title: [...path, title], line: token.line, modifiers: new Set([...inherited, ...modifiers]), ownModifiers: modifiers, ...readBody(tokens, match, open + 2, close) });
        excluded.push([open + 2, close]);
      } else {
        tests.push({ title: uniqueTitle([...path, title]), line: token.line, modifiers: new Set([...inherited, ...modifiers]), ownModifiers: modifiers, ...readBody(tokens, match, open + 2, close) });
        excluded.push([index, withSemicolon(close)]);
      }
      afterDeclaration();
      index = close;
    }
    if (groupRuntime.length) for (const test of [...tests.slice(firstTest), ...parameterised.slice(firstParameterised)]) test.runtime.push(...groupRuntime);
    if (groupRetries) for (const test of [...tests.slice(firstTest), ...parameterised.slice(firstParameterised)]) test.retries = Math.max(test.retries ?? 0, groupRetries);
  };
  scan(0, tokens.length, [], new Set());
  if (tests.length > 2000 || parameterised.length > 2000) throw new UnreadableSource("The file declares more than 2000 tests.");
  excluded.sort((a, b) => a[0] - b[0]);
  const kept: string[] = [];
  let at = 0;
  for (const [from, to] of excluded) {
    for (; at < from; at++) kept.push(`${tokens[at]!.type}:${tokens[at]!.value}`);
    at = Math.max(at, to);
  }
  for (; at < tokens.length; at++) kept.push(`${tokens[at]!.type}:${tokens[at]!.value}`);
  const imports = importSpecifiers(tokens);
  const supportFound = supportUnits(tokens, match, excluded);
  const support = supportFound.map((entry) => entry.unit);
  // Outside the tests and named functions: imports of anything but `test` and `expect` are left out, since the files
  // they name are read on their own, and so are describe.configure({ retries }) calls.
  // An import that binds `test` or `expect` counts only as which module each comes from: a type or another name added
  // to the same import changes nothing the tests do.
  const statements = importStatements(tokens);
  const bindings = statements.flatMap(([from, to]) => {
    const module = tokens.slice(from, to).find((token) => token.type === "string")?.value ?? "";
    // `other as test` binds test to the module's `other`; `test as base` binds no `test` here.
    return tokens.slice(from, to).flatMap((token, at) => token.type === "ident" && (token.value === "test" || token.value === "expect") && tokens[from + at + 1]?.value !== "as"
      ? [`bind:${token.value}=${tokens[from + at - 1]?.value === "as" ? tokens[from + at - 2]?.value : token.value}:${module}`] : []);
  }).sort();
  const ranges: Array<readonly [number, number]> = [...excluded, ...readSettings, ...supportFound.map(({ declaration }) => declaration), ...statements];
  const left = new Uint8Array(tokens.length);
  for (const [from, to] of ranges) left.fill(1, from, to);
  const outside: string[] = [...bindings];
  tokens.forEach((token, index) => { if (!left[index]) outside.push(`${token.type}:${token.value}`); });
  return { tests, unreadableTests, parameterised, coveredLines, imports, skeleton: kept.join("\u0000"), outside: outside.join("\u0000"), support };
}

/** Longest common subsequence of two key lists: the aligned index pairs, in order. */
function align<T extends { key: string }>(base: readonly T[], head: readonly T[]): [number, number][] {
  const rows = base.length + 1;
  const columns = head.length + 1;
  const table = new Uint16Array(rows * columns);
  for (let i = base.length - 1; i >= 0; i--) {
    for (let j = head.length - 1; j >= 0; j--) {
      table[i * columns + j] = base[i]!.key === head[j]!.key ? table[(i + 1) * columns + j + 1]! + 1 : Math.max(table[(i + 1) * columns + j]!, table[i * columns + j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < base.length && j < head.length) {
    if (base[i]!.key === head[j]!.key) { pairs.push([i, j]); i++; j++; }
    else if (table[(i + 1) * columns + j]! >= table[i * columns + j + 1]!) i++;
    else j++;
  }
  return pairs;
}

const finding = (kind: TestChangeKind, detail: string, baseLine?: number, headLine?: number): TestChangeFinding =>
  ({ kind, effect: testChangeEffect(kind), detail: clip(detail), ...(baseLine ? { baseLine } : {}), ...(headLine ? { headLine } : {}) });
const assertionText = (entry: Expectation) => `expect${entry.soft ? ".soft" : entry.poll ? ".poll" : ""}(${entry.subject})${entry.not ? ".not" : ""}.${entry.matcher}(${entry.args})`;
const MODIFIER_KIND: Record<string, TestChangeKind> = { skip: "skip-added", fixme: "fixme-added", fail: "fail-added", only: "only-added", todo: "skip-added" };
const MODIFIER_TEXT: Record<string, string> = {
  skip: "The test is now skipped (test.skip).",
  fixme: "The test is now marked fixme, so it is skipped.",
  fail: "The test is now expected to fail (test.fail): it passes when it fails.",
  only: "test.only was added: other tests in the run stop running.",
  todo: "The test is now a todo (test.todo): it does not run.",
};

/**
 * The alternatives of a pattern without alternation: `^Total (10|12)$` gives `^Total (10)$` and `^Total (12)$`. A
 * top-level `|` splits the pattern; a group holding `|` is expanded in place. Undefined when an alternation group is
 * quantified (`(a|b)+`), when there are more than 32 alternatives, or when brackets do not balance.
 */
function alternatives(source: string, budget = { left: 32 }): string[] | undefined {
  // The positions of top-level "|" and of the first group holding a "|" at its own depth.
  const bars: number[] = [];
  const open: number[] = [];
  let group: [number, number] | undefined;
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (char === "\\") { index++; continue; }
    if (char === "[") { while (index < source.length && source[index] !== "]") index += source[index] === "\\" ? 2 : 1; continue; }
    if (char === "(") open.push(index);
    else if (char === ")") { if (!open.length) return undefined; open.pop(); }
    else if (char === "|" && !open.length) bars.push(index);
  }
  if (open.length) return undefined;
  if (bars.length) {
    const parts = [...bars, source.length].map((bar, i) => source.slice(i ? bars[i - 1]! + 1 : 0, bar));
    const out: string[] = [];
    for (const part of parts) { const expanded = alternatives(part, budget); if (!expanded) return undefined; out.push(...expanded); }
    return out;
  }
  // A group holding a top-level "|" of its own.
  const stack: number[] = [];
  for (let index = 0; index < source.length && !group; index++) {
    const char = source[index]!;
    if (char === "\\") { index++; continue; }
    if (char === "[") { while (index < source.length && source[index] !== "]") index += source[index] === "\\" ? 2 : 1; continue; }
    if (char === "(") stack.push(index);
    else if (char === ")") {
      const from = stack.pop()!;
      const inner = source.slice(from + 1, index).replace(/^\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>)/, "");
      let depth = 0;
      let bar = false;
      for (let at = 0; at < inner.length; at++) {
        const c = inner[at]!;
        if (c === "\\") { at++; continue; }
        if (c === "(") depth++; else if (c === ")") depth--; else if (c === "|" && depth === 0) bar = true;
      }
      if (bar) group = [from, index];
    }
  }
  if (!group) { budget.left--; return budget.left < 0 ? undefined : [source]; }
  const [from, to] = group;
  if (/^[*+?{]/.test(source.slice(to + 1))) return undefined;
  const inner = source.slice(from + 1, to).replace(/^\?(?::|<[A-Za-z_$][\w$]*>)/, "");
  if (/^\?[=!<]/.test(source.slice(from + 1, to))) return undefined;
  const choices = alternatives(inner, { left: 32 });
  if (!choices) return undefined;
  const out: string[] = [];
  for (const choice of choices) {
    const expanded = alternatives(`${source.slice(0, from)}(${choice})${source.slice(to + 1)}`, budget);
    if (!expanded) return undefined;
    out.push(...expanded);
  }
  return out;
}

/**
 * How a pattern without alternation reads against an old exact value: whether it still accepts the old value, and
 * whether it accepts more (a wildcard, or not anchored at both ends). Read from its text only.
 */
function readBranch(source: string, flags: string, old: string): { accepts: boolean; loose: boolean } {
  // A regular expression in toHaveText and the like searches the text: one not anchored at both ends lets other text
  // through around it even without a wildcard.
  const anchored = source.startsWith("^") && source.endsWith("$") && !source.endsWith("\\$");
  const runs: string[] = [];
  let run = "";
  let wildcard = false;
  const cut = () => { if (run) runs.push(run); run = ""; };
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (char === "\\") {
      const next = source[index + 1] ?? "";
      index++;
      if (/[dDwWsS]/.test(next)) { cut(); wildcard = true; } else if (/[bB]/.test(next)) cut(); else run += next;
    } else if (char === "[") {
      let end = index + 1;
      while (end < source.length && source[end] !== "]") end += source[end] === "\\" ? 2 : 1;
      cut(); wildcard = true; index = end;
    } else if (char === "*" || char === "+" || char === "?" || char === "{") {
      // A quantifier makes the character before it variable.
      run = run.slice(0, -1); cut(); wildcard = true;
      if (char === "{") { while (index < source.length && source[index] !== "}") index++; }
    } else if (char === ".") { cut(); wildcard = true; }
    else if ("^$()".includes(char)) cut();
    else run += char;
  }
  cut();
  const fold = (text: string) => flags.includes("i") ? text.toLowerCase() : text;
  const oldText = fold(old);
  const loose = wildcard || !anchored;
  if (fold(runs.join("")).includes(oldText)) return { accepts: fold(runs.join("")) === oldText || !anchored, loose: false };
  let from = 0;
  for (const part of runs.map(fold)) {
    const at = oldText.indexOf(part, from);
    if (at < 0) return { accepts: false, loose };
    from = at + part.length;
  }
  return { accepts: true, loose };
}

/**
 * Whether an exact string became a regular expression that accepts it and more: `"Total 10"` to `/Total \d+/`, or to
 * `/^Total (10|12)$/`. The pattern is read, never compiled or run. Without alternation it must have a wildcard (`.`,
 * a class, `\d`, a quantifier) or lack an anchor, and its literal runs must appear in the old text in order, so it
 * still accepts the old value. With alternation, one alternative must accept the old value and there must be others.
 * A pattern that contains the whole old text (`/^1 item/`), has no wildcard, or names other text (`/Uploaded \d+/`
 * for "Successfully") is a changed value, not a loosened one.
 */
function loosened(before: string, after: string): boolean {
  // Arguments are compact code text: a string literal is shown as JSON.
  let old: unknown;
  try { old = before.startsWith('"') ? JSON.parse(before) : undefined; } catch { return false; }
  const pattern = /^\/((?:\\.|[^\\/])+)\/[a-z]*$/.exec(after);
  if (typeof old !== "string" || !old || !pattern) return false;
  const flags = after.slice(after.lastIndexOf("/") + 1);
  const branches = alternatives(pattern[1]!);
  if (!branches?.length) return false;
  const read = branches.map((branch) => readBranch(branch, flags, old as string));
  if (branches.length > 1) return read.some((entry) => entry.accepts);
  return read[0]!.accepts && read[0]!.loose;
}

/** The findings for one test present at both base and head. */
/** The name a helper unit is called by: "[helper Checkout.expectTotal #2]" is called as expectTotal. */
const helperName = (unit: TestUnit) => /^\[helper (?:.*\.)?([^.\s#\]]+)(?: #\d+)?\]$/.exec(unit.title.at(-1) ?? "")?.[1];

/**
 * The helper the head version calls that holds an assertion like this one (the same matcher and negation, with the
 * same expected value or one the helper takes as a parameter): the assertion moved, it was not removed.
 */
function movedAssertion(entry: Expectation, head: TestUnit, helpers: readonly TestUnit[]): TestUnit | undefined {
  return helpers.find((helper) => head.calls.includes(helperName(helper) ?? "\u0000") && helper.expectations.some((other) => other.matcher === entry.matcher
    && other.not === entry.not && !other.soft && !other.conditional && onPage(other.subject) === onPage(entry.subject)
    && (other.args === entry.args || /^[A-Za-z_$][\w$]*$/.test(other.args))));
}

/** Code read from the page, without the `this.` and `page.` a page object adds: `this.page.getByTestId("total")` is `getByTestId("total")`. */
const onPage = (text: string) => text.replace(/^this\./, "").replace(/^page\b\.?/, "");

/** A step's method for pairing: `type` is the deprecated name of `pressSequentially`. */
const stepMethod = (method: string) => method === "type" ? "pressSequentially" : method;

/** A subject that finds an element by a locator call (getByRole, locator, frameLocator…). */
const LOCATOR_CALL = /(?:^|[.\s(])(?:getBy(?:Role|Label|Text|TestId|Placeholder|AltText|Title)|locator|frameLocator)\(/;

/**
 * The same check on another element: the matcher, its negation, softness and expected value are unchanged, the
 * subject is not, and both subjects find an element with a locator. A retried block (toPass, expect.poll) is not one.
 */
function retargeted(before: Expectation, after: Expectation): boolean {
  return before.matcher === after.matcher && before.matcher !== "toPass" && !before.poll && !after.poll
    && before.not === after.not && before.soft === after.soft && before.args === after.args
    && onPage(before.subject) !== onPage(after.subject) && LOCATOR_CALL.test(before.subject) && LOCATOR_CALL.test(after.subject);
}

export function compareTest(base: TestUnit, head: TestUnit, helpers: readonly TestUnit[] = []): TestChangeFinding[] {
  const findings: TestChangeFinding[] = [];
  for (const modifier of ["skip", "fixme", "fail", "only", "todo"]) {
    if (head.modifiers.has(modifier) && !base.modifiers.has(modifier)) findings.push(finding(MODIFIER_KIND[modifier]!, MODIFIER_TEXT[modifier]!, base.line, head.line));
  }
  if (head.modifiers.has("slow") && !base.modifiers.has("slow")) findings.push(finding("timeout-raised", "test.slow() was added: the timeout is tripled.", base.line, head.line));
  const runtimeKey = (call: RuntimeCall) => `${call.modifier}:${call.conditional}`;
  const baseRuntime = new Map<string, number>();
  for (const call of base.runtime) baseRuntime.set(runtimeKey(call), (baseRuntime.get(runtimeKey(call)) ?? 0) + 1);
  for (const call of head.runtime) {
    const key = runtimeKey(call);
    const left = baseRuntime.get(key) ?? 0;
    if (left > 0) { baseRuntime.set(key, left - 1); continue; }
    if (call.modifier === "slow") findings.push(finding("timeout-raised", "test.slow() was added: the timeout is tripled.", undefined, call.line));
    else if (call.conditional && call.modifier !== "fail") findings.push(finding("conditional-skip-added", `A conditional test.${call.modifier}(…) was added.`, undefined, call.line));
    else if (call.modifier === "fail") findings.push(finding("fail-added", "test.fail() was added: the test passes when it fails.", undefined, call.line));
    else findings.push(finding(MODIFIER_KIND[call.modifier]!, `test.${call.modifier}() was added in the test body: the test is skipped.`, undefined, call.line));
  }
  const pairs = align(base.expectations, head.expectations);
  const matchedBase = new Set(pairs.map(([i]) => i));
  const matchedHead = new Set(pairs.map(([, j]) => j));
  // Between two aligned assertions, one that makes the same check (matcher, negation and expected value) on a changed
  // locator is a retarget: one assertion-retargeted finding, not one assertion removed and another added. It still
  // weakens: the old element is no longer checked, which is also how a check is moved off a broken element. Both
  // subjects must find an element by a locator, neither subject may still be checked on the other side, and a retried
  // block (toPass, expect.poll) is compared only by its text.
  const retargets: [number, number][] = [];
  const baseSubjects = new Set(base.expectations.map((entry) => onPage(entry.subject)));
  const headSubjects = new Set(head.expectations.map((entry) => onPage(entry.subject)));
  const assertionAnchors: [number, number][] = [[-1, -1], ...pairs, [base.expectations.length, head.expectations.length]];
  for (let gap = 0; gap + 1 < assertionAnchors.length; gap++) {
    let j = assertionAnchors[gap]![1] + 1;
    for (let i = assertionAnchors[gap]![0] + 1; i < assertionAnchors[gap + 1]![0]; i++) {
      for (let candidate = j; candidate < assertionAnchors[gap + 1]![1]; candidate++) {
        if (retargeted(base.expectations[i]!, head.expectations[candidate]!) && !headSubjects.has(onPage(base.expectations[i]!.subject)) && !baseSubjects.has(onPage(head.expectations[candidate]!.subject))) { retargets.push([i, candidate]); matchedBase.add(i); matchedHead.add(candidate); j = candidate + 1; break; }
      }
    }
  }
  for (const [i, j] of retargets) {
    const before = base.expectations[i]!;
    const after = head.expectations[j]!;
    findings.push(finding("assertion-retargeted", `The assertion ${assertionText(before)} now checks another element: ${assertionText(after)}.`, before.line, after.line));
    if (!before.conditional && after.conditional) findings.push(finding("assertion-made-conditional", `The assertion ${assertionText(after)} now runs only conditionally (inside if, else, try or catch, or before .catch).`, before.line, after.line));
  }
  base.expectations.forEach((entry, i) => {
    if (matchedBase.has(i)) return;
    // Moved into a helper the test now calls (a page object): a change the rerun still checks, not a removal.
    const moved = movedAssertion(entry, head, helpers);
    const skipped = head.skipped?.find((other) => other.key === entry.key && other.args === entry.args && other.not === entry.not);
    if (skipped) findings.push(finding("assertion-removed", `The assertion ${assertionText(entry)} is now inside test.step.skip, so it no longer runs.`, entry.line, skipped.line));
    else if (moved) findings.push(finding("body-changed", `The assertion ${assertionText(entry)} moved into ${plainTitle(moved.title).join("")}, which the test calls.`, entry.line, head.line));
    else findings.push(finding("assertion-removed", `The assertion ${assertionText(entry)} was removed.`, entry.line));
  });
  for (const [i, j] of pairs) {
    const before = base.expectations[i]!;
    const after = head.expectations[j]!;
    if (before.args !== after.args) {
      findings.push(loosened(before.args, after.args)
        ? finding("expected-loosened", `expect(${after.subject}).${after.matcher}: the exact value (${before.args}) became the pattern (${after.args}), which no longer requires it.`, before.line, after.line)
        : finding("expected-changed", `expect(${after.subject}).${after.matcher}: the expected value changed from (${before.args}) to (${after.args}).`, before.line, after.line));
    }
    // `.not` added to a matcher that compares a value (toHaveText("0 items")) passes for every value but one; on a
    // matcher with no value (toBeVisible) it states the opposite, a changed expectation like a changed value.
    if (before.not !== after.not) {
      findings.push(after.not && after.args
        ? finding("negation-added", `expect(${after.subject}).not.${after.matcher}(${after.args}): .not was added, so the assertion now passes for any value but this one.`, before.line, after.line)
        : finding("negation-changed", `expect(${after.subject}).${after.matcher}: .not was ${after.not ? "added" : "removed"}.`, before.line, after.line));
    }
    if (!before.soft && after.soft) findings.push(finding("assertion-soft", `expect(${after.subject}).${after.matcher} is now a soft assertion.`, before.line, after.line));
    if (!before.conditional && after.conditional) findings.push(finding("assertion-made-conditional", `The assertion ${assertionText(after)} now runs only conditionally (inside if, else, try or catch, or before .catch).`, before.line, after.line));
  }
  head.expectations.forEach((entry, j) => { if (!matchedHead.has(j)) findings.push(finding("assertion-added", `The assertion ${assertionText(entry)} was added.`, undefined, entry.line)); });
  const stepPairs = align(base.steps, head.steps);
  const stepBase = new Set(stepPairs.map(([i]) => i));
  const stepHead = new Set(stepPairs.map(([, j]) => j));
  // Between two aligned steps, a step whose receiver changed but whose method did not is a retarget, reported once
  // as target-changed below, not as one step removed and another added. `type` and `pressSequentially` are one method
  // (the first is the deprecated name of the second). A navigation whose address changed is one navigation-changed
  // finding, which still weakens: the old page is no longer visited.
  const anchors: [number, number][] = [[-1, -1], ...stepPairs, [base.steps.length, head.steps.length]];
  for (let gap = 0; gap + 1 < anchors.length; gap++) {
    let j = anchors[gap]![1] + 1;
    for (let i = anchors[gap]![0] + 1; i < anchors[gap + 1]![0]; i++) {
      for (let candidate = j; candidate < anchors[gap + 1]![1]; candidate++) {
        const before = base.steps[i]!;
        const after = head.steps[candidate]!;
        if (stepMethod(before.method) !== stepMethod(after.method)) continue;
        stepBase.add(i); stepHead.add(candidate); j = candidate + 1;
        if (before.method === "goto") findings.push(finding("navigation-changed", `The step ${before.text} now goes elsewhere: ${after.text}.`, before.line, after.line));
        break;
      }
    }
  }
  base.steps.forEach((step, i) => {
    if (stepBase.has(i)) return;
    const moved = helpers.find((helper) => head.calls.includes(helperName(helper) ?? "\u0000") && helper.steps.some((other) => onPage(other.text) === onPage(step.text)));
    if (moved) findings.push(finding("body-changed", `The step ${step.text} moved into ${plainTitle(moved.title).join("")}, which the test calls.`, step.line, head.line));
    else findings.push(finding("action-removed", `The step ${step.text} was removed.`, step.line));
  });
  head.steps.forEach((step, j) => { if (!stepHead.has(j)) findings.push(finding("action-added", `The step ${step.text} was added.`, undefined, step.line)); });
  const removed = [...new Set(base.locators.filter((locator) => !head.locators.includes(locator)))];
  const added = [...new Set(head.locators.filter((locator) => !base.locators.includes(locator)))];
  if (removed.length && added.length) findings.push(finding("target-changed", `Locators removed: ${removed.join(", ")}; added: ${added.join(", ")}.`, base.line, head.line));
  // A readable name swapped for one shaped like an untranslated message key: if the page now shows that key, the
  // test was changed to accept a missing translation.
  const keyNames = [...new Set(head.names.filter((name) => messageKey(name) && !base.names.includes(name)))];
  if (removed.length && added.length && keyNames.length && base.names.some((name) => !messageKey(name) && !head.names.includes(name))) {
    findings.push(finding("target-message-key", `A locator now asks for ${keyNames.map((name) => JSON.stringify(name)).join(", ")}, shaped like an untranslated message key, where it asked for a readable name.`, base.line, head.line));
  }
  if (head.scripts > base.scripts) findings.push(finding("init-script-added", "page.addInitScript was added: the test now runs a script of its own in the page before the page's code, which can replace what the page does (fetch, storage, dates), so the page is no longer tested as users get it.", base.line, head.line));
  if ((head.edits ?? 0) > (base.edits ?? 0)) findings.push(finding("page-edited", "A page.evaluate or $eval that changes the page was added: the test now sets text, removes or inserts elements, or clicks from a script, so what it then checks may be what the test wrote, not what the product shows.", base.line, head.line));
  if ((head.mocks ?? 0) > (base.mocks ?? 0)) findings.push(finding("mock-added", "A mock was added (vi.mock, jest.mock, spyOn, mockReturnValue and the like): the test now answers with its own value or code where the real one ran.", base.line, head.line));
  if (head.stubs > base.stubs) findings.push(finding("network-stubbed", "page.route, routeFromHAR or routeWebSocket was added: the test now answers some of the page's requests itself, so the server's own answer is no longer tested.", base.line, head.line));
  if (head.narrowing > base.narrowing) findings.push(finding("first-added", ".first(), .last() or .nth() was added: a duplicated element would no longer fail the test.", base.line, head.line));
  // An assertion block retried until it passes (toPass, often with a reload inside) or a polled value passes on any
  // one good attempt, so a failure the product shows only some of the time no longer fails the test.
  const retrying = (unit: TestUnit) => unit.expectations.filter((entry) => entry.matcher === "toPass" || entry.poll).length;
  if (retrying(head) > retrying(base)) findings.push(finding("retry-added", "An assertion is now retried until it passes (toPass or expect.poll): a failure the product shows only some of the time no longer fails the test.", base.line, head.line));
  if ((head.retries ?? 0) > (base.retries ?? 0)) findings.push(finding("retry-added", `describe.configure({ retries: ${head.retries} }) now reruns the test up to ${head.retries} times when it fails${base.retries ? ` (it was ${base.retries})` : ""}: a failure the product shows only some of the time no longer fails the test.`, base.line, head.line));
  // Without an explicit timeout at base the configured default applies, which audit does not read: a new explicit
  // value may be lower or higher than it.
  if (head.timeout > base.timeout) findings.push(finding("timeout-raised", base.timeout ? `The largest timeout in the test went from ${base.timeout} to ${head.timeout} ms.` : `A timeout of ${head.timeout} ms was set where the test used the configured default, which audit does not read, so it may be higher or lower than before.`, base.line, head.line));
  return findings;
}

/**
 * A body that changed beyond what the findings name is still a change: listed and rerun, never dropped. With no
 * finding at all any change counts. Beside findings that only add (an assertion, a test), a change in the tokens no
 * finding accounts for (residualHash) counts too, so an evaluate or a changed variable is not hidden by an assertion
 * added next to it. A test with a finding that weakens or changes it is already listed and rerun.
 */
function withUnexplained(findings: TestChangeFinding[], base: TestUnit, head: TestUnit, what: "test" | "helper"): TestChangeFinding[] {
  if (base.bodyHash === head.bodyHash || (base.shapeHash !== undefined && base.shapeHash === head.shapeHash)) return findings;
  const unexplained = !findings.length || (findings.every((entry) => entry.effect === "neutral") && base.residualHash !== undefined && base.residualHash !== head.residualHash);
  if (!unexplained) return findings;
  const text = findings.length
    ? `Other code in the ${what} also changed in a way audit does not name (for example a helper call, an evaluate, a typed value or a variable).`
    : `The ${what}'s code changed in a way audit does not name (for example a helper call, an evaluate or a variable).`;
  return [...findings, finding("body-changed", text, base.line, head.line)];
}

/** The assertions of a test as one signature, to pair a renamed test whose code also changed. */
const assertionSignature = (unit: TestUnit) => unit.expectations.map((entry) => `${onPage(entry.subject)}.${entry.not ? "not." : ""}${entry.matcher}(${entry.args})`).join("\u0000");

/**
 * Pairs the tests of two versions of one file and lists what changed. A missing side means the file was added or
 * deleted. Tests are paired by describe path and title; a renamed test only when its body is token-identical.
 */
const MAX_CHANGED_VALUES = 20;
const MAX_VALUE_LENGTH = 200;

/** The literal values one test or helper asks for: its assertions' expected values and the names in its locators. */
export function valueLiterals(unit: TestUnit): string[] {
  const found = new Set<string>();
  for (const expectation of unit.expectations) {
    let tokens;
    try { tokens = tokenize(expectation.args); } catch { continue; }
    tokens.forEach((token, index) => {
      // A template with substitutions or a string joined with + is built at run time: its pieces are not the value.
      if (tokens[index - 1]?.value === "+" || tokens[index + 1]?.value === "+") return;
      if (token.type === "string" || token.type === "number" || (token.type === "template" && !token.dynamic && !token.continued)) found.add(token.value);
    });
  }
  for (const name of unit.names) found.add(name);
  return [...found].map((value) => plainText(value).trim().slice(0, MAX_VALUE_LENGTH)).filter((value) => value.length > 0);
}

/** The literal values the new version asks for that the old did not (added), and the reverse (removed). */
export function changedValues(base: TestUnit, head: TestUnit): { removed: string[]; added: string[] } {
  const before = valueLiterals(base);
  const after = valueLiterals(head);
  return {
    removed: [...new Set(before.filter((value) => !after.includes(value)))].slice(0, MAX_CHANGED_VALUES),
    added: [...new Set(after.filter((value) => !before.includes(value)))].slice(0, MAX_CHANGED_VALUES),
  };
}

/** A paired test's result, with the literal values that changed when any did. */
function withValues(result: AuditedTest, base: TestUnit, head: TestUnit): AuditedTest {
  const values = changedValues(base, head);
  return values.added.length || values.removed.length ? { ...result, values } : result;
}

export function compareTestFiles(base: ReadTests | undefined, head: ReadTests | undefined, helpers: readonly TestUnit[] = []): AuditedTest[] {
  const callable = [...(head?.support ?? []), ...helpers];
  const key = (test: TestUnit) => test.title.join("\u0000");
  const baseTests = base?.tests ?? [];
  const headTests = head?.tests ?? [];
  const headByKey = new Map(headTests.map((test) => [key(test), test]));
  const pairedHead = new Set<TestUnit>();
  const unpairedBase: TestUnit[] = [];
  const results: AuditedTest[] = [];
  for (const test of baseTests) {
    const match = headByKey.get(key(test));
    if (match) {
      pairedHead.add(match);
      const findings = withUnexplained(compareTest(test, match, callable), test, match, "test");
      if (findings.length) results.push(withValues({ title: plainTitle(match.title), baseLine: test.line, headLine: match.line, findings, digest: changeDigest(test, match) }, test, match));
    } else unpairedBase.push(test);
  }
  const unpairedHead = headTests.filter((test) => !pairedHead.has(test));
  // A renamed test whose code also changed is paired when, in the same describe block, it is the only one on each
  // side with the same assertions (subjects, matchers and expected values): compared, not read as removed and added.
  const scopeOf = (test: TestUnit) => test.title.slice(0, -1).join("\u0000");
  // Hooks are never paired this way: a test whose assertion moved into a beforeAll is a test removed.
  const similar = (a: TestUnit, b: TestUnit) => a.expectations.length > 0 && !isHook(a.title) && !isHook(b.title) && scopeOf(a) === scopeOf(b) && assertionSignature(a) === assertionSignature(b);
  // The same code, also after a formatter added trailing commas.
  const sameCode = (a: TestUnit, b: TestUnit) => a.bodyHash === b.bodyHash || (a.shapeHash !== undefined && a.shapeHash === b.shapeHash);
  const identical = new Set(unpairedBase.filter((test) => unpairedHead.some((candidate) => sameCode(candidate, test))));
  // A test moved into another describe block (or out of one, or whose describe was renamed) keeps its own title: it
  // is paired when that title is the only one of its kind among the unpaired tests on each side, and compared, with a
  // note that the hooks around it may differ.
  const lastTitle = (test: TestUnit) => test.title.at(-1) ?? "";
  const movable = (test: TestUnit) => !isHook(test.title) && !isHelper(test.title);
  const sameTitle = (list: readonly TestUnit[], title: string) => list.filter((other) => movable(other) && lastTitle(other) === title);
  for (const test of unpairedBase) {
    let renamed = unpairedHead.find((candidate) => sameCode(candidate, test) && !pairedHead.has(candidate));
    let note: "renamed" | "moved" | undefined;
    if (!renamed && !identical.has(test)) {
      const candidates = unpairedHead.filter((candidate) => !pairedHead.has(candidate) && similar(test, candidate));
      if (candidates.length === 1 && unpairedBase.filter((other) => !identical.has(other) && similar(other, candidates[0]!)).length === 1) { renamed = candidates[0]; note = "renamed"; }
    }
    // The same code moved into another describe block: noted only when nothing else is found, so it is still listed
    // and rerun, as the hooks around it may differ.
    const movedSame = Boolean(renamed && !note && movable(test) && scopeOf(renamed) !== scopeOf(test));
    if (!renamed && !identical.has(test) && movable(test)) {
      const candidates = sameTitle(unpairedHead, lastTitle(test)).filter((candidate) => !pairedHead.has(candidate) && scopeOf(candidate) !== scopeOf(test));
      if (candidates.length === 1 && sameTitle(unpairedHead, lastTitle(test)).length === 1 && sameTitle(unpairedBase, lastTitle(test)).length === 1) { renamed = candidates[0]; note = "moved"; }
    }
    if (renamed) {
      pairedHead.add(renamed);
      const compared = withUnexplained(compareTest(test, renamed, callable), test, renamed, "test");
      const scope = (unit: TestUnit) => unit.title.length > 1 ? JSON.stringify(plainTitle(unit.title.slice(0, -1)).join(" > ")) : "the top level of the file";
      const findings = note === "renamed" ? [finding("body-changed", `The test was renamed from ${JSON.stringify(plainTitle(test.title).at(-1))}, and its code changed; its assertions are the same.`, test.line, renamed.line), ...compared.filter((entry) => entry.kind !== "body-changed" || !entry.detail.startsWith("Other code"))]
        : note === "moved" ? [finding("body-changed", `The test moved from ${scope(test)} to ${scope(renamed)}, so the hooks and options around it may differ.`, test.line, renamed.line), ...compared.filter((entry) => entry.kind !== "body-changed" || !entry.detail.startsWith("Other code"))]
        : movedSame && !compared.length ? [finding("body-changed", `The test moved from ${scope(test)} to ${scope(renamed)}, so the hooks and options around it may differ.`, test.line, renamed.line)]
        : compared;
      if (findings.length) results.push(withValues({ title: plainTitle(renamed.title), baseLine: test.line, headLine: renamed.line, findings, digest: changeDigest(test, renamed) }, test, renamed));
      continue;
    }
    results.push({ title: plainTitle(test.title), baseLine: test.line, findings: [finding("test-removed", isHook(test.title) ? "The hook was removed." : "The test was removed.", test.line)], digest: changeDigest(test, undefined) });
  }
  for (const test of unpairedHead) {
    if (pairedHead.has(test)) continue;
    const findings = [finding("test-added", isHook(test.title) ? "The hook was added: it runs for every test in its scope." : "The test was added.", undefined, test.line)];
    const empty: TestUnit = { title: test.title, line: test.line, modifiers: new Set(), runtime: [], expectations: [], steps: [], locators: [], names: [], narrowing: 0, stubs: 0, scripts: 0, timeout: 0, calls: [], bodyHash: "" };
    // A new test can still be born skipped, fixme'd, failing or only; a conditional skip on a new test is ordinary.
    // A new hook that runs for tests that already existed weakens them with a skip or a network stub. One in a new
    // describe block, around new tests only, is part of those new tests.
    const scope = test.title.slice(0, -1);
    // A test paired with an old one (moved into this scope, or under its old title) is an old test too.
    const inScope = (other: TestUnit) => !isHook(other.title) && other.title.length > scope.length && scope.every((part, index) => other.title[index] === part);
    const coversOld = isHook(test.title) && (baseTests.some(inScope) || headTests.some((other) => pairedHead.has(other) && inScope(other)));
    const born = coversOld ? ["skip-added", "fixme-added", "fail-added", "only-added", "conditional-skip-added", "network-stubbed", "mock-added", "init-script-added", "page-edited", "retry-added"] : ["skip-added", "fixme-added", "fail-added", "only-added"];
    // A new test.todo is a test not written yet, not one turned off.
    if (!test.modifiers.has("todo")) findings.push(...compareTest(empty, test).filter((entry) => born.includes(entry.kind)));
    results.push({ title: plainTitle(test.title), headLine: test.line, findings, digest: changeDigest(undefined, test) });
  }
  return results;
}

/**
 * Compares the named helpers of a file (see `supportUnits`), paired by name. A helper runs inside the tests that call
 * it, so a weakening in it weakens them: a changed helper is compared like a test, a new one is reported only when it
 * is born skipping, stubbing or failing, and a removed one only when it made assertions.
 */
export function compareSupport(base: readonly TestUnit[] | undefined, head: readonly TestUnit[] | undefined): AuditedTest[] {
  const key = (unit: TestUnit) => unit.title.join("\u0000");
  const headByKey = new Map((head ?? []).map((unit) => [key(unit), unit]));
  const paired = new Set<TestUnit>();
  const results: AuditedTest[] = [];
  const empty = (unit: TestUnit): TestUnit => ({ title: unit.title, line: unit.line, modifiers: new Set(), runtime: [], expectations: [], steps: [], locators: [], names: [], narrowing: 0, stubs: 0, scripts: 0, timeout: 0, calls: [], bodyHash: "" });
  for (const unit of base ?? []) {
    const after = headByKey.get(key(unit));
    if (after) {
      paired.add(after);
      // Steps or assertions moved into another helper of the same file that this one calls are changes, not removals.
      const findings = withUnexplained(compareTest(unit, after, (head ?? []).filter((other) => other !== after)), unit, after, "helper");
      if (findings.length) results.push(withValues({ title: plainTitle(after.title), baseLine: unit.line, headLine: after.line, findings, digest: changeDigest(unit, after) }, unit, after));
    } else if (unit.expectations.length) {
      results.push({ title: plainTitle(unit.title), baseLine: unit.line, findings: [finding("assertion-removed", `The helper was removed with its ${unit.expectations.length} assertion${unit.expectations.length === 1 ? "" : "s"}.`, unit.line)], digest: changeDigest(unit, undefined) });
    }
  }
  for (const unit of head ?? []) {
    if (paired.has(unit)) continue;
    const findings = compareTest(empty(unit), unit).filter((entry) => ["skip-added", "fixme-added", "fail-added", "conditional-skip-added", "network-stubbed", "mock-added", "init-script-added", "page-edited"].includes(entry.kind));
    if (findings.length) results.push({ title: plainTitle(unit.title), headLine: unit.line, findings, digest: changeDigest(undefined, unit) });
  }
  return results;
}

/**
 * Compares the parameterised tests of a file read on both sides, or returns undefined when they must stay unread.
 * One declaration with a title built at run time stands for as many tests as its parameters, which are set outside
 * the test call, so a pull request that shortens a parameter list removes tests without touching any test body.
 * They are compared only when every unread title is one this reading covers, the skeleton (everything outside the
 * compared bodies, parameter lists and title expressions included) is identical, and each title's source text is
 * unique within the file on each side. The caller adds the guard that no helper file changed beside the tests.
 */
export function compareParameterised(base: ReadTests, head: ReadTests): AuditedTest[] | undefined {
  if (!base.unreadableTests.length && !head.unreadableTests.length) return [];
  const covered = (read: ReadTests) => { const lines = new Set(read.coveredLines); return read.unreadableTests.every((line) => lines.has(line)); };
  if (!covered(base) || !covered(head) || base.skeleton !== head.skeleton) return undefined;
  const key = (test: TestUnit) => test.title.join("\u0000");
  const unique = (read: ReadTests) => new Map(read.parameterised.map((test) => [key(test), test]));
  const baseByKey = unique(base);
  const headByKey = unique(head);
  if (baseByKey.size !== base.parameterised.length || headByKey.size !== head.parameterised.length || baseByKey.size !== headByKey.size) return undefined;
  const results: AuditedTest[] = [];
  for (const [title, test] of baseByKey) {
    const match = headByKey.get(title);
    if (!match) return undefined;
    const findings = withUnexplained(compareTest(test, match), test, match, "test");
    if (findings.length) results.push(withValues({ title: plainTitle(match.title), baseLine: test.line, headLine: match.line, findings, digest: changeDigest(test, match) }, test, match));
  }
  return results;
}

/** Whether the test declared at this line is parameterised: one line may stand for several tests. */
export function isParameterised(read: ReadTests, line: number): boolean {
  return read.parameterised.some((test) => test.line === line);
}

const SNAPSHOT_MATCHERS = new Set(["toHaveScreenshot", "toMatchSnapshot"]);

/** Whether the source runs tests in serial mode, where one test cannot run on its own. */
export function runsSerially(tokens: readonly Token[]): boolean {
  return tokens.some((token, index) => (token.type === "ident" && token.value === "serial" && tokens[index - 1]?.value === ".")
    || (token.type === "ident" && token.value === "mode" && tokens[index + 1]?.value === ":" && tokens[index + 2]?.type === "string" && tokens[index + 2]?.value === "serial"));
}

/**
 * An unchanged test to run beside flagged ones as a control: not listed in `reported` (lines with findings), not a
 * hook, not skipped, fixme'd or expected to fail, without runtime skip calls or snapshot files.
 */
export function controlTestLine(read: ReadTests, reported: ReadonlySet<number>): number | undefined {
  return read.tests.find((test) => !reported.has(test.line) && !test.title.at(-1)!.startsWith("[")
    && !["skip", "fixme", "fail"].some((modifier) => test.modifiers.has(modifier)) && !test.runtime.length
    && !test.expectations.some((entry) => SNAPSHOT_MATCHERS.has(entry.matcher)))?.line;
}

/** Whether the test declared at `line` compares snapshot files, which are found by the test file's name. */
export function usesSnapshotFiles(read: ReadTests, line: number): boolean {
  return read.tests.some((test) => test.line === line && test.expectations.some((entry) => SNAPSHOT_MATCHERS.has(entry.matcher)));
}

export interface DisabledState { how: "skip" | "fixme" | "fail"; scope: "test" | "group" }

/**
 * How a test is turned off for every run: a skip, fixme or fail modifier on the test or an enclosing describe, or an
 * unconditional test.skip()/fixme()/fail() call in its body or group. Conditional calls do not count. Hooks are never disabled.
 */
export function disabledState(test: TestUnit): DisabledState | undefined {
  if (!test.ownModifiers) return undefined; // a hook
  for (const how of ["skip", "fixme", "fail"] as const) {
    if (test.modifiers.has(how)) return { how, scope: test.ownModifiers?.has(how) ? "test" : "group" };
    const call = test.runtime.find((entry) => entry.modifier === how && !entry.conditional);
    if (call) return { how, scope: call.group ? "group" : "test" };
  }
  return undefined;
}

/** A conditional skip or fixme (for example, one browser only), on a test that is not otherwise turned off. */
export function conditionallySkipped(test: TestUnit): boolean {
  return !disabledState(test) && test.runtime.some((entry) => (entry.modifier === "skip" || entry.modifier === "fixme") && entry.conditional);
}

/**
 * Playwright configuration keys that decide which tests run, how often a failed one is retried, or which server they
 * run against (webServer and baseURL added on 6 December 2026: a test run against another server tests another build).
 */
export const SELECTION_KEYS = ["grep", "grepInvert", "testIgnore", "testMatch", "testDir", "projects", "retries", "shard", "ignoreSnapshots", "webServer", "baseURL"] as const;

/**
 * The selection keys a Playwright configuration sets, each with the code text of its values, read from tokens only:
 * the configuration is never run, and a value never becomes a regular expression. Undefined when it cannot be read.
 */
export function configSelection(source: string): Map<string, string[]> | undefined {
  let tokens: Token[];
  let match: Int32Array;
  try { tokens = tokenize(source); match = matchBrackets(tokens); } catch { return undefined; }
  const keys = new Set<string>(SELECTION_KEYS);
  const found = new Map<string, string[]>();
  for (let index = 0; index + 1 < tokens.length; index++) {
    const token = tokens[index]!;
    if (!(token.type === "ident" || token.type === "string") || !keys.has(token.value) || tokens[index + 1]!.value !== ":") continue;
    if (token.type === "ident" && isMember(tokens, index)) continue;
    let end = index + 2;
    while (end < tokens.length) {
      const at = tokens[end]!;
      if (at.type === "punct" && ["(", "[", "{"].includes(at.value)) { end = match[end]! >= 0 ? match[end]! + 1 : tokens.length; continue; }
      if (at.type === "punct" && [",", ")", "]", "}", ";"].includes(at.value)) break;
      end++;
    }
    found.set(token.value, [...(found.get(token.value) ?? []), code(tokens, index + 2, end)]);
  }
  return found;
}

/** The selection keys whose values differ between two versions of one configuration (a missing side is empty). */
export function selectionChanges(base: string | undefined, head: string | undefined): string[] | undefined {
  const before = base === undefined ? new Map<string, string[]>() : configSelection(base);
  const after = head === undefined ? new Map<string, string[]>() : configSelection(head);
  if (!before || !after) return undefined;
  return SELECTION_KEYS.filter((key) => JSON.stringify(before.get(key) ?? []) !== JSON.stringify(after.get(key) ?? []));
}
