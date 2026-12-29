import { posix } from "node:path";
import { MAX_SOURCE_BYTES, readSupport, readTests, UnreadableSource, type ReadSupport } from "@agentpath/core/gate";
import type { ReadTests } from "@agentpath/core/gate";
import { git } from "./git.js";

export const TEST_FILE = /\.(spec|test)\.(ts|mts|cts|js|mjs|cjs)$/;
export const JSX_TEST_FILE = /\.(spec|test)\.(tsx|jsx)$/;
export const CONFIG_FILE = /(^|\/)playwright\.config\.[cm]?[jt]s$/;
const SOURCE_FILE = /\.[cm]?[jt]s$/;
const under = (path: string, dir: string) => dir === "" || path.startsWith(`${dir}/`);

/** A configuration's source without comments. Strings are kept whole, so a quoted glob holding a slash and a star is not a comment. */
export function stripComments(source: string): string {
  let out = "";
  let quote = "";
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (quote) {
      out += char;
      if (char === "\\") out += source[++index] ?? "";
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") { quote = char; out += char; continue; }
    if (char === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index++;
      out += "\n";
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 1;
      out += " ";
      continue;
    }
    out += char;
  }
  return out;
}

/**
 * A string `testMatch` glob as a regular expression on a repository path, with Playwright's own rule: a pattern not
 * starting with `**` + `/` gets one in front, and the match ignores case and includes dot files. Only a fixed grammar is
 * accepted: literal name characters, `/`, `*`, `**` as a whole segment, `?`, and one level of `{a,b}` without stars. Anything
 * else gives undefined. Repository text never becomes a regular expression of its own.
 */
export function globMatcher(glob: string): RegExp | undefined {
  if (glob.length > 200 || glob.startsWith("/") || glob.startsWith("./")) return undefined;
  const pattern = glob.startsWith("**/") ? glob : `**/${glob}`;
  const segments = pattern.split("/");
  if (segments.some((segment) => !segment)) return undefined;
  const parts: string[] = [];
  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1;
    if (segment === "**") { parts.push(last ? ".*" : "(?:[^/]*/)*"); continue; }
    let out = "";
    for (let at = 0; at < segment.length; at++) {
      const char = segment[at]!;
      if (char === "*") { if (segment[at + 1] === "*") return undefined; out += "[^/]*"; }
      else if (char === "?") out += "[^/]";
      else if (char === "{") {
        const end = segment.indexOf("}", at);
        const options = end < 0 ? [] : segment.slice(at + 1, end).split(",");
        if (options.length < 2 || options.some((option) => !/^[A-Za-z0-9._@+-]+$/.test(option))) return undefined;
        out += `(?:${options.map((option) => option.replace(/[.+]/g, "\\$&")).join("|")})`;
        at = end;
      } else if (/[A-Za-z0-9_@-]/.test(char)) out += char;
      else if (char === "." || char === "+") out += `\\${char}`;
      else return undefined;
    }
    parts.push(last ? out : `${out}/`);
  }
  return new RegExp(`^${parts.join("")}$`, "i");
}

/** The file-name ending a `testMatch` regular expression literal selects (/.*\.e2e\.tsx?/), or undefined. Only endings are read. */
function regexSuffixes(source: string): string[] | undefined {
  const rest = source.replace(/^\^?(?:\.[*+])?/, "").replace(/\$$/, "");
  const match = /^((?:\\\.|[A-Za-z0-9_.-])+?)(?:([A-Za-z])\?)?$/.exec(rest);
  if (!match) return undefined;
  const suffix = match[1]!.replace(/\\\./g, ".");
  if (!suffix.includes(".")) return undefined;
  return [suffix, ...(match[2] ? [suffix + match[2]] : [])];
}

