import { BLOCKED_HOST_LIMIT, INSPECTION_LIMITS, INSPECTION_VERSION, inspectionRequestSchema, pageInspectionSchema } from "@agentpath/contracts";
import type { InspectionMatch, Observation, PageInspection, SemanticRole } from "@agentpath/contracts";
import { chromium, errors } from "playwright";
import type { BrowserContext, BrowserServer } from "playwright";
import { reportUrl } from "./artifacts.js";
import { browserContextOptions, EgressSinkhole, launchGuardedBrowser, NavigationGuard } from "./browser.js";
import { navigationFailure } from "./diagnostics.js";
import { embeddedFrameCount, semanticLocator, snapshotRoleEntries } from "./locators.js";
import { Deadline } from "./timing.js";

export interface InspectOptions {
  signal?: AbortSignal;
  /** The whole inspection, including browser startup and cleanup. Defaults to 30 s. */
  timeoutMs?: number;
  /** Inspect as a phone: 390 × 844 with the same emulation as a task's `browser.mobile`. */
  mobile?: boolean;
}

/** Why a page could not be inspected. The message never includes raw browser errors. */
export class InspectionFailure extends Error {
  constructor(
    message: string,
    readonly observation: Observation = {},
    readonly blockedHosts: PageInspection["blockedHosts"] = [],
    readonly blockedHostsTruncated = false,
    readonly investigation?: string,
  ) {
    super(message);
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const NAVIGATION_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 3_000;
const CONFIRM_TIMEOUT_MS = 10_000;
/** Snapshots past this size are cut, and the target list is reported as truncated. */
const SNAPSHOT_CHARS = 2_000_000;
/** Form controls and label strings read from the page before deduplication. */
const CONTROL_SCAN = 500;
const VIEWPORT = { width: 1280, height: 800 };
const PHONE_VIEWPORT = { width: 390, height: 844 };

/** Removes control and format characters, collapses whitespace and bounds untrusted page text. */
function pageText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
}

const bounded = (text: string) => Array.from(text).slice(0, INSPECTION_LIMITS.text).join("").slice(0, INSPECTION_LIMITS.text);

/** Role and name pairs and unnamed role counts from an aria snapshot, bounded for output. */
export function summarizeSnapshot(snapshot: string) {
  const truncatedSnapshot = snapshot.length > SNAPSHOT_CHARS;
  // Drop the last, possibly partial, line of a cut snapshot.
  const source = truncatedSnapshot ? snapshot.slice(0, snapshot.lastIndexOf("\n", SNAPSHOT_CHARS)) : snapshot;
  const named = new Map<string, { role: SemanticRole; name: string }>();
  const unnamed = new Map<SemanticRole, number>();
  let more = false;
  for (const entry of snapshotRoleEntries(source)) {
    if (entry.name === undefined) {
      unnamed.set(entry.role, (unnamed.get(entry.role) ?? 0) + 1);
      continue;
    }
    const key = JSON.stringify([entry.role, entry.name]);
    if (named.has(key)) continue;
    if (named.size >= INSPECTION_LIMITS.targets) more = true;
    else named.set(key, { role: entry.role, name: entry.name });
  }
  return {
    targets: [...named.values()],
    targetsTruncated: more || truncatedSnapshot,
    unnamed: [...unnamed].map(([role, count]) => ({ role, count })),
  };
}

/** Distinct label texts for form controls, bounded and sanitized in Node whatever the page returned. */
export function summarizeLabels(raw: unknown): { labels: string[]; truncated: boolean } {
  const seen = new Set<string>();
  let truncated = false;
  const values = Array.isArray(raw) ? raw.slice(0, CONTROL_SCAN * 3) : [];
  if (Array.isArray(raw) && raw.length > CONTROL_SCAN * 3) truncated = true;
  for (const value of values) {
    if (typeof value !== "string") continue;
    const text = pageText(value.slice(0, 4_000));
    if (!text || seen.has(text)) continue;
    if (seen.size >= INSPECTION_LIMITS.labels) {
      truncated = true;
      break;
    }
    seen.add(text);
  }
  return { labels: [...seen], truncated };
}

function matchState(matches: number | undefined): InspectionMatch {
  return matches === undefined ? "unconfirmed" : matches === 1 ? "unique" : matches > 1 ? "ambiguous" : "not-matched";
}

/**
 * Lists the role and name pairs, unnamed roles and form labels a deterministic task can target on one page.
 * The browser runs behind the same per-run sinkhole and navigation guards as a run, performs no actions and
 * writes no run records. Everything returned is page-provided data, sanitized and bounded.
 */
export async function inspectPage(input: unknown, options: InspectOptions = {}): Promise<PageInspection> {
  const request = inspectionRequestSchema.parse(input);
  const signal = options.signal ?? new AbortController().signal;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = new Deadline(timeoutMs, signal);
  const guard = new NavigationGuard(request.allowedHosts);
  const sinkhole = new EgressSinkhole();
  let server: BrowserServer | undefined;
  let context: BrowserContext | undefined;

  const blocked = () => guard.blockedHosts(BLOCKED_HOST_LIMIT);
  const fail = (message: string, observation: Observation = {}, investigation?: string) => {
    const hosts = blocked();
    return new InspectionFailure(message, observation, hosts.hosts, hosts.truncated, investigation);
  };
  const refuse = (observation: Observation) => fail(navigationFailure(observation).details.observed, observation,
    observation.disallowedHost === undefined ? undefined
      : "If the page redirects to this host and you trust it, allow that host too or inspect it directly.");

  try {
    try {
      signal.throwIfAborted();
      server = await launchGuardedBrowser(request.allowedHosts, sinkhole, () => Math.min(10_000, deadline.remaining()));
      const browser = await chromium.connect({ wsEndpoint: server.wsEndpoint(), timeout: deadline.remaining() });
      context = await deadline.observe(() => browser.newContext(options.mobile ? browserContextOptions(PHONE_VIEWPORT, true) : browserContextOptions(VIEWPORT)));
      const activeContext = context;
      await deadline.observe(() => guard.install(activeContext));
    } catch (error) {
      if (signal.aborted || error instanceof errors.TimeoutError) throw error;
      throw fail("Chromium could not be started.", {}, "Run agentpath doctor. Install the managed browser with agentpath browser install.");
    }
    const page = await deadline.observe(() => context!.newPage());
    await deadline.observe(() => guard.installRedirectGuard(page));

    let status: number | undefined;
    try {
      const response = await deadline.observe(() => page.goto(request.url, {
        waitUntil: "domcontentloaded", timeout: Math.min(NAVIGATION_TIMEOUT_MS, deadline.remaining()),
      }));
      status = response?.status();
    } catch (error) {
      const violation = guard.check(page);
      if (violation) throw refuse(violation);
      if (signal.aborted) throw error;
      if (error instanceof errors.TimeoutError) throw fail(`The page did not load within ${Math.min(NAVIGATION_TIMEOUT_MS, timeoutMs)} ms.`, { errorKind: "timeout" });
      throw refuse({ errorKind: "navigation" });
    }
    const violation = guard.check(page);
    if (violation) throw refuse(violation);
    if (status !== undefined && status >= 400) throw refuse({ httpStatus: status });

    // Give scripted content a bounded chance to render. A page that keeps the network busy is inspected as it is.
    try {
      await deadline.observe(() => page.waitForLoadState("networkidle", { timeout: Math.min(SETTLE_TIMEOUT_MS, deadline.remaining()) }));
    } catch (error) {
      if (signal.aborted) throw error;
    }

    const snapshot = await deadline.observe(() => page.locator("body").ariaSnapshot({ timeout: deadline.remaining() }));
    const summary = summarizeSnapshot(snapshot);
    const rawLabels = await deadline.observe(() => page.locator("input:not([type=hidden]), select, textarea").evaluateAll((elements, limit) => {
      // Runs in the page. Its result is untrusted and is validated again in Node.
      const texts: string[] = [];
      const read = (value: string | null | undefined) => { if (value) texts.push(value.slice(0, 4_000)); };
      for (const element of elements.slice(0, limit)) {
        for (const label of Array.from((element as HTMLInputElement).labels ?? [])) read(label.textContent);
        const ids = element.getAttribute("aria-labelledby")?.split(/\s+/).filter(Boolean) ?? [];
        if (ids.length) read(ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
        read(element.getAttribute("aria-label"));
      }
      return texts;
    }, CONTROL_SCAN));
    const labelSummary = summarizeLabels(rawLabels);

    // Confirm every entry with the exact locator a run would use. Out of time, the rest stay unconfirmed.
    const confirm = new Deadline(Math.min(CONFIRM_TIMEOUT_MS, deadline.remaining()), signal);
    let confirming = true;
    const count = async (locator: () => ReturnType<typeof semanticLocator>): Promise<number | undefined> => {
      if (!confirming) return undefined;
      try {
        return await confirm.observe(() => locator().count());
      } catch (error) {
        if (signal.aborted) throw error;
        confirming = false;
        return undefined;
      }
    };

    const targets: PageInspection["targets"] = [];
    for (const { role, name } of summary.targets) {
      const matches = await count(() => semanticLocator(page, { by: "role", role, name }));
      const truncated = name.length > INSPECTION_LIMITS.text;
      targets.push({
        role, name: truncated ? bounded(name) : name, ...(truncated ? { nameTruncated: true as const } : {}),
        match: matchState(matches), ...(matches === undefined ? {} : { matches }),
      });
    }
    const unnamed: PageInspection["unnamed"] = [];
    for (const { role, count: unnamedCount } of summary.unnamed) {
      const roleMatches = await count(() => page.getByRole(role));
      unnamed.push({ role, count: unnamedCount, ...(roleMatches === undefined ? {} : { roleMatches }) });
    }
    const labels: PageInspection["labels"] = [];
    for (const label of labelSummary.labels) {
      const matches = await count(() => semanticLocator(page, { by: "label", label }));
      const truncated = label.length > INSPECTION_LIMITS.text;
      labels.push({
        label: truncated ? bounded(label) : label, ...(truncated ? { labelTruncated: true as const } : {}),
        match: matchState(matches), ...(matches === undefined ? {} : { matches }),
      });
    }

    // A page that left the allowlist while it was read is refused rather than reported.
    const late = guard.check(page);
    if (late) throw refuse(late);
    const hosts = blocked();
    return pageInspectionSchema.parse({
      schemaVersion: INSPECTION_VERSION, url: reportUrl(page.url()),
      targets, targetsTruncated: summary.targetsTruncated,
      unnamed, labels, labelsTruncated: labelSummary.truncated,
      embeddedFrames: embeddedFrameCount(page),
      blockedHosts: hosts.hosts, blockedHostsTruncated: hosts.truncated,
    });
  } catch (error) {
    if (error instanceof InspectionFailure || signal.aborted) throw error;
    if (error instanceof errors.TimeoutError) throw fail(`The inspection did not finish within ${timeoutMs} ms.`, { errorKind: "timeout" });
    throw fail("The page could not be inspected. The browser or page closed or failed unexpectedly.", { errorKind: "unclassified" });
  } finally {
    const cleanup = new Deadline(5_000, new AbortController().signal);
    try { if (context) await cleanup.observe(() => context!.close()); } catch { /* The context may already be gone. */ }
    try {
      if (server) await cleanup.observe(() => server!.close());
    } catch {
      const owned = server;
      // This child belongs exclusively to this inspection.
      if (owned) {
        try { await new Deadline(2_000, new AbortController().signal).observe(() => owned.kill()); }
        catch { owned.process().kill("SIGKILL"); }
      }
    }
    await sinkhole.close();
  }
}
