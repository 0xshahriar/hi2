import { loadAuthStore, PROVIDER_PRESETS } from "./config.ts";
import type {
  ChatMessage,
  ChatOptions,
  LLMProvider,
  LLMResponse,
  ModelConfig,
  ProviderKind,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export function parseModelSpec(spec: string, existing?: Partial<ModelConfig>): ModelConfig {
  const trimmed = spec.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const rawPrefix = trimmed.slice(0, colonIdx).toLowerCase();
    const model = trimmed.slice(colonIdx + 1).trim();
    const preset = PROVIDER_PRESETS[rawPrefix];
    if (preset && model) {
      return {
        ...existing,
        provider: preset.kind,
        model,
        apiKey: resolveApiKeyForPreset(rawPrefix, existing?.apiKey),
        baseUrl: existing?.baseUrl ?? preset.baseUrl ?? resolveBaseUrl(preset.kind),
      };
    }
  }
  const provider = existing?.provider ?? inferProviderFromModel(trimmed);
  return {
    ...existing,
    provider,
    model: trimmed,
    apiKey: resolveApiKey(provider, existing?.apiKey),
    baseUrl: resolveBaseUrl(provider, existing?.baseUrl),
  };
}

function resolveApiKeyForPreset(presetName: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const preset = PROVIDER_PRESETS[presetName];
  if (!preset) return undefined;
  for (const envVar of preset.envVars) {
    if (process.env[envVar]) return process.env[envVar];
  }
  if (preset.kind === "ollama") return "ollama";
  if (preset.kind === "mock") return "mock";
  return undefined;
}

/**
 * Hydrates a ModelConfig's apiKey from `~/.hi2/auth.json` if not set via env/CLI.
 */
export async function hydrateModelAuth(config: ModelConfig, presetAlias?: string): Promise<ModelConfig> {
  if (config.apiKey || config.provider === "mock" || config.provider === "ollama") return config;
  const auth = await loadAuthStore();
  const key = (presetAlias && auth[presetAlias.toLowerCase()]) || auth[config.provider];
  return key ? { ...config, apiKey: key } : config;
}

function inferProviderFromModel(model: string): ProviderKind {
  const m = model.toLowerCase();
  if (m.startsWith("gemini")) return "gemini";
  if (m.startsWith("claude")) return "anthropic";
  if (m.startsWith("mock")) return "mock";
  if (m.includes("llama") || m.includes("qwen") || m.includes("mistral")) return "ollama";
  return "openai";
}

export function resolveApiKey(provider: ProviderKind, explicit?: string): string | undefined {
  if (explicit) return explicit;
  switch (provider) {
    case "gemini":
      return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    case "anthropic":
      return process.env.ANTHROPIC_API_KEY;
    case "openai":
      return process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY;
    case "ollama":
      return process.env.OLLAMA_API_KEY || "ollama";
    case "mock":
      return "mock";
  }
}

export function resolveBaseUrl(provider: ProviderKind, explicit?: string): string | undefined {
  if (explicit) return explicit;
  switch (provider) {
    case "openai":
      if (process.env.OPENAI_BASE_URL) return process.env.OPENAI_BASE_URL;
      if (process.env.OPENROUTER_API_KEY && !process.env.OPENAI_API_KEY) {
        return "https://openrouter.ai/api/v1";
      }
      return "https://api.openai.com/v1";
    case "gemini":
      return process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta";
    case "anthropic":
      return process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1";
    case "ollama":
      return process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434/v1";
    case "mock":
      return undefined;
  }
}

export function resolveDefaultModelConfig(): ModelConfig {
  const envProvider = process.env.HI2_PROVIDER?.toLowerCase() as ProviderKind | undefined;
  const envModel = process.env.HI2_MODEL;

  if (envProvider && ["openai", "gemini", "anthropic", "ollama", "mock"].includes(envProvider)) {
    const defaultModels: Record<ProviderKind, string> = {
      gemini: "gemini-2.5-flash",
      openai: "gpt-4o-mini",
      anthropic: "claude-sonnet-4-20250514",
      ollama: "qwen2.5-coder:7b",
      mock: "mock-v1",
    };
    return {
      provider: envProvider,
      model: envModel || defaultModels[envProvider],
      apiKey: resolveApiKey(envProvider),
      baseUrl: resolveBaseUrl(envProvider),
    };
  }

  if (envModel) return parseModelSpec(envModel);

  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return {
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: resolveApiKey("gemini"),
      baseUrl: resolveBaseUrl("gemini"),
    };
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return {
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      apiKey: resolveApiKey("anthropic"),
      baseUrl: resolveBaseUrl("anthropic"),
    };
  }
  if (process.env.OPENAI_API_KEY || process.env.OPENROUTER_API_KEY) {
    return {
      provider: "openai",
      model: process.env.OPENROUTER_API_KEY && !process.env.OPENAI_API_KEY ? "openai/gpt-4o-mini" : "gpt-4o-mini",
      apiKey: resolveApiKey("openai"),
      baseUrl: resolveBaseUrl("openai"),
    };
  }

  return {
    provider: "ollama",
    model: "qwen2.5-coder:7b",
    apiKey: "ollama",
    baseUrl: resolveBaseUrl("ollama"),
  };
}

