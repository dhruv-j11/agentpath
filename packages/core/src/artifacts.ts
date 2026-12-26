import { chmod, writeFile } from "node:fs/promises";
import { accessibilitySnapshotSchema, httpUrl, SCHEMA_VERSION } from "@agentpath/contracts";
import type { ArtifactRef, CaptureEntry, DeterministicTask, Observation } from "@agentpath/contracts";
import type { BrowserContext, CDPSession, Page } from "playwright";
import type { RunStorage } from "./storage.js";
import { EvidencePrivacy } from "./privacy.js";
import { Deadline } from "./timing.js";

export function reportUrl(raw: string): string {
  if (raw === "about:blank") return raw;
  const url = httpUrl(raw);
  return url ? url.origin + url.pathname : "[non-HTTP URL]";
}

export type CapturePoint = { phase: "step" | "assertion"; index: number; point: "before" | "after" };

export class ArtifactRecorder {
  readonly privacy: EvidencePrivacy;
  /** Why each optional capture exists or is absent, persisted as capture-state.json. */
  readonly captureStates: CaptureEntry[] = [];
  #session?: CDPSession;

  constructor(
    readonly storage: RunStorage,
    readonly settings: DeterministicTask["artifacts"],
    task: Pick<DeterministicTask, "steps" | "assertions" | "allowedHosts">,
    captureText = false,
  ) {
    this.privacy = new EvidencePrivacy(task, captureText);
  }

  redact(value: string): string { return this.privacy.redact(value); }

  url(raw: string): string {
    const safe = reportUrl(raw);
    const url = httpUrl(safe);
    return url ? this.privacy.origin(url) + this.privacy.path(url.pathname) : safe;
  }

  observation(value: Observation): Observation {
    let result = value.disallowedHost === undefined ? value : { ...value, disallowedHost: this.privacy.host(value.disallowedHost) };
    if (result.nearMatches) {
      // Near matches are accessibility names, so they follow the accessibility capture setting. They are
      // withheld after input unless the task itself names the target, like every other recorded name.
      // Left-out names are counted by reason, so a failure never claims that input or capture explains a name
      // that was dropped because it contains a value the task types (which capture never records either).
      let withheld = 0;
      let redacted = 0;
      const nearMatches = this.settings.accessibility === "off" ? [] : result.nearMatches.flatMap((match) => {
        const { name, nameState } = this.privacy.name(match.role, match.name);
        if (!nameState && name) return [{ ...match, name }];
        if (this.privacy.redact(match.name) === "[redacted]") redacted++;
        else if (nameState === "withheld" && this.privacy.withholdingAfterInput) withheld++;
        return [];
      });
      const rest = { ...result };
      delete rest.nearMatches;
      result = { ...rest, ...(nearMatches.length ? { nearMatches } : {}),
        ...(withheld > 0 ? { nearMatchesWithheld: withheld } : {}), ...(redacted > 0 ? { nearMatchesRedacted: redacted } : {}) };
    }
    return result;
  }

