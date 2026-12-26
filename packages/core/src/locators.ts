import { NEAR_MATCH_LIMIT, semanticRoleSchema } from "@agentpath/contracts";
import type { InspectionLocator, NearMatch, Observation, SemanticRole } from "@agentpath/contracts";
import { errors } from "playwright";
import type { Locator, Page } from "playwright";
import { ambiguousTarget, missingTarget } from "./diagnostics.js";
import type { Deadline } from "./timing.js";
import { visibleTextMatches } from "./evidence.js";

export function semanticLocator(page: Page, target: InspectionLocator): Locator {
  if (target.by === "label") return page.getByLabel(target.label, { exact: true });
  // A role without a name means the only element with that role. Uniqueness is still enforced by callers.
  return target.name === undefined ? page.getByRole(target.role) : page.getByRole(target.role, { name: target.name, exact: true });
}

export async function locateUnique(
  locator: Locator,
  deadline: Deadline,
  describeMissing: () => Promise<Observation>,
): Promise<void> {
  let observedMissing = false;
  try {
    do {
      const count = await deadline.observe(() => locator.count());
      if (count === 1) return;
      if (count > 1) throw ambiguousTarget(count);
      observedMissing = true;
    } while (await deadline.pause());
  } catch (error) {
    if (!(error instanceof errors.TimeoutError) || !observedMissing) throw error;
  }
  const observation = await describeMissing();
  if (observation.matchCount !== undefined && observation.matchCount !== 0) {
    if (observation.matchCount > 1) throw ambiguousTarget(observation.matchCount);
    throw new errors.TimeoutError("Target appeared after the operation deadline");
  }
  throw missingTarget({ ...observation, matchCount: 0 });
}

export async function observeTarget(
  page: Page, target: InspectionLocator, deadline: Deadline, editable = false, nearMatchDeadline?: Deadline,
): Promise<Observation> {
  const locator = semanticLocator(page, target);
  const observation: Observation = {};
  try {
    observation.matchCount = await deadline.observe(() => locator.count());
    if (target.by === "role") {
      observation.role = target.role;
      if (observation.matchCount === 0 && target.name !== undefined) {
        observation.roleCandidateCount = await deadline.observe(() => page.getByRole(target.role).count());
        observation.unnamedRoleCandidateCount = await deadline.observe(() =>
          page.getByRole(target.role, { name: "", exact: true }).count());
      }
    }
    if (observation.matchCount === 1) {
      observation.visible = await deadline.observe(() => locator.isVisible());
      observation.enabled = await deadline.observe(() => locator.isEnabled({ timeout: deadline.remaining() }));
      if (editable) observation.editable = await deadline.observe(() => locator.isEditable({ timeout: deadline.remaining() }));
    }
  } catch {
    // Keep only the evidence that was actually observed.
  }
  const frames = embeddedFrameCount(page);
  if (observation.matchCount === 0 && frames > 0) observation.embeddedFrames = frames;
  if (observation.matchCount === 0 && nearMatchDeadline) {
    try {
      const snapshot = await nearMatchDeadline.observe(() => page.locator("body").ariaSnapshot({ timeout: nearMatchDeadline.remaining() }));
      let nearMatches = findNearMatches(target, snapshotTargets(snapshot));
      if (target.by === "role" && target.name !== undefined && nearMatches.length < NEAR_MATCH_LIMIT) {
        // visible text equal to the requested name, under a different accessible name.
        const shown = await visibleTextMatches(page, target.role, target.name, nearMatchDeadline);
        nearMatches = [...shown.map((entry) => ({ ...entry, relation: "visible-text-matches" as const })),
          ...nearMatches.filter((match) => !shown.some((entry) => entry.role === match.role && entry.name === match.name))].slice(0, NEAR_MATCH_LIMIT);
      }
      if (nearMatches.length) observation.nearMatches = nearMatches;
    } catch {
      // Near matches are optional context. A slow or closing page simply records none.
    }
  }
  return observation;
}

/** Child frames of the page, including nested ones. Targets inside them are never searched. */
export function embeddedFrameCount(page: Page): number {
  try {
    return page.isClosed() ? 0 : Math.min(Math.max(page.frames().length - 1, 0), 10_000);
  } catch {
    return 0;
  }
}

const roles = new Set<string>(semanticRoleSchema.options);
export const NAME_LIMIT = 160;

/**
 * Elements with a targetable role in a Playwright aria snapshot, in document order. `name` is page-controlled
 * text with control and format characters removed; it is undefined when the accessible name is empty.
 */
