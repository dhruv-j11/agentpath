import type { CDPSession, ElementHandle } from "playwright";
import type { Deadline } from "./timing.js";

type ControlFacts = {
  nativeSelect?: true;
  multiple?: true;
  selected?: boolean[];
  disabledOptions?: boolean[];
  textInput?: true;
  hasValue?: boolean;
  checkable?: true;
  isChecked?: boolean;
  omitStaticText?: true;
};

/** Runs inside Chromium. Return only bounded structural facts, never a text field's value. */
function readFacts(element: Element, optionLimit: number): ControlFacts {
  if (!element.isConnected) return {};
  if (element instanceof HTMLSelectElement) {
    const options = Array.from({ length: Math.min(optionLimit, element.options.length) }, (_, index) => element.options[index]!);
    return {
      nativeSelect: true,
      ...(element.multiple ? { multiple: true } : {}),
      selected: options.map((option) => option.selected),
      disabledOptions: options.map((option) => option.matches(":disabled")),
    };
  }
  const input = element instanceof HTMLInputElement;
  if (input && ["checkbox", "radio"].includes(element.type)) {
    return { checkable: true, ...(element.indeterminate ? {} : { isChecked: element.checked }) };
  }
  if (input || element instanceof HTMLTextAreaElement) {
    const supported = !input || ["text", "email", "search", "tel", "url", "number"].includes(element.type);
    const autocomplete = (element.getAttribute("autocomplete") ?? "").trim().toLowerCase();
    if (!supported || !["", "on", "off", "email", "tel", "url"].includes(autocomplete)) {
      return { textInput: true, omitStaticText: true };
    }
    const hasValue = element.value !== "";
    return { textInput: true, hasValue, ...(hasValue ? { omitStaticText: true } : {}) };
  }
  return element instanceof HTMLElement && element.isContentEditable ? { textInput: true, omitStaticText: true } : {};
}

/** The isolated world uses native DOM getters, separate from scripts on the observed page. */
export function inspectControlFacts(session: CDPSession, deadline: Deadline, optionLimit: number) {
  let world: Promise<number> | undefined;
  async function createWorld() {
    const { frameTree } = await session.send("Page.getFrameTree");
    const { executionContextId } = await session.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "agentpath-observation" });
    return executionContextId;
  }
  return async (backendNodeId: number): Promise<ControlFacts | undefined> => {
    try {
      const executionContextId = await deadline.observe(() => world ??= createWorld());
      const { object } = await deadline.observe(() => session.send("DOM.resolveNode", { backendNodeId, executionContextId, objectGroup: "agentpath-controls" }));
      const reply = await deadline.observe(() => session.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: `function (limit) { return (${readFacts.toString()})(this, limit); }`,
        arguments: [{ value: optionLimit }],
        returnByValue: true,
      }));
      return reply.exceptionDetails ? undefined : reply.result.value as ControlFacts | undefined;
    } catch {
      deadline.signal.throwIfAborted();
      return undefined;
    }
  };
}

export async function readPopulation(element: ElementHandle, deadline: Deadline): Promise<boolean | undefined> {
  try { return (await deadline.observe(() => element.evaluate(readFacts, 0))).hasValue; }
  catch { return undefined; }
}
