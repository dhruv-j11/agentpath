import { FAILED_REQUEST_LIMIT, FAILED_REQUEST_PATH_LIMIT, PAGE_MESSAGE_LIMIT, PAGE_TEXT_LIMIT } from "@agentpath/contracts";
import type { BrowserObservations, Observation, SemanticRole } from "@agentpath/contracts";
import type { Page, Request, Response } from "playwright";
import type { EvidencePrivacy } from "./privacy.js";
import { Deadline } from "./timing.js";

/**
 * Failure evidence. Everything here observes the page after a failure; nothing acts on it,
 * and nothing here changes a verdict.
 */

/** Removes control characters, collapses whitespace and bounds page-provided text. */
export function boundedText(value: string, limit = PAGE_TEXT_LIMIT): { text: string; truncated: boolean } {
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
  return text.length > limit ? { text: text.slice(0, limit - 1) + "…", truncated: true } : { text, truncated: false };
}

/**
 * Visible alert and status messages. Their text is recorded only when the operator enabled text capture,
 * and then with every task-supplied input value replaced.
 */
export async function pageMessages(
  page: Page, deadline: Deadline, captureText: boolean, privacy: EvidencePrivacy,
): Promise<Observation["pageMessages"]> {
  const messages: NonNullable<Observation["pageMessages"]> = [];
  for (const role of ["alert", "status"] as const) {
    let count = 0;
    try { count = await deadline.observe(() => page.getByRole(role).count()); } catch { continue; }
    for (let index = 0; index < count && messages.length < PAGE_MESSAGE_LIMIT; index++) {
      try {
        const element = page.getByRole(role).nth(index);
        if (!await deadline.observe(() => element.isVisible())) continue;
        const raw = await deadline.observe(() => element.innerText({ timeout: Math.min(200, deadline.remaining()) }));
        // Empty live regions are placeholders that most pages keep; they say nothing about the failure.
        if (!boundedText(raw).text) continue;
        if (!captureText) { messages.push({ role, textState: "not-captured" }); continue; }
        const safe = privacy.redactText(raw);
        if (safe === undefined) { messages.push({ role, textState: "withheld" }); continue; }
        messages.push({ role, text: boundedText(safe).text });
      } catch {
        // A message that disappears while it is read is simply not recorded.
      }
    }
  }
  return messages.length ? messages : undefined;
}

/** The visible text of a failed text assertion's single matched element, under the same capture rules. */
export async function observedText(
  page: Page, locator: ReturnType<Page["getByRole"]>, deadline: Deadline, privacy: EvidencePrivacy,
): Promise<Pick<Observation, "observedText" | "observedTextTruncated">> {
  try {
    if (await deadline.observe(() => locator.count()) !== 1) return {};
    const raw = await deadline.observe(() => locator.innerText({ timeout: Math.min(200, deadline.remaining()) }));
    const safe = privacy.redactText(raw);
    if (safe === undefined) return {};
    const { text, truncated } = boundedText(safe);
    // An empty element is a finding too: the expected text never arrived.
    return { observedText: text, ...(truncated ? { observedTextTruncated: true as const } : {}) };
  } catch {
    return {};
  }
}

/**
 * Whether a <label> whose own text equals the requested label exists while labelling no control. A fixed,
 * read-only page inspection; no page-provided code runs.
 */
export async function detachedLabel(page: Page, label: string, deadline: Deadline): Promise<boolean> {
  try {
    return await deadline.observe(() => page.evaluate((wanted) => {
      const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
      const own = (element: Element) => normalize(Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? "").join(" "));
      const labels = Array.from(document.querySelectorAll("label")).filter((element) => own(element) === wanted);
      return labels.length > 0 && labels.every((element) => (element as HTMLLabelElement).control === null);
    }, label));
  } catch {
    return false;
  }
}

/**
 * Repeats a failed check without acting, for a bounded window, to separate a timeout that was too short
 * from a condition that never held.
 */
export async function lateCheck(
  check: (deadline: Deadline) => Promise<boolean>, startedAt: number, windowMs: number, signal: AbortSignal,
): Promise<NonNullable<Observation["lateCheck"]>> {
  const deadline = new Deadline(windowMs, signal);
  try {
    do {
      if (await check(deadline)) {
        return { outcome: "passed-later", afterMs: Math.round(performance.now() - startedAt), windowMs };
      }
    } while (await deadline.pause());
  } catch {
    // The window elapsed or the page went away; either way the check did not pass.
  }
  return { outcome: "still-failing", windowMs };
}

