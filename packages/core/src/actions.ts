import { allowedUrl, httpUrl } from "@agentpath/contracts";
import type { BrowserStep, DeterministicTask, Observation } from "@agentpath/contracts";
import { errors } from "playwright";
import type { ElementHandle, Locator, Page } from "playwright";
import { ambiguousTarget, missingTarget, navigationFailure, RunFailure } from "./diagnostics.js";
import { findNearMatches, locateUnique, observeTarget, semanticLocator } from "./locators.js";
import { Deadline } from "./timing.js";

/** Runs immediately before the action on the exact element it will use. Throwing prevents the action. */
export type ElementGuard = (element: ElementHandle) => Promise<void>;

export async function executeStep(
  page: Page, task: DeterministicTask, step: BrowserStep, deadline: Deadline,
  onTarget?: (observation: Observation) => void, guard?: ElementGuard, applied?: ElementGuard,
  diagnose: { nearMatches: boolean } = { nearMatches: true },
): Promise<void> {
  if (step.action === "navigate") {
    const url = httpUrl(step.url, task.baseUrl);
    if (!url || !allowedUrl(url, task.allowedHosts)) {
      throw navigationFailure({ disallowedHost: url?.host ?? "[non-HTTP destination]" });
    }
    const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: deadline.remaining() });
    if (response && response.status() >= 400) throw navigationFailure({ httpStatus: response.status() });
    return;
  }

  const locator = semanticLocator(page, step.target);
  const describeMissing = async () => ({
    ...await observeTarget(page, step.target, new Deadline(300, deadline.signal), false,
      diagnose.nearMatches ? new Deadline(1_000, deadline.signal) : undefined),
    timeoutMs: task.browser.timeoutMs,
  });
  if (step.action === "wait") {
    let count: number | undefined;
    try {
      do {
        count = await deadline.observe(() => locator.count());
        if (count > 1) throw ambiguousTarget(count);
        if (count === 0 && step.state === "hidden") { onTarget?.({ matchCount: 0 }); return; }
        if (count === 1 && await deadline.observe(() => locator.isVisible()) === (step.state === "visible")) {
          onTarget?.({ matchCount: count, visible: step.state === "visible" });
          return;
        }
      } while (await deadline.pause());
    } catch (error) {
      if (!(error instanceof errors.TimeoutError) || count === undefined) throw error;
    }
    if (count === 0) throw missingTarget({ ...await describeMissing(), matchCount: count });
    throw new RunFailure({
      category: "TIMEOUT",
      expected: `A unique target in the ${step.state} state (or absent for hidden).`,
      observed: `The target did not become ${step.state} within the ${task.browser.timeoutMs} ms operation timeout.`,
      observation: { ...await describeMissing(), errorKind: "timeout", timeoutScope: "operation" },
    });
  }

  await locateUnique(locator, deadline, describeMissing);
  onTarget?.({ matchCount: 1 });
  // With a guard, the action uses the element handle that the guard checked, so a page cannot swap the
  // protected element in between. Without one, the original locator semantics are unchanged.
  const handle = guard ? await deadline.observe(() => locator.elementHandle({ timeout: deadline.remaining() })) : undefined;
  try {
    const subject = handle ?? locator;
    if (step.action === "select") await selectable(subject, step, deadline);
    if (handle) await guard!(handle);
    const options = { timeout: deadline.remaining() };
    switch (step.action) {
      case "click": await subject.click(options); break;
      case "fill": await subject.fill(step.value, options); break;
      case "select":
        await subject.selectOption(step.option.by === "label" ? { label: step.option.label } : { value: step.option.value }, options);
        break;
      case "press": await subject.press(step.key, options); break;
    }
    if (handle) await applied?.(handle);
  } finally { await handle?.dispose().catch(() => {}); }
}

type SelectState = { native: false; role: string | null } | {
  native: true; disabled: boolean; total: number; options: { label: string; value: string; disabled: boolean }[];
};

