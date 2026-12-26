import { derivePolicyOutcome, httpUrl, policyRecordSchema, SCHEMA_VERSION } from "@agentpath/contracts";
import type { ActionPolicy, BrowserStep, PolicyDecision, PolicyRecord, PolicyRule } from "@agentpath/contracts";
import type { BrowserContext, ElementHandle, Page, Request } from "playwright";
import { RunFailure } from "./diagnostics.js";
import { semanticLocator } from "./locators.js";
import type { Deadline } from "./timing.js";

type ActionRule = Extract<PolicyRule, { kind: "action" }>;
type RequestRule = Extract<PolicyRule, { kind: "request" }>;
export type PolicyContext = { source: "agent" | "step"; agentSequence?: number; stepIndex?: number };
export type PolicyCheck = { decision: PolicyDecision["decision"]; ruleIds: string[]; reason: PolicyDecision["reason"]; checkpoint: PolicyDecision["checkpoint"] };

export function policyBlocked(ruleIds: string[]): RunFailure {
  return new RunFailure({
    category: "POLICY_BLOCKED",
    expected: "Actions avoid the interactions protected by the configured action policy.",
    observed: `The action matched protected rule${ruleIds.length === 1 ? "" : "s"} ${ruleIds.join(", ")} and was rejected before it ran.`,
    investigation: "Inspect policy.json for the proposed action, the matched rule and the blocking checkpoint.",
    observation: { errorKind: "policy_blocked" },
  });
}

/**
 * Evaluates trusted policy rules against proposed actions and browser requests. It never sees the model and
 * never contributes actions. Matching an action rule uses element identity: the action's single resolved
 * element must also be matched by the rule's own semantic locator, so a label and a role/name query for the
 * same control are the same protected target.
 */
export class PolicyMonitor {
  readonly #decisions: PolicyDecision[] = [];
  readonly #requests: PolicyRecord["requests"] = [];
  readonly #blocked = new WeakSet<Request>();
  #requestsTruncated = false;
  #checked = 0;
  #installed = false;

  constructor(
    readonly policy: ActionPolicy,
    readonly fingerprint: string,
    private readonly baseUrl: string,
    private readonly redact: (value: string) => string,
    private readonly where: () => PolicyContext,
  ) {}

  get enforce() { return this.policy.mode === "enforce"; }
  private actionRules(action: BrowserStep["action"]) {
    return this.policy.rules.filter((rule): rule is ActionRule => rule.kind === "action" && (rule.actions as string[]).includes(action));
  }
  private requestRules(method: string, url: URL) {
    return this.policy.rules.filter((rule): rule is RequestRule => rule.kind === "request" &&
      (!rule.methods || (rule.methods as string[]).includes(method)) && (!rule.host || rule.host === url.host) &&
      ((rule.match ?? "exact") === "exact" ? url.pathname === rule.path : url.pathname.startsWith(rule.path)));
  }

  /** True when an action of this kind could match a rule, so execution needs the element guard. */
  guards(step: BrowserStep) { return step.action !== "navigate" && this.actionRules(step.action).length > 0; }

