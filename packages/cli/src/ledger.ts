import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { parseArgs } from "node:util";
import { ledgerReportSchema } from "@agentpath/contracts";
import type { DisabledTest, LedgerCommit, LedgerReport, ReenabledTest } from "@agentpath/contracts";
import { conditionallySkipped, disabledState, plainText } from "@agentpath/core/gate";
import type { DisabledState, ReadTests } from "@agentpath/core/gate";
import { ledgerSummary, writeSummary } from "./change-summaries.js";
import { git } from "./git.js";
import { CONFIG_FILE, GitUsageError, isSelectedTestFile, isTestFile, JSX_TEST_FILE, MISSING_FILE, PLAYWRIGHT_IMPORT, readSide, resolveCommit, stripComments, TEST_FILE, testMatchPathspecs, testMatchScopes, usesOtherRunnerSource } from "./test-source.js";

const MAX_TEST_FILES = 2000;
const MAX_HISTORY_COMMITS = 2000;
const MAX_HISTORY_READS = 6000;
const MAX_LISTED = 5000;
const MAX_TITLE_PARTS = 64;
const DAY = 24 * 60 * 60 * 1000;
const TEST_PATHSPECS = ["spec", "test"].flatMap((kind) => ["ts", "mts", "cts", "js", "mjs", "cjs"].map((ext) => `:(glob)**/*.${kind}.${ext}`));

class LedgerUsageError extends GitUsageError {}

const SHA = /^[0-9a-f]{40,64}$/;
const TEXT_LIMIT = 2000;
const clip = (text: string) => { const plain = plainText(text); return plain.length > TEXT_LIMIT ? `${plain.slice(0, TEXT_LIMIT - 1)}…` : plain; };

interface LogEntry { commit: string; files: string[] }

/**
 * `git log --format=%x1e%H --name-only -z`: each record is "\x1e<sha>\0" and then NUL-separated paths. The log carries
 * no commit text, so a message cannot forge a record; a record whose commit is not a full hexadecimal id is counted as bad.
 */
function parseLog(output: string): { entries: LogEntry[]; bad: number } {
  const entries: LogEntry[] = [];
  let bad = 0;
  for (const record of output.split("\x1e")) {
    if (!record.trim()) continue;
    const [commit, ...files] = record.split("\0");
    if (!SHA.test(commit ?? "")) { bad++; continue; }
    entries.push({ commit: commit!, files: files.map((file) => file.replace(/^\n/, "")).filter(Boolean) });
  }
  return { entries, bad };
}

/** A bot author, or a co-author trailer with a bot or noreply address. */
const AUTOMATED = (author: string, body: string) => /\[bot\]/.test(author) || /^co-authored-by:.*(\[bot\]@|<noreply@)/im.test(body);
const FLAKY = /flak(y|e|ey|iness)\b/i;
const MAX_MERGED_MESSAGES = 50;

/**
 * Reads one validated commit's facts. For a merge on the first-parent history, flakiness and automation are read from
 * the merge's own message and those of the commits it merged (at most 50), whose messages say what the change did.
 */
async function readCommit(root: string, commit: string): Promise<LedgerCommit & { parent?: string }> {
  const [date = "", parents = "", author = "", ...body] = (await git(root, ["show", "-s", "-z", "--format=%cI%x00%P%x00%an <%ae>%x00%B", commit])).split("\0");
  const message = body.join("\n");
  const [parent, ...others] = parents.split(" ").filter((id) => SHA.test(id));
  let automated = AUTOMATED(author, message);
  let saysFlaky = FLAKY.test(message);
  if (others.length && parent) {
    const merged = await git(root, ["log", `--max-count=${MAX_MERGED_MESSAGES}`, "--format=%x01%an <%ae>%n%B", commit, `^${parent}`, "--"]).catch(() => "");
    for (const part of merged.split("\x01")) {
      const [mergedAuthor = "", ...mergedBody] = part.split("\n");
      automated ||= AUTOMATED(mergedAuthor, mergedBody.join("\n"));
      saysFlaky ||= FLAKY.test(mergedBody.join("\n"));
    }
  }
  return {
    commit, date: date.trim(), subject: plainText(message.split("\n", 1)[0] ?? "").trim().slice(0, 300), automated, saysFlaky,
    ...(parent ? { parent } : {}),
  };
}