export function snapshotRoleEntries(snapshot: string): { role: SemanticRole; name?: string }[] {
  const entries: { role: SemanticRole; name?: string }[] = [];
  for (const raw of snapshot.split("\n")) {
    let line = raw.trim();
    if (!line.startsWith("- ")) continue;
    line = line.slice(2);
    // YAML quotes an entry that contains a colon: 'link "The Internet: home"':
    if (line.startsWith("'")) {
      const end = line.lastIndexOf("'");
      if (end <= 0) continue;
      line = line.slice(1, end).replaceAll("''", "'");
    }
    const match = /^([a-z]+)(?: ("(?:[^"\\]|\\.)*"))?(?=$|:| \[)/.exec(line);
    if (!match || !roles.has(match[1]!)) continue;
    const role = match[1] as SemanticRole;
    if (match[2] === undefined) {
      entries.push({ role });
      continue;
    }
    let name: string;
    try { name = JSON.parse(match[2]) as string; } catch { continue; }
    // Page-controlled text: strip control characters before it reaches any output.
    name = name.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
    entries.push(name ? { role, name } : { role });
  }
  return entries;
}

/** Role and name pairs from a Playwright aria snapshot, limited to the roles a task can target. */
export function snapshotTargets(snapshot: string): { role: SemanticRole; name: string }[] {
  return snapshotRoleEntries(snapshot).flatMap(({ role, name }) =>
    name && name.length <= NAME_LIMIT ? [{ role, name }] : []);
}

const spaced = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const letters = (value: string) => spaced(value).replace(/[^\p{L}\p{N}]+/gu, "");

function distance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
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

function similar(a: string, b: string): boolean {
  const [x, y] = [letters(a), letters(b)];
  if (!x || !y) return false;
  const limit = Math.max(1, Math.floor(Math.max(x.length, y.length) * 0.25));
  if (distance(x, y, limit) <= limit) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 4 && short.length / long.length >= 0.4 && long.includes(short);
}

/**
 * Values on the page (placeholders, test ids, titles, alt texts, short texts) that resemble a missing one, closest
 * first: the same letters, then a similar spelling. Used by the Playwright fixture for locators that name a value
 * rather than a role or label; the same similarity rule as for names.
 */
export function similarValues(wanted: string, candidates: readonly string[], limit = NEAR_MATCH_LIMIT): { value: string; relation: "case-or-spacing" | "similar-name" }[] {
  const ranked: { value: string; relation: "case-or-spacing" | "similar-name"; rank: number; gap: number }[] = [];
  for (const value of new Set(candidates)) {
    if (value === wanted) continue;
    const relation = letters(value) === letters(wanted) ? "case-or-spacing" : similar(value, wanted) ? "similar-name" : undefined;
    if (!relation) continue;
    const [x, y] = [letters(value), letters(wanted)];
    ranked.push({ value, relation, rank: relation === "case-or-spacing" ? 0 : 1, gap: distance(x, y, Math.max(x.length, y.length)) });
  }
  return ranked.sort((a, b) => a.rank - b.rank || a.gap - b.gap).slice(0, limit).map(({ value, relation }) => ({ value, relation }));
}

/**
 * Targets on the page that resemble a missing one. They explain a likely authoring mismatch and are never
 * used to act: the step has already failed, and AgentPath still requires one exact match.
 */
export function findNearMatches(target: InspectionLocator, candidates: { role: SemanticRole; name: string }[]): NearMatch[] {
  const ranked: (NearMatch & { rank: number; gap: number })[] = [];
  const wanted = target.by === "role" ? target.name : target.label;
  if (wanted === undefined) return [];
  for (const candidate of candidates) {
    let relation: NearMatch["relation"] | undefined;
    let rank = 9;
    if (target.by === "label") {
      if (spaced(candidate.name) === spaced(wanted)) [relation, rank] = ["accessible-name-matches-label", 0];
      else if (similar(candidate.name, wanted)) [relation, rank] = ["similar-name", 2];
    } else if (candidate.role !== target.role) {
      if (candidate.name === wanted) [relation, rank] = ["same-name-other-role", 0];
      else if (letters(candidate.name) === letters(wanted)) [relation, rank] = ["same-name-other-role", 3];
    } else if (letters(candidate.name) === letters(wanted)) {
      [relation, rank] = ["case-or-spacing", 1];
    } else if (similar(candidate.name, wanted)) {
      [relation, rank] = ["similar-name", 2];
    }
    if (relation && !ranked.some((entry) => entry.role === candidate.role && entry.name === candidate.name)) {
      // Within a rank, closer names come first, so on a page of many similar records the one nearest the
      // requested name is recorded before the limit; page order breaks ties.
      const [x, y] = [letters(candidate.name), letters(wanted)];
      ranked.push({ ...candidate, relation, rank, gap: distance(x, y, Math.max(x.length, y.length)) });
    }
  }
  return ranked.sort((a, b) => a.rank - b.rank || a.gap - b.gap).slice(0, NEAR_MATCH_LIMIT).map(({ role, name, relation }) => ({ role, name, relation }));
}
