import { posix } from "node:path";
import { parseArgs } from "node:util";
import { auditReportSchema, evidenceDirection } from "@agentpath/contracts";
import type { AuditedFile, AuditedTest, AuditReport } from "@agentpath/contracts";
import type { TestUnit } from "@agentpath/core/gate";
import { aliasReferences, matchProductValues, parseUnifiedDiff, compareParameterised, compareSupport, compareTestFiles, isHelper, isHook, MAX_SOURCE_BYTES, plainText, relativeReferences, selectionChanges } from "@agentpath/core/gate";
import { rerunAudit, RerunUsageError } from "./audit-rerun.js";
import { auditSummary, writeSummary } from "./change-summaries.js";
import { git, objectIds, readBlobs } from "./git.js";
import { CONFIG_FILE, GitUsageError, isTestFile, JSX_TEST_FILE, mayBeTestFile, readSide, readSupportSide, resolveCommit, testMatchScopes, unitRunner, usesOtherRunnerSource } from "./test-source.js";
/** A Vitest or Jest snapshot file, beside the tests in __snapshots__. */
const UNIT_SNAPSHOT = /(?:^|\/)__snapshots__\/[^/]+\.snap$/;

const MAX_TEST_FILES = 2000;
// The schema's limits (packages/contracts/src/audit.ts). Anything past them is counted as not read, never dropped silently.
const MAX_LISTED_FILES = 5000;
// The order Playwright tries default configuration names in a directory.
const CONFIG_LOAD_ORDER = [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs"];
const HELPER_FILE = /\.[cm]?[jt]sx?$/;
const PACKAGE_FILE = /(^|\/)package\.json$/;
/** A file a parameter list can come from: code, or data a test reads. An image or a document cannot hold one. */
const PARAMETER_SOURCE = /\.(?:[cm]?[jt]sx?|json5?|ya?ml|csv|tsv|txt)$/i;
/** A file whose change can turn tests off without touching them: a Playwright configuration or a package manifest. */
const selectionFile = (path: string) => CONFIG_FILE.test(path) || PACKAGE_FILE.test(path);
const MAX_NOT_EXAMINED = 5000;
const MAX_TESTS = 2000;
const MAX_FINDINGS = 500;
const MAX_TITLE_PARTS = 64;

export class AuditUsageError extends GitUsageError {}


interface Change { status: AuditedFile["status"]; path: string; previousPath?: string }

/** `git diff --name-status -z` records: "M\0path\0", "R100\0old\0new\0", "C75\0old\0new\0". */
function parseNameStatus(output: string): Change[] {
  const fields = output.split("\0");
  const changes: Change[] = [];
  for (let index = 0; index < fields.length && fields[index];) {
    const code = fields[index]![0];
    if (code === "R" || code === "C") {
      const previous = fields[index + 1]!;
      const path = fields[index + 2]!;
      changes.push(code === "R" ? { status: "renamed", path, previousPath: previous } : { status: "added", path });
      index += 3;
    } else {
      const path = fields[index + 1]!;
      changes.push({ status: code === "A" ? "added" : code === "D" ? "deleted" : "modified", path });
      index += 2;
    }
  }
  return changes;
}

/** The code file a relative import names in a tree, trying the endings Node and TypeScript try. */
function resolveImport(tree: ReadonlySet<string>, from: string, specifier: string): string | undefined {
  const path = posix.normalize(posix.join(posix.dirname(from), specifier.replace(/[?#].*$/, "")));
  if (path.startsWith("../")) return undefined;
  const swapped = path.replace(/\.js$/, ".ts").replace(/\.mjs$/, ".mts").replace(/\.cjs$/, ".cts");
  const candidates = [path, swapped, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"].flatMap((ending) => [`${path}${ending}`, `${path}/index${ending}`])];
  return candidates.find((candidate) => HELPER_FILE.test(candidate) && tree.has(candidate));
}

const MAX_DEPENDENCY_READS = 20000;
// The product changes a changed test value is compared with: bounded, read from git with no external diff drivers.
const MAX_PRODUCT_FILES = 2000;
const MAX_PRODUCT_DIFF_BYTES = 8 * 1024 * 1024;
const NOT_PRODUCT = /(^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|CHANGELOG[^/]*)$|(^|\/)__snapshots__\/|-snapshots\//i;
const READ_CHUNK = 500;
/** Files that cannot change what a test does: documentation, and lint or format settings. */
const NOT_A_DEPENDENCY = /\.(?:md|mdx|rst)$|(?:^|\/)(?:\.?eslintrc[^/]*|eslint\.config\.[^/]+|oxlint[^/]*|\.oxlintrc[^/]*|\.?prettierrc[^/]*|prettier\.config\.[^/]+|biome\.jsonc?|\.stylelintrc[^/]*|stylelint\.config\.[^/]+|CODEOWNERS|OWNERS|LICENSE[^/]*)$/i;
const DEPENDENCY_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json"];
/** A Playwright module import: what a Playwright test file or a test helper has and product code does not. */
const PLAYWRIGHT_IMPORT = /(?:\bfrom|\bimport|\brequire\s*\()\s*["'](?:@playwright\/test|playwright\/test|playwright|playwright-core|@playwright\/experimental-ct-[\w-]+)["']/;
/** A test callback that takes Playwright's fixtures: `async ({ page })`. */
const PLAYWRIGHT_FIXTURES = /async\s*\(\s*\{[^}]{0,200}?\b(?:page|context|browser|request|browserName)\b/;
/** A folder name that holds test support code rather than product code. */
const TEST_SUPPORT_PATH = /(?:^|\/)(?:e2e|tests?|specs?|playwright|support|fixtures?|helpers?|page-?objects?|pom|test-?utils?|test-?helpers?|testing|__tests__|mocks?)(?:\/|$)/i;

/**
 * The files Playwright tests reach by a relative path literal (relativeReferences) at each commit: imports and the
 * data files and folders they name, followed through test support code. Read from git only, never run.
 * - It starts only from test files that look like Playwright tests (a Playwright import or fixtures), so unit tests
 *   named .test. and the product code they import are left out.
 * - A code file is followed, and counts as reached, only when it is test support: near the tests (`near`), in a
 *   test support folder, or importing Playwright itself. Product code a test imports (a constant, a type) is not.
 * - A data file named by a test or by test support code counts as reached wherever it lives.
 * "all" when the read bound was reached, so a caller lists every candidate instead of guessing.
 */
/**
 * The import aliases a project maps itself, read as JSON text at one commit, never run: `imports` in each package.json
 * (`"#support/*": "./support/*.mjs"`, conditions taken as all their string targets) and `compilerOptions.paths` in each
 * tsconfig.json (`"@/*": ["src/*"]`, from `baseUrl` or the file's folder). A file that does not parse adds nothing.
 */
async function aliasMaps(root: string, commit: string, tree: readonly string[]): Promise<Array<{ dir: string; pattern: string; targets: string[] }>> {
  const files = tree.filter((path) => /(?:^|\/)(?:package\.json|tsconfig[\w.-]*\.json)$/.test(path) && !path.split("/").includes("node_modules")).slice(0, 200);
  const maps: Array<{ dir: string; pattern: string; targets: string[] }> = [];
  const strings = (value: unknown): string[] => typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(strings)
    : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
  for (const [spec, text] of await readBlobs(root, files.map((path) => `${commit}:${path}`), 1 << 20)) {
    if (text === undefined) continue;
    const path = spec.slice(commit.length + 1);
    const dir = posix.dirname(path) === "." ? "" : posix.dirname(path);
    let json: { imports?: unknown; compilerOptions?: { paths?: unknown; baseUrl?: unknown } };
    // tsconfig allows comments and trailing commas: strip line and block comments outside strings, then commas.
    try { json = JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) => match.startsWith('"') ? match : "").replace(/,(\s*[}\]])/g, "$1")); } catch { continue; }
    if (path.endsWith("package.json") && json.imports && typeof json.imports === "object") {
      for (const [pattern, target] of Object.entries(json.imports)) maps.push({ dir, pattern, targets: strings(target) });
    }
    const paths = json.compilerOptions?.paths;
    if (!path.endsWith("package.json") && paths && typeof paths === "object") {
      const base = typeof json.compilerOptions?.baseUrl === "string" ? posix.normalize(posix.join(dir, json.compilerOptions.baseUrl)) : dir;
      for (const [pattern, target] of Object.entries(paths)) maps.push({ dir: base === "." ? "" : base, pattern, targets: strings(target) });
    }
  }
  return maps.slice(0, 2000);
}

/** The paths an alias specifier maps to under one of `maps`, relative to the repository root, as "./" references. */
function aliasTargets(maps: ReadonlyArray<{ dir: string; pattern: string; targets: string[] }>, specifier: string): string[] {
  const found: string[] = [];
  for (const { dir, pattern, targets } of maps) {
    const star = pattern.indexOf("*");
    let rest: string | undefined;
    if (star < 0) rest = pattern === specifier ? "" : undefined;
    else if (specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1)) && specifier.length >= pattern.length - 1) rest = specifier.slice(star, specifier.length - (pattern.length - star - 1));
    if (rest === undefined) continue;
    for (const target of targets) if (!target.includes("node_modules")) found.push(posix.normalize(posix.join(dir || ".", target.replace("*", rest))));
  }
  return found.filter((path) => !path.startsWith("../")).slice(0, 20);
}

async function testDependencies(root: string, trees: ReadonlyArray<readonly [string, readonly string[]]>, isRoot: (path: string) => boolean, near: (path: string) => boolean): Promise<Set<string> | "all"> {
  const reached = new Set<string>();
  let reads = 0;
  for (const [commit, tree] of trees) {
    const inTree = new Set(tree);
    const maps = await aliasMaps(root, commit, tree);
    const folders = new Map<string, string[]>();
    const filesUnder = (dir: string) => {
      if (!folders.has(dir)) folders.set(dir, folders.size >= 50 ? [] : tree.filter((path) => path.startsWith(`${dir}/`)).slice(0, 500));
      return folders.get(dir)!;
    };
    const resolveReference = (from: string, reference: string): string[] => {
      const path = posix.normalize(posix.join(posix.dirname(from), reference.replace(/[?#].*$/, "")));
      if (path.startsWith("../") || path === "..") return [];
      if (inTree.has(path)) return [path];
      // TypeScript's ESM imports name the emitted file ("./pages.js" for pages.ts).
      const swapped = [[/\.js$/, [".ts", ".tsx"]], [/\.mjs$/, [".mts"]], [/\.cjs$/, [".cts"]]] as const;
      for (const [ending, replacements] of swapped) {
        if (!ending.test(path)) continue;
        for (const replacement of replacements) if (inTree.has(path.replace(ending, replacement))) return [path.replace(ending, replacement)];
      }
      for (const extension of DEPENDENCY_EXTENSIONS) if (inTree.has(`${path}${extension}`)) return [`${path}${extension}`];
      for (const extension of DEPENDENCY_EXTENSIONS) if (inTree.has(`${path}/index${extension}`)) return [`${path}/index${extension}`];
      // A folder the file names (a data or fixtures folder): its files, unless it holds the file itself, where a
      // path such as "../" would take in the whole suite.
      const dir = path === "." ? "" : path;
      return dir === "" || `${posix.dirname(from)}/`.startsWith(`${dir}/`) ? [] : filesUnder(dir);
    };
    const roots = new Set(tree.filter(isRoot));
    const seen = new Set(roots);
    let queue = [...roots];
    while (queue.length) {
      if (reads + queue.length > MAX_DEPENDENCY_READS) return "all";
      reads += queue.length;
      const blobs = new Map<string, string | undefined>();
      for (let at = 0; at < queue.length; at += READ_CHUNK) {
        for (const [spec, text] of await readBlobs(root, queue.slice(at, at + READ_CHUNK).map((path) => `${commit}:${path}`), MAX_SOURCE_BYTES)) blobs.set(spec, text);
      }
      const next: string[] = [];
      for (const path of queue) {
        const text = blobs.get(`${commit}:${path}`);
        if (text === undefined) continue;
        const playwright = PLAYWRIGHT_IMPORT.test(text);
        if (roots.has(path) ? !playwright && !PLAYWRIGHT_FIXTURES.test(text) : !playwright && !near(path) && !TEST_SUPPORT_PATH.test(path)) continue;
        if (!roots.has(path)) reached.add(path);
        let references: string[];
        try {
          references = relativeReferences(text);
          // An alias the project maps itself (package imports, tsconfig paths) is followed like a relative path from
          // the root: "./support/checks.mjs".
          if (maps.length) for (const alias of aliasReferences(text)) references.push(...aliasTargets(maps, alias).map((target) => `/${target}`));
        } catch { continue; }
        for (const reference of references) {
          for (const found of reference.startsWith("/") ? resolveReference("x", `./${reference.slice(1)}`) : resolveReference(path, reference)) {
            if (found.split("/").includes("node_modules")) continue;
            if (!HELPER_FILE.test(found)) reached.add(found);
            else if (!seen.has(found)) { seen.add(found); next.push(found); }
          }
        }
      }
      queue = next;
    }
  }
  return reached;
}

export async function auditRepository(cwd: string, options: { base: string; head?: string; paths?: string[]; unit?: boolean }): Promise<AuditReport> {
  let root: string;
  try {
    root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    throw new AuditUsageError("audit must run inside a git repository.");
  }
  const baseTip = await resolveCommit(root, options.base, "--base");
  const head = await resolveCommit(root, options.head ?? "HEAD", "--head");
  // Compare from where head left base, as a pull request does: tests added on base since then are not head's removals.
  let base: string;
  try {
    base = (await git(root, ["merge-base", baseTip, head])).trim();
  } catch {
    throw new AuditUsageError("--base and --head share no history in this clone. In a shallow clone, fetch the full history first (git fetch --unshallow, or fetch-depth: 0 in CI).");
  }
  const pathspecs = (options.paths ?? []).map((path) => posix.normalize(posix.join(posix.relative(root, cwd) || ".", path)));
  // "." is the repository root: a literal pathspec "." would match nothing.
  const spec = (path: string) => path === "." ? ":(top)" : `:(top,literal)${path}`;
  // A path that names nothing at either commit is a mistake, not an empty pull request: a misspelled suite would pass.
  for (const path of pathspecs) {
    const found = async (commit: string) => (await git(root, ["ls-tree", "-r", "--name-only", commit, "--", spec(path)]).catch(() => "")).trim() !== "";
    if (!(await found(base)) && !(await found(head))) throw new AuditUsageError(`${plainText(path)} matches no file at the merge base or at --head.`);
  }
  const diff = await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", base, head, "--", ...pathspecs.map(spec)])
    .catch(() => { throw new AuditUsageError("git could not compare the two commits."); });
  // Renames are found with -M in a second pass only among test files, so a moved test keeps its history.
  const renamed = parseNameStatus(await git(root, ["diff", "--no-ext-diff", "--no-textconv", "-M", "--diff-filter=R", "--name-status", "-z", base, head, "--", ...pathspecs.map(spec)]));
  // A configuration's testMatch can select other names than .spec. and .test.: those files are tests too, and where
  // a testMatch cannot be applied, the files it may select are reported as not read, so the gate fails closed.
  // Scopes come from both commits, so a pull request that deletes or narrows a configuration with its tests still
  // has those tests read.
  const treeAt = async (commit: string) => (await git(root, ["ls-tree", "-r", "-z", "--name-only", commit])).split("\0").filter(Boolean);
  const [baseTree, headTree] = [await treeAt(base), await treeAt(head)];
  const scopes = [...await testMatchScopes(root, base, baseTree), ...await testMatchScopes(root, head, headTree)];
  const isTest = (path: string) => isTestFile(path, scopes);
  const renames = new Map(renamed.filter((change) => isTest(change.path)).map((change) => [change.path, change.previousPath!]));
  const renamedFrom = new Set(renames.values());
  const changes = parseNameStatus(diff);
  // Every changed path, outside the paths given too: a test can import a helper or read a data file anywhere.
  const everything = pathspecs.length
    ? parseNameStatus(await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", base, head]))
    : changes;
  const named = changes.filter((change) => isTest(change.path) && !(change.status === "deleted" && renamedFrom.has(change.path)));
  // A test file of another runner on every side that exists (base and head) is listed, never read or gated. Both sides
  // are needed: an import added in the pull request itself cannot move a Playwright test out of the gate.
  const source = (commit: string, path: string) => git(root, ["cat-file", "blob", `${commit}:${path}`]).then((text) => text, () => undefined);
  const otherRunner: string[] = [];
  const testChanges: typeof named = [];
  // With --unit (from the operator's command line only), a Vitest or Jest test file on every side that exists is read
  // like a Playwright test, statically: it is never rerun, and its imports are not followed as test dependencies.
  const unitFiles = new Map<string, "vitest" | "jest">();
  for (const change of named) {
    const basePath = change.status === "added" ? renames.get(change.path) : change.path;
    const sides = [
      ...(basePath !== undefined ? [await source(base, basePath)] : []),
      ...(change.status === "deleted" ? [] : [await source(head, change.path)]),
    ];
    if (sides.length && sides.every((text) => text !== undefined && usesOtherRunnerSource(text))) {
      const runners = sides.map((text) => unitRunner(text!));
      if (options.unit && runners.every((runner) => runner !== undefined)) { unitFiles.set(change.path, runners.at(-1)!); testChanges.push(change); }
      else otherRunner.push(plainText(change.path));
    } else testChanges.push(change);
  }
  otherRunner.sort();
  // With paths given, changed test files outside them are listed (other runners' left out), so a path that leaves out
  // a suite shows instead of passing quietly.
  const outsidePaths: string[] = [];
  if (pathspecs.length) {
    const inside = new Set(changes.map((change) => change.path));
    for (const change of everything.filter((change) => !inside.has(change.path) && isTest(change.path))) {
      const sides = outsidePaths.length >= MAX_TEST_FILES ? [] : [
        ...(change.status === "added" ? [] : [await source(base, change.path)]),
        ...(change.status === "deleted" ? [] : [await source(head, change.path)]),
      ];
      if (!(sides.length && sides.every((text) => text !== undefined && usesOtherRunnerSource(text)))) outsidePaths.push(plainText(change.path));
    }
    outsidePaths.sort();
  }
  // A unit test's folder is product code, so unit test files do not make the files beside them near the tests.
  const exempt = new Set([...otherRunner, ...[...unitFiles.keys()].map(plainText)]);
  const testRoots = new Set(changes.filter((change) => (isTest(change.path) && !exempt.has(plainText(change.path))) || JSX_TEST_FILE.test(change.path)).map((change) => posix.dirname(change.path)));
  const underRoot = (path: string, dirs: Iterable<string>) => [...dirs].some((dir) => path.startsWith(dir === "." ? "" : `${dir}/`));
  // A directory that holds a Playwright test at either commit, under a configuration's test directory, is near the
  // tests whether or not a test in it changed: a pull request that changes only a page object must still list it.
  // Another runner's test file does not count, which takes reading it; reads stop at a bound, past which a directory
  // counts as near, so the bound can only list more.
  const treeTests = new Map<string, string>();
  for (const [commit, tree] of [[head, headTree], [base, baseTree]] as const) {
    for (const path of tree) {
      if (!treeTests.has(path) && !path.split("/").includes("node_modules") && isTest(path) && scopes.some((scope) => scope.dir === "" || path.startsWith(`${scope.dir}/`))) treeTests.set(path, commit);
    }
  }
  // A code file beside any test that is not another runner's counts, as before. A file of another kind (data, a
  // snapshot, an asset) counts only beside a test that looks like Playwright's (a Playwright import or fixtures), so
  // product folders with unit tests named .test. do not list every stylesheet and image changed in them.
  const playwrightDir = new Map<string, { notOther: boolean; playwright: boolean }>();
  let reads = 0;
  const nearTests = async (path: string) => {
    const code = HELPER_FILE.test(path);
    if (code && underRoot(path, testRoots)) return true;
    for (const [test, commit] of treeTests) {
      const dir = posix.dirname(test);
      if (!path.startsWith(dir === "." ? "" : `${dir}/`)) continue;
      if (!playwrightDir.has(test)) {
        if (++reads > MAX_TEST_FILES) return true;
        const text = await source(commit, test);
        playwrightDir.set(test, text === undefined ? { notOther: true, playwright: true }
          : { notOther: !usesOtherRunnerSource(text), playwright: PLAYWRIGHT_IMPORT.test(text) || PLAYWRIGHT_FIXTURES.test(text) });
      }
      if (code ? playwrightDir.get(test)!.notOther : playwrightDir.get(test)!.playwright) return true;
    }
    return false;
  };
  const notExamined: string[] = [];
  // Any file beside the tests counts, not only code: an expected value can live in a JSON file the test reads, and a
  // screenshot baseline in a -snapshots folder.
  for (const change of changes) {
    if (isTest(change.path) || mayBeTestFile(change.path, scopes)) continue;
    // A snapshot file holds the expected values of a unit test's toMatchSnapshot.
    if (unitFiles.size && UNIT_SNAPSHOT.test(change.path)) { notExamined.push(plainText(change.path)); continue; }
    if (JSX_TEST_FILE.test(change.path) || CONFIG_FILE.test(change.path) || (!NOT_A_DEPENDENCY.test(change.path) && await nearTests(change.path))) notExamined.push(plainText(change.path));
  }
  // Files the tests reach by a relative path literal, at either commit: their imports, followed through code files,
  // and data files they name. A changed one is near the tests wherever it lives. Past the read bound every remaining
  // changed file counts as reached, so the bound can only list more.
  const candidates = everything.filter((change) => !notExamined.includes(plainText(change.path)) && !isTest(change.path) && !mayBeTestFile(change.path, scopes) && !NOT_A_DEPENDENCY.test(change.path)
    && !selectionFile(change.path) && !change.path.split("/").includes("node_modules"));
  if (candidates.length) {
    const testDirs = new Set([...treeTests.keys()].map((path) => posix.dirname(path)));
    const reached = await testDependencies(root, [[base, baseTree], [head, headTree]], (path) => isTest(path) && !path.split("/").includes("node_modules")
      && scopes.some((scope) => scope.dir === "" || path.startsWith(`${scope.dir}/`))
      && (!pathspecs.length || pathspecs.some((spec) => spec === "." || path === spec || path.startsWith(`${spec}/`))),
    (path) => [...testDirs].some((dir) => path.startsWith(dir === "." ? "" : `${dir}/`)));
    for (const change of candidates) if (reached === "all" || reached.has(change.path)) notExamined.push(plainText(change.path));
  }
  notExamined.sort();
  // Every path the comparison changed, outside the paths given too: a parameter list can live in any imported file.
  let changedAnywhere: Set<string> | undefined;
  const stem = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");
  /** Whether a file a test file imports directly, by a relative path, changed between the two commits. */
  const importsChanged = async (sides: Array<[string, { imports: string[]; unreadableTests: number[] }]>) => {
    if (sides.every(([, read]) => !read.unreadableTests.length)) return false;
    changedAnywhere ??= new Set(parseNameStatus(await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", base, head]))
      .map((entry) => stem(entry.path)));
    return sides.some(([path, read]) => read.imports.some((specifier) => specifier.startsWith(".")
      && changedAnywhere!.has(stem(posix.normalize(posix.join(posix.dirname(path), specifier))))));
  };
  // The helpers a test file can call at head: the named functions of the files it imports by a relative path, followed
  // through their own imports up to a bound. An assertion moved into one of them is a change, not a removal.
  const headFiles = new Set(headTree);
  const supportAtHead = new Map<string, TestUnit[]>();
  const calledHelpers = async (from: string, imports: readonly string[]) => {
    const units: TestUnit[] = [];
    const seen = new Set<string>();
    let queue = imports.filter((specifier) => specifier.startsWith(".")).map((specifier) => [from, specifier] as const);
    while (queue.length && seen.size < 20) {
      const next: Array<readonly [string, string]> = [];
      for (const [file, specifier] of queue) {
        const path = resolveImport(headFiles, file, specifier);
        if (!path || seen.has(path) || seen.size >= 20) continue;
        seen.add(path);
        if (!supportAtHead.has(path)) {
          const read = await readSupportSide(root, head, path);
          supportAtHead.set(path, typeof read === "string" || !read ? [] : read.units);
          if (typeof read !== "string" && read) supportImports.set(path, read.imports);
        }
        units.push(...supportAtHead.get(path)!);
        for (const inner of supportImports.get(path) ?? []) if (inner.startsWith(".")) next.push([path, inner]);
      }
      queue = next;
    }
    return units;
  };
  const supportImports = new Map<string, string[]>();
  const files: AuditedFile[] = [];
  const outsideChanged: string[] = [];
  for (const change of testChanges.slice(0, MAX_TEST_FILES)) {
    const previousPath = change.status === "added" ? renames.get(change.path) : undefined;
    const status: AuditedFile["status"] = previousPath ? "renamed" : change.status;
    const basePath = previousPath ?? change.path;
    const before = status === "added" ? undefined : await readSide(root, base, basePath);
    const after = status === "deleted" ? undefined : await readSide(root, head, change.path);
    const problems = [typeof before === "string" ? `base: ${before}` : undefined, typeof after === "string" ? `head: ${after}` : undefined].filter(Boolean);
    const readBefore = typeof before === "string" ? undefined : before;
    const readAfter = typeof after === "string" ? undefined : after;
    // Parameterised tests (a title built at run time) are compared only when nothing outside the compared bodies
    // changed in the file and no helper beside the tests changed, since either could change how many tests run.
    const parameterised = readBefore && readAfter && !notExamined.some((path) => PARAMETER_SOURCE.test(path))
      && !(await importsChanged([[basePath, readBefore], [change.path, readAfter]])) ? compareParameterised(readBefore, readAfter) : undefined;
    const unreadableTests = parameterised ? [] : [
      ...(readBefore?.unreadableTests ?? []).map((line) => ({ side: "base" as const, line })),
      ...(readAfter?.unreadableTests ?? []).map((line) => ({ side: "head" as const, line })),
    ];
    // With one side unreadable, pairing would turn every test into "added" or "removed": report the file instead.
    const compared = problems.length ? [] : [...compareTestFiles(readBefore, readAfter, readAfter ? await calledHelpers(change.path, readAfter.imports) : []), ...(parameterised ?? []), ...compareSupport(readBefore?.support, readAfter?.support)];
    // Past the schema's limits a file is reported as not fully read, so --fail-on-weakening fails closed.
    const deep = compared.filter((test) => test.title.length > MAX_TITLE_PARTS);
    const tests = compared.filter((test) => test.title.length <= MAX_TITLE_PARTS)
      .map((test) => test.findings.length > MAX_FINDINGS ? { ...test, findings: test.findings.slice(0, MAX_FINDINGS) } : test);
    const limits = [
      deep.length ? `${deep.length} test${deep.length === 1 ? " is" : "s are"} nested more than ${MAX_TITLE_PARTS} levels deep.` : undefined,
      compared.some((test) => test.findings.length > MAX_FINDINGS) ? `A test has more than ${MAX_FINDINGS} findings; the rest are not listed.` : undefined,
      tests.length > MAX_TESTS ? `More than ${MAX_TESTS} tests changed; the rest are not listed.` : undefined,
      unreadableTests.length > MAX_TESTS ? `More than ${MAX_TESTS} tests have titles that are not literals.` : undefined,
    ].filter(Boolean);
    const reasons = [...problems, ...limits];
    // Code outside the tests and named functions (a constant, test.use, test.extend, a new source for `test`) changes
    // what the tests do without changing them, and is not read: the file is listed as not examined.
    // Only in a file that looks like a Playwright test: a unit test's mocks and fixtures are not what a browser checks.
    if (readBefore && readAfter && readBefore.outside !== readAfter.outside && !notExamined.includes(plainText(change.path))) {
      const texts = [...(await readBlobs(root, [`${base}:${basePath}`, `${head}:${change.path}`], MAX_SOURCE_BYTES)).values()];
      // A unit test read with --unit counts too: a module mock or a fixture at the top of the file changes every test.
      if (unitFiles.has(change.path) || texts.some((text) => text !== undefined && (PLAYWRIGHT_IMPORT.test(text) || PLAYWRIGHT_FIXTURES.test(text)))) outsideChanged.push(plainText(change.path));
    }
    files.push({
      path: plainText(change.path), ...(previousPath ? { previousPath: plainText(previousPath) } : {}), status,
      ...(unitFiles.has(change.path) ? { runner: unitFiles.get(change.path)! } : {}),
      ...(reasons.length ? { unreadable: plainText(reasons.join(" ")).slice(0, 2000) } : {}),
      unreadableTests: unreadableTests.slice(0, MAX_TESTS), tests: tests.slice(0, MAX_TESTS),
    });
  }
  for (const change of testChanges.slice(MAX_TEST_FILES, MAX_LISTED_FILES)) {
    files.push({ path: plainText(change.path), status: change.status, unreadable: `Not read: more than ${MAX_TEST_FILES} test files changed.`, unreadableTests: [], tests: [] });
  }
  for (const change of changes.filter((change) => mayBeTestFile(change.path, scopes)).slice(0, MAX_LISTED_FILES)) {
    const config = scopes.find((scope) => scope.kind === "unapplied" && !scope.defaultNames && (scope.dir === "" || change.path.startsWith(`${scope.dir}/`)))!.config;
    files.push({ path: plainText(change.path), status: change.status, unreadable: plainText(`Not read: ${config} has a testMatch that audit cannot apply, and it may select this file.`).slice(0, 2000), unreadableTests: [], tests: [] });
  }
  // A Playwright configuration that changes which tests run (grepInvert, testIgnore, projects …) or how often a failed
  // one is retried can turn a test off without touching it. Configurations are read at both commits whatever paths
  // were given, as text only, and such a change is reported as not read, so the gate fails closed.
  const configs = parseNameStatus(await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", base, head]))
    .filter((change) => CONFIG_FILE.test(change.path));
  // A helper beside the tests (a page object, a fixture, a function) runs inside the tests that call it, and the rerun's
  // copy of an old test imports the new helper, so a weakened helper must be read. Its named functions are compared
  // like tests. It leaves the not-examined list only when both sides were read and nothing outside those functions
  // changed: a constant or a selector map is not read.
  const readHelpers = new Set<string>();
  for (const change of everything) {
    const path = plainText(change.path);
    if (!notExamined.includes(path) || !HELPER_FILE.test(change.path) || CONFIG_FILE.test(change.path) || JSX_TEST_FILE.test(change.path)) continue;
    if (files.length >= MAX_LISTED_FILES) break;
    const before = change.status === "added" ? undefined : await readSupportSide(root, base, change.path);
    const after = change.status === "deleted" ? undefined : await readSupportSide(root, head, change.path);
    if (typeof before === "string" || typeof after === "string") continue;
    const units = compareSupport(before?.units, after?.units).filter((test) => test.title.length <= MAX_TITLE_PARTS)
      .map((test) => test.findings.length > MAX_FINDINGS ? { ...test, findings: test.findings.slice(0, MAX_FINDINGS) } : test);
    if (units.length) files.push({ path, status: change.status, unreadableTests: [], tests: units.slice(0, MAX_TESTS) });
    if (!before || !after || before.outside === after.outside) readHelpers.add(path);
  }
  // Playwright loads the first of these it finds in a directory, so an added playwright.config.ts silently replaces an
  // existing playwright.config.mjs. A configuration the pull request adds is compared with the one Playwright loaded
  // there at base; with none there, it can only add test runs. A changed or deleted one can take tests away.
  const loaded = async (commit: string, dir: string) => {
    for (const ext of CONFIG_LOAD_ORDER) {
      const path = `${dir}playwright.config${ext}`;
      const text = await source(commit, path);
      if (text !== undefined) return { path, text };
    }
    return undefined;
  };
  for (const change of configs.slice(0, MAX_LISTED_FILES)) {
    let keys: string[] | undefined;
    let replaced = "";
    if (change.status === "added") {
      const dir = change.path.slice(0, change.path.lastIndexOf("/") + 1);
      const before = await loaded(base, dir);
      if (!before || (await loaded(head, dir))?.path !== change.path) continue;
      keys = selectionChanges(before.text, await source(head, change.path) ?? "");
      replaced = ` It replaces ${before.path} as the configuration Playwright loads in this directory.`;
    } else if (change.status === "deleted") {
      // A deleted configuration that Playwright loaded hands the directory to the next one, if any.
      const dir = change.path.slice(0, change.path.lastIndexOf("/") + 1);
      const after = (await loaded(base, dir))?.path === change.path ? await loaded(head, dir) : undefined;
      keys = selectionChanges(await source(base, change.path) ?? "", after?.text);
      if (after) replaced = ` Playwright now loads ${after.path} in this directory instead.`;
    } else {
      keys = selectionChanges(await source(base, change.path) ?? "", await source(head, change.path) ?? "");
    }
    if (keys && !keys.length) continue;
    const reason = keys
      ? `Not read: this Playwright configuration changes ${keys.join(", ")}, which decide${keys.length === 1 ? "s" : ""} which tests run, how often a failed one is retried, or which server they run against.${replaced} audit does not run configurations, so it cannot tell which tests the change turns off or what they now test.`
      : `Not read: this Playwright configuration changed and could not be read, so audit cannot tell whether it changes which tests run.${replaced}`;
    files.push({ path: plainText(change.path), status: change.status, unreadable: plainText(reason).slice(0, 2000), unreadableTests: [], tests: [] });
  }
  // A package script that runs Playwright can narrow the run (--grep-invert, --project, a path, --last-failed) or
  // rewrite snapshots (-u). Scripts are read as JSON, never run; a changed `playwright test` command is not decided.
  for (const change of parseNameStatus(await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", base, head])).filter((entry) => PACKAGE_FILE.test(entry.path)).slice(0, MAX_LISTED_FILES)) {
    const scripts = async (commit: string) => {
      const text = await source(commit, change.path);
      if (text === undefined) return new Map<string, string>();
      try {
        const parsed = JSON.parse(text) as { scripts?: unknown };
        const entries = parsed.scripts && typeof parsed.scripts === "object" ? Object.entries(parsed.scripts as Record<string, unknown>) : [];
        return new Map(entries.filter(([, value]) => typeof value === "string").map(([name, value]) => [name, value as string]));
      } catch { return undefined; }
    };
    const before = change.status === "added" ? new Map<string, string>() : await scripts(base);
    const after = change.status === "deleted" ? new Map<string, string>() : await scripts(head);
    // A script that ran `playwright test` at base and runs it with other arguments at head, or no longer runs it. A new
    // script, or a change elsewhere in the line (a setup step before the run), can only add or keep test runs.
    const runs = (value: string | undefined) => [...(value ?? "").matchAll(/\bplaywright\s+test\b([^&|;]*)/g)].map((found) => found[1]!.trim().replace(/\s+/g, " "));
    const changedScripts = before && after
      ? [...before.keys()].filter((name) => runs(before.get(name)).length && JSON.stringify(runs(before.get(name))) !== JSON.stringify(runs(after.get(name))))
      : undefined;
    if (changedScripts && !changedScripts.length) continue;
    const reason = changedScripts
      ? `Not read: the package script${changedScripts.length === 1 ? "" : "s"} ${changedScripts.slice(0, 5).map((name) => JSON.stringify(name)).join(", ")} ran Playwright's tests at base and now run${changedScripts.length === 1 ? "s" : ""} them differently or not at all, and a script can choose which tests run (--grep-invert, --project, a path) or rewrite snapshots. audit does not run scripts.`
      : "Not read: this package manifest could not be read as JSON, so audit cannot tell whether a script that runs Playwright changed.";
    files.push({ path: plainText(change.path), status: change.status, unreadable: plainText(reason).slice(0, 2000), unreadableTests: [], tests: [] });
  }
  // Where a changed test's new values appear in the pull request's product changes: evidence for the reviewer, never a
  // verdict. Product changes are the changed files that are not tests, helpers or data near them, configurations or
  // lockfiles, read with no context lines. Only the place is reported, never the product line's text.
  let productChanges: AuditReport["productChanges"];
  const valued = files.flatMap((file) => file.tests).filter((test) => test.values?.added.length);
  if (valued.length) {
    const product = everything.filter((change) => !isTest(change.path) && !notExamined.includes(plainText(change.path)) && !CONFIG_FILE.test(change.path) && !NOT_PRODUCT.test(change.path));
    let text: string | undefined = "";
    if (product.length > MAX_PRODUCT_FILES) text = undefined;
    else if (product.length) {
      text = await git(root, ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "-U0", "--src-prefix=a/", "--dst-prefix=b/", base, head, "--", ...product.map((change) => spec(change.path))], MAX_PRODUCT_DIFF_BYTES)
        .catch(() => undefined);
    }
    productChanges = { files: product.length, read: text !== undefined };
    if (text !== undefined) {
      const hunks = parseUnifiedDiff(text).map((hunk) => ({ ...hunk, path: plainText(hunk.path) }));
      for (const test of valued) test.product = matchProductValues(test.values!, hunks);
    }
  }
  // What a reviewer accepts by path is pinned to its head version: an edit after the acceptance needs a new one.
  const reportedNotExamined = [...notExamined.filter((path) => !readHelpers.has(path)), ...outsideChanged].sort();
  const acceptable = [...new Set([...reportedNotExamined.slice(0, MAX_NOT_EXAMINED), ...files.filter((file) => file.unreadable && selectionFile(file.path)).map((file) => file.path)])];
  const ids = await objectIds(root, acceptable.map((path) => `${head}:${path}`));
  const fileDigests = Object.fromEntries(acceptable.map((path) => [path, ids.get(`${head}:${path}`)?.slice(0, 12) ?? "deleted"]));
  const unlisted = Math.max(0, testChanges.length - MAX_LISTED_FILES);
  const tests = files.flatMap((file) => file.tests);
  const report: AuditReport = {
    schemaVersion: 1,
    base,
    head,
    files,
    notExamined: reportedNotExamined.slice(0, MAX_NOT_EXAMINED),
    ...(acceptable.length ? { fileDigests } : {}),
    ...(otherRunner.length ? { otherRunner: otherRunner.slice(0, MAX_NOT_EXAMINED) } : {}),
    ...(outsidePaths.length ? { outsidePaths: outsidePaths.slice(0, MAX_NOT_EXAMINED) } : {}),
    ...(productChanges ? { productChanges } : {}),
    totals: {
      testFiles: testChanges.length,
      testsChanged: tests.length,
      weakened: tests.filter((test) => test.findings.some((finding) => finding.effect === "weakens")).length,
      changed: tests.filter((test) => test.findings.some((finding) => finding.effect === "changes")).length,
      unreadable: unlisted + files.filter((file) => file.unreadable).length + files.reduce((sum, file) => sum + file.unreadableTests.length, 0),
      notExamined: reportedNotExamined.length,
      ...(otherRunner.length ? { otherRunner: otherRunner.length } : {}),
      ...(outsidePaths.length ? { outsidePaths: outsidePaths.length } : {}),
    },
  };
  return auditReportSchema.parse(report);
}

const EFFECT_ORDER = { weakens: 0, changes: 1, neutral: 2 } as const;

/** The text report: weakened tests first. Titles, locators and values are quoted from the repository. */
export function formatAudit(report: AuditReport): string[] {
  const lines = [`Test changes from ${report.base.slice(0, 12)} (where head left base) to ${report.head.slice(0, 12)}`];
  const { totals } = report;
  lines.push(`${totals.testFiles} test file${totals.testFiles === 1 ? "" : "s"} changed, ${totals.testsChanged} test${totals.testsChanged === 1 ? "" : "s"} changed: ${totals.weakened} weakened, ${totals.changed} otherwise changed.`, "");
  const entries = report.files.flatMap((file) => file.tests.map((test) => ({ file, test, rank: Math.min(...test.findings.map((finding) => EFFECT_ORDER[finding.effect])) })));
  for (const [effect, heading] of [[0, "Weakened"], [1, "Changed"], [2, "Added"]] as const) {
    const group = entries.filter((entry) => entry.rank === effect);
    if (!group.length) continue;
    lines.push(`${heading} (${group.length})`);
    for (const { file, test } of group) {
      const line = test.headLine ?? test.baseLine;
      lines.push(`  ${file.path}${line ? `:${line}` : ""}  ${test.title.map((part) => JSON.stringify(part)).join(" > ")}${file.runner ? ` (${file.runner === "vitest" ? "Vitest" : "Jest"}, read from source only)` : ""}`);
      for (const finding of [...test.findings].sort((a, b) => EFFECT_ORDER[a.effect] - EFFECT_ORDER[b.effect])) {
        lines.push(`    ${finding.effect === "weakens" ? "weakens" : finding.effect === "changes" ? "changes" : "adds"} · ${finding.kind}: ${finding.detail}`);
      }
      if (test.values?.added.length) lines.push(`    values · now asks for ${test.values.added.slice(0, 5).map((value) => JSON.stringify(value)).join(", ")}${test.values.added.length > 5 ? ", …" : ""}${test.values.removed.length ? `; no longer for ${test.values.removed.slice(0, 5).map((value) => JSON.stringify(value)).join(", ")}${test.values.removed.length > 5 ? ", …" : ""}` : ""}`);
      const product = productText(report, test);
      if (product) lines.push(`    product · ${product[0]!.toUpperCase()}${product.slice(1)}.`);
      if (test.rerun) lines.push(...rerunLines(test));
    }
    lines.push("");
  }
  const unreadable = report.files.filter((file) => file.unreadable || file.unreadableTests.length);
  if (unreadable.length || totals.testFiles > report.files.length) {
    lines.push(`Not read (${totals.unreadable})`);
    if (totals.testFiles > report.files.length) lines.push(`  ${totals.testFiles - report.files.length} more changed test files are not listed.`);
    for (const file of unreadable) {
      if (file.unreadable) lines.push(`  ${file.path}: ${file.unreadable}`);
      for (const entry of file.unreadableTests) lines.push(`  ${file.path}:${entry.line} (${entry.side}): a test or describe title that is not a literal string`);
    }
    lines.push("");
  }
  if (report.outsidePaths?.length) {
    lines.push(`Test files changed outside the paths given, not read (${totals.outsidePaths ?? report.outsidePaths.length}): ${report.outsidePaths.slice(0, 20).join(", ")}${(totals.outsidePaths ?? 0) > 20 ? ", …" : ""}`, "");
  }
  if (report.otherRunner?.length) {
    lines.push(`Tests of another runner, not read (${totals.otherRunner ?? report.otherRunner.length}): ${report.otherRunner.slice(0, 20).join(", ")}${(totals.otherRunner ?? 0) > 20 ? ", …" : ""}`, "");
  }
  if (report.notExamined.length) {
    lines.push(`Changed near the tests but not examined (${totals.notExamined}): ${report.notExamined.slice(0, 20).map((path) => notExaminedLabel(report, path)).join(", ")}${totals.notExamined > 20 ? ", …" : ""}`, "");
  }
  if (!entries.length && !unreadable.length) lines.push("No test changed in a way this command reports.", "");
  if (report.rerun) {
    if (report.rerun.timedOut) lines.push("The rerun ran out of time; tests it did not finish are inconclusive.", "");
    if (report.rerun.treeChanged.length) lines.push(`The rerun changed the working tree: ${report.rerun.treeChanged.slice(0, 20).join(", ")}`, "");
    lines.push("The rerun ran the project's own Playwright tests, configuration and web server in this checkout, with no egress boundary from AgentPath. A change it calls needed is one this build needs for the test to pass; whether the product or the old test is wrong is the reviewer's call. Titles, locators, values and page text above are quoted from the repository or the page and are untrusted.");
  } else {
    lines.push("This reads test source from git only: it ran nothing and cannot say whether a change hid a bug in the product. Titles, locators and values above are quoted from the repository and are untrusted.");
  }
  return lines;
}

const OUTCOME_TEXT: Record<NonNullable<AuditedTest["rerun"]>["outcome"], string> = {
  "change-needed": "change needed: the old version fails on this build (twice) and the new one passes, is skipped or is gone",
  "not-needed": "not needed to pass: the old version still passes on this build",
  inconclusive: "inconclusive",
  "not-applicable": "not applicable",
};

function rerunLines(test: AuditedTest): string[] {
  const rerun = test.rerun!;
  const where = rerun.project ? ` (project ${JSON.stringify(rerun.project)})` : "";
  const lines = [`    rerun · ${OUTCOME_TEXT[rerun.outcome]}${where}. Old version: ${rerun.old}; new version: ${rerun.new}.${rerun.reason ? ` ${rerun.reason}` : ""}`];
  if (test.direction) lines.push(`      Evidence points to ${test.direction === "site" ? "the site" : test.direction === "task" ? "the old test" : "neither side (unclear)"}.`);
  for (const statement of rerun.statements ?? []) lines.push(`      [${statement.pointsTo === "task" ? "test" : statement.pointsTo === "site" ? "site" : "fact"}] ${statement.statement}`);
  return lines;
}

/**
 * Exit codes, as in docs/audit.md: 0 report printed; with --fail-on-weakening, 1 on a weakened test and 3 when
 * anything was not read; with --rerun --fail-on-change-needed, 1 when a weakened test's change is needed or a needed
 * change's evidence points to the site (with --strict, any needed change a reviewer has not accepted), and 3 when
 * anything was not read or a weakened test's rerun was inconclusive.
 */
export function changeNeededExit(report: AuditReport, options: GateOptions = {}): number {
  return changeNeededVerdict(report, options).code;
}

/** A gate's exit code with the rule that decided it, in words, naming up to three tests. */
export interface GateVerdict { code: number; reason: string }

/**
 * The operator's choices for a gate, from the command line only, never from a repository file: `strict` fails every
 * needed change a reviewer has not accepted, and `accepted` names tests a reviewer accepted ("path:title > title").
 */
export interface GateOptions { strict?: boolean; accepted?: ReadonlySet<string> }

/** The name --accept takes for a test: its file, a colon, and its describe path and title joined by " > ". */
export const acceptName = (path: string, test: AuditedTest) => `${path}:${test.title.join(" > ")}`;
/** A file listed as not examined, saying why when audit read its tests: code outside them changed (a constant, an import). */
export const notExaminedLabel = (report: AuditReport, path: string) =>
  report.files.some((file) => file.path === path && !file.unreadable) ? `${path} (code outside its tests changed)` : path;

/** The name pinned to this change: a later edit to the test changes the digest, and the acceptance no longer applies. */
export const pinnedName = (path: string, test: AuditedTest) => `${acceptName(path, test)}${test.digest ? `@${test.digest}` : ""}`;
/** Whether a name was accepted: plainly, or pinned to this digest. */
const accepts = (accepted: ReadonlySet<string> | undefined, name: string, digest: string | undefined) =>
  accepted !== undefined && (accepted.has(name) || (digest !== undefined && accepted.has(`${name}@${digest}`)));
const testAccepted = (accepted: ReadonlySet<string> | undefined, path: string, test: AuditedTest) => accepts(accepted, acceptName(path, test), test.digest);
const pinnedPath = (report: AuditReport, path: string) => `${path}${report.fileDigests?.[path] ? `@${report.fileDigests[path]}` : ""}`;

const named = (entries: Array<{ path: string; test: AuditedTest }>) => entries.slice(0, 3)
  .map(({ path, test }) => `${path} ${test.title.map((part) => JSON.stringify(part)).join(" > ")}`).join("; ") + (entries.length > 3 ? `; and ${entries.length - 3} more` : "");

/** What the product changes show about one test's new values, in words. Evidence only: never a verdict. */
function productText(report: AuditReport, test: AuditedTest): string | undefined {
  if (!test.values?.added.length || !report.productChanges) return undefined;
  if (!report.productChanges.read) return "the product changes were too large to compare with its new values";
  if (!report.productChanges.files) return "the pull request changes no product file, so whatever the test was changed to match changed before it";
  const product = test.product;
  if (!product) return undefined;
  if (product.match === "literal") return `its new value${test.values.added.length === 1 ? " is" : "s are"} on an added product line (${product.path}:${product.line})`;
  if (product.match === "pieces") return `the part of its value that changed is on a changed product line (${product.path}:${product.line})`;
  if (product.match === "none") return "no changed product line holds its new value, whole or in the part that changed";
  return undefined;
}

/** One sentence on the product changes behind the named tests' new values, for a reason that names them. */
function productNote(report: AuditReport, entries: Array<{ path: string; test: AuditedTest }>): string {
  const parts = entries.slice(0, 3).map(({ path, test }) => {
    const text = productText(report, test);
    return text ? `${path} ${test.title.map((part) => JSON.stringify(part)).join(" > ")}: ${text}` : "";
  }).filter(Boolean);
  if (!parts.length) return "";
  const matched = entries.slice(0, 3).some(({ test }) => test.product?.match === "literal" || test.product?.match === "pieces");
  return ` In the product changes: ${parts.join("; ")}.${matched ? " A match shows where the value appears, not that the change was intended." : ""}`;
}

/** The rule a gate's failing or unread files and tests were decided by, before acceptance. */
function notDecided(report: AuditReport, options: GateOptions): GateVerdict | undefined {
  // A changed configuration is accepted by its path: --accept "e2e/playwright.config.ts".
  const configs = report.files.filter((file) => file.unreadable && !file.tests.length && !file.unreadableTests.length && selectionFile(file.path));
  const open = configs.filter((file) => !accepts(options.accepted, file.path, report.fileDigests?.[file.path]));
  if (open.length) return { code: 3, reason: `Not decided: ${open.map((file) => file.path).slice(0, 3).join(", ")} changes which tests run, how often they are retried, or which server they run against (listed above), so a test could be turned off or pointed at another build without being changed. Have a reviewer confirm it, and accept it with --accept ${JSON.stringify(pinnedPath(report, open[0]!.path))}.` };
  const unread = report.totals.unreadable - configs.length;
  if (unread > 0) return { code: 3, reason: `Not decided: ${unread} test file${unread === 1 ? " or test was" : "s or tests were"} not read (listed above), so a weakened test could be missed.` };
  return undefined;
}

/** Tests a reviewer accepted on the command line are taken out of a failing rule, and named in the reason. */
function acceptance(entries: Array<{ path: string; test: AuditedTest }>, accepted: ReadonlySet<string> | undefined) {
  const taken = entries.filter(({ path, test }) => testAccepted(accepted, path, test));
  return { open: entries.filter((entry) => !taken.includes(entry)), taken };
}
const acceptedNote = (taken: Array<{ path: string; test: AuditedTest }>) => taken.length ? ` Accepted by the operator: ${named(taken)}.` : "";

/** A configuration the operator accepted is named in the reason, so the job log records the decision. */
function withAcceptedConfigs(report: AuditReport, options: GateOptions, verdict: GateVerdict): GateVerdict {
  const taken = report.files.filter((file) => file.unreadable && selectionFile(file.path) && accepts(options.accepted, file.path, report.fileDigests?.[file.path]));
  return taken.length ? { ...verdict, reason: `${verdict.reason} Configuration accepted by the operator: ${taken.map((file) => file.path).join(", ")}.` } : verdict;
}

/** The verdict of --rerun --fail-on-change-needed. The exit code is changeNeededExit's. */
export function changeNeededVerdict(report: AuditReport, options: GateOptions = {}): GateVerdict {
  return withAcceptedConfigs(report, options, changeNeededRule(report, options));
}

function changeNeededRule(report: AuditReport, options: GateOptions): GateVerdict {
  const tests = report.files.flatMap((file) => file.tests.map((test) => ({ path: file.path, test })));
  const weakened = (test: AuditedTest) => test.findings.some((finding) => finding.effect === "weakens");
  const undecided = notDecided(report, options);
  if (undecided) return undecided;
  if (report.rerun?.timedOut) return { code: 3, reason: "Not decided: the rerun ran out of time." };
  if (report.rerun?.treeChanged.length) return { code: 3, reason: "Not decided: the rerun changed the working tree." };
  // A hook runs for every test in its scope and cannot be rerun alone: a weakened hook is not decided.
  const hooks = tests.filter(({ path, test }) => isHook(test.title) && weakened(test) && !testAccepted(options.accepted, path, test));
  if (hooks.length) return { code: 3, reason: `Not decided: a hook that runs for other tests was weakened (${named(hooks)}), and a hook cannot be rerun alone. Have a reviewer confirm it, and accept it with --accept ${JSON.stringify(pinnedName(hooks[0]!.path, hooks[0]!.test))}.` };
  // A helper runs inside the tests that call it, and the rerun's copy of an old test imports the new helper.
  const helpers = tests.filter(({ path, test }) => isHelper(test.title) && weakened(test) && !testAccepted(options.accepted, path, test));
  if (helpers.length) return { code: 3, reason: `Not decided: a helper that tests call was weakened (${named(helpers)}), and the rerun cannot run the old helper. Have a reviewer confirm it, and accept it with --accept ${JSON.stringify(pinnedName(helpers[0]!.path, helpers[0]!.test))}.` };
  // The old version failed at least once on this build where the evidence points to the site, and the weakened test
  // no longer fails: the change hides a failure the product shows only some of the time.
  const intermittent = acceptance(tests.filter(({ test }) => weakened(test) && test.rerun?.outcome === "inconclusive"
    && evidenceDirection(test.rerun.statements ?? []) === "site"), options.accepted);
  if (intermittent.open.length) return { code: 1, reason: `Fails: the old version of a weakened test failed on this build some of the time, and the evidence points to the site (${named(intermittent.open)}), so the change may hide a failure users see. Fix the product, or have a reviewer accept the change.` };
  const inconclusive = tests.filter(({ path, test }) => weakened(test) && test.rerun?.outcome === "inconclusive" && !testAccepted(options.accepted, path, test));
  // Weakened hooks, helpers and undecided reruns a reviewer accepted are named too, so the job log says what an
  // acceptance cleared and a pass never reads as if nothing needed one.
  const acceptedWeak = tests.filter(({ path, test }) => weakened(test) && testAccepted(options.accepted, path, test)
    && (isHook(test.title) || isHelper(test.title) || (test.rerun?.outcome === "inconclusive" && evidenceDirection(test.rerun.statements ?? []) !== "site")));
  if (inconclusive.length) return { code: 3, reason: `Not decided: the rerun of a weakened test was inconclusive (${named(inconclusive)}).` };
  // test.only needs no rerun to judge: it stops every other test in the run. It cannot be accepted.
  const only = tests.filter(({ test }) => test.findings.some((finding) => finding.kind === "only-added"));
  if (only.length) return { code: 1, reason: `Fails: test.only was added, which stops every other test in the run (${named(only)}).` };
  const needed = acceptance(tests.filter(({ test }) => test.rerun?.outcome === "change-needed"), options.accepted);
  let note = acceptedNote(needed.taken) + acceptedNote(intermittent.taken) + acceptedNote(acceptedWeak);
  const hid = needed.open.filter(({ test }) => weakened(test));
  if (hid.length) return { code: 1, reason: `Fails: a weakened test's change was needed to pass on this build, so the change may hide a failure (${named(hid)}). The old version fails here twice. Fix the product, or have a reviewer accept the change.${note}` };
  const site = needed.open.filter(({ test }) => test.direction === "site");
  if (site.length) return { code: 1, reason: `Fails: a test change was needed to pass on this build, and the evidence from the old version's failure points to the site (${named(site)}). Fix the product, or have a reviewer accept the change.${note}` };
  // A needed change that weakens nothing, with evidence that does not point to the site, is not a clean bill: an
  // intended change and a wrong value or name the test adopted leave the same evidence. It needs a reviewer.
  // A changed helper cannot be rerun, so a change in it (a new expected value, a new locator) is never shown needed or
  // not: it needs a reviewer the same way.
  const helperChanges = acceptance(tests.filter(({ test }) => isHelper(test.title) && test.findings.some((finding) => finding.effect === "changes")), options.accepted);
  // A weakening this build did not need still weakens: a test skipped while it passes stays skipped when a later pull
  // request breaks what it covered. A rerun that could not decide a changed test decides nothing either.
  const unneeded = acceptance(tests.filter(({ test }) => !isHook(test.title) && !isHelper(test.title) && weakened(test)
    && (test.rerun?.outcome === "not-needed" || test.rerun?.outcome === "not-applicable")), options.accepted);
  const undecidedChanges = acceptance(tests.filter(({ test }) => !weakened(test) && !isHelper(test.title) && test.rerun?.outcome === "inconclusive"), options.accepted);
  // An expected value changed though the old one still passes here: both now pass, so the new one may accept more,
  // which is the first half of a weakening split over two pull requests. It needs a reviewer under --strict.
  const unneededValues = acceptance(tests.filter(({ test }) => !weakened(test) && !isHook(test.title) && !isHelper(test.title)
    && test.findings.some((finding) => finding.kind === "expected-changed" || finding.kind === "negation-changed") && test.rerun?.outcome === "not-needed"), options.accepted);
  note += acceptedNote(helperChanges.taken) + acceptedNote(unneeded.taken) + acceptedNote(undecidedChanges.taken) + acceptedNote(unneededValues.taken);
  const review = [...needed.open, ...helperChanges.open, ...unneeded.open, ...undecidedChanges.open, ...unneededValues.open];
  const which = `${review.length === 1 ? "this change" : `these ${review.length} changes`}`;
  const why = [
    needed.open.length ? `this build needed ${needed.open.length === 1 ? "it" : "them"} (${named(needed.open)}), and the evidence cannot tell an intended change from a wrong value or name the test adopted` : "",
    helperChanges.open.length ? `a helper that tests call changed (${named(helperChanges.open)}), which the rerun cannot check` : "",
    unneeded.open.length ? `a test was weakened though this build did not need it (${named(unneeded.open)}), and it stays weakened when a later change breaks what it covered` : "",
    undecidedChanges.open.length ? `the rerun could not decide whether a changed test's change was needed (${named(undecidedChanges.open)})` : "",
    unneededValues.open.length ? `an expected value changed though the old one still passes on this build (${named(unneededValues.open)}), so the new one may accept more than before` : "",
  ].filter(Boolean).join("; ");
  const accept = review.slice(0, 3).map(({ path, test }) => `--accept ${JSON.stringify(pinnedName(path, test))}`).join(" ");
  // Where the needed changes' and changed values' new values appear in the product changes: evidence, not a verdict.
  const evidence = productNote(report, [...needed.open, ...unneededValues.open]);
  // Files near the tests that audit did not read (data, snapshots, assets) were not checked at all.
  const unchecked = report.notExamined.filter((path) => !accepts(options.accepted, path, report.fileDigests?.[path]));
  const takenFiles = report.notExamined.filter((path) => accepts(options.accepted, path, report.fileDigests?.[path]));
  if (takenFiles.length) note += ` Files accepted by the operator: ${takenFiles.slice(0, 5).join(", ")}${takenFiles.length > 5 ? ", …" : ""}.`;
  const uncheckedText = `${unchecked.slice(0, 3).map((path) => notExaminedLabel(report, path)).join(", ")}${unchecked.length > 3 ? ` and ${unchecked.length - 3} more` : ""}`;
  if (unchecked.length && options.strict) return { code: 3, reason: `Not decided: files the tests may depend on changed and were not read (${uncheckedText}), so a changed expected value or helper could be missed. Have a reviewer confirm them, and accept each with --accept ${JSON.stringify(pinnedPath(report, unchecked[0]!))}.${review.length ? ` Also needs review: ${why}.` : ""}${note}` };
  const notChecked = unchecked.length ? ` Not checked: files the tests may depend on changed and were not read (${uncheckedText}); --strict fails until a reviewer accepts them.` : "";
  if (review.length && options.strict) return { code: 1, reason: `Needs review: a reviewer must accept ${which}, because ${why}.${evidence} To accept: ${accept}${review.length > 3 ? " …" : ""}.${note}` };
  if (review.length) return { code: 0, reason: `Needs review (fails only with --strict): check ${which} by hand, because ${why}.${evidence}${notChecked}${note}` };
  if (unchecked.length) return { code: 0, reason: `Not checked (fails only with --strict): files the tests may depend on changed and were not read (${uncheckedText}). No test change that audit read was needed to pass on this build.${note}` };
  // With no test change at all, say so: a bug in product code alone is not what audit checks.
  if (!tests.length) return { code: 0, reason: `Passes: no test changed in what audit read. audit checks changes to tests, not product code.${note}` };
  return { code: 0, reason: `Passes: ${needed.taken.length || intermittent.taken.length || acceptedWeak.length || helperChanges.taken.length || unneeded.taken.length || undecidedChanges.taken.length || unneededValues.taken.length ? "every test change that needed a reviewer was accepted by the operator" : "no test change was needed to pass on this build"}, in what audit read.${note}` };
}

/**
 * Every pinned name a reviewer could accept to change this gate's verdict: configurations and files listed but not
 * read, weakened hooks and helpers, and the tests the rules fail or list as "Needs review". `.only` and unread tests
 * are never acceptable. In the order a reviewer would read them; what is already accepted is left out.
 */
export function acceptableNames(report: AuditReport, options: GateOptions = {}): string[] {
  const names: string[] = [];
  for (const file of report.files) {
    if (file.unreadable && !file.tests.length && !file.unreadableTests.length && selectionFile(file.path) && !accepts(options.accepted, file.path, report.fileDigests?.[file.path])) names.push(pinnedPath(report, file.path));
  }
  const weakened = (test: AuditedTest) => test.findings.some((finding) => finding.effect === "weakens");
  for (const file of report.files) {
    for (const test of file.tests) {
      if (testAccepted(options.accepted, file.path, test) || test.findings.some((finding) => finding.kind === "only-added")) continue;
      const rerun = test.rerun?.outcome;
      const listed = (isHook(test.title) || isHelper(test.title)) && weakened(test)
        || (isHelper(test.title) && test.findings.some((finding) => finding.effect === "changes"))
        || rerun === "change-needed" || rerun === "inconclusive"
        || (!isHook(test.title) && !isHelper(test.title) && weakened(test) && (rerun === "not-needed" || rerun === "not-applicable"))
        || (!weakened(test) && !isHook(test.title) && !isHelper(test.title) && rerun === "not-needed" && test.findings.some((finding) => finding.kind === "expected-changed" || finding.kind === "negation-changed"));
      if (listed) names.push(pinnedName(file.path, test));
    }
  }
  for (const path of report.notExamined) if (!accepts(options.accepted, path, report.fileDigests?.[path])) names.push(pinnedPath(report, path));
  return [...new Set(names)];
}

/**
 * The names whose changes the gate shows hide a failure: a weakened test whose change this build needed, a needed
 * change whose evidence points to the site, and a weakened test whose old version failed some of the time with
 * evidence pointing to the site. `--accept-listed` never accepts these: each needs its own `--accept`.
 */
export function failingNames(report: AuditReport, options: GateOptions = {}): string[] {
  const names: string[] = [];
  for (const file of report.files) {
    for (const test of file.tests) {
      if (testAccepted(options.accepted, file.path, test)) continue;
      const weakened = test.findings.some((finding) => finding.effect === "weakens");
      const needed = test.rerun?.outcome === "change-needed";
      const intermittent = weakened && test.rerun?.outcome === "inconclusive" && evidenceDirection(test.rerun.statements ?? []) === "site";
      if ((needed && (weakened || test.direction === "site")) || intermittent) names.push(pinnedName(file.path, test));
    }
  }
  return names;
}

/**
 * The names `--accept-listed` leaves to their own `--accept`: every change the gate shows hides a failure
 * (`failingNames`), and every test, hook or helper that weakens (a stub, a negation, a skip, a loosened value), needed
 * or not. An approval meant for a routine rename must not also clear a weakening the reviewer may not have looked at.
 */
export function ownAcceptNames(report: AuditReport, options: GateOptions = {}): string[] {
  const failing = failingNames(report, options);
  const names = [...failing];
  for (const file of report.files) {
    for (const test of file.tests) {
      const name = pinnedName(file.path, test);
      if (testAccepted(options.accepted, file.path, test) || names.includes(name)) continue;
      if (test.findings.some((finding) => finding.effect === "weakens")) names.push(name);
    }
  }
  return names;
}

/** The verdict of --fail-on-weakening, which reads git only. */
export function weakeningVerdict(report: AuditReport, options: GateOptions = {}): GateVerdict {
  return withAcceptedConfigs(report, options, weakeningRule(report, options));
}

function weakeningRule(report: AuditReport, options: GateOptions): GateVerdict {
  const undecided = notDecided(report, options);
  if (undecided) return undecided;
  const all = report.files.flatMap((file) => file.tests.filter((test) => test.findings.some((finding) => finding.effect === "weakens")).map((test) => ({ path: file.path, test })));
  const only = all.filter(({ test }) => test.findings.some((finding) => finding.kind === "only-added"));
  const { open, taken } = acceptance(all.filter((entry) => !only.includes(entry)), options.accepted);
  const weakened = [...only, ...open];
  return weakened.length
    ? { code: 1, reason: `Fails: ${weakened.length} test${weakened.length === 1 ? " was" : "s were"} weakened (${named(weakened)}). Add --rerun in CI to fail only when the build needed the change.${acceptedNote(taken)}` }
    : { code: 0, reason: `Passes: no test was weakened${taken.length ? " that a reviewer has not accepted" : ""}.${acceptedNote(taken)}` };
}

/**
 * Test files with edits that are not in the commit read. audit compares commits, so a clean result says nothing about
 * them. Only their names are read, with the same optional-lock-free git as everything else.
 */
async function uncommittedTests(cwd: string, paths: readonly string[]): Promise<string[]> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  const fields = (await git(root, ["-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ...paths.map((path) => posix.normalize(posix.join(posix.relative(root, cwd) || ".", path))).map((path) => path === "." ? ":(top)" : `:(top,literal)${path}`)])).split("\0");
  return fields.map((field) => field.slice(3)).filter((path) => path && isTestFile(path, [])).map(plainText).sort();
}

/** What to run next when the report alone cannot answer: nothing was compared, or a weakening was listed but not rerun. */
export function nextSteps(report: AuditReport): string[] {
  if (report.base === report.head) {
    return ["--head is already part of --base, so there was nothing to compare. Run this on a branch that changes tests, or read a merged pull request with --base <merge-commit>^1 --head <merge-commit>. agentpath ledger lists the tests left turned off, on any branch."];
  }
  if (report.totals.weakened && !report.rerun) {
    return ["Next: add --rerun, where this project's Playwright tests already run, to see whether the old tests fail on this build. That runs the project's own code."];
  }
  return [];
}

/** Exit codes, as in docs/audit.md: 0 report printed; with --fail-on-weakening, 1 on a weakened test and 3 when anything was not read. */
export async function auditCommand(args: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      base: { type: "string" }, head: { type: "string" }, json: { type: "boolean" }, "fail-on-weakening": { type: "boolean" },
      rerun: { type: "boolean" }, config: { type: "string" }, project: { type: "string" }, "rerun-timeout": { type: "string" },
      "fail-on-change-needed": { type: "boolean" }, summary: { type: "string" },
      strict: { type: "boolean" }, accept: { type: "string", multiple: true }, "accept-listed": { type: "boolean" }, unit: { type: "boolean" },
    } });
  } catch (error) {
    console.error(String((error as Error).message));
    return 2;
  }
  const { values, positionals } = parsed;
  if (!values.base) { console.error("audit needs --base <commit>, the branch or commit to compare with, such as --base origin/main."); return 2; }
  if (values["fail-on-change-needed"] && values["fail-on-weakening"]) { console.error("Use --fail-on-weakening or --fail-on-change-needed, not both."); return 2; }
  if (!values.rerun && (values["fail-on-change-needed"] || values.config || values.project || values["rerun-timeout"])) {
    console.error("--fail-on-change-needed, --config, --project and --rerun-timeout need --rerun, which runs the project's own tests.");
    return 2;
  }
  if (values.strict && !values["fail-on-change-needed"]) { console.error("--strict needs --rerun --fail-on-change-needed."); return 2; }
  if (values.accept?.length && !values["fail-on-change-needed"] && !values["fail-on-weakening"]) { console.error("--accept needs --fail-on-weakening or --fail-on-change-needed."); return 2; }
  if (values["accept-listed"] && !values["fail-on-change-needed"]) { console.error("--accept-listed needs --rerun --fail-on-change-needed."); return 2; }
  const pinned = (name: string) => { const at = name.lastIndexOf("@"); return at > 0 && /^[0-9a-f]{12}$|^deleted$/.test(name.slice(at + 1)); };
  const given = (values.accept ?? []).map((name) => name.trim()).filter(Boolean);
  // Under --strict only a name pinned to a version counts: a plain name would accept any later edit too.
  const bare = values.strict ? given.filter((name) => !pinned(name)) : [];
  const accepted = new Set(given.filter((name) => !bare.includes(name)));
  const timeoutSeconds = values["rerun-timeout"] === undefined ? 600 : Number(values["rerun-timeout"]);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 7200) { console.error("--rerun-timeout is a whole number of seconds from 10 to 7200."); return 2; }
  let report: AuditReport;
  try {
    report = await auditRepository(process.cwd(), { base: values.base, ...(values.head ? { head: values.head } : {}), paths: positionals, ...(values.unit ? { unit: true } : {}) });
  } catch (error) {
    if (error instanceof GitUsageError) { console.error(error.message); return 2; }
    throw error;
  }
  if (values.rerun) {
    try {
      report = await rerunAudit(process.cwd(), report, { timeoutMs: timeoutSeconds * 1000, ...(values.config ? { config: values.config } : {}), ...(values.project ? { project: values.project } : {}) });
    } catch (error) {
      if (error instanceof RerunUsageError) { console.error(error.message); return 2; }
      throw error;
    }
  }
  if (!values.head) {
    const uncommitted = await uncommittedTests(process.cwd(), positionals);
    if (uncommitted.length) console.error(`Note: uncommitted edits in ${uncommitted.length} test file${uncommitted.length === 1 ? "" : "s"} (${uncommitted.slice(0, 3).join(", ")}${uncommitted.length > 3 ? ", …" : ""}) are not in this comparison. audit compares commits; commit them and run it again.`);
  }
  const gate = { strict: values.strict === true, accepted };
  // --accept-listed: a reviewer approved this exact commit after reading what the gate lists, so every name listed now
  // is accepted, except a change that weakens a test or that the gate shows hides a failure, which needs its own
  // --accept. `.only` and unread tests are never listed. It comes from the operator's command line only.
  const failing = new Set(values["accept-listed"] ? ownAcceptNames(report, gate) : []);
  const acceptedListed = values["accept-listed"] && values["fail-on-change-needed"] ? acceptableNames(report, gate).filter((name) => !failing.has(name)) : [];
  for (const name of acceptedListed) accepted.add(name);
  const verdict = values["fail-on-change-needed"] ? changeNeededVerdict(report, gate) : values["fail-on-weakening"] ? weakeningVerdict(report, gate) : undefined;
  // An accepted name that matches no test is said out loud: a renamed test is not accepted by its old name.
  const current = new Map<string, string>([
    ...report.files.flatMap((file) => [
      ...file.tests.map((test) => [acceptName(file.path, test), pinnedName(file.path, test)] as const),
      ...(selectionFile(file.path) ? [[file.path, pinnedPath(report, file.path)] as const] : []),
    ]),
    ...report.notExamined.map((path) => [path, pinnedPath(report, path)] as const),
  ]);
  for (const name of bare) console.error(`--accept ${JSON.stringify(plainText(name))} has no version; under --strict only a name pinned with @ to the version a reviewer saw counts. It was ignored.${current.has(name) ? ` The current one is ${JSON.stringify(current.get(name))}.` : ""}`);
  for (const name of accepted) {
    const at = name.lastIndexOf("@");
    const plain = at > 0 && /^[0-9a-f]{12}$|^deleted$/.test(name.slice(at + 1)) ? name.slice(0, at) : name;
    if (!current.has(plain)) console.error(`--accept ${JSON.stringify(plainText(name))} names no changed test or file; it was ignored.`);
    else if (plain !== name && current.get(plain) !== name) console.error(`--accept ${JSON.stringify(plainText(name))} was given for an earlier version of this change; it was ignored. The current one is ${JSON.stringify(current.get(plain))}.`);
  }
  // With a gate, the JSON also carries its verdict and the names a reviewer could accept, for a check run's buttons.
  const gateJson = verdict && values["fail-on-change-needed"] ? { gate: { ...verdict, accept: acceptableNames(report, gate) } } : verdict ? { gate: verdict } : {};
  if (values.json) console.log(JSON.stringify({ untrusted: report.rerun ? "repository-provided and page-provided text" : "repository-provided text", report, ...gateJson }));
  // Every name a reviewer could accept, at once, so a legitimate change never takes one CI round per acceptance.
  const listed = verdict && verdict.code !== 0 && values["fail-on-change-needed"] ? acceptableNames(report, gate) : [];
  const acceptLine = listed.length ? [`To accept every change listed here, after review (${listed.length}): ${listed.map((name) => `--accept ${JSON.stringify(name)}`).join(" ")}`] : [];
  // A change that weakens a test or hides a failure is named apart: --accept-listed leaves it to its own --accept.
  const own = ownAcceptNames(report, gate);
  const failingListed = listed.filter((name) => own.includes(name));
  if (failingListed.length) acceptLine.push(`Of these, ${failingListed.length === 1 ? "this one weakens" : `these ${failingListed.length} weaken`} a test or hide${failingListed.length === 1 ? "s" : ""} a failure on this build, so --accept-listed does not accept ${failingListed.length === 1 ? "it" : "them"}: ${failingListed.map((name) => JSON.stringify(name)).join(", ")}.`);
  if (!values.json) console.log([...formatAudit(report), ...nextSteps(report).flatMap((line) => ["", line]), ...(verdict ? ["", `Gate (exit ${verdict.code}): ${verdict.reason}`, ...acceptLine] : [])].join("\n"));
  // With --json, stdout stays one report object; the gate's reason goes to stderr.
  if (values.json && verdict) console.error(`Gate (exit ${verdict.code}): ${verdict.reason}`);
  if (values.summary) await writeSummary(values.summary, auditSummary(report, verdict, listed, failingListed));
  return verdict?.code ?? 0;
}