const titleKey = (title: string[]) => title.join("\u0000");

interface FileState { disabled: Map<string, DisabledState>; /** title key to body hash */ present: Map<string, string> }
const EMPTY: FileState = { disabled: new Map(), present: new Map() };

function disabledMap(read: ReadTests): FileState {
  const disabled = new Map<string, DisabledState>();
  const present = new Map<string, string>();
  for (const test of read.tests) {
    if (!test.ownModifiers) continue; // a hook
    const key = titleKey(test.title);
    present.set(key, test.bodyHash);
    const state = disabledState(test);
    if (state) disabled.set(key, state);
  }
  return { disabled, present };
}

/** Pairs tests that left and arrived in one commit with the same body, when each body hash is unique on both sides. */
function renamedTests(was: FileState, now: FileState): Map<string, string> {
  const gone = new Map<string, string[]>();
  const arrived = new Map<string, string[]>();
  for (const [key, hash] of was.present) if (!now.present.has(key)) gone.set(hash, [...(gone.get(hash) ?? []), key]);
  for (const [key, hash] of now.present) if (!was.present.has(key)) arrived.set(hash, [...(arrived.get(hash) ?? []), key]);
  const pairs = new Map<string, string>();
  for (const [hash, keys] of gone) {
    const targets = arrived.get(hash);
    if (keys.length === 1 && targets?.length === 1) pairs.set(keys[0]!, targets[0]!);
  }
  return pairs;
}

/** `git diff-tree -z --name-status --diff-filter=R` records: "R100\0old\0new\0", as new path to old path. */
function renamesIn(output: string): Map<string, string> {
  const fields = output.split("\0");
  const renames = new Map<string, string>();
  for (let index = 0; index + 2 < fields.length; index += 3) if (fields[index]?.startsWith("R")) renames.set(fields[index + 2]!, fields[index + 1]!);
  return renames;
}

const E2E_DIR = /playwright|e2e/i;
/** A directory named for end-to-end tests: its name starts or ends with "e2e" or "playwright". */
const E2E_NAME = /^(e2e|playwright)|(e2e|playwright)$/i;

/** The shallowest directories below `base` whose name is E2E_NAME and that hold a test file. */
function e2eDirs(tree: readonly string[], base: string): string[] {
  const found = new Set<string>();
  for (const path of tree) {
    if (!TEST_FILE.test(path) || !under(path, base) || path.split("/").includes("node_modules")) continue;
    const parts = path.split("/").slice(0, -1);
    const start = base ? base.split("/").length : 0;
    const index = parts.findIndex((part, position) => position >= start && E2E_NAME.test(part));
    if (index >= 0) found.add(parts.slice(0, index + 1).join("/"));
  }
  return [...found].filter((dir) => ![...found].some((other) => other !== dir && under(dir, other)));
}
const under = (path: string, dir: string) => dir === "" || path.startsWith(`${dir}/`);

/**
 * The Playwright suites at head: for each playwright.config.*, its testDir when the configuration writes it as a
 * plain string literal, else the configuration's own directory (Playwright's default). The configuration is read
 * as text, never run.
 */
