import { afterEach, expect, it, vi } from "vitest";
import { agentDecisionSchema, agentSettingsSchema, scopedAgentDecisionJsonSchema } from "../../packages/contracts/dist/index.js";
import { createModelProvider } from "../../packages/core/dist/model-provider.js";
import { runAgentLoop } from "../../packages/core/dist/agent-loop.js";

afterEach(() => vi.unstubAllGlobals());
const settings = agentSettingsSchema.parse({ provider: "ollama", model: "synthetic-test", endpoint: "http://127.0.0.1:11434",
  temperature: 0, ollamaThink: false, ollamaFormat: "schema" });

it("sends schema and explicit thinking controls, reads only final content and charges thinking tokens", async () => {
  const content = JSON.stringify({ schemaVersion: 1, tool: "complete" });
  const infer = vi.fn(async () => new Response(JSON.stringify({
    message: { content, thinking: '{"schemaVersion":1,"tool":"shell"}' },
    done_reason: "stop", prompt_eval_count: 20, eval_count: 8000,
  })));
  vi.stubGlobal("fetch", infer);
  const entries: unknown[] = [];
  const progress = await runAgentLoop({ goal: "Synthetic goal", initialUrl: "http://127.0.0.1", allowedHosts: ["127.0.0.1"], settings,
    signal: new AbortController().signal, browser: { observe: async () => ({ url: "about:blank", accessibility: [] }), perform: async () => { throw new Error("No actions expected"); } },
    onDecision: (entry) => { entries.push(entry); },
  });
  const [url, request] = infer.mock.calls[0] as unknown as [URL, RequestInit];
  expect(url.href).toBe("http://127.0.0.1:11434/api/chat");
  const body = JSON.parse(request.body as string);
  expect(body).toMatchObject({ stream: false, think: false, format: scopedAgentDecisionJsonSchema([]), options: { temperature: 0, num_predict: 512 } });
  expect(body.messages[0].content).toContain("Decision JSON schema");
  // Protocol v2: a select names its control separately from the choice, and custom comboboxes are not selects.
  expect(body.messages[0].content).toContain("use select with control set to the control itself");
  expect(body.messages[0].content).toContain("A custom-combobox does not support select");
  expect(JSON.stringify(body.format)).toContain('"control"');
  expect(JSON.stringify(body.format)).not.toContain('"wait"');
  expect(JSON.stringify(body.format)).not.toContain('"ref"');
  expect(progress).toMatchObject({ declaredCompletion: true, decision: 1, actions: 0 });
  expect(progress.chargedTokens).toBeGreaterThanOrEqual(8020);
  expect(entries).toHaveLength(1);
  expect(JSON.stringify(entries)).not.toMatch(/thinking|shell|message/);
});

it.each([
  { message: { thinking: '{"schemaVersion":1,"tool":"complete"}' } },
  { message: { content: '{"schemaVersion":1,"tool":"complete"}' }, done_reason: "length" },
])("never substitutes thinking or accepts truncated final output", async (data) => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(data)));
  await expect(createModelProvider(settings).infer([], new AbortController().signal)).rejects.toMatchObject({ kind: "response" });
});

it("preserves legacy provider defaults without a thinking or temperature override", async () => {
  const infer = vi.fn(async () => new Response(JSON.stringify({ message: { content: "{}" } })));
  vi.stubGlobal("fetch", infer);
  await createModelProvider(agentSettingsSchema.parse({ provider: "ollama", model: "test", endpoint: settings.endpoint })).infer([], new AbortController().signal);
  const [, request] = infer.mock.calls[0] as unknown as [URL, RequestInit];
  const body = JSON.parse(request.body as string);
  expect(body.format).toBe("json");
  expect(body).not.toHaveProperty("think");
  expect(body.options).toEqual({ num_predict: 512 });
});

it("still rejects schema-shaped unsupported proposals and invalid key chords", () => {
  for (const decision of [
    { schemaVersion: 1, tool: "shell", command: "echo unsafe" },
    { schemaVersion: 1, tool: "act", action: { action: "wait", target: { by: "label", label: "Name" }, state: "visible" } },
    { schemaVersion: 1, tool: "act", action: { action: "press", target: { by: "label", label: "Name" }, key: "arbitrary-command" } },
  ]) expect(agentDecisionSchema.safeParse(decision).success).toBe(false);
});