  async capture(page: Page, name: string, failed: boolean, signal: AbortSignal, where: CapturePoint): Promise<ArtifactRef[]> {
    const evidence: ArtifactRef[] = [];
    const state = (kind: "screenshot" | "accessibility", entry: Pick<CaptureEntry, "state" | "reason" | "path">) =>
      this.captureStates.push({ ...where, kind, ...entry });
    const requested = (kind: "screenshot" | "accessibility") => {
      const mode = kind === "screenshot" ? this.settings.screenshots : this.settings.accessibility;
      if (mode === "steps" || (failed && mode === "failure")) return true;
      state(kind, { state: "not-requested", reason: mode === "off" ? "capture-disabled" : "failure-only" });
      return false;
    };
    const interrupted = () => signal.aborted || page.isClosed();
    const interruption = () => ({ state: "capture-interrupted" as const, reason: signal.aborted ? "run-aborted" as const : "page-closed" as const });
    if (interrupted()) {
      for (const kind of ["accessibility", "screenshot"] as const) if (requested(kind)) state(kind, interruption());
      return evidence;
    }

    if (requested("accessibility")) {
      if (interrupted()) state("accessibility", interruption());
      else {
        const path = `evidence/${name}-accessibility.json`;
        const ref = await this.record("accessibility", path, async (path) => {
          const deadline = new Deadline(1_000, signal);
          this.#session ??= await deadline.observe(() => page.context().newCDPSession(page));
          const session = this.#session;
          const { nodes } = await deadline.observe(() => session.send("Accessibility.getFullAXTree"));
          const visibleNodes = nodes.filter((node) => !node.ignored && node.role?.value);
          const snapshot = accessibilitySnapshotSchema.parse({
            schemaVersion: SCHEMA_VERSION,
            url: this.url(page.url()),
            truncated: visibleNodes.length > 500,
            nodes: visibleNodes.slice(0, 500).map((node) => ({
              role: String(node.role?.value),
              ...this.privacy.name(String(node.role?.value), typeof node.name?.value === "string" ? node.name.value : ""),
            })),
          });
          await this.storage.write(path, snapshot);
        });
        if (ref) { evidence.push(ref); state("accessibility", { state: "captured", path }); }
        else state("accessibility", interrupted() ? interruption() : { state: "capture-failed", reason: "capture-error" });
      }
    }

    if (requested("screenshot")) {
      if (this.privacy.suppressScreenshots) {
        await this.storage.emit({ type: "artifact.warning", kind: "screenshot" });
        state("screenshot", { state: "privacy-suppressed", reason: "post-input-screenshot-policy" });
      } else if (interrupted()) state("screenshot", interruption());
      else {
        const path = `evidence/${name}.png`;
        const ref = await this.record("screenshot", path, async (path) => {
          const masks = page.frames().map((frame) =>
            frame.locator("input, textarea, select, [contenteditable], [role=textbox], [role=searchbox]"));
          const png = await page.screenshot({ timeout: 1_000, mask: masks, animations: "allow" });
          await writeFile(this.storage.path(path), png, { mode: 0o600, flag: "wx" });
        });
        if (ref) { evidence.push(ref); state("screenshot", { state: "captured", path }); }
        else state("screenshot", interrupted() ? interruption() : { state: "capture-failed", reason: "capture-error" });
      }
    }
    return evidence;
  }

  /** Records operations that never ran, so their absent captures are not mistaken for failures. */
  notAttempted(phase: "step" | "assertion", index: number) {
    for (const kind of ["accessibility", "screenshot"] as const) {
      const mode = kind === "screenshot" ? this.settings.screenshots : this.settings.accessibility;
      this.captureStates.push({ phase, index, kind, ...(mode === "off"
        ? { state: "not-requested", reason: "capture-disabled" } : { state: "not-attempted", reason: "operation-not-run" }) });
    }
  }

  traceState(entry: Pick<CaptureEntry, "state" | "reason" | "path">) {
    this.captureStates.push({ phase: "run", kind: "trace", ...entry });
  }

  async stopTrace(context: BrowserContext, timeoutMs = 2000): Promise<void> {
    const ref = await this.record("trace", "trace.zip", async (path) => {
      await new Deadline(timeoutMs, new AbortController().signal).observe(() => context.tracing.stop({ path: this.storage.path(path) }));
      await chmod(this.storage.path(path), 0o600);
    });
    this.traceState(ref ? { state: "captured", path: ref.path } : { state: "capture-failed", reason: "trace-stop-failed" });
  }

  private async record(
    kind: ArtifactRef["kind"], path: string, write: (path: string) => Promise<void>,
  ): Promise<ArtifactRef | undefined> {
    try {
      await write(path);
    } catch {
      // Optional evidence may be unavailable, for example after a browser crash.
      await this.storage.emit({ type: "artifact.warning", kind });
      return;
    }
    return this.storage.add(kind, path);
  }
}
