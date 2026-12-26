import { z } from "zod";
export const agentSettingsSchema = z.strictObject({
  provider: z.enum(["openai-compatible", "ollama"]),
  endpoint: z.url().max(2048).refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }, "Use a credential-free HTTP(S) model base URL with a plain path"),
  model: z.string().trim().min(1).max(200),
  temperature: z.number().min(0).max(2).optional(),
  ollamaThink: z.boolean().optional(),
  ollamaFormat: z.enum(["json", "schema"]).optional(),
  maxActions: z.int().min(1).max(100).default(20),
  maxDecisions: z.int().min(1).max(150).default(30),
  maxOutputTokens: z.int().min(64).max(4096).default(512),
  maxTokenBudget: z.int().min(1024).max(262144).default(65536),
  requestTimeoutMs: z.int().min(100).max(60000).default(30000),
  storeMessages: z.boolean().default(false),
});
export type AgentSettings = z.output<typeof agentSettingsSchema>;