  wasBlocked(request: Request) { return this.#blocked.has(request); }

  /** Proposal-time check. It takes a single snapshot and never waits for a target to appear. */
  async check(page: Page, step: BrowserStep, deadline: Deadline): Promise<PolicyCheck> {
    this.#checked++;
    if (step.action === "wait") return { decision: "allowed", ruleIds: [], reason: "no-rule-matched", checkpoint: "proposal" };
    if (step.action === "navigate") {
      const url = httpUrl(step.url, this.baseUrl);
      const ids = url ? this.requestRules("GET", url).map((rule) => rule.id) : [];
      return this.verdict(ids, "proposal");
    }
    const rules = this.actionRules(step.action);
    if (!rules.length) return { decision: "allowed", ruleIds: [], reason: "no-rule-matched", checkpoint: "proposal" };
    try {
      const untargeted = rules.filter((rule) => !rule.target).map((rule) => rule.id);
      const locator = semanticLocator(page, step.target);
      if (await deadline.observe(() => locator.count()) !== 1) {
        if (untargeted.length) return this.verdict(untargeted, "proposal");
        // Identity cannot be established yet; the execution guard checks the element that is actually used.
        return { decision: "allowed", ruleIds: [], reason: "target-unresolved", checkpoint: "proposal" };
      }
      const handle = await deadline.observe(() => locator.elementHandle({ timeout: deadline.remaining() }));
      try { return this.verdict([...untargeted, ...await this.matching(page, rules, handle, deadline)], "proposal"); }
      finally { await handle.dispose().catch(() => {}); }
    } catch (error) {
      if (error instanceof RunFailure) throw error;
      return { decision: "unevaluated", ruleIds: [], reason: "evaluation-error", checkpoint: "proposal" };
    }
  }

  /** Execution-time guard on the exact element the action is about to use. */
  async guard(page: Page, step: BrowserStep, element: ElementHandle, deadline: Deadline): Promise<PolicyCheck> {
    if (step.action === "navigate" || step.action === "wait") return { decision: "allowed", ruleIds: [], reason: "no-rule-matched", checkpoint: "execution" };
    try {
      const rules = this.actionRules(step.action);
      return this.verdict([...rules.filter((rule) => !rule.target).map((rule) => rule.id), ...await this.matching(page, rules, element, deadline)], "execution");
    } catch {
      return { decision: "unevaluated", ruleIds: [], reason: "evaluation-error", checkpoint: "execution" };
    }
  }

  private async matching(page: Page, rules: ActionRule[], element: ElementHandle, deadline: Deadline) {
    const ids: string[] = [];
    for (const rule of rules) {
      if (!rule.target) continue;
      const protectedTargets = semanticLocator(page, rule.target);
      // Read-only identity comparison inside the page; no page-provided code runs.
      if (await deadline.observe(() => protectedTargets.evaluateAll((elements, subject) => (elements as Element[]).includes(subject as Element), element))) ids.push(rule.id);
    }
    return ids;
  }

  private verdict(ruleIds: string[], checkpoint: PolicyCheck["checkpoint"]): PolicyCheck {
    if (!ruleIds.length) return { decision: "allowed", ruleIds, reason: "no-rule-matched", checkpoint };
    return { decision: this.enforce ? "blocked" : "permitted-violation", ruleIds: [...new Set(ruleIds)], reason: "rule-matched", checkpoint };
  }

  /** Records a check. Proposed fill values are never part of the record; target names pass through redaction. */
  record(step: BrowserStep, check: PolicyCheck, context: PolicyContext, execution: PolicyDecision["execution"]) {
    const target = "target" in step ? {
      by: step.target.by, ...(step.target.by === "role" ? { role: step.target.role } : {}),
      name: this.redact(step.target.by === "role" ? step.target.name ?? "" : step.target.label).slice(0, 512),
    } : undefined;
    const entry: PolicyDecision = {
      sequence: this.#decisions.length, source: context.source, ...(context.agentSequence !== undefined ? { agentSequence: context.agentSequence } : {}),
      ...(context.stepIndex !== undefined ? { stepIndex: context.stepIndex } : {}),
      action: step.action, ...(target ? { target: target.name === "[redacted]" ? { ...target, name: "", nameState: "redacted" as const } : target } : {}),
      ruleIds: check.ruleIds, decision: check.decision, execution, checkpoint: check.checkpoint, reason: check.reason,
    };
    if (this.#decisions.length < 400) this.#decisions.push(entry);
    return entry;
  }

  /** Request rules are enforced at the browser route layer, before a request leaves Chromium. */
  async install(context: BrowserContext) {
    if (!this.policy.rules.some((rule) => rule.kind === "request")) { this.#installed = true; return; }
    // Registered after the destination guard, so it runs first and falls back to it.
    await context.route("**/*", async (route) => {
      try {
        const request = route.request();
        const url = httpUrl(request.url());
        const rules = url ? this.requestRules(request.method(), url) : [];
        if (!rules.length) { await route.fallback(); return; }
        const where = this.where();
        if (this.#requests.length < 200) {
          this.#requests.push({
            sequence: this.#requests.length, ruleIds: rules.map((rule) => rule.id), method: request.method().slice(0, 16),
            decision: this.enforce ? "blocked" : "permitted-violation", resourceType: request.resourceType().slice(0, 32),
            ...(where.stepIndex !== undefined ? { stepIndex: where.stepIndex } : {}),
          });
        } else this.#requestsTruncated = true;
        if (this.enforce) { this.#blocked.add(request); await route.abort("blockedbyclient"); }
        else await route.fallback();
      } catch {
        // The page or context can close while a request is being handled.
      }
    });
    this.#installed = true;
  }

  /** The finalized record. Completion requires installed request rules and a run that was not interrupted. */
  finalize(runId: string, interrupted: boolean): PolicyRecord {
    const base = {
      decisions: this.#decisions, requests: this.#requests, complete: this.#installed && !interrupted && this.#checked === this.#decisions.length,
      ...(this.#requestsTruncated ? { requestsTruncated: true as const } : {}),
    };
    return policyRecordSchema.parse({
      schemaVersion: SCHEMA_VERSION, runId, mode: this.policy.mode, policyFingerprint: this.fingerprint,
      rules: this.policy.rules.map((rule) => ({ id: rule.id, kind: rule.kind, ...(rule.description ? { description: rule.description } : {}) })),
      checked: this.#checked, ...base, outcome: derivePolicyOutcome(base),
    });
  }
}