async function suiteDirs(root: string, head: string, tree: readonly string[], unreadable: LedgerReport["unreadable"]): Promise<string[]> {
  const dirs = new Set<string>();
  for (const config of tree.filter((path) => CONFIG_FILE.test(path) && !path.split("/").includes("node_modules"))) {
    const configDir = posix.dirname(config) === "." ? "" : posix.dirname(config);
    // Comments are dropped so a commented-out testDir does not count. Strings holding "//" are rare in a configuration.
    const source = stripComments(await git(root, ["cat-file", "blob", `${head}:${config}`]).catch(() => ""));
    const all = [...source.matchAll(/\btestDir\s*:/g)].length;
    const literals = [...source.matchAll(/\btestDir\s*:\s*(['"])([^'"`${}\\\n]*)\1/g)].map((match) => match[2]!);
    for (const literal of literals) {
      const dir = posix.normalize(posix.join(configDir || ".", literal)).replace(/\/$/, "");
      if (!dir.startsWith("..")) dirs.add(dir === "." ? "" : dir);
    }
    if (all > literals.length || !all) {
      // No testDir, or one that is not a literal: Playwright's default is the configuration's directory. When a
      // testDir is computed, read only the directories below it named for end-to-end tests, if there are any, so a
      // repository's unit tests are not read as Playwright tests.
      const named = all > literals.length ? e2eDirs(tree, configDir) : [];
      for (const dir of named.length ? named : [configDir]) dirs.add(dir);
      if (all > literals.length) unreadable.push({ path: clip(config), reason: `A testDir that is not a plain string literal; read ${named.length ? `the directories named for end-to-end tests below ${configDir || "the root"}` : `${configDir || "the root"}`} instead.` });
    }
  }
  return [...dirs].sort();
}

/**
 * The directory of a test file's suite: the deepest suite directory that holds it, or else the file's first
 * directory. Changes outside it, other than test files, configuration, Markdown and .github/, count as product changes.
 */
function suiteRoot(path: string, suites: readonly string[]): string {
  const suite = suites.filter((dir) => dir && under(path, dir)).sort((a, b) => b.length - a.length)[0];
  if (suite) return suite;
  // A path the suite has since moved from: up to its first directory named for end-to-end tests.
  const parts = path.split("/").slice(0, -1);
  const named = parts.findIndex((part) => E2E_DIR.test(part));
  if (named >= 0) return parts.slice(0, named + 1).join("/");
  return parts[0] ?? "";
}

/**
 * Whether a test file outside today's suites is a Playwright test: it sits in a directory named for Playwright, a
 * module specifier names Playwright ("@playwright/test", "./helpers/playwright"), or a callback takes Playwright's
 * fixtures (`async ({ page }) =>`), as a test importing the project's own "./fixtures" does.
 */
/** Whether a file imports another test runner and no Playwright module. */
async function usesOtherRunner(root: string, commit: string, path: string): Promise<boolean> {
  const source = await git(root, ["cat-file", "blob", `${commit}:${path}`]).catch(() => "");
  return usesOtherRunnerSource(source);
}


async function looksLikePlaywright(root: string, commit: string, path: string): Promise<boolean> {
  if (path.split("/").slice(0, -1).some((part) => /playwright/i.test(part))) return true;
  const source = await git(root, ["cat-file", "blob", `${commit}:${path}`]).catch(() => "");
  return PLAYWRIGHT_IMPORT.test(source)
    || /\(\s*\{[^}()]*\b(?:page|context|browser)\b[^}()]*\}[^)]*\)\s*=>/.test(source);
}

const isProductFile = (file: string, root: string, isTest: (path: string) => boolean) => !(root && file.startsWith(`${root}/`)) && !isTest(file) && !JSX_TEST_FILE.test(file)
  && !CONFIG_FILE.test(file) && !/\.md$/i.test(file) && !file.startsWith(".github/");

export interface LedgerOptions { head?: string; days?: number; paths?: string[] }

export async function ledgerRepository(cwd: string, options: LedgerOptions = {}): Promise<LedgerReport> {
  let root: string;
  try {
    root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    throw new LedgerUsageError("ledger must run inside a git repository.");
  }
  const head = await resolveCommit(root, options.head ?? "HEAD", "--head");
  const headDate = (await git(root, ["show", "-s", "--format=%cI", head])).trim();
  const since = new Date(Date.parse(headDate) - (options.days ?? 365) * DAY).toISOString();
  const scoped = (options.paths ?? []).map((path) => `:(top,literal)${posix.normalize(posix.join(posix.relative(root, cwd) || ".", path))}`);
  const unreadable: LedgerReport["unreadable"] = [];

  // The commits at a shallow clone's boundary: git shows them without their parents, as if they added every file.
  let boundary = new Set<string>();
  if ((await git(root, ["rev-parse", "--is-shallow-repository"])).trim() === "true") {
    const shallowFile = (await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"])).trim();
    boundary = new Set((await readFile(shallowFile, "utf8").catch(() => "")).split("\n").map((line) => line.trim()).filter(Boolean));
    unreadable.push({ path: ".", reason: "History: this is a shallow clone, so commits before its oldest one are not known. Fetch the full history (git fetch --unshallow, or fetch-depth: 0 in CI)." });
  }
  const fullTree = (await git(root, ["ls-tree", "-r", "-z", "--name-only", head])).split("\0").filter(Boolean);
  const suites = await suiteDirs(root, head, fullTree, unreadable);
  // A testMatch that can be applied selects other names, or fewer files; one that cannot, and may select other names, is listed as unreadable.
  const scopes = await testMatchScopes(root, head, fullTree);
  for (const scope of scopes.filter((entry) => entry.kind === "unapplied" && !entry.defaultNames)) {
    unreadable.push({ path: clip(scope.config), reason: "A testMatch the ledger does not apply: it reads only test files named with .spec. or .test., so tests named otherwise are not read." });
  }
  const isTest = (path: string) => isSelectedTestFile(path, scopes);
  const pathspecs = [...TEST_PATHSPECS, ...testMatchPathspecs(scopes)];
  const tree = scoped.length ? (await git(root, ["ls-tree", "-r", "-z", "--name-only", head, "--", ...scoped])).split("\0").filter(Boolean) : fullTree;
  // Without paths, only test files inside a Playwright suite are read, when the repository has a playwright.config.*.
  const inScope = (path: string) => isTest(path) && !path.split("/").includes("node_modules") && (scoped.length > 0 || !suites.length || suites.some((dir) => under(path, dir)));
  // Without paths, a file that imports another test runner and no Playwright module is left out, as audit lists it apart:
  // unit tests inside a suite's directory, or under a testDir every project overrides (API specs run by another
  // runner). Paths given are read whatever they hold.
  const testFiles: string[] = [];
  for (const path of tree.filter(inScope)) {
    if (scoped.length || testFiles.length > MAX_TEST_FILES || !(await usesOtherRunner(root, head, path))) testFiles.push(path);
  }
  // History also reads paths a suite has moved from: a test file under a directory named for end-to-end tests.
  // A testMatch narrows only today's files: history keeps every test name, as files are renamed (a .test.js that became
  // .test.ts), and a re-enable outside today's suites must still look like Playwright.
  const isNamedTest = (path: string) => isTestFile(path, scopes);
  const inHistoryScope = (path: string) => inScope(path) || (!path.split("/").includes("node_modules") && isNamedTest(path)
    && (scoped.length > 0 || !suites.length || suites.some((dir) => under(path, dir)) || path.split("/").slice(0, -1).some((part) => E2E_DIR.test(part))));

  // Turned off at head.
  const atHead: { path: string; line: number; title: string[]; state: DisabledState }[] = [];
  let tests = 0;
  let conditional = 0;
  for (const path of testFiles.slice(0, MAX_TEST_FILES)) {
    const read = await readSide(root, head, path);
    if (typeof read === "string") { unreadable.push({ path: clip(path), reason: read }); continue; }
    for (const line of read.unreadableTests) unreadable.push({ path: clip(path), reason: `line ${line}: a test or describe title that is not a literal string` });
    for (const test of read.tests) {
      if (!test.ownModifiers) continue;
      tests++;
      if (conditionallySkipped(test)) conditional++;
      const state = disabledState(test);
      if (!state) continue;
      if (test.title.length > MAX_TITLE_PARTS) { unreadable.push({ path: clip(path), reason: `line ${test.line}: nested more than ${MAX_TITLE_PARTS} levels deep` }); continue; }
      atHead.push({ path, line: test.line, title: test.title, state });
    }
  }
  if (testFiles.length > MAX_TEST_FILES) unreadable.push({ path: ".", reason: `Not read: ${testFiles.length - MAX_TEST_FILES} test files past the first ${MAX_TEST_FILES}.` });

  // History: first-parent commits that change a skip, fixme or fail line in a test file.
  const log = await git(root, [
    "log", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--no-ext-diff", "--no-textconv",
    `--max-count=${MAX_HISTORY_COMMITS + 1}`, "-G", String.raw`\.(skip|fixme|fail)([^A-Za-z0-9_$]|$)`, // ERE without \b, which macOS's regex library lacks
    "--format=%x1e%H", "--name-only", "-z", head, "--", ...(scoped.length ? scoped : pathspecs),
  ]).catch(() => { throw new LedgerUsageError("git could not read the history. In a shallow clone, fetch the full history first (git fetch --unshallow, or fetch-depth: 0 in CI)."); });
  const parsed = parseLog(log);
  if (parsed.bad) unreadable.push({ path: ".", reason: `History: ${parsed.bad} log record${parsed.bad === 1 ? "" : "s"} could not be read.` });
  // Newest first: past a limit, the oldest commits are the ones dropped, so recent turn-offs stay known.
  const history: LogEntry[] = [];
  let reads = 0;
  for (const entry of parsed.entries) {
    const files = entry.files.filter(inHistoryScope);
    if (!files.length) continue;
    if (history.length >= MAX_HISTORY_COMMITS || reads + files.length * 2 > MAX_HISTORY_READS) {
      unreadable.push({ path: ".", reason: `History: read back to ${history.at(-1)?.commit.slice(0, 12) ?? "the head"} only (at most ${MAX_HISTORY_COMMITS} commits and ${MAX_HISTORY_READS} file reads); older turning-off commits are not known.` });
      break;
    }
    reads += files.length * 2;
    history.push({ commit: entry.commit, files });
  }
  history.reverse();

  const lastOff = new Map<string, { commit: LedgerCommit; how: DisabledState["how"]; appeared: boolean }>();
  const reenabled: ReenabledTest[] = [];
  for (const { commit: id, files } of history) {
    // A boundary commit's diff is unknown: the tests it seems to add were there before it, so they get no turning-off commit.
    if (boundary.has(id)) continue;
    const { parent, ...info } = await readCommit(root, id);
    const raw = { ...info, commit: id };
    let productFiles: number | undefined;
    let renames: Map<string, string> | undefined;
    for (const path of files) {
      reads += 2;
      let before = parent ? await readSide(root, parent, path) : MISSING_FILE;
      const after = await readSide(root, raw.commit, path);
      // A deleted file, or a side that cannot be read, gives no transitions: nothing is guessed.
      if (typeof after === "string" || (typeof before === "string" && before !== MISSING_FILE)) continue;
      if (before === MISSING_FILE && parent) {
        // A moved file keeps its tests' history: compare with the old path and carry its open turn-offs over.
        renames ??= renamesIn(await git(root, ["diff-tree", "-r", "-z", "-M", "--name-status", "--diff-filter=R", "--no-commit-id", parent, raw.commit]));
        const from = renames.get(path);
        if (from) {
          before = await readSide(root, parent, from);
          if (typeof before === "string") continue;
          for (const [key, value] of [...lastOff]) {
            if (!key.startsWith(`${from}\u0001`)) continue;
            lastOff.delete(key);
            lastOff.set(`${path}${key.slice(from.length)}`, value);
          }
        }
      }
      const was = typeof before === "string" ? EMPTY : disabledMap(before);
      const now = disabledMap(after);
      // A renamed test (its title or a describe title changed) keeps its history when its body is token-for-token identical.
      const renamedTo = renamedTests(was, now);
      for (const [from, to] of renamedTo) {
        const off = lastOff.get(`${path}\u0001${from}`);
        if (!off) continue;
        lastOff.delete(`${path}\u0001${from}`);
        lastOff.set(`${path}\u0001${to}`, off);
      }
      const renamedFrom = new Map([...renamedTo].map(([from, to]) => [to, from]));
      for (const [key, state] of now.disabled) {
        const previous = was.present.has(key) ? key : renamedFrom.get(key);
        if (previous !== undefined && was.disabled.has(previous)) continue;
        // A test that first appears here already off (a new file or test, or a rename with a changed body) was added
        // by this commit, which need not be the one that turned it off.
        lastOff.set(`${path}\u0001${key}`, { commit: raw, how: state.how, appeared: previous === undefined });
      }
      for (const old of was.disabled.keys()) {
        const key = now.present.has(old) ? old : renamedTo.get(old);
        if (key === undefined || now.disabled.has(key)) continue;
        const off = lastOff.get(`${path}\u0001${key}`);
        lastOff.delete(`${path}\u0001${key}`);
        if (!off || Date.parse(raw.date) < Date.parse(since)) continue;
        const title = key.split("\u0000");
        if (title.length > MAX_TITLE_PARTS) continue;
        // A path outside today's suites entered history only by its directory name: list it only when it looks like a
        // Playwright test, so other end-to-end tests (an API suite in an "e2e-api" folder) are left out.
        if (!inScope(path) && !(await looksLikePlaywright(root, raw.commit, path))) continue;
        if (!scoped.length && await usesOtherRunner(root, raw.commit, path)) continue;
        if (productFiles === undefined) {
          const changed = (await git(root, ["diff-tree", "--no-commit-id", "-r", "-z", "--name-only", "--no-renames", ...(parent ? [parent] : ["--root"]), raw.commit])).split("\0").filter(Boolean);
          productFiles = changed.filter((file) => isProductFile(file, suiteRoot(path, suites), isNamedTest)).length;
        }
        reenabled.push({
          path: clip(path), title: title.map(clip), how: off.how, disabled: off.commit, ...(off.appeared ? { disabledAppeared: true } : {}), enabled: raw,
          days: Math.max(0, Math.floor((Date.parse(raw.date) - Date.parse(off.commit.date)) / DAY)), productFiles,
        });
      }
    }
  }
  const disabled: DisabledTest[] = atHead.map(({ path, line, title, state }) => {
    const off = lastOff.get(`${path}\u0001${titleKey(title)}`);
    return {
      path: clip(path), line, title: title.map(clip), how: state.how, scope: state.scope,
      ...(off ? { since: off.commit, ageDays: Math.max(0, Math.floor((Date.parse(headDate) - Date.parse(off.commit.date)) / DAY)), ...(off.appeared ? { appearedOff: true } : {}) } : {}),
    };
  }).sort((a, b) => (b.ageDays ?? Infinity) - (a.ageDays ?? Infinity) || a.path.localeCompare(b.path) || a.line - b.line);
  reenabled.sort((a, b) => a.enabled.date.localeCompare(b.enabled.date));

  const report: LedgerReport = {
    schemaVersion: 1,
    head,
    since,
    suites: scoped.length ? [] : suites.map(plainText).slice(0, 200),
    disabled: disabled.slice(0, MAX_LISTED),
    reenabled: reenabled.slice(0, MAX_LISTED),
    unreadable: unreadable.slice(0, MAX_LISTED),
    totals: {
      testFiles: testFiles.length,
      tests,
      disabled: disabled.length,
      conditional,
      // A commit that only added a test already off may not be the one that turned it off, so it says nothing about why.
      disabledSaysFlaky: disabled.filter((test) => test.since?.saysFlaky && !test.appearedOff).length,
      disabledAutomated: disabled.filter((test) => test.since?.automated && !test.appearedOff).length,
      disabledSinceUnknown: disabled.filter((test) => !test.since).length,
      disabledAppearedOff: disabled.filter((test) => test.appearedOff).length,
      reenabled: reenabled.length,
      reenabledWithProduct: reenabled.filter((test) => test.productFiles > 0).length,
      unreadable: unreadable.length,
    },
  };
  return ledgerReportSchema.parse(report);
}

const quoteTitle = (title: string[]) => title.map((part) => JSON.stringify(part)).join(" > ");
const commitText = (commit: LedgerCommit) => `${commit.commit.slice(0, 12)} ${commit.date.slice(0, 10)} ${JSON.stringify(commit.subject)}${commit.saysFlaky ? " [says flaky]" : ""}${commit.automated ? " [bot or agent]" : ""}`;
const HOW = { skip: "skipped", fixme: "fixme", fail: "expected to fail" } as const;

function commonPrefix(titles: string[][]): string[] {
  const first = titles[0]!;
  let length = first.length;
  for (const title of titles) {
    let index = 0;
    while (index < length && index < title.length && title[index] === first[index]) index++;
    length = index;
  }
  return first.slice(0, length);
}

/** Entries that one commit turned off (or on) together in one file, such as every test of a skipped group, print as one. */
function grouped<T>(entries: readonly T[], key: (entry: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const id = key(entry);
    groups.set(id, [...(groups.get(id) ?? []), entry]);
  }
  return [...groups.values()];
}

const testsLabel = (titles: string[][]) => {
  if (titles.length === 1) return quoteTitle(titles[0]!);
  const prefix = commonPrefix(titles);
  return `${titles.length} tests${prefix.length ? ` in ${quoteTitle(prefix)}` : ""}`;
};
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The text report: turned-off tests oldest first, then tests turned back on inside the window. */
export function formatLedger(report: LedgerReport): string[] {
  const { totals } = report;
  const lines = [`Turned-off Playwright tests at ${report.head.slice(0, 12)}: ${totals.disabled} of ${totals.tests} tests in ${plural(totals.testFiles, "test file")}${report.suites.length ? ` under ${report.suites.map((dir) => `${dir || "."}/`).join(", ")}` : ""}.`];
  lines.push(`  Turning-off commit: ${totals.disabledSaysFlaky} say flaky, ${totals.disabledAutomated} from a bot or agent, ${totals.disabledSinceUnknown} not in the history read${totals.disabledAppearedOff ? `, ${totals.disabledAppearedOff} added already off (not counted as flaky or bot)` : ""}. ${totals.conditional} more ${totals.conditional === 1 ? "test is" : "tests are"} skipped only under a condition.`, "");
  if (report.disabled.length) {
    lines.push(`Turned off (${totals.disabled}), oldest first`);
    for (const group of grouped(report.disabled, (test) => [test.path, test.how, test.scope, test.since?.commit ?? "", test.scope === "test" ? test.line : ""].join("\u0001"))) {
      const test = group[0]!;
      lines.push(`  ${test.path}:${test.line}  ${testsLabel(group.map((entry) => entry.title))}`);
      const age = test.ageDays === undefined ? "since an unknown commit" : plural(test.ageDays, "day");
      lines.push(`    ${HOW[test.how]}${test.scope === "group" ? " (by its group)" : ""} · ${age}${test.since ? ` · ${commitText(test.since)}${test.appearedOff ? " (added already off; an earlier commit may have turned it off)" : ""}` : ""}`);
    }
    lines.push("");
  }
  if (report.reenabled.length) {
    const events = grouped(report.reenabled, (test) => [test.path, test.how, test.disabled.commit, test.enabled.commit].join("\u0001"));
    const withProduct = events.filter((group) => group[0]!.productFiles > 0).length;
    lines.push(`Turned off and back on since ${report.since.slice(0, 10)}: ${plural(totals.reenabled, "test")} in ${plural(events.length, "event")}; in ${withProduct} the commit that turned them back on also changed product files`);
    for (const group of events) {
      const test = group[0]!;
      lines.push(`  ${test.path}  ${testsLabel(group.map((entry) => entry.title))}: ${HOW[test.how]} for ${test.disabledAppeared ? "at least " : ""}${plural(test.days, "day")}`);
      lines.push(`    off · ${commitText(test.disabled)}${test.disabledAppeared ? " (added already off; an earlier commit may have turned it off)" : ""}`);
      lines.push(`    on  · ${commitText(test.enabled)}${test.productFiles ? ` · changed ${plural(test.productFiles, "product file")}` : ""}`);
    }
    lines.push("");
  }
  if (report.unreadable.length) {
    lines.push(`Not read (${totals.unreadable})`);
    for (const entry of report.unreadable.slice(0, 50)) lines.push(`  ${entry.path}: ${entry.reason}`);
    if (report.unreadable.length > 50) lines.push(`  … ${report.unreadable.length - 50} more in --json.`);
    lines.push("");
  }
  lines.push("This reads test source and first-parent history from git only: it ran nothing and cannot say whether a turned-off test hides a bug. A re-enable that changed product files is a fact about that commit, not proof that the skip hid a fault. Titles and commit messages are quoted from the repository and are untrusted.");
  return lines;
}

/** Exit codes: 0 report printed; 2 usage error. */
export async function ledgerCommand(args: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { head: { type: "string" }, days: { type: "string" }, json: { type: "boolean" }, summary: { type: "string" } } });
  } catch (error) {
    console.error(String((error as Error).message));
    return 2;
  }
  const { values, positionals } = parsed;
  const days = values.days === undefined ? 365 : Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > 3650) { console.error("--days is a whole number of days from 1 to 3650."); return 2; }
  let report: LedgerReport;
  try {
    report = await ledgerRepository(process.cwd(), { ...(values.head ? { head: values.head } : {}), days, paths: positionals });
  } catch (error) {
    if (error instanceof GitUsageError) { console.error(error.message); return 2; }
    throw error;
  }
  if (values.json) console.log(JSON.stringify({ untrusted: "repository-provided text", report }));
  else console.log(formatLedger(report).join("\n"));
  if (values.summary) await writeSummary(values.summary, ledgerSummary(report));
  return 0;
}
