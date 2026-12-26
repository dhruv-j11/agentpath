import { expect, it } from "vitest";
import { fingerprintTask } from "../../packages/core/dist/task-fingerprint.js";
import { taskSchema } from "../../packages/contracts/dist/index.js";

const input = {
  schemaVersion: 1, mode: "deterministic", id: "fingerprint", name: "Task", goal: "Check contract",
  baseUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1", "localhost"],
  steps: [{ action: "navigate", url: "/form" }, { action: "fill", target: { by: "label", label: "Code" }, value: "private-value" }],
  assertions: [{ assert: "count", target: { by: "role", role: "button", name: "Submit" }, count: 1 }],
};

it("canonicalizes defaults, key order, and allowlist order independently of display metadata", () => {
  const parsed = taskSchema.parse(input);
  const reversed = Object.fromEntries(Object.entries({ ...parsed, name: "Renamed", goal: "New prose", allowedHosts: ["localhost", "127.0.0.1"] }).reverse());
  expect(fingerprintTask(reversed)).toEqual(fingerprintTask(input));
  expect(JSON.stringify(fingerprintTask(input))).not.toContain("private-value");
});

it.each([
  { steps: [{ action: "navigate", url: "/other" }] },
  { steps: [{ action: "fill", target: { by: "label", label: "Code" }, value: "changed-private" }] },
  { assertions: [{ assert: "count", target: { by: "role", role: "button", name: "Submit" }, count: 2 }] },
  { browser: { timeoutMs: 2500 } },
  { browser: { viewport: { width: 800, height: 600 } } },
  { allowedHosts: ["127.0.0.1"] },
  { artifacts: { screenshots: "steps" } },
])("changes the fingerprint when execution configuration changes %j", (patch) => {
  expect(fingerprintTask({ ...input, ...patch }).definitionFingerprint).not.toBe(fingerprintTask(input).definitionFingerprint);
});