export function createProvider(config: ModelConfig): LLMProvider {
  switch (config.provider) {
    case "openai":
    case "ollama":
      return new OpenAICompatProvider(config);
    case "gemini":
      return new GeminiProvider(config);
    case "anthropic":
      return new AnthropicProvider(config);
    case "mock":
      return new MockProvider(config);
  }
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Fetch wrapper with exponential backoff on 429/5xx and transient network errors.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options?: { retries?: number; signal?: AbortSignal; baseDelayMs?: number }
): Promise<Response> {
  const maxRetries = options?.retries ?? 3;
  const baseDelayMs = options?.baseDelayMs ?? 350;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options?.signal?.aborted) throw new Error("Aborted");
    try {
      const res = await fetch(url, { ...init, signal: options?.signal });
      if (res.ok || !RETRYABLE_STATUSES.has(res.status) || attempt === maxRetries) {
        return res;
      }
      const retryAfter = Number(res.headers.get("retry-after"));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 5000)
        : baseDelayMs * 2 ** attempt;
      await sleep(delay, options?.signal);
    } catch (err) {
      if (options?.signal?.aborted) throw new Error("Aborted");
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === maxRetries) throw lastError;
      await sleep(baseDelayMs * 2 ** attempt, options?.signal);
    }
  }
  throw lastError || new Error("Request failed after retries");
}