/** The string and regular expression literals of a `testMatch` value written as one literal or an array of them, across lines. */
function testMatchLiterals(value: string): { strings: string[]; regexes: string[] } | undefined {
  const one = String.raw`(?:'[^'\n]*'|"[^"\n]*"|\`[^\`$\n]*\`|\/(?:[^/\\\n]|\\.)+\/[a-z]*)`;
  const expression = new RegExp(String.raw`^\s*(?:${one}|\[\s*${one}(?:\s*,\s*${one})*\s*,?\s*\])`).exec(value)?.[0];
  if (!expression) return undefined;
  const strings = [...expression.matchAll(/(['"`])([^'"`\n]*)\1/g)].map((match) => match[2]!);
  const regexes = [...expression.matchAll(/(?:^|[[,\s])\/((?:[^/\\\n]|\\.)+)\/[a-z]*/g)].map((match) => match[1]!);
  return strings.length || regexes.length ? { strings, regexes } : undefined;
}

/** What one `testMatch` value selects, when it can be applied without running the configuration. */
export interface TestMatchRead { globs: RegExp[]; suffixes: string[]; patterns: string[] }

/**
 * Reads one `testMatch` value: one string or regular expression literal, or an array of them. String globs are
 * matched as Playwright matches them (see globMatcher); a regular expression only when it ends in a fixed file-name
 * ending. Anything else, such as a variable, gives undefined: the value cannot be applied without running it.
 */
export function readTestMatch(value: string): TestMatchRead | undefined {
  const literals = testMatchLiterals(value);
  if (!literals) return undefined;
  const { strings, regexes } = literals;
  const read: TestMatchRead = { globs: [], suffixes: [], patterns: [] };
  for (const glob of strings) {
    const matcher = globMatcher(glob);
    if (!matcher) return undefined;
    read.globs.push(matcher);
    read.patterns.push(glob.startsWith("**/") ? glob : `**/${glob}`);
  }
  for (const source of regexes) {
    const suffixes = regexSuffixes(source);
    if (!suffixes) return undefined;
    read.suffixes.push(...suffixes);
    read.patterns.push(...suffixes.map((suffix) => `**/*${suffix}`));
  }
  return read;
}

/**
 * A Playwright configuration and the files it selects. `dir` is its literal `testDir` resolved (the configuration's
 * own directory without one, or when it is computed); a `testDir` above the repository counts as the repository root.
 * - `default`: no `testMatch`, so files named with .spec. or .test.
 * - `applied`: a `testMatch` read by readTestMatch. `narrows` when every `testMatch` stands outside `projects: [...]`,
 *   so no project falls back to the default names.
 * - `unapplied`: a `testMatch` that cannot be read. `defaultNames` when every value is a string whose last segment is
 *   named with .spec. or .test.: it cannot select other names, only fewer.
 */
export interface TestMatchScope {
  config: string; dir: string; kind: "default" | "applied" | "unapplied";
  read?: TestMatchRead; narrows?: boolean; defaultNames?: boolean;
}

/** Index ranges of `projects: [...]` in a source without comments, or undefined when a bracket cannot be matched. */
function projectSpans(source: string): [number, number][] | undefined {
  const spans: [number, number][] = [];
  for (const match of source.matchAll(/\bprojects\s*:\s*/g)) {
    const start = match.index + match[0].length;
    if (source[start] !== "[") return undefined;
    let depth = 0;
    let quote = "";
    let end = -1;
    for (let index = start; index < source.length; index++) {
      const char = source[index]!;
      if (quote) { if (char === "\\") index++; else if (char === quote) quote = ""; continue; }
      if (char === "'" || char === '"' || char === "`") quote = char;
      else if (char === "[" || char === "{" || char === "(") depth++;
      else if (char === "]" || char === "}" || char === ")") { depth--; if (depth === 0) { end = index; break; } }
    }
    if (end < 0) return undefined;
    spans.push([start, end]);
  }
  return spans;
}

export async function testMatchScopes(root: string, commit: string, tree: readonly string[]): Promise<TestMatchScope[]> {
  const scopes: TestMatchScope[] = [];
  for (const config of tree.filter((path) => CONFIG_FILE.test(path) && !path.split("/").includes("node_modules"))) {
    const source = stripComments(await git(root, ["cat-file", "blob", `${commit}:${config}`]).catch(() => ""));
    const configDir = posix.dirname(config) === "." ? "" : posix.dirname(config);
    const testDirs = [...source.matchAll(/\btestDir\s*:\s*(?:(['"])([^'"`${}\\\n]*)\1)?/g)];
    let dir = configDir;
    if (testDirs.length === 1 && testDirs[0]![2] !== undefined) {
      const resolved = posix.normalize(posix.join(configDir || ".", testDirs[0]![2])).replace(/\/$/, "");
      dir = resolved === "." || resolved.startsWith("..") ? "" : resolved;
    }
    // The value after each testMatch, up to 2,000 characters: an array may span lines.
    const values = [...source.matchAll(/\btestMatch\s*:/g)].map((match) => ({ index: match.index, value: source.slice(match.index + match[0].length, match.index + match[0].length + 2000) }));
    if (!values.length) { scopes.push({ config, dir, kind: "default" }); continue; }
    const reads = values.map((entry) => readTestMatch(entry.value));
    if (reads.some((read) => !read)) {
      const literals = values.map((entry) => testMatchLiterals(entry.value));
      const defaultNames = literals.every((one) => one && !one.regexes.length && one.strings.every((glob) => /\.(spec|test)\.[^/]*$/.test(glob.split("/").at(-1)!)));
      scopes.push({ config, dir, kind: "unapplied", ...(defaultNames ? { defaultNames } : {}) });
      continue;
    }
    const spans = projectSpans(source);
    const narrows = spans !== undefined && values.every((entry) => !spans.some(([start, end]) => entry.index > start && entry.index < end));
    const read: TestMatchRead = { globs: reads.flatMap((one) => one!.globs), suffixes: [...new Set(reads.flatMap((one) => one!.suffixes))], patterns: [...new Set(reads.flatMap((one) => one!.patterns))] };
    scopes.push({ config, dir, kind: "applied", read, narrows });
  }
  return scopes;
}

const selects = (read: TestMatchRead, path: string) => read.globs.some((glob) => glob.test(path)) || read.suffixes.some((suffix) => path.endsWith(suffix));

/** A test file: named with .spec. or .test., or selected by a `testMatch` that could be applied. */
export const isTestFile = (path: string, scopes: readonly TestMatchScope[]) => TEST_FILE.test(path)
  || (SOURCE_FILE.test(path) && !CONFIG_FILE.test(path) && scopes.some((scope) => scope.read && under(path, scope.dir) && selects(scope.read, path)));

/** A source file that a `testMatch` which could not be applied may select under a name other than .spec. or .test. */
export const mayBeTestFile = (path: string, scopes: readonly TestMatchScope[]) => !isTestFile(path, scopes) && SOURCE_FILE.test(path)
  && !CONFIG_FILE.test(path) && scopes.some((scope) => scope.kind === "unapplied" && !scope.defaultNames && under(path, scope.dir));

/**
 * A test file that some configuration selects. A file only configurations with a narrowing `testMatch` cover is a test
 * only when one of them selects it, so a .spec. file of another runner below a wide `testDir` is not read as Playwright.
 * Used by the ledger only: audit reads every file named as a test, because leaving one out would hide its changes.
 */
export const isSelectedTestFile = (path: string, scopes: readonly TestMatchScope[]) => {
  if (!isTestFile(path, scopes)) return false;
  const covering = scopes.filter((scope) => under(path, scope.dir));
  if (!covering.length || covering.some((scope) => !(scope.kind === "applied" && scope.narrows))) return true;
  return covering.some((scope) => selects(scope.read!, path));
};

/** git pathspecs for the files the applied `testMatch` values may select, below each configuration's directory. */
export function testMatchPathspecs(scopes: readonly TestMatchScope[]): string[] {
  const specs = new Set<string>();
  for (const scope of scopes) {
    for (const pattern of scope.read?.patterns ?? []) {
      // git globs have no braces: expand the one level the grammar allows.
      let expanded = [pattern];
      while (expanded.some((one) => one.includes("{")) && expanded.length <= 64) {
        expanded = expanded.flatMap((one) => {
          const match = /\{([^{}]*)\}/.exec(one);
          return match ? match[1]!.split(",").map((option) => one.slice(0, match.index) + option + one.slice(match.index + match[0].length)) : [one];
        });
      }
      for (const one of expanded) specs.add(`:(glob,icase)${scope.dir ? `${scope.dir}/` : ""}${one}`);
    }
  }
  return [...specs];
}

/** An import or require of a Playwright module. */
export const PLAYWRIGHT_IMPORT = /(?:from|import|require\s*\()\s*['"`][^'"`\n]*playwright[^'"`\n]*['"`]/;
/** An import or require of another test runner. */
export const OTHER_RUNNER_IMPORT = /(?:from|import|require\s*\()\s*['"`](?:vitest|mocha|jest|@jest\/globals|node:test|ava|uvu|bun:test)['"`]/;
/** Whether a source imports another test runner and no Playwright module. */
export const usesOtherRunnerSource = (source: string) => OTHER_RUNNER_IMPORT.test(source) && !PLAYWRIGHT_IMPORT.test(source);
/**
 * The unit runner a test file of another runner imports, for `audit --unit`: "vitest" or "jest" (`jest` or
 * `@jest/globals`). Undefined for a Playwright file, for any other runner, and for a file that imports both.
 */
export function unitRunner(source: string): "vitest" | "jest" | undefined {
  if (!usesOtherRunnerSource(source)) return undefined;
  const vitest = /(?:from|import|require\s*\()\s*['"`]vitest['"`]/.test(source);
  const jest = /(?:from|import|require\s*\()\s*['"`](?:jest|@jest\/globals)['"`]/.test(source);
  const others = /(?:from|import|require\s*\()\s*['"`](?:mocha|node:test|ava|uvu|bun:test)['"`]/.test(source);
  return others || vitest === jest ? undefined : vitest ? "vitest" : "jest";
}

/** A command-line mistake: the command prints the message and exits 2. */
export class GitUsageError extends Error {}

export async function resolveCommit(cwd: string, ref: string, option: string): Promise<string> {
  if (!ref || ref.startsWith("-") || /[\u0000-\u001f]/.test(ref)) throw new GitUsageError(`${option} must name a git commit, branch or tag.`);
  try {
    return (await git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).trim();
  } catch {
    throw new GitUsageError(`${option} ${JSON.stringify(ref)} is not a commit in this repository.`);
  }
}

/** readSide's answer when git cannot read the file, as when it does not exist at that commit. */
export const MISSING_FILE = "git could not read the file.";

/** Reads the named helpers of a file beside the tests at one commit, or says why it could not. */
export async function readSupportSide(cwd: string, commit: string, path: string): Promise<ReadSupport | string> {
  const object = `${commit}:${path}`;
  try {
    const size = Number((await git(cwd, ["cat-file", "-s", object])).trim());
    if (!(size <= MAX_SOURCE_BYTES)) return "The file is larger than 1 MiB.";
    return readSupport(await git(cwd, ["cat-file", "blob", object]));
  } catch (error) {
    if (error instanceof UnreadableSource) return error.message;
    return MISSING_FILE;
  }
}

/** Reads the tests of one file at one commit, or says why it could not. */
export async function readSide(cwd: string, commit: string, path: string): Promise<ReadTests | string> {
  const object = `${commit}:${path}`;
  try {
    const size = Number((await git(cwd, ["cat-file", "-s", object])).trim());
    if (!(size <= MAX_SOURCE_BYTES)) return "The file is larger than 1 MiB.";
    return readTests(await git(cwd, ["cat-file", "blob", object]));
  } catch (error) {
    if (error instanceof UnreadableSource) return error.message;
    return MISSING_FILE;
  }
}
