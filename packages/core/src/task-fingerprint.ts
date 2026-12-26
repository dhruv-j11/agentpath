import { createHash } from "node:crypto";
import { taskSchema } from "@agentpath/contracts";

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b, "en"))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function definitionHash(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function fingerprintTask(input: unknown) {
  const task = taskSchema.parse(input);

  const assertions = task.assertions;
  const definition = {
    mode: task.mode, schemaVersion: task.schemaVersion,
    baseUrl: new URL(task.baseUrl).href,
    allowedHosts: [...task.allowedHosts].sort(),
    browser: { ...task.browser, runTimeoutMs: task.browser.runTimeoutMs ?? 120_000 }, artifacts: task.artifacts,
    ...(task.mode === "autonomous" ? { goal: task.goal, agent: task.agent } : {}),
    steps: (task.mode === "deterministic" ? task.steps : []).map((step) => step.action === "navigate" ? { ...step, url: new URL(step.url, task.baseUrl).href } : step),
    assertions,
  };
  return {
    definitionFingerprint: definitionHash(definition),
    assertionsFingerprint: definitionHash(assertions),
    // The policy is a separate, independently compared contract. It is excluded from the task definition so that
    // adding a policy never changes goal-contract equivalence, and tasks without one keep their fingerprints.
    ...(task.policy ? { policyFingerprint: definitionHash(task.policy) } : {}),
    stepCount: task.mode === "deterministic" ? task.steps.length : 0,
    assertionCount: assertions.length,
  };
}