/**
 * Zero-dependency Server-Sent Events (SSE) parser over ReadableStream.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (signal?.aborted) throw new Error("Aborted");
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx = buffer.indexOf("\n\n");
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        const parsed = parseSseBlock(block);
        if (parsed) yield parsed;
        sepIdx = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim()) {
      const parsed = parseSseBlock(buffer);
      if (parsed) yield parsed;
    }
  } finally {
    reader.releaseLock();
  }
}

function parseSseBlock(block: string): { event?: string; data: string } | null {
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

class OpenAICompatProvider implements LLMProvider {
  readonly config: ModelConfig;

  constructor(config: ModelConfig) {
    this.config = config;
  }

  async chat(messages: ChatMessage[], tools: ToolDefinition[], options?: ChatOptions): Promise<LLMResponse> {
    const baseUrl = (this.config.baseUrl || resolveBaseUrl(this.config.provider) || "https://api.openai.com/v1").replace(
      /\/+$/,
      ""
    );
    const apiKey = this.config.apiKey ?? resolveApiKey(this.config.provider);
    if (!apiKey && this.config.provider === "openai") {
      throw new Error("Missing OPENAI_API_KEY (or OPENROUTER_API_KEY). Set it or switch provider with /model.");
    }

    const formattedMessages = messages.map((m) => {
      if (m.role === "tool") {
        return { role: "tool", tool_call_id: m.toolCallId || "call_0", content: m.content };
      }
      if (m.role === "assistant" && m.toolCalls?.length) {
        return {
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });

    const streaming = Boolean(options?.onToken);
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: formattedMessages,
      temperature: this.config.temperature ?? 0.2,
      ...(streaming ? { stream: true } : {}),
    };
    if (this.config.maxTokens) body.max_tokens = this.config.maxTokens;
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetchWithRetry(
      `${baseUrl}/chat/completions`,
      { method: "POST", headers, body: JSON.stringify(body) },
      { retries: options?.retries, signal: options?.signal }
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`OpenAI-compatible API error (${res.status}): ${errText.slice(0, 400)}`);
    }

    if (streaming && res.body) {
      let content = "";
      const tcAccum = new Map<number, { id: string; name: string; argsRaw: string }>();
      let usage: { inputTokens?: number; outputTokens?: number } | undefined;

      for await (const ev of parseSseStream(res.body, options?.signal)) {
        if (ev.data === "[DONE]") break;
        try {
          const chunk = JSON.parse(ev.data) as {
            choices?: Array<{
              delta?: {
                content?: string;
                tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
              };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          const delta = chunk.choices?.[0]?.delta;
          if (delta?.content) {
            content += delta.content;
            options?.onToken?.(delta.content);
          }
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const entry = tcAccum.get(idx) || { id: tc.id || `call_${idx}`, name: "", argsRaw: "" };
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name += tc.function.name;
              if (tc.function?.arguments) entry.argsRaw += tc.function.arguments;
              tcAccum.set(idx, entry);
            }
          }
          if (chunk.usage) {
            usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
          }
        } catch {
          // Ignore malformed chunk
        }
      }

      const toolCalls: ToolCall[] = [...tcAccum.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => ({ id: v.id, name: v.name, arguments: safeJsonParse(v.argsRaw) }));

      return { content, toolCalls, usage };
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const msg = data.choices?.[0]?.message;
    const toolCalls: ToolCall[] = (msg?.tool_calls || []).map((tc, i) => ({
      id: tc.id || `call_${i}`,
      name: tc.function?.name || "",
      arguments: safeJsonParse(tc.function?.arguments),
    }));

    return {
      content: msg?.content || "",
      toolCalls,
      usage: { inputTokens: data.usage?.prompt_tokens, outputTokens: data.usage?.completion_tokens },
      raw: data,
    };
  }
}

class GeminiProvider implements LLMProvider {
  readonly config: ModelConfig;

  constructor(config: ModelConfig) {
    this.config = config;
  }

  async chat(messages: ChatMessage[], tools: ToolDefinition[], options?: ChatOptions): Promise<LLMResponse> {
    const apiKey = this.config.apiKey ?? resolveApiKey("gemini");
    if (!apiKey) {
      throw new Error("Missing GEMINI_API_KEY (or GOOGLE_API_KEY). Set it or switch provider with /model.");
    }
    const baseUrl = (this.config.baseUrl || resolveBaseUrl("gemini")!).replace(/\/+$/, "");

    const systemParts: string[] = [];
    const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];

    for (const m of messages) {
      if (m.role === "system") {
        systemParts.push(m.content);
        continue;
      }
      if (m.role === "user") {
        contents.push({ role: "user", parts: [{ text: m.content }] });
        continue;
      }
      if (m.role === "assistant") {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content) parts.push({ text: m.content });
        if (m.toolCalls?.length) {
          for (const tc of m.toolCalls) {
            parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
          }
        }
        contents.push({ role: "model", parts: parts.length ? parts : [{ text: "" }] });
        continue;
      }
      if (m.role === "tool") {
        contents.push({
          role: "user",
          parts: [{ functionResponse: { name: m.toolName || "tool", response: { result: m.content } } }],
        });
      }
    }

    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: this.config.temperature ?? 0.2,
        ...(this.config.maxTokens ? { maxOutputTokens: this.config.maxTokens } : {}),
      },
    };
    if (systemParts.length > 0) {
      body.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
    }
    if (tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: {
              type: "OBJECT",
              properties: Object.fromEntries(
                Object.entries(t.parameters.properties).map(([k, v]) => [
                  k,
                  { type: v.type.toUpperCase(), description: v.description },
                ])
              ),
              required: t.parameters.required || [],
            },
          })),
        },
      ];
    }

    const streaming = Boolean(options?.onToken);
    const endpoint = streaming ? "streamGenerateContent" : "generateContent";
    const qs = streaming ? `alt=sse&key=${encodeURIComponent(apiKey)}` : `key=${encodeURIComponent(apiKey)}`;
    const url = `${baseUrl}/models/${encodeURIComponent(this.config.model)}:${endpoint}?${qs}`;

    const res = await fetchWithRetry(
      url,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      { retries: options?.retries, signal: options?.signal }
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 400)}`);
    }

    if (streaming && res.body) {
      let content = "";
      const toolCalls: ToolCall[] = [];
      let usage: { inputTokens?: number; outputTokens?: number } | undefined;

      for await (const ev of parseSseStream(res.body, options?.signal)) {
        try {
          const chunk = JSON.parse(ev.data) as {
            candidates?: Array<{
              content?: {
                parts?: Array<{ text?: string; functionCall?: { name?: string; args?: Record<string, unknown> } }>;
              };
            }>;
            usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
          };
          const parts = chunk.candidates?.[0]?.content?.parts || [];
          for (const p of parts) {
            if (p.text) {
              content += p.text;
              options?.onToken?.(p.text);
            }
            if (p.functionCall?.name) {
              toolCalls.push({
                id: `gemini_call_${Date.now()}_${toolCalls.length}`,
                name: p.functionCall.name,
                arguments: safeJsonParse(p.functionCall.args),
              });
            }
          }
          if (chunk.usageMetadata) {
            usage = {
              inputTokens: chunk.usageMetadata.promptTokenCount,
              outputTokens: chunk.usageMetadata.candidatesTokenCount,
            };
          }
        } catch {
          // ignore malformed chunk
        }
      }

      return { content, toolCalls, usage };
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string; functionCall?: { name?: string; args?: Record<string, unknown> } }>;
        };
      }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };

    const parts = data.candidates?.[0]?.content?.parts || [];
    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    parts.forEach((p, idx) => {
      if (p.text) texts.push(p.text);
      if (p.functionCall?.name) {
        toolCalls.push({
          id: `gemini_call_${Date.now()}_${idx}`,
          name: p.functionCall.name,
          arguments: safeJsonParse(p.functionCall.args),
        });
      }
    });

    return {
      content: texts.join("\n"),
      toolCalls,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount,
        outputTokens: data.usageMetadata?.candidatesTokenCount,
      },
      raw: data,
    };
  }
}

class AnthropicProvider implements LLMProvider {
  readonly config: ModelConfig;

  constructor(config: ModelConfig) {
    this.config = config;
  }

  async chat(messages: ChatMessage[], tools: ToolDefinition[], options?: ChatOptions): Promise<LLMResponse> {
    const apiKey = this.config.apiKey ?? resolveApiKey("anthropic");
    if (!apiKey) {
      throw new Error("Missing ANTHROPIC_API_KEY. Set it or switch provider with /model.");
    }
    const baseUrl = (this.config.baseUrl || resolveBaseUrl("anthropic")!).replace(/\/+$/, "");

    const systemParts: string[] = [];
    const formatted: Array<{ role: "user" | "assistant"; content: unknown }> = [];

    for (const m of messages) {
      if (m.role === "system") {
        systemParts.push(m.content);
        continue;
      }
      if (m.role === "user") {
        formatted.push({ role: "user", content: m.content });
        continue;
      }
      if (m.role === "assistant") {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        if (m.toolCalls?.length) {
          for (const tc of m.toolCalls) {
            blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
          }
        }
        formatted.push({ role: "assistant", content: blocks.length ? blocks : m.content });
        continue;
      }
      if (m.role === "tool") {
        formatted.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: m.toolCallId || "tool_0", content: m.content }],
        });
      }
    }

    const streaming = Boolean(options?.onToken);
    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: this.config.maxTokens ?? 4096,
      temperature: this.config.temperature ?? 0.2,
      messages: formatted,
      ...(streaming ? { stream: true } : {}),
    };
    if (systemParts.length > 0) body.system = systemParts.join("\n\n");
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await fetchWithRetry(
      `${baseUrl}/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      },
      { retries: options?.retries, signal: options?.signal }
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Anthropic API error (${res.status}): ${errText.slice(0, 400)}`);
    }

    if (streaming && res.body) {
      let content = "";
      const toolCalls: ToolCall[] = [];
      let currentTool: { id: string; name: string; jsonBuf: string } | null = null;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;

      for await (const ev of parseSseStream(res.body, options?.signal)) {
        try {
          const data = JSON.parse(ev.data) as {
            type?: string;
            message?: { usage?: { input_tokens?: number } };
            usage?: { output_tokens?: number };
            content_block?: { type?: string; id?: string; name?: string };
            delta?: { type?: string; text?: string; partial_json?: string };
          };
          if (data.type === "message_start" && data.message?.usage) {
            inputTokens = data.message.usage.input_tokens;
          } else if (data.type === "message_delta" && data.usage) {
            outputTokens = data.usage.output_tokens;
          } else if (data.type === "content_block_start" && data.content_block?.type === "tool_use") {
            currentTool = {
              id: data.content_block.id || `claude_call_${toolCalls.length}`,
              name: data.content_block.name || "",
              jsonBuf: "",
            };
          } else if (data.type === "content_block_delta") {
            if (data.delta?.type === "text_delta" && data.delta.text) {
              content += data.delta.text;
              options?.onToken?.(data.delta.text);
            } else if (data.delta?.type === "input_json_delta" && currentTool && data.delta.partial_json) {
              currentTool.jsonBuf += data.delta.partial_json;
            }
          } else if (data.type === "content_block_stop" && currentTool) {
            toolCalls.push({
              id: currentTool.id,
              name: currentTool.name,
              arguments: safeJsonParse(currentTool.jsonBuf),
            });
            currentTool = null;
          }
        } catch {
          // ignore malformed chunk
        }
      }

      return { content, toolCalls, usage: { inputTokens, outputTokens } };
    }

    const data = (await res.json()) as {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of data.content || []) {
      if (block.type === "text" && block.text) texts.push(block.text);
      if (block.type === "tool_use" && block.name) {
        toolCalls.push({
          id: block.id || `claude_call_${toolCalls.length}`,
          name: block.name,
          arguments: safeJsonParse(block.input),
        });
      }
    }

    return {
      content: texts.join("\n"),
      toolCalls,
      usage: { inputTokens: data.usage?.input_tokens, outputTokens: data.usage?.output_tokens },
      raw: data,
    };
  }
}

/**
 * Deterministic mock provider for offline testing, streaming verification, and Flavour self-tests.
 */
