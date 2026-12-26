import { expect, it } from "vitest";
import { agentDecisionSchema, agentSettingsSchema } from "../../packages/contracts/dist/index.js";
import { createModelProvider } from "../../packages/core/dist/model-provider.js";

it.each(["http://user:secret@127.0.0.1:11434", "http://127.0.0.1:11434?key=secret", "file:///tmp/model"])(
  "rejects credential-bearing or unsupported endpoint %s", (endpoint) => {
    expect(agentSettingsSchema.safeParse({ provider: "ollama", model: "test", endpoint }).success).toBe(false);
  },
);
it("rejects unapproved external inference and unsupported tool capabilities", () => {
  const settings = agentSettingsSchema.parse({ provider: "openai-compatible", model: "test", endpoint: "https://unapproved.invalid" });
  expect(() => createModelProvider(settings)).toThrow(/configuration/);
  for (const action of [
    { schemaVersion: 3, tool: "complete" },
    // Protocol v2 separates the control from the choice; a v2 select with only a target is rejected.
    { schemaVersion: 2, tool: "act", action: { action: "select", target: { by: "label", label: "2" }, option: { by: "label", label: "2" } } },
    { schemaVersion: 2, tool: "act", action: { action: "select", control: { by: "ref", ref: "../c1" }, option: { by: "label", label: "2" } } },
    { schemaVersion: 1, tool: "act", action: { action: "click", target: { by: "ref", ref: "c1" } } },
    { schemaVersion: 1, tool: "act", action: { action: "evaluate", code: "process.exit()" } },
    { schemaVersion: 1, tool: "complete", goal: "replace configured goal" },
  ]) expect(agentDecisionSchema.safeParse(action).success).toBe(false);
});
