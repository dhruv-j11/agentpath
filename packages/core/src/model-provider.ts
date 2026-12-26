import { agentDecisionJsonSchema } from "@agentpath/contracts";
import type { AgentSettings } from "@agentpath/contracts";

export interface ModelMessage { role: "system" | "user"; content: string }
export interface ModelReply { content: string; tokens?: number }
export interface ModelProvider {
  infer(messages: readonly ModelMessage[], signal: AbortSignal, decisionSchema?: Readonly<Record<string, unknown>>): Promise<ModelReply>;
}

export class ProviderError extends Error {
  constructor(readonly kind: "configuration" | "unavailable" | "http" | "response" | "timeout") {
    super(`Model provider ${kind}. Check the configured endpoint and model.`);
  }
}

/** Connect only to the configured endpoint. Model outputs never influence its URL or credentials. */
export function createModelProvider(settings: AgentSettings): ModelProvider {
  const endpoint = new URL(settings.endpoint);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    !["http:", "https:"].includes(endpoint.protocol)) throw new ProviderError("configuration");
  const local = ["127.0.0.1", "[::1]"].includes(endpoint.hostname);
  // External inference requires the local operator to explicitly configure this exact endpoint.
  const approved = process.env.AGENTPATH_MODEL_ENDPOINT === endpoint.href;
  if (!local && !approved) throw new ProviderError("configuration");
  const credential = approved ? process.env.AGENTPATH_MODEL_API_KEY : undefined;
  const route = settings.provider === "ollama" ? "api/chat" : /\/v1\/?$/.test(endpoint.pathname) ? "chat/completions" : "v1/chat/completions";
  const url = new URL(route,
    endpoint.href.endsWith("/") ? endpoint : endpoint.href + "/");
  return {
    async infer(messages, signal, decisionSchema) {
      const timeout = AbortSignal.timeout(settings.requestTimeoutMs);
      const combined = AbortSignal.any([signal, timeout]);
      try {
        const body = settings.provider === "ollama"
          ? { model: settings.model, messages, stream: false,
            format: settings.ollamaFormat === "schema" ? decisionSchema ?? agentDecisionJsonSchema : "json",
            ...(settings.ollamaThink === undefined ? {} : { think: settings.ollamaThink }),
            options: { num_predict: settings.maxOutputTokens,
              ...(settings.temperature === undefined ? {} : { temperature: settings.temperature }) } }
          : { model: settings.model, messages, stream: false, max_tokens: settings.maxOutputTokens,
            ...(settings.temperature === undefined ? {} : { temperature: settings.temperature }),
            response_format: { type: "json_object" } };
        const response = await fetch(url, {
          method: "POST", redirect: "error", signal: combined,
          headers: { "content-type": "application/json", ...(credential ? { authorization: `Bearer ${credential}` } : {}) },
          body: JSON.stringify(body),
        });
        if (!response.ok) { await response.body?.cancel(); throw new ProviderError("http"); }
        const reader = response.body?.getReader();
        if (!reader) throw new ProviderError("response");
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            length += part.value.length;
            if (length > 131072) throw new ProviderError("response");
            chunks.push(part.value);
          }
        } finally { await reader.cancel().catch(() => {}); }
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!data || typeof data !== "object") throw new ProviderError("response");
        const content = settings.provider === "ollama" ? data.message?.content : data.choices?.[0]?.message?.content;
        if (typeof content !== "string" || content.length > 32768) throw new ProviderError("response");
        if (data.choices?.[0]?.finish_reason === "length" || data.done_reason === "length") throw new ProviderError("response");
        const tokens = settings.provider === "ollama" ? data.prompt_eval_count + data.eval_count : data.usage?.total_tokens;
        return { content, tokens: Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : undefined };
      } catch (error) {
        signal.throwIfAborted();
        if (timeout.aborted) throw new ProviderError("timeout");
        if (error instanceof ProviderError) throw error;
        if (error instanceof SyntaxError) throw new ProviderError("response");
        throw new ProviderError("unavailable");
      }
    },
  };
}