export class MockProvider implements LLMProvider {
  readonly config: ModelConfig;

  constructor(config: ModelConfig) {
    this.config = config;
  }

  async chat(messages: ChatMessage[], _tools: ToolDefinition[], options?: ChatOptions): Promise<LLMResponse> {
    if (options?.signal?.aborted) throw new Error("Aborted");
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content || "";
    const system = messages.find((m) => m.role === "system")?.content || "";

    if (system.includes("FLAVOUR_PROPOSER")) {
      return {
        content: JSON.stringify({
          candidates: [
            {
              id: "cand_precision",
              title: "Precision Verification Flavour",
              hypothesis: "Adding concise verification guardrails and tool guidance reduces errors.",
              edits: [
                {
                  component: "guardrails",
                  action: "append",
                  content: "- Always verify file paths and test outputs before concluding.",
                  rationale: "Prevents silent mistakes on coding tasks.",
                },
                {
                  component: "tool_guidance",
                  action: "append",
                  content: "- Prefer targeted `edit` over full-file `write` when modifying existing files.",
                  rationale: "Keeps diffs minimal and safe.",
                },
              ],
            },
            {
              id: "cand_skill",
              title: "Task Skill Flavour",
              hypothesis: "Capturing a reusable checklist skill improves consistency.",
              edits: [
                {
                  component: "skills",
                  name: "verify-work",
                  action: "replace",
                  content: "# Verify Work\n1. Inspect files with `read`.\n2. Apply minimal `edit`.\n3. Confirm with `bash`.",
                  rationale: "Provides a clean reusable procedure.",
                },
              ],
            },
          ],
        }),
        toolCalls: [],
        usage: { inputTokens: 120, outputTokens: 180 },
      };
    }

    if (system.includes("FLAVOUR_COMPOSER")) {
      return {
        content: JSON.stringify({
          winnerCandidateId: "cand_precision",
          lesson: "Verification guardrails and minimal edit guidance consistently improve execution reliability.",
          tags: ["verification", "editing", "coding"],
          scoreDelta: 0.25,
          composedEdits: [
            {
              component: "guardrails",
              action: "append",
              content: "- Verify file paths and command outputs before finishing.",
              rationale: "Validated via contrastive probe.",
            },
          ],
        }),
        toolCalls: [],
        usage: { inputTokens: 150, outputTokens: 90 },
      };
    }

    if (system.includes("FLAVOUR_LIGHT_DISTILL")) {
      return {
        content: JSON.stringify({
          lesson: "Keep quick inspections direct and verify paths before editing.",
          tags: ["light", "inspection"],
          scoreDelta: 0.1,
          edits: [],
        }),
        toolCalls: [],
        usage: { inputTokens: 60, outputTokens: 40 },
      };
    }

    if (system.includes("FLAVOUR_COMPACTOR")) {
      return {
        content: JSON.stringify({
          compacted: "- Read files before editing.\n- Keep edits minimal and verify outputs.",
        }),
        toolCalls: [],
        usage: { inputTokens: 80, outputTokens: 30 },
      };
    }

    if (system.includes("SESSION_COMPACTOR")) {
      return {
        content: "Compacted summary of earlier conversation turns and workspace changes.",
        toolCalls: [],
        usage: { inputTokens: 100, outputTokens: 20 },
      };
    }

    const reply = `[mock:${this.config.model}] Completed task: ${lastUser.slice(0, 140)}`;
    if (options?.onToken) {
      const words = reply.split(" ");
      for (let i = 0; i < words.length; i++) {
        if (options.signal?.aborted) throw new Error("Aborted");
        options.onToken((i > 0 ? " " : "") + words[i]);
      }
    }
    return {
      content: reply,
      toolCalls: [],
      usage: { inputTokens: 40, outputTokens: 24 },
    };
  }
}
