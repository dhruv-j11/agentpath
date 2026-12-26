import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  agentControlStateEvidenceSchema, agentTraceSchema, BLOCKED_HOST_LIMIT, browserObservationsSchema, captureStateRecordSchema, environmentSchema, failureEvidenceSchema, operationObservationsSchema, runMetadataSchema, runResultSchema, OBSERVATION_LIMITS, SCHEMA_VERSION, taskSchema,
} from "@agentpath/contracts";
import type {
  AgentAction, AgentTrace, AssertionResult, BrowserStep, Observation, PolicyDecision, Task, OperationObservations, RunEvent, RunLocation, RunResult, StepResult,
} from "@agentpath/contracts";
import { chromium } from "playwright";
import type { Browser, BrowserContext, BrowserServer, CDPSession, ElementHandle, Page } from "playwright";
import { runAgentLoop, AgentLoopError } from "./agent-loop.js";
import { ProviderError } from "./model-provider.js";
import { executeStep } from "./actions.js";
import type { ElementGuard } from "./actions.js";
import { collectObservation, confirmControl, confirmTarget, staleReference } from "./observation.js";
import type { ControlRef, ObservationSnapshot, SeenTarget } from "./observation.js";
import { actionFeedback, observationGaps } from "./action-feedback.js";
import { readPopulation } from "./control-state.js";
import { PolicyMonitor, policyBlocked } from "./policy.js";
import type { PolicyCheck, PolicyContext } from "./policy.js";
import { ArtifactRecorder } from "./artifacts.js";
import { assertionHolds, verifyAssertion } from "./assertions.js";
import { detachedLabel, lateCheck, lateWindow, observedText, pageMessages, RequestFailures } from "./evidence.js";
import { browserContextOptions, EgressSinkhole, launchGuardedBrowser, NavigationGuard } from "./browser.js";
import { afterLateCheck, ambiguousTarget, classifyError, navigationFailure, RunFailure } from "./diagnostics.js";
import type { FailureDetails } from "./diagnostics.js";
import { observeTarget, semanticLocator } from "./locators.js";
import { fingerprintTask } from "./task-fingerprint.js";
import { INTEGRITY_FILE, pendingIntegrity, sealRun } from "./integrity.js";
import { LIVENESS_FILE, RunHeartbeat } from "./liveness.js";
import type { LivenessSettings } from "./liveness.js";
import { RunRepository } from "./run-repository.js";
import { recordPlan } from "./run-plan.js";
import { RunStorage } from "./storage.js";
import { Deadline } from "./timing.js";

export interface RunOptions {
  runsDirectory?: string;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  /** Owner lease timing. Defaults to a 2 s heartbeat and a 15 s expiry. */
  liveness?: LivenessSettings;
  /**
   * Operator setting: record the visible text of failed text assertions and of alert and status
   * messages at failure, with task-supplied input values replaced. Off by default. Never taken from a task.
   */
  captureText?: boolean;
}

export interface StoredRun {
  directory: string;
  result: RunResult;
}

export class UnsupportedExecutionModeError extends Error {
  constructor() {
    super("Autonomous execution requires model provider settings. Configure an endpoint and model in Task Studio or the task JSON.");
  }
}

function duration(start: number): number {
  return Math.round(Math.max(0, performance.now() - start));
}

function navigable(page: Page, guard: NavigationGuard): void {
  const blocked = guard.check(page);
  if (blocked) throw navigationFailure(blocked);
}

export async function runTask(input: unknown, options: RunOptions = {}): Promise<StoredRun> {
  const task = taskSchema.parse(input);
  if (task.mode === "autonomous" && !task.agent) throw new UnsupportedExecutionModeError();
  const storage = await RunStorage.create(options.runsDirectory, options.onEvent);
  const heartbeat = new RunHeartbeat(storage.path(LIVENESS_FILE), storage.runId, options.liveness);
  try {
    // The lease and the pending integrity record mark this recording as one with liveness and integrity records before any event.
    await heartbeat.start();
    await storage.write(INTEGRITY_FILE, pendingIntegrity(storage.runId));
    return await execute(task, storage, options);
  } finally {
    await heartbeat.release();
  }
}

