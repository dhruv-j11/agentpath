
/**
 * Where a changed test's new values appear in a pull request's product changes. This is evidence for a reviewer, never
 * a verdict: a wrong value written into the product as a literal (a typo, an untranslated key) matches as well as an
 * intended rename, and a value the product computes matches nothing. No exit code depends on it.
 */

/** One hunk of a product file's diff, read with no context lines: the lines it removed and the lines it added. */
export interface ProductHunk { path: string; removed: string[]; added: Array<{ line: number; text: string }> }

/**
 * Reads `git diff -U0 --src-prefix=a/ --dst-prefix=b/` output. A file whose header git quoted (a name with unusual
 * characters) keeps the quoted name. Binary files have no hunks.
 */
export function parseUnifiedDiff(text: string): ProductHunk[] {
  const hunks: ProductHunk[] = [];
  let oldPath = "";
  let path = "";
  let current: ProductHunk | undefined;
  let next = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) { current = undefined; oldPath = ""; path = ""; continue; }
    if (!current && raw.startsWith("--- ")) { oldPath = raw === "--- /dev/null" ? "" : raw.slice(4).replace(/^"?a\//, "").replace(/"$/, ""); continue; }
    if (!current && raw.startsWith("+++ ")) { path = raw === "+++ /dev/null" ? oldPath : raw.slice(4).replace(/^"?b\//, "").replace(/"$/, ""); continue; }
    if (raw.startsWith("@@ ")) {
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (!header || !path) { current = undefined; continue; }
      next = Number(header[1]);
      current = { path, removed: [], added: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("-")) current.removed.push(raw.slice(1));
    else if (raw.startsWith("+")) current.added.push({ line: next++, text: raw.slice(1) });
  }
  return hunks;
}

const WORD = /[\p{L}\p{N}_]/u;
/** The words of a value: runs of letters, digits and underscores. */
function words(value: string): string[] {
  const found: string[] = [];
  let word = "";
  for (const char of value) {
    if (WORD.test(char)) word += char;
    else if (word) { found.push(word); word = ""; }
  }
  if (word) found.push(word);
  return found;
}
/** Whether `word` occurs in `text` as a whole word. Repository text is searched as text, never as a pattern. */
function hasWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    const before = [...text.slice(Math.max(0, at - 2), at)].at(-1);
    const after = [...text.slice(at + word.length, at + word.length + 2)][0];
    if ((before === undefined || !WORD.test(before)) && (after === undefined || !WORD.test(after))) return true;
  }
  return false;
}
/** A value long and specific enough to look for as a whole: three or more characters with a letter, or four or more. */
const specific = (value: string) => (value.length >= 3 && /\p{L}/u.test(value)) || value.length >= 4;

export type ProductMatch =
  | { match: "literal" | "pieces"; path: string; line: number }
  | { match: "none" }
  | { match: "no-literal" };

/**
 * Where the product changes hold a test's new values. "literal": every new value is on an added product line.
 * "pieces": for some value only the words that changed are, on an added line of a hunk that also removed a word of
 * the old value (or, when no old word went away, its specific new words on one added line). "none": some new value is on no changed product
 * line, whole or in part. "no-literal": the test's new values are not written as literals.
 */
export function matchProductValues(values: { removed: string[]; added: string[] }, hunks: readonly ProductHunk[]): ProductMatch {
  if (!values.added.length) return { match: "no-literal" };
  const oldWords = new Set(values.removed.flatMap(words));
  let first: { path: string; line: number } | undefined;
  let pieces = false;
  for (const value of values.added) {
    let where: { path: string; line: number } | undefined;
    if (specific(value)) {
      for (const hunk of hunks) {
        const line = hunk.added.find((entry) => entry.text.includes(value));
        if (line) { where = { path: hunk.path, line: line.line }; break; }
      }
    }
    if (!where) {
      const fresh = [...new Set(words(value).filter((word) => !oldWords.has(word)))];
      const gone = [...oldWords].filter((word) => !words(value).includes(word));
      if (fresh.length) {
        for (const hunk of hunks) {
          if (gone.length) {
            if (!hunk.removed.some((text) => gone.some((word) => hasWord(text, word)))) continue;
            const lines = fresh.map((word) => hunk.added.find((entry) => hasWord(entry.text, word)));
            if (lines.every(Boolean)) { where = { path: hunk.path, line: lines[0]!.line }; break; }
          } else {
            // With no old word gone, short new words ("in", "2") are too common to look for: the specific ones are.
            const telling = fresh.filter((word) => specific(word));
            if (!telling.length) break;
            const line = hunk.added.find((entry) => telling.every((word) => hasWord(entry.text, word)));
            if (line) { where = { path: hunk.path, line: line.line }; break; }
          }
        }
      }
      if (where) pieces = true;
    }
    if (!where) return { match: "none" };
    first ??= where;
  }
  return { match: pieces ? "pieces" : "literal", ...first! };
}