/**
 * The late-check window: the operation timeout, at least 2 s and at most 5 s, so a failing run costs at
 * most 5 s more. Never past the run deadline.
 */
export function lateWindow(timeoutMs: number, remainingMs: number): number {
  return Math.max(0, Math.min(Math.max(timeoutMs, 2_000), 5_000, remainingMs - 1_000));
}

type FailedRequest = NonNullable<BrowserObservations["failedRequests"]>[number];

/** Counts allowed-host requests that returned HTTP 400 or above or failed at the network level. */
export class RequestFailures {
  readonly #entries = new Map<string, FailedRequest>();
  #truncated = false;

  constructor(
    private readonly allowedHosts: readonly string[], private readonly privacy: EvidencePrivacy,
    private readonly ignore: (request: Request) => boolean = () => false,
  ) {}

  watch(page: Page): void {
    page.on("response", (response: Response) => {
      if (response.status() >= 400) this.#add(response.request(), { status: response.status() });
    });
    page.on("requestfailed", (request: Request) => {
      // Navigations and teardown abort in-flight requests; those are not failures of the site. Neither are
      // AgentPath's own blocks (BlockedByClient), such as the redirect guard failing an allowed-host request
      // that redirects outside allowedHosts; those are recorded as blocked hosts and navigation failures.
      const reason = request.failure()?.errorText ?? "";
      if (reason.includes("ERR_ABORTED") || reason.includes("ERR_BLOCKED_BY_CLIENT") || this.ignore(request)) return;
      this.#add(request, { failure: "network" });
    });
  }

  #add(request: Request, outcome: { status: number } | { failure: "network" }): void {
    let url: URL;
    try { url = new URL(request.url()); } catch { return; }
    // Hosts outside the allowlist are reported as blocked hosts, never as failures of the site.
    if (!["http:", "https:"].includes(url.protocol) || !this.allowedHosts.includes(url.host)) return;
    const host = this.privacy.host(url.host);
    const path = boundedText(this.privacy.path(url.pathname), FAILED_REQUEST_PATH_LIMIT).text || "/";
    const key = `${request.method()} ${host}${path} ${"status" in outcome ? outcome.status : "network"}`;
    const existing = this.#entries.get(key);
    if (existing) { existing.count++; return; }
    if (this.#entries.size >= FAILED_REQUEST_LIMIT) { this.#truncated = true; return; }
    this.#entries.set(key, { host, path, method: request.method().slice(0, 16), resourceType: request.resourceType().slice(0, 32), ...outcome, count: 1 });
  }

  record(): Pick<BrowserObservations, "failedRequests" | "failedRequestsTruncated"> {
    return {
      ...(this.#entries.size ? { failedRequests: [...this.#entries.values()] } : {}),
      ...(this.#truncated ? { failedRequestsTruncated: true as const } : {}),
    };
  }
}

/**
 * Elements with the requested role whose visible text equals the requested name while their accessible name
 * differs, such as a button showing "Add to cart" that is named "Add Trail Mug to cart" by aria-label.
 * Bounded to the first 50 candidates; observation only.
 */
export async function visibleTextMatches(
  page: Page, role: SemanticRole, name: string, deadline: Deadline,
): Promise<{ role: SemanticRole; name: string }[]> {
  const found: { role: SemanticRole; name: string }[] = [];
  const wanted = name.replace(/\s+/g, " ").trim();
  try {
    const candidates = page.getByRole(role);
    const count = Math.min(await deadline.observe(() => candidates.count()), 50);
    for (let index = 0; index < count && found.length < 5; index++) {
      const candidate = candidates.nth(index);
      if (!await deadline.observe(() => candidate.isVisible())) continue;
      const text = boundedText(await deadline.observe(() => candidate.innerText({ timeout: Math.min(200, deadline.remaining()) })), 160).text;
      if (text !== wanted) continue;
      const snapshot = await deadline.observe(() => candidate.ariaSnapshot({ timeout: Math.min(300, deadline.remaining()) }));
      const accessible = /^- [a-z]+ "((?:[^"\\]|\\.)*)"/.exec(snapshot.split("\n")[0] ?? "");
      if (!accessible) continue;
      const accessibleName = boundedText(JSON.parse(`"${accessible[1]}"`) as string, 160).text;
      if (accessibleName && accessibleName !== wanted && !found.some((entry) => entry.name === accessibleName)) found.push({ role, name: accessibleName });
    }
  } catch {
    // Optional context.
  }
  return found;
}