async function execute(task: Task, storage: RunStorage, options: RunOptions): Promise<StoredRun> {
  const repository = new RunRepository(dirname(storage.directory));

  const plan: BrowserStep[] = task.mode === "deterministic" ? task.steps : [];
  const executionTask = { ...task, mode: "deterministic" as const, steps: plan };
  let declaredCompletion = false;
  let decisionCount = 0;
  let chargedTokens = 0;
  let agentFailureKind: string | undefined;
  let termination: AgentTrace["termination"];
  const agentEntries: AgentTrace["entries"] = [];
  const cancellation = options.signal ?? new AbortController().signal;
  const execution = new AbortController();
  const runTimeoutMs = task.browser.runTimeoutMs ?? 120_000;
  let stopReason: "cancelled" | "run_timeout" | undefined;
  function stop(reason: NonNullable<typeof stopReason>) {
    if (stopReason) return;
    stopReason = reason;
    execution.abort();
  }
  const cancel = () => stop("cancelled");
  const signal = execution.signal;
  const recorder = new ArtifactRecorder(storage, task.artifacts, executionTask, task.mode === "deterministic" && options.captureText === true);
  if (task.mode === "autonomous") recorder.privacy.addValue(process.env.AGENTPATH_MODEL_API_KEY ?? "");
  const guard = new NavigationGuard(task.allowedHosts, (host) => recorder.privacy.host(host));
  let policyContext: PolicyContext = { source: task.mode === "autonomous" ? "agent" : "step" };
  const fingerprint = fingerprintTask(task);
  const policy = task.policy ? new PolicyMonitor(task.policy, fingerprint.policyFingerprint!, task.baseUrl,
    (value) => recorder.redact(value), () => policyContext) : undefined;
  const issuedRefs = new Set<string>();
  let referenceSequence = 0;
  let snapshot: ObservationSnapshot | undefined;
  let navigation = 0;
  const agentChanged = new Set<number>();
  const sinkhole = new EgressSinkhole();
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const steps: StepResult[] = [];
  const assertions: AssertionResult[] = [];
  const observations: OperationObservations["operations"] = [];
  let targetObservation: Observation = {};
  let browser: Browser | undefined;
  let browserServer: BrowserServer | undefined;
  let cleanup: "complete" | "forced" | "unconfirmed" = "complete";
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let browserVersion: string | undefined;
  let traceStarted = false;
  let location: RunLocation = { phase: "startup" };
  let failure: FailureDetails | undefined;
  let crash: "renderer_crash" | "browser_disconnected" | undefined;
  let cleaning = false;
  function interruptedFailure(): FailureDetails | undefined {
    if (stopReason === "cancelled") return undefined;
    if (stopReason === "run_timeout") return {
      category: "TIMEOUT", expected: "Execution finishes within the configured overall run deadline.",
      observed: "The overall run deadline elapsed.",
      observation: { errorKind: "run_timeout", timeoutScope: "run" },
    };
    if (!cleaning && browserServer && (browserServer.process().exitCode !== null || browserServer.process().signalCode !== null)) {
      crash ??= "browser_disconnected";
    }
    if (crash) return {
      category: "BROWSER_ERROR", expected: "A usable Chromium session.",
      observed: crash === "renderer_crash" ? "Chromium confirmed a renderer crash." : "Chromium disconnected during execution.",
      investigation: "Inspect the local browser process and system resource availability.",
      observation: { errorKind: crash },
    };
  }

  // Closing the live page interrupts Playwright actions, which do not accept AbortSignal.
  let closingPage: Promise<void> | undefined;
  const interrupt = () => {
    if (page && !page.isClosed()) closingPage ??= page.close().catch(() => {});
  };

  let consoleErrors = 0;
  let pageErrors = 0;
  const requestFailures = new RequestFailures(task.allowedHosts, recorder.privacy, (request) => policy?.wasBlocked(request) ?? false);

  await storage.write("metadata.json", runMetadataSchema.parse({
    schemaVersion: SCHEMA_VERSION, runId: storage.runId, taskId: task.id,
    fingerprintVersion: 1, hashAlgorithm: "sha256", privacyPolicy: "minimal-after-input-v1",
    ...fingerprint,
  }));
  await storage.write("plan.json", { ...recordPlan(executionTask, recorder), mode: task.mode });
  await storage.emit({ type: "run.started", taskId: task.id });
  await repository.recordInIndex(storage.runId);
  signal.addEventListener("abort", interrupt, { once: true });
  cancellation.addEventListener("abort", cancel, { once: true });
  if (cancellation.aborted) cancel();
  const timer = setTimeout(() => stop("run_timeout"), runTimeoutMs);
  const executionDeadline = new Deadline(runTimeoutMs, signal);

  try {
    try {
      signal.throwIfAborted();
      browserServer = await launchGuardedBrowser(task.allowedHosts, sinkhole, () => Math.min(10_000, executionDeadline.remaining()));
      browserServer.on("close", () => { if (!cleaning && !signal.aborted) crash ??= "browser_disconnected"; });
      browser = await chromium.connect({ wsEndpoint: browserServer.wsEndpoint(), timeout: executionDeadline.remaining() });
      browser.on("disconnected", () => { if (!cleaning && !signal.aborted) crash ??= "browser_disconnected"; });
      browserVersion = browser.version();
      signal.throwIfAborted();
      context = await executionDeadline.observe(() => browser!.newContext(browserContextOptions(executionTask.browser.viewport, executionTask.browser.mobile === true)));
      await executionDeadline.observe(() => guard.install(context!, (request) => policy?.wasBlocked(request) ?? false));
      // Installed after the destination guard so request rules run first and fall back to it.
      if (policy) await executionDeadline.observe(() => policy.install(context!));
      page = await executionDeadline.observe(() => context!.newPage());
      page.on("crash", () => { if (!cleaning && !signal.aborted) crash ??= "renderer_crash"; });
      if (task.mode === "autonomous") {
        page.on("framenavigated", (frame) => {
          if (frame !== page?.mainFrame()) return;
          navigation++;
          agentChanged.clear();
        });
      }
      requestFailures.watch(page);
      page.on("pageerror", () => { pageErrors++; });
      page.on("console", (message) => { if (message.type() === "error") consoleErrors++; });
      signal.throwIfAborted();
      await executionDeadline.observe(() => guard.installRedirectGuard(page!));
    } catch (error) {
      try { executionDeadline.remaining(); }
      catch { if (!signal.aborted) stop("run_timeout"); }
      if (!signal.aborted) failure = interruptedFailure() ?? classifyError(error, location, browser?.isConnected() === false);
    }

    if (!task.artifacts.trace) recorder.traceState({ state: "not-requested", reason: "capture-disabled" });
    else if (signal.aborted) recorder.traceState({ state: "capture-interrupted", reason: "run-aborted" });
    else if (!page || failure) recorder.traceState({ state: "not-attempted", reason: "browser-unavailable" });
    else {
      try {
        await executionDeadline.observe(() => page!.context().tracing.start({ screenshots: true, snapshots: true, sources: false }));
        traceStarted = true;
      } catch {
        await storage.emit({ type: "artifact.warning", kind: "trace" });
        recorder.traceState({ state: "capture-failed", reason: "trace-start-failed" });
      }
    }

    const activePage = page;
    if (activePage && !failure) {
      const executeAction = async (step: BrowserStep, index: number, extra: { guard?: ElementGuard; applied?: ElementGuard; before?: (deadline: Deadline) => Promise<void> } = {}) => {
        signal.throwIfAborted();
        location = { phase: "step", index, action: step.action };
        const target = "target" in step && step.target.by === "role"
          ? { by: step.target.by, role: step.target.role }
          : "target" in step ? { by: "label" as const } : undefined;
        await storage.emit({
          type: "step.started", index, action: step.action, url: recorder.url(activePage.url()),
          ...(target ? { target } : {}),
        });
        policyContext = { ...policyContext, stepIndex: index };
        const outcome = await perform(activePage, location, async (deadline) => {
          await extra.before?.(deadline);
          await executeStep(activePage, executionTask, step, deadline, (observation) => {
            targetObservation = observation;
            // A deterministic fill or keypress can reach the page only once its target resolved to one element.
            // A target that was never found typed nothing, so its failure evidence keeps the pre-input policy.
            if ((step.action === "fill" || step.action === "press") && observation.matchCount === 1) recorder.privacy.inputAttempted();
          }, extra.guard, extra.applied,
            { nearMatches: task.mode === "deterministic" });
        });
        const result = { index, action: step.action, ...outcome };
        steps.push(result);
        await storage.emit({ type: "step.finished", step: result });
        return outcome;
      }

      /** Execution-time element guard. It can only tighten the proposal-time decision, never relax it. */
      const guardFor = (step: BrowserStep, entry?: PolicyDecision): ElementGuard | undefined => policy && entry && policy.guards(step)
        ? async (element) => {
          const check = await policy.guard(activePage, step, element, new Deadline(1000, signal));
          if (check.decision === "allowed") return;
          if (entry.decision === "allowed" || check.decision === "unevaluated") {
            Object.assign(entry, { ruleIds: check.ruleIds, decision: check.decision, checkpoint: check.checkpoint, reason: check.reason });
          }
          if (check.decision === "blocked" || (check.decision === "unevaluated" && policy.enforce)) {
            entry.execution = "blocked";
            throw policyBlocked(check.ruleIds);
          }
        } : undefined;
      const blocks = (check: PolicyCheck) => check.decision === "blocked" || (check.decision === "unevaluated" && policy?.enforce === true);
      const settle = (entry: PolicyDecision | undefined, status: StepResult["status"]) => {
        if (entry && entry.execution !== "blocked") entry.execution = status === "passed" ? "executed" : "failed";
      };

      if (task.mode === "autonomous" && task.agent) {
        location = { phase: "agent", index: 0 };
        type DecisionEntry = AgentTrace["entries"][number];
        let lastApplied: { entry: DecisionEntry; target?: SeenTarget; key?: string } | undefined;
        const recent: { key: string; sequence: number; outcome: "changed" | "unchanged" | "rejected" }[] = [];
        const withSession = async <T>(deadline: Deadline, read: (session: CDPSession) => Promise<T>) => {
          const session = await deadline.observe(() => activePage.context().newCDPSession(activePage));
          try { return await read(session); }
          finally { await new Deadline(1000, new AbortController().signal).observe(() => session.detach()).catch(() => {}); }
        };
        const semanticRole = (target: SeenTarget) => semanticLocator(activePage, {
          by: "role", role: target.role as "textbox", name: target.locatorName,
        });
        const confirm = async (binding: ControlRef, deadline: Deadline) => {
          if (snapshot?.navigation !== navigation) throw staleReference(binding.ref, "expired");
          return withSession(deadline, (session) => confirmControl(session, binding, deadline));
        };
        const liveTarget = async (step: BrowserStep, binding?: ControlRef): Promise<SeenTarget | undefined> => {
          if (!snapshot || snapshot.navigation !== navigation || !("target" in step)) return;
          const observed = snapshot;
          const query = step.target;
          const locator = semanticLocator(activePage, query);
          const deadline = new Deadline(Math.min(250, task.browser.timeoutMs), signal);
          try {
            if (await deadline.observe(() => locator.count()) !== 1) return;
            let matches = observed.targets;
            if (binding) matches = matches.filter((target) => target.id === binding.backendNodeId);
            else if (query.by === "role") matches = matches.filter((target) => target.role === query.role && target.locatorName === query.name);
            else {
              const controls = new Set([...observed.refs.values()].map((control) => control.backendNodeId));
              const aliases = await Promise.all(matches.filter((target) => controls.has(target.id))
                .map(async (target) => await deadline.observe(() => locator.and(semanticRole(target)).count()) === 1 ? target : undefined));
              matches = aliases.filter((target): target is SeenTarget => target !== undefined);
            }
            const target = matches.length === 1 ? matches[0] : undefined;
            if (!target || await deadline.observe(() => semanticRole(target).count()) !== 1) return;
            const enabled = await withSession(deadline, (session) => confirmTarget(session, target, deadline));
            return enabled !== undefined && observed.navigation === navigation ? target : undefined;
          } catch {
            signal.throwIfAborted();
          }
        };
        const matchesHandle = (target: SeenTarget, element: ElementHandle, deadline: Deadline) =>
          deadline.observe(() => semanticRole(target).evaluateAll((matches, handle) => ({
            count: matches.length, found: matches.some((match) => match === handle),
          }), element));
        const performAgentAction = async (action: AgentAction, allowExecution: boolean): Promise<"completed" | "rejected" | void> => {
          const decision = agentEntries.at(-1)!;
          decision.feedback = { action: action.action, outcome: "failed", change: "unknown" };
          let resolution: ReturnType<typeof resolveAgentAction>;
          try { resolution = resolveAgentAction(action); }
          catch (error) {
            if (allowExecution) throw error;
            return;
          }
          const { step, binding } = resolution;
          if (step.action === "fill") recorder.privacy.addValue(step.value);
          const proposedTarget = await liveTarget(step, binding);
          const key = proposedTarget && `${navigation}:${proposedTarget.id}:${step.action}`;
          const history = key ? recent.filter((sample) => sample.key === key &&
            decision.sequence - sample.sequence <= OBSERVATION_LIMITS.repetitionWindow) : [];
          const unchanged = history.filter((sample) => sample.outcome === "unchanged");
          const repeated = history.at(-1);
          if (repeated) decision.repeated = true;
          if (unchanged.length) decision.repetition = {
            previousDecision: unchanged.at(-1)!.sequence, priorNoChange: unchanged.length,
          };
          const stop = unchanged.length >= 2;
          let entry: PolicyDecision | undefined;
          if (policy) {
            policyContext = { source: "agent", agentSequence: decision.sequence };
            const check = await policy.check(activePage, step, new Deadline(task.browser.timeoutMs, signal));
            if (blocks(check)) {
              // Rejected before any browser side effect: never planned, executed or counted as an action.
              policy.record(step, check, policyContext, "blocked");
              decision.policy = { decision: "blocked", ruleIds: check.ruleIds };
              decision.feedback = { action: action.action, outcome: "rejected" };
              lastApplied = { entry: decision, key };
              await saveAgentTrace(false);
              await savePolicy(false);
              if (allowExecution && history.filter((sample) => sample.outcome === "rejected").length >= 3) throw new AgentLoopError("repetition");
              return "rejected";
            }
            if (check.decision === "permitted-violation") decision.policy = { decision: "permitted-violation", ruleIds: check.ruleIds };
            // Every evaluated proposal needs a record, even when an execution bound stopped an allowed action.
            entry = policy.record(step, check, allowExecution && !stop ? { ...policyContext, stepIndex: plan.length } : policyContext, "not-executed");
          }
          if (!allowExecution || stop) {
            delete decision.feedback;
            if (allowExecution && stop) {
              decision.repetition!.stopped = true;
              throw new AgentLoopError("repetition");
            }
            return;
          }
          let target: SeenTarget | undefined;
          const policyGuard = guardFor(step, entry);
          // Add population sampling to an existing exact-handle guard. Ordinary semantic actions keep
          // Playwright's locator retry behavior when a page replaces a node during actionability checks.
          const trackFill = step.action === "fill" && (binding || policyGuard)
            ? binding ?? [...(snapshot?.refs.values() ?? [])].find((control) => control.backendNodeId === proposedTarget?.id)
            : undefined;
          let initialPopulation: boolean | undefined;
          let actionDeadline: Deadline;
          const startedIn = navigation;
          plan.push(step);
          decision.stepIndex = plan.length - 1;
          await saveAgentTrace(false);
          await storage.write("plan.json", { ...recordPlan(executionTask, recorder), mode: task.mode });
          const outcome = await executeAction(step, plan.length - 1, {
            before: async (deadline) => {
              actionDeadline = deadline;
              if (binding) validateControlAction(binding, action.action, await confirm(binding, deadline));
            },
            guard: binding || proposedTarget || policyGuard ? async (element) => {
              if (proposedTarget && !binding && startedIn === navigation) {
                try {
                  const identity = await matchesHandle(proposedTarget, element, actionDeadline);
                  if (identity.count === 1 && identity.found &&
                      await withSession(actionDeadline, (session) => confirmTarget(session, proposedTarget, actionDeadline)) !== undefined &&
                      startedIn === navigation) target = proposedTarget;
                } catch { signal.throwIfAborted(); }
              }
              const observedBinding = binding ?? trackFill;
              if (observedBinding) {
                try {
                  const enabled = await confirm(observedBinding, actionDeadline);
                  const locator = semanticLocator(activePage, { by: "role", role: observedBinding.role as "textbox", name: observedBinding.locatorName });
                  const identity = await actionDeadline.observe(() => locator.evaluateAll((matches, handle) => ({
                    count: matches.length, found: matches.some((match) => match === handle),
                  }), element));
                  if (binding && identity.count > 1) throw ambiguousTarget(identity.count);
                  if (binding && !identity.found) throw staleReference(binding.ref);
                  if (binding) validateControlAction(binding, action.action, enabled);
                  if (binding && identity.count === 1 && identity.found) target = {
                    ...binding, id: binding.backendNodeId,
                  };
                  if (trackFill && identity.count === 1 && identity.found) initialPopulation = await readPopulation(element, actionDeadline);
                } catch (error) {
                  if (binding) throw error;
                  // An optional state sample must not invalidate an ordinary semantic action.
                }
              }
              await policyGuard?.(element);
            } : undefined,
            applied: trackFill ? async (element) => {
              if (initialPopulation === undefined || startedIn !== navigation) return;
              const after = await readPopulation(element, actionDeadline);
              if (after !== undefined && after !== initialPopulation && startedIn === navigation) agentChanged.add(trackFill.backendNodeId);
            } : undefined,
          });
          settle(entry, outcome.status);
          await savePolicy(false);
          if (outcome.status !== "passed") throw new RunFailure(failure ?? {
            category: "UNKNOWN", expected: "A completed browser action.", observed: "Action was interrupted.", observation: {},
          });
          decision.feedback = {
            action: action.action, outcome: "completed", change: "unknown",
            ...(target ? { target: { role: target.role, ...(binding ? { ref: binding.ref } : {}) } } : {}),
          };
          lastApplied = { entry: decision, target, key: target ? key : undefined };
          return "completed";
        };
        const session = await runAgentLoop({
          goal: task.goal, initialUrl: task.baseUrl, allowedHosts: task.allowedHosts,
          settings: task.agent!, signal,
          actionIdentity(action) {
            return action.action === "navigate" ? action.url : undefined;
          },
          async onStoppedProposal(action) { await performAgentAction(action, false); },
          async onDecision(entry, action) {
            location = { phase: "agent", index: entry.sequence };
            if (action?.action === "fill") recorder.privacy.addValue(action.value);
            const controls = snapshot?.observation.controls;
            const controlStates = controls?.slice(0, OBSERVATION_LIMITS.stateEvidence).map((control) =>
              agentControlStateEvidenceSchema.parse({
                ref: control.ref, role: control.role, kind: control.kind, enabled: control.enabled, supports: control.supports,
                hasValue: control.hasValue, isChecked: control.isChecked, wasChangedByAgent: control.wasChangedByAgent,
                expanded: control.expanded, selectedCount: control.choices?.filter((choice) => choice.selected).length,
              }));
            const completion = entry.tool === "complete" && snapshot ? {
              actionableCount: snapshot.targets.filter((target) => target.enabled).length,
              statusCount: snapshot.statuses.size, gaps: observationGaps(snapshot),
              previousAction: agentEntries.findLast((prior) => prior.feedback)?.feedback,
            } : undefined;
            agentEntries.push({ ...entry, controlStates, completion, message: entry.message ? recorder.redact(entry.message) : undefined });
            await saveAgentTrace(false);
          },
          onProgress: async (progress) => {
            if (!progress.declaredCompletion) location = { phase: "agent", index: agentEntries.length };
            decisionCount = progress.decision;
            chargedTokens = progress.chargedTokens;
            declaredCompletion = progress.declaredCompletion;
            await saveAgentTrace(false);
          },
          browser: {
            async observe() {
              return withSession(executionDeadline, async (session) => {
                const sample = () => collectObservation(session, executionDeadline, {
                  url: recorder.url(activePage.url()), redact: (value) => recorder.redact(value),
                  suppressStaticText: recorder.privacy.suppressScreenshots, navigation,
                  nextRef: () => `c${++referenceSequence}`, agentChanged,
                });
                let collected = await sample();
                const last = lastApplied;
                if (snapshot && last?.entry.feedback?.outcome === "completed" &&
                    actionFeedback(snapshot, collected, last.entry.feedback, last.target).change !== "observed" &&
                    executionDeadline.remaining() > 200) {
                  // Give a short delayed UI update one more sample. No browser or model action is retried.
                  await delay(120, undefined, { signal });
                  collected = await sample();
                }
                if (collected.navigation !== navigation) {
                  // The AX tree and control inspection may span an intervening navigation.
                  collected.refs.clear();
                  collected.targets = [];
                  collected.statuses.clear();
                  collected.navigation = navigation;
                  collected.observation = { url: recorder.url(activePage.url()), accessibility: [], truncated: true };
                }
                for (const ref of collected.refs.keys()) issuedRefs.add(ref);
                if (snapshot && last?.entry.feedback) {
                  const feedback = actionFeedback(snapshot, collected, last.entry.feedback, last.target);
                  last.entry.feedback = feedback;
                  collected.observation.lastAction = feedback;
                  if (feedback.change === "observed" || feedback.change === "unknown" || feedback.targetReplaced) recent.length = 0;
                  if (last.key && !feedback.navigated && !feedback.targetReplaced && !feedback.targetDisappeared &&
                      (feedback.outcome === "rejected" || feedback.change === "observed" || feedback.change === "none-observed")) {
                    recent.push({ key: last.key, sequence: last.entry.sequence,
                      outcome: feedback.outcome === "rejected" ? "rejected" : feedback.change === "observed" ? "changed" : "unchanged" });
                    if (recent.length > OBSERVATION_LIMITS.repetitionWindow) recent.shift();
                  }
                  await saveAgentTrace(false);
                } else if (snapshot && recent.length &&
                    actionFeedback(snapshot, collected, { action: "click", outcome: "completed" }).change !== "none-observed") {
                  recent.length = 0;
                }
                lastApplied = undefined;
                snapshot = collected;
                return collected.observation;
              });
            },
            perform: (action) => performAgentAction(action, true),
          },
        });
        declaredCompletion = session.declaredCompletion;
      } else {
        for (const [index, step] of plan.entries()) {
          let entry: PolicyDecision | undefined;
          if (policy) {
            policyContext = { source: "step", stepIndex: index };
            const check = await policy.check(activePage, step, new Deadline(task.browser.timeoutMs, signal));
            entry = policy.record(step, check, policyContext, blocks(check) ? "blocked" : "not-executed");
            if (blocks(check)) {
              location = { phase: "step", index, action: step.action };
              failure = policyBlocked(check.ruleIds).details;
              break;
            }
          }
          const outcome = await executeAction(step, index, { guard: guardFor(step, entry) });
          settle(entry, outcome.status);
          if (outcome.status !== "passed") break;
        }
      }

      for (const [index, assertion] of task.assertions.entries()) {
        if (signal.aborted || failure) break;
        location = { phase: "assertion", index, assertion: assertion.assert };
        await storage.emit({
          type: "assertion.started", index, assertion: assertion.assert, url: recorder.url(activePage.url()),
        });
        const outcome = await perform(activePage, location, (deadline) => verifyAssertion(activePage, assertion, deadline, (observation) => { targetObservation = observation; }, task.browser.timeoutMs));
        const result = { index, assertion: assertion.assert, ...outcome };
        assertions.push(result);
        await storage.emit({ type: "assertion.finished", assertion: result });
        if (outcome.status !== "passed") break;
      }
    }
  } catch (error) {
    if (error instanceof AgentLoopError || error instanceof ProviderError) agentFailureKind = error.kind;
    if (!signal.aborted) failure ??= interruptedFailure() ?? (error instanceof AgentLoopError || error instanceof ProviderError ? {
      category: error instanceof ProviderError ? "PROVIDER_ERROR" as const
        : error.kind === "invalid_response" ? "AGENT_RESPONSE_INVALID" as const
        : error.kind === "unable" ? "AGENT_STOPPED" as const : "AGENT_BUDGET_EXHAUSTED" as const,
      expected: "A valid bounded model decision and completed browser journey.",
      observed: error.message, observation: { errorKind: "unclassified" as const },
    } : classifyError(error, location, browser?.isConnected() === false));
  } finally {
    clearTimeout(timer);
    cancellation.removeEventListener("abort", cancel);
    signal.removeEventListener("abort", interrupt);
    failure = interruptedFailure() ?? failure;
    cleaning = true;
    const cleanupDeadline = new Deadline(5_000, new AbortController().signal);
    try {
      const closing = closingPage;
      if (closing) await cleanupDeadline.observe(() => closing);
    } catch { /* Continue cleanup after abnormal page termination. */ }
    if (context && traceStarted) {
      const activeContext = context;
      try { await recorder.stopTrace(activeContext, Math.min(2000, cleanupDeadline.remaining())); }
      catch {
        await storage.emit({ type: "artifact.warning", kind: "trace" });
        recorder.traceState({ state: "capture-interrupted", reason: "trace-stop-failed" });
      }
    }
    try {
      const activeContext = context;
      if (activeContext) await cleanupDeadline.observe(() => activeContext.close());
    } catch { /* A context may be gone after a renderer or browser crash. */ }
    try {
      const server = browserServer;
      // The server close has its own budget, so a slow trace flush above cannot leave it an expired deadline
      // and force-kill a healthy browser.
      if (server) await new Deadline(3_000, new AbortController().signal).observe(() => server.close());
    } catch {
      cleanup = "forced";
      const server = browserServer;
      if (server) {
        try { await new Deadline(2_000, new AbortController().signal).observe(() => server.kill()); }
        catch {
          cleanup = "unconfirmed";
          // This child belongs exclusively to the current run.
          server.process().kill("SIGKILL");
        }
      }
    } finally { await sinkhole.close(); }
  }

  const url = recorder.url(page?.url() ?? "about:blank");
  await storage.write("environment.json", environmentSchema.parse({
    schemaVersion: SCHEMA_VERSION, engine: "chromium", browserVersion,
    nodeVersion: process.version, platform: process.platform, arch: process.arch,
    browser: { ...task.browser, runTimeoutMs }, artifacts: task.artifacts,
  }));
  storage.add("environment", "environment.json");

  const interpretedFailure = failure && await persistFailure(location, failure, url);
  const verdict = interpretedFailure
    ? { status: "failed" as const, failure: interpretedFailure }
    : signal.aborted
      ? { status: "cancelled" as const }
      : { status: "passed" as const };
  if (task.mode === "autonomous" && task.agent) {
    await storage.write("metadata.json", runMetadataSchema.parse({
      schemaVersion: SCHEMA_VERSION, runId: storage.runId, taskId: task.id,
      fingerprintVersion: 1, hashAlgorithm: "sha256", privacyPolicy: "minimal-after-input-v1",
      ...fingerprint, stepCount: plan.length,
    }));
    const verification = verdict.status === "passed" ? "passed"
      : failure?.category === "ASSERTION_FAILED" && location.phase === "assertion" ? "failed"
      : declaredCompletion ? "unavailable" : "not-run";
    const kind = verdict.status === "cancelled" ? "cancelled"
      : verification === "passed" ? "verified"
      : declaredCompletion ? verification === "failed" ? "premature-completion" : "verification-unavailable"
      : agentFailureKind === "unable" ? "unable"
      : agentFailureKind === "repetition" ? "repetition"
      : agentFailureKind?.endsWith("_budget") || stopReason === "run_timeout" ? "budget-exhausted"
      : location.phase === "step" || agentEntries.at(-1)?.feedback?.outcome === "failed" ? "action-failure"
      : "unknown";
    termination = { kind, verification };
    await saveAgentTrace(verdict.status === "passed");
    storage.add("agent", "agent.json");
  }
  if (policy) {
    await savePolicy(true);
    storage.add("policy", "policy.json");
  }
  const result = runResultSchema.parse({
    schemaVersion: SCHEMA_VERSION, runId: storage.runId, taskId: task.id, mode: task.mode,
    startedAt, finishedAt: new Date().toISOString(), durationMs: duration(started),
    steps, assertions, artifacts: storage.artifacts, ...verdict,
  });

  await storage.write("operations.json", operationObservationsSchema.parse({
    schemaVersion: SCHEMA_VERSION, runId: storage.runId, operations: observations,
  }));
  const blocked = guard.blockedHosts(BLOCKED_HOST_LIMIT);
  await storage.write("browser-observations.json", browserObservationsSchema.parse({
    schemaVersion: SCHEMA_VERSION, pageErrors, consoleErrors, cleanup,
    ...(blocked.hosts.length ? { blockedHosts: blocked.hosts } : {}),
    ...(blocked.truncated ? { blockedHostsTruncated: true } : {}),
    ...requestFailures.record(),
  }));
  for (let index = steps.length; index < plan.length; index++) recorder.notAttempted("step", index);
  for (let index = assertions.length; index < task.assertions.length; index++) recorder.notAttempted("assertion", index);
  await storage.write("capture-state.json", captureStateRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION, runId: storage.runId, entries: recorder.captureStates,
  }));
  await storage.write("result.json", result);
  // Seal every finalized file before the terminal event exposes the verdict.
  await storage.write(INTEGRITY_FILE, await sealRun(storage.directory, storage.runId));
  await storage.emit({
    type: "run.finished", status: result.status, durationMs: result.durationMs,
    ...(result.status === "failed" ? { failure: result.failure } : {}),
  });
  await repository.recordInIndex(storage.runId);
  return { directory: storage.directory, result };

  /**
   * Evidence after a deterministic failure, by observation only: page messages, a detached label,
   * the failed assertion's text when capture is on, and a bounded late check of the same condition.
   */
  async function afterFailure(
    activePage: Page, where: Extract<RunLocation, { phase: "step" | "assertion" }>, details: FailureDetails, startedAt: number,
  ): Promise<Observation> {
    const extra: Observation = {};
    const quick = () => new Deadline(1_000, signal);
    const step = where.phase === "step" ? plan[where.index] : undefined;
    const assertion = where.phase === "assertion" ? task.assertions[where.index] : undefined;
    const messages = await pageMessages(activePage, quick(), options.captureText === true, recorder.privacy);
    if (messages) extra.pageMessages = messages;
    const target = step && "target" in step ? step.target : assertion && "target" in assertion ? assertion.target : undefined;
    if (details.category === "TARGET_NOT_FOUND" && target?.by === "label" && await detachedLabel(activePage, target.label, quick())) {
      extra.labelState = "detached";
    }
    if (options.captureText && assertion?.assert === "text" && details.category === "ASSERTION_FAILED") {
      Object.assign(extra, await observedText(activePage, semanticLocator(activePage, assertion.target), quick(), recorder.privacy));
    }
    const lateCategories = ["TARGET_NOT_FOUND", "TIMEOUT", "ASSERTION_FAILED", "TARGET_NOT_INTERACTABLE"];
    let remaining = 0;
    try { remaining = executionDeadline.remaining(); } catch { /* No time left for a late check. */ }
    const windowMs = lateWindow(task.browser.timeoutMs, remaining);
    // The late check may only re-test the condition that failed. For an action step that is a missing target, or
    // a target recorded as hidden, disabled or (for a fill) read-only. Anything else, such as a click blocked by
    // an overlay, a disabled option or a control of the wrong type, is a condition it cannot observe, so it
    // records nothing rather than claim the page was merely slow.
    const recorded = details.observation;
    const observable = !step || step.action === "wait" || details.category === "TARGET_NOT_FOUND" ||
      recorded.visible === false || recorded.enabled === false || (step.action === "fill" && recorded.editable === false);
    if (lateCategories.includes(details.category) && recorded.timeoutScope !== "run" && windowMs > 0 && observable) {
      const holds = assertion
        ? (deadline: Deadline) => assertionHolds(activePage, assertion, deadline)
        : step && "target" in step ? async (deadline: Deadline) => {
          const locator = semanticLocator(activePage, step.target);
          const count = await deadline.observe(() => locator.count());
          if (step.action === "wait") {
            if (step.state === "hidden") return count === 0 || (count === 1 && !await deadline.observe(() => locator.isVisible()));
            return count === 1 && await deadline.observe(() => locator.isVisible());
          }
          return count === 1 && await deadline.observe(() => locator.isVisible()) &&
            await deadline.observe(() => locator.isEnabled({ timeout: deadline.remaining() })) &&
            (step.action !== "fill" || await deadline.observe(() => locator.isEditable({ timeout: deadline.remaining() })));
        } : undefined;
      if (holds) extra.lateCheck = await lateCheck(holds, startedAt, windowMs, signal);
    }
    return extra;
  }

  async function perform(activePage: Page, where: Extract<RunLocation, { phase: "step" | "assertion" }>, operation: (deadline: Deadline) => Promise<void>) {
    const name = `${where.phase}-${where.index}`;
    const operationStartedAt = new Date().toISOString();
    const evidence = where.phase === "step"
      ? await recorder.capture(activePage, `${name}-before`, false, signal, { phase: where.phase, index: where.index, point: "before" })
      : [];
    const operationStarted = performance.now();
    targetObservation = {};

    try {
      signal.throwIfAborted();
      if (crash) throw new RunFailure(interruptedFailure()!);
      navigable(activePage, guard);
      const step = where.phase === "step" ? plan[where.index] : undefined;
      // Autonomous actions are marked before they run; deterministic ones when their target resolves (above).
      if (task.mode !== "deterministic" && (step?.action === "fill" || step?.action === "press")) recorder.privacy.inputAttempted();
      await executionDeadline.observe(() => operation(new Deadline(task.browser.timeoutMs, signal)));
      if (crash) throw new RunFailure(interruptedFailure()!);
      navigable(activePage, guard);
    } catch (error) {
      try { executionDeadline.remaining(); }
      catch { if (!signal.aborted) stop("run_timeout"); }
      if (!signal.aborted) {
        const blocked = guard.check(activePage);
        const closed = Boolean(crash) || activePage.isClosed() || browser?.isConnected() === false;
        const step = where.phase === "step" ? plan[where.index] : undefined;
        const state = !blocked && !closed && !(error instanceof RunFailure) && step && "target" in step
          ? { ...await observeTarget(activePage, step.target, new Deadline(300, signal), step.action === "fill"), timeoutMs: task.browser.timeoutMs }
          : undefined;
        if (!signal.aborted) {
          failure = interruptedFailure() ?? (blocked ? navigationFailure(blocked).details : classifyError(error, where, closed, state));
          if (task.mode === "deterministic" && !blocked && !closed && !signal.aborted) {
            failure = afterLateCheck({ ...failure, observation: { ...failure.observation, ...await afterFailure(activePage, where, failure, operationStarted) } });
          }
          // Page-provided names in the stored failure pass through the same privacy policy as other evidence.
          failure = { ...failure, observation: recorder.observation(failure.observation) };
        }
      }
    }

    failure ??= interruptedFailure();
    observations.push({
      phase: where.phase, index: where.index,
      observation: recorder.observation(failure?.observation ?? targetObservation),
    });
    const durationMs = duration(operationStarted);
    const status = failure ? "failed" as const : signal.aborted ? "cancelled" as const : "passed" as const;
    evidence.push(...await recorder.capture(activePage, `${name}-after`, status === "failed", signal, { phase: where.phase, index: where.index, point: "after" }));
    return {
      startedAt: operationStartedAt, durationMs, status, url: recorder.url(activePage.url()), evidence,
    };
  }

  async function saveAgentTrace(verifiedCompletion: boolean) {
    if (task.mode !== "autonomous" || !task.agent) return;
    await storage.write("agent.json", agentTraceSchema.parse({
      schemaVersion: 1, runId: storage.runId, provider: task.agent.provider,
      model: recorder.redact(task.agent.model), limits: {
        maxActions: task.agent.maxActions, maxDecisions: task.agent.maxDecisions,
        maxOutputTokens: task.agent.maxOutputTokens, maxTokenBudget: task.agent.maxTokenBudget,
        requestTimeoutMs: task.agent.requestTimeoutMs,
      }, endpointOrigin: new URL(task.agent.endpoint).origin, observationVersion: 4,
      ...([task.agent.temperature, task.agent.ollamaThink, task.agent.ollamaFormat].some((value) => value !== undefined)
        ? { inference: { temperature: task.agent.temperature, ollamaThink: task.agent.ollamaThink, ollamaFormat: task.agent.ollamaFormat } } : {}),
      declaredCompletion, verifiedCompletion, actionCount: steps.length,
      decisionCount: Math.max(decisionCount, agentEntries.length), chargedTokens,
      failureKind: agentFailureKind, termination, entries: agentEntries,
    }));
  }

  async function savePolicy(final: boolean) {
    if (!policy) return;
    // Until finalization, a record is incomplete by definition.
    const interrupted = !final || signal.aborted || crash !== undefined || !page;
    await storage.write("policy.json", policy.finalize(storage.runId, interrupted));
  }

  /** Resolves a reference without falling back to a different element. */
  function resolveAgentAction(action: AgentAction): { step: BrowserStep; binding?: ControlRef } {
    if (action.action === "navigate") return { step: action };
    const target = action.action === "select" ? action.control : action.target;
    let binding: ControlRef | undefined;
    let locator: Extract<BrowserStep, { action: "fill" }>["target"];
    if (target.by === "ref") {
      binding = snapshot?.refs.get(target.ref);
      if (!binding || snapshot?.navigation !== navigation) throw staleReference(target.ref, issuedRefs.has(target.ref) ? "expired" : "never-issued");
      locator = { by: "role", role: binding.role as "combobox", name: binding.locatorName };
    } else locator = target;
    switch (action.action) {
      case "click":
        if (locator.by !== "role") throw new RunFailure({ category: "TARGET_NOT_FOUND", expected: "A role and name target for click.", observed: "The click target was not a role locator.", observation: {} });
        return { step: { action: "click", target: locator }, binding };
      case "fill": return { step: { action: "fill", target: locator, value: action.value }, binding };
      case "select": return { step: { action: "select", target: locator, option: action.option }, binding };
      case "press": return { step: { action: "press", target: locator, key: action.key }, binding };
    }
  }

  function validateControlAction(binding: ControlRef, action: AgentAction["action"], enabled: boolean) {
    if (!enabled || !binding.enabled) throw new RunFailure({
      category: "TARGET_NOT_INTERACTABLE",
      expected: "An enabled control for the proposed action.",
      observed: "The referenced control is disabled.",
      observation: { enabled: false, errorKind: "control_disabled" },
    });
    if (action === "navigate" || binding.supports.includes(action)) return;
    const wrongType = (action === "select" && binding.kind !== "custom-combobox") ||
      (action === "fill" && binding.kind !== "text-input");
    throw new RunFailure({
      category: wrongType ? "TARGET_NOT_INTERACTABLE" : "UNSUPPORTED_CONTROL",
      expected: "A control that supports the proposed action.",
      observed: "The referenced control does not support that action.",
      observation: { errorKind: wrongType ? "wrong_control_type" : "unsupported_control" },
    });
  }

  async function persistFailure(where: RunLocation, details: FailureDetails, finalUrl: string) {
    const safeDetails = { ...details, observation: recorder.observation(details.observation) };
    const payload = failureEvidenceSchema.parse({
      schemaVersion: SCHEMA_VERSION, url: finalUrl, location: where, ...safeDetails,
    });
    await storage.write("evidence/failure.json", payload);
    const ref = storage.add("failure", "evidence/failure.json");
    const related = where.phase === "step" ? steps[where.index]?.evidence
      : where.phase === "assertion" ? assertions[where.index]?.evidence : undefined;
    return { ...safeDetails, location: where, evidence: [ref, ...(related ?? [])] };
  }
}

export async function chromiumAvailability() {
  try {
    await access(chromium.executablePath(), constants.X_OK);
    return "installed" as const;
  } catch {
    return "missing" as const;
  }
}