/**
 * Confirms that a select targets a native <select> and that exactly one enabled option matches inside that
 * control, waiting like other targeted operations so options that load later still work. A read-only,
 * fixed inspection of the resolved element; no page-provided code runs.
 */
async function selectable(subject: Locator | ElementHandle, step: Extract<BrowserStep, { action: "select" }>, deadline: Deadline) {
  const wanted = step.option.by === "label" ? step.option.label : step.option.value;
  let state: SelectState | undefined;
  let matches: { disabled: boolean }[] = [];
  try {
    do {
      state = await deadline.observe(() => (subject as Locator).evaluate((element, limit): SelectState => {
        if (element.localName !== "select") return { native: false, role: element.getAttribute("role") };
        const select = element as HTMLSelectElement;
        return { native: true, disabled: select.matches(":disabled"), total: select.options.length,
          options: Array.from(select.options).slice(0, limit).map((option) => ({ label: option.label, value: option.value, disabled: option.matches(":disabled") })) };
      }, 500));
      if (!state.native) break;
      matches = state.options.filter((option) => (step.option.by === "label" ? option.label : option.value) === wanted);
      if (!state.disabled && matches.length === 1 && !matches[0]!.disabled) return;
      if (matches.length > 1) break;
      if (!state.disabled && !matches.length && state.total > state.options.length) return;
    } while (await deadline.pause());
  } catch (error) {
    if (!(error instanceof errors.TimeoutError) || !state) throw error;
  }
  if (!state) return;
  if (!state.native) {
    const custom = state.role === "combobox" || (step.target.by === "role" && step.target.role === "combobox");
    throw new RunFailure(custom ? {
      category: "UNSUPPORTED_CONTROL",
      expected: "A native <select> control for the select action.",
      observed: "The target is a custom combobox. It does not support select; it requires its own click interactions.",
      investigation: "Open the combobox with click, then click the option element it displays.",
      observation: { matchCount: 1, errorKind: "unsupported_control" },
    } : {
      category: "TARGET_NOT_INTERACTABLE",
      expected: "A native <select> control for the select action.",
      observed: "The target is not a select control.",
      observation: { matchCount: 1, errorKind: "wrong_control_type" },
    });
  }
  if (matches.length > 1) throw new RunFailure({
    category: "TARGET_AMBIGUOUS", expected: "Exactly one option with the requested label or value inside the control.",
    observed: `${matches.length} options in the control match the requested ${step.option.by}.`,
    observation: { matchCount: 1 },
  });
  if (state.disabled) throw new RunFailure({
    category: "TARGET_NOT_INTERACTABLE", expected: "An enabled select control.", observed: "The select control is disabled.",
    observation: { matchCount: 1, enabled: false },
  });
  if (matches.length === 1) throw new RunFailure({
    category: "TARGET_NOT_INTERACTABLE", expected: "An enabled option inside the control.",
    observed: "The requested option exists in the control but is disabled.",
    observation: { matchCount: 1, errorKind: "option_disabled" },
  });
  // similar option labels inside the same control, ranked like similar targets. Never selected.
  const nearMatches = step.option.by === "label" ? findNearMatches({ by: "role", role: "option", name: step.option.label },
    state.options.filter((option) => option.label.trim()).map((option) => ({ role: "option" as const, name: option.label.replace(/\s+/g, " ").trim().slice(0, 160) }))) : [];
  throw new RunFailure({
    category: "OPTION_NOT_FOUND", expected: `One option with the requested ${step.option.by} inside the targeted control.`,
    observed: "The targeted control has no option with that exact " + step.option.by + "." + (nearMatches.length ? " Similar options were in the control." : ""),
    investigation: "Compare the requested option with the control's recorded choices.",
    observation: { matchCount: 1, errorKind: "option_not_found", ...(nearMatches.length ? { nearMatches } : {}) },
  });
}
