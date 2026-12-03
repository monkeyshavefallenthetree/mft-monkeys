/**
 * Shared Multi-Provider Free AI Gateway with Native Function Calling (zero external npm deps; native `fetch`).
 *
 * Supported free providers (tried in `AI_PROVIDER_ORDER`, default:
 * custom -> opencode -> gemini -> groq -> openrouter -> local fallback):
 *   1. Custom OpenAI-compatible (`AI_BASE_URL` + `AI_MODEL` + optional `AI_API_KEY`)
 *   2. OpenCode Zen (`OPENCODE_API_KEY` or `OPENCODE_ALLOW_PUBLIC=1`, default `big-pickle`)
 *   3. Google Gemini Free Tier (`GEMINI_API_KEY` — BOTH `AIza...` and `AQ....` default to
 *      `generativelanguage.googleapis.com/v1beta` with `x-goog-api-key` header; optional
 *      `aiplatform.googleapis.com` fallback when `GEMINI_USE_VERTEX=1` or 401/403 on `AQ.`)
 *      Live-verified 1M-context models: `gemini-3.1-flash-lite` -> `gemini-3.5-flash-lite`
 *      -> `gemini-flash-lite-latest` -> `gemini-3-flash-preview` (`thinkingBudget: 0`).
 *   4. Groq Free Tier (`GROQ_API_KEY`):
 *      - Tool turns: `openai/gpt-oss-20b` / `openai/gpt-oss-120b` with `reasoning_effort: "low"`
 *        (NEVER passes `tools` to `qwen*` models to prevent tool-call loops).
 *      - Non-tool / final fallback turns: includes `qwen/qwen3.8-27b`.
 *   5. OpenRouter Free Tier (`OPENROUTER_API_KEY`, default `openrouter/free`)
 *   6. Local deterministic fallback (caller-supplied when all providers are unconfigured or fail)
 */

export type AiProviderId = "custom" | "opencode" | "groq" | "gemini" | "openrouter";

export interface AiChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AiGatewayAttempt {
  provider: AiProviderId;
  model: string;
  ok: boolean;
  status?: number;
  reason?: string;
}

export interface AiToolPropertySchema {
  type: "string" | "number" | "boolean" | "array";
  description?: string;
  enum?: string[];
  items?: { type: "string" | "number" | "boolean" };
}

export interface AiToolParameterSchema {
  type: "object";
  properties: Record<string, AiToolPropertySchema>;
  required?: string[];
}

export interface AiToolDefinition {
  name: string;
  description: string;
  parameters: AiToolParameterSchema;
}

export interface AiToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  duplicateBlocked?: boolean;
}

export type AiToolExecutor = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown> | unknown;

export interface AiGatewayInput {
  systemPrompt: string;
  messages: AiChatMessage[];
  /** Output token budget. */
  maxTokens?: number;
  /** Never 0 (Groq rejects/degrades at 0); clamped to [0.2, 0.7]. */
  temperature?: number;
  /** Role profile determines default Groq model order (`openai/gpt-oss-20b` first for worker). */
  profile?: "worker" | "admin";
}

export interface AiGatewayWithToolsInput extends AiGatewayInput {
  tools?: AiToolDefinition[];
  executeTool?: AiToolExecutor;
  /** Hard safety ceiling on tool-calling rounds (default 3, clamped 1..4). */
  maxToolRounds?: number;
}

export interface AiGatewayResult {
  ok: boolean;
  provider: AiProviderId | "local";
  model: string;
  text: string;
  attempts: AiGatewayAttempt[];
}

export interface AiGatewayWithToolsResult extends AiGatewayResult {
  toolCalls: AiToolCallRecord[];
}

export interface AiGatewayDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

const DEFAULT_PROVIDER_ORDER: AiProviderId[] = [
  "custom",
  "opencode",
  "gemini",
  "groq",
  "openrouter",
];

const DEFAULT_TIMEOUT_MS = 16_000;
const MAX_TOOL_RESULT_CHARS = 5_500;

function readEnv(env: Record<string, string | undefined>, key: string): string {
  return String(env[key] ?? "").trim();
}

function dedupeModels(candidates: Array<string | undefined | null>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function isQwenModel(model: string): boolean {
  return /(?:^|\/)qwen/i.test(String(model || "").trim());
}

function isGroqReasoningModel(model: string): boolean {
  return /^openai\/gpt-oss/i.test(String(model || "").trim());
}

function isGeminiThinkingModel(model: string): boolean {
  const m = String(model || "").trim().toLowerCase();
  return (
    m.includes("thinking") ||
    m === "gemini-3-flash-preview" ||
    m.startsWith("gemini-3-flash") ||
    m.includes("2.5-pro")
  );
}

/** Deterministic canonical JSON serializer used for the duplicate tool-call guard. */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(",")}}`;
}

function parseProviderOrder(env: Record<string, string | undefined>): AiProviderId[] {
  const raw = readEnv(env, "AI_PROVIDER_ORDER");
  if (!raw) return DEFAULT_PROVIDER_ORDER;
  const valid = new Set<AiProviderId>(DEFAULT_PROVIDER_ORDER);
  const parsed: AiProviderId[] = [];
  for (const part of raw.split(",")) {
    const p = part.trim().toLowerCase() as AiProviderId;
    if (valid.has(p) && !parsed.includes(p)) parsed.push(p);
  }
  return parsed.length > 0 ? parsed : DEFAULT_PROVIDER_ORDER;
}

/** Returns which external AI providers have configuration present (never leaks secrets). */
export function getConfiguredAiProviders(
  env: Record<string, string | undefined> = process.env,
): AiProviderId[] {
  const order = parseProviderOrder(env);
  return order.filter((p) => {
    if (p === "custom") return Boolean(readEnv(env, "AI_BASE_URL") && readEnv(env, "AI_MODEL"));
    if (p === "opencode") {
      return Boolean(readEnv(env, "OPENCODE_API_KEY") || readEnv(env, "OPENCODE_ALLOW_PUBLIC") === "1");
    }
    if (p === "groq") return Boolean(readEnv(env, "GROQ_API_KEY"));
    if (p === "gemini") return Boolean(readEnv(env, "GEMINI_API_KEY"));
    if (p === "openrouter") return Boolean(readEnv(env, "OPENROUTER_API_KEY"));
    return false;
  });
}

function buildAbortSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function serializeToolResult(result: unknown): string {
  try {
    const raw = typeof result === "string" ? result : JSON.stringify(result ?? null);
    if (raw.length <= MAX_TOOL_RESULT_CHARS) return raw;
    return `${raw.slice(0, MAX_TOOL_RESULT_CHARS)}... (truncated)`;
  } catch {
    return JSON.stringify({ error: "unserializable_tool_result" });
  }
}

function safeParseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore malformed JSON args */
    }
  }
  return {};
}

/* ─────────────────────────── OpenAI-Compatible Wire ─────────────────────────── */

interface OpenAiToolCallWire {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

type OpenAiWireMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAiToolCallWire[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

function extractOpenAiContent(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const msg = (choices[0] as { message?: { content?: unknown } })?.message;
  const content = msg?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("")
      .trim();
  }
  return "";
}

function extractOpenAiToolCalls(json: unknown): OpenAiToolCallWire[] {
  if (!json || typeof json !== "object") return [];
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return [];
  const rawCalls = (choices[0] as { message?: { tool_calls?: unknown } })?.message?.tool_calls;
  if (!Array.isArray(rawCalls)) return [];
  const out: OpenAiToolCallWire[] = [];
  for (let i = 0; i < rawCalls.length; i++) {
    const tc = rawCalls[i] as {
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    } | null;
    const name = typeof tc?.function?.name === "string" ? tc.function.name.trim() : "";
    if (!name) continue;
    const argsStr =
      typeof tc?.function?.arguments === "string"
        ? tc.function.arguments
        : JSON.stringify(tc?.function?.arguments ?? {});
    out.push({
      id: typeof tc?.id === "string" && tc.id.trim() ? tc.id.trim() : `call_${i + 1}`,
      type: "function",
      function: { name, arguments: argsStr },
    });
  }
  return out;
}

async function runOpenAiSingleTurn(params: {
  provider: Exclude<AiProviderId, "gemini">;
  url: string;
  apiKey?: string;
  model: string;
  extraHeaders?: Record<string, string>;
  wireMessages: OpenAiWireMessage[];
  tools?: AiToolDefinition[];
  maxTokens: number;
  temperature: number;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<
  | { ok: true; text: string; toolCalls: OpenAiToolCallWire[] }
  | { ok: false; status?: number; reason: string }
> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(params.extraHeaders ?? {}),
  };
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  // CRITICAL: NEVER pass `tools` to any `qwen*` model (live-verified infinite tool-call loop!)
  const allowTools =
    Array.isArray(params.tools) && params.tools.length > 0 && !isQwenModel(params.model);

  const effectiveMaxTokens =
    params.provider === "groq" ? Math.min(params.maxTokens, 1200) : params.maxTokens;

  const body: Record<string, unknown> = {
    model: params.model,
    temperature: params.temperature,
    max_tokens: effectiveMaxTokens,
    messages: params.wireMessages,
  };

  if (params.provider === "groq" && isGroqReasoningModel(params.model)) {
    body.reasoning_effort = "low";
  }

  if (allowTools && params.tools) {
    body.tools = params.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    body.tool_choice = "auto";
  }

  try {
    const res = await params.fetchImpl(params.url, {
      method: "POST",
      headers,
      signal: buildAbortSignal(params.timeoutMs),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      return { ok: false, status: res.status, reason: `http_${res.status}` };
    }
    const json = (await res.json().catch(() => null)) as unknown;
    const toolCalls = allowTools ? extractOpenAiToolCalls(json) : [];
    const text = extractOpenAiContent(json);
    if (!text && toolCalls.length === 0) {
      return { ok: false, status: res.status, reason: "empty_response" };
    }
    return { ok: true, text, toolCalls };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return {
      ok: false,
      reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error",
    };
  }
}

async function callOpenAiWithToolLoop(params: {
  provider: Exclude<AiProviderId, "gemini">;
  url: string;
  apiKey?: string;
  model: string;
  extraHeaders?: Record<string, string>;
  systemPrompt: string;
  messages: AiChatMessage[];
  tools?: AiToolDefinition[];
  executeTool?: AiToolExecutor;
  maxToolRounds: number;
  maxTokens: number;
  temperature: number;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<
  | { ok: true; text: string; toolCalls: AiToolCallRecord[] }
  | { ok: false; status?: number; reason: string; toolCalls: AiToolCallRecord[] }
> {
  const wireMessages: OpenAiWireMessage[] = [
    { role: "system", content: params.systemPrompt },
    ...params.messages.map((m) => ({ role: m.role, content: m.content })),
  ];
  const toolLog: AiToolCallRecord[] = [];
  const seenCalls = new Set<string>();
  const canUseTools =
    Boolean(params.executeTool) &&
    Array.isArray(params.tools) &&
    params.tools.length > 0 &&
    !isQwenModel(params.model);

  if (!canUseTools) {
    const single = await runOpenAiSingleTurn({
      provider: params.provider,
      url: params.url,
      apiKey: params.apiKey,
      model: params.model,
      extraHeaders: params.extraHeaders,
      wireMessages,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });
    if (!single.ok) return { ...single, toolCalls: toolLog };
    return { ok: true, text: single.text, toolCalls: toolLog };
  }

  for (let round = 0; round < params.maxToolRounds; round++) {
    const turn = await runOpenAiSingleTurn({
      provider: params.provider,
      url: params.url,
      apiKey: params.apiKey,
      model: params.model,
      extraHeaders: params.extraHeaders,
      wireMessages,
      tools: params.tools,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });
    if (!turn.ok) return { ...turn, toolCalls: toolLog };
    if (turn.toolCalls.length === 0) {
      return { ok: true, text: turn.text, toolCalls: toolLog };
    }

    let duplicateHit = false;
    const executedToolMsgs: OpenAiWireMessage[] = [];
    const acceptedCalls: OpenAiToolCallWire[] = [];

    for (const tc of turn.toolCalls.slice(0, 4)) {
      const args = safeParseToolArgs(tc.function.arguments);
      const sig = `${tc.function.name}:${stableJson(args)}`;
      if (seenCalls.has(sig)) {
        duplicateHit = true;
        toolLog.push({ name: tc.function.name, args, ok: false, duplicateBlocked: true });
        continue;
      }
      seenCalls.add(sig);
      acceptedCalls.push(tc);
      try {
        const res = await params.executeTool!(tc.function.name, args);
        toolLog.push({ name: tc.function.name, args, ok: true });
        executedToolMsgs.push({
          role: "tool",
          tool_call_id: tc.id,
          name: tc.function.name,
          content: serializeToolResult(res),
        });
      } catch {
        toolLog.push({ name: tc.function.name, args, ok: false });
        executedToolMsgs.push({
          role: "tool",
          tool_call_id: tc.id,
          name: tc.function.name,
          content: JSON.stringify({ error: "tool_execution_failed" }),
        });
      }
    }

    if (acceptedCalls.length > 0) {
      wireMessages.push({
        role: "assistant",
        content: turn.text || null,
        tool_calls: acceptedCalls,
      });
      wireMessages.push(...executedToolMsgs);
    }

    if (duplicateHit) {
      break;
    }
  }

  // Final synthesis turn with `tools` omitted so the model MUST emit its grounded final answer
  const finalTurn = await runOpenAiSingleTurn({
    provider: params.provider,
    url: params.url,
    apiKey: params.apiKey,
    model: params.model,
    extraHeaders: params.extraHeaders,
    wireMessages,
    maxTokens: params.maxTokens,
    temperature: params.temperature,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });
  if (!finalTurn.ok) return { ...finalTurn, toolCalls: toolLog };
  return { ok: true, text: finalTurn.text, toolCalls: toolLog };
}

/* ─────────────────────────── Gemini Native Wire ─────────────────────────── */

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  [key: string]: unknown;
}

interface GeminiContentTurn {
  role: "user" | "model";
  parts: GeminiPart[];
}

function toGeminiSchemaType(t: string): string {
  switch (t.toLowerCase()) {
    case "object":
      return "OBJECT";
    case "array":
      return "ARRAY";
    case "number":
      return "NUMBER";
    case "boolean":
      return "BOOLEAN";
    default:
      return "STRING";
  }
}

function buildGeminiFunctionDeclarations(tools: AiToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((t) => {
    const props: Record<string, Record<string, unknown>> = {};
    for (const [k, prop] of Object.entries(t.parameters.properties)) {
      props[k] = {
        type: toGeminiSchemaType(prop.type),
        ...(prop.description ? { description: prop.description } : {}),
        ...(prop.enum ? { enum: prop.enum } : {}),
        ...(prop.items ? { items: { type: toGeminiSchemaType(prop.items.type) } } : {}),
      };
    }
    return {
      name: t.name,
      description: t.description,
      parameters: {
        type: "OBJECT",
        properties: props,
        ...(t.parameters.required && t.parameters.required.length > 0
          ? { required: t.parameters.required }
          : {}),
      },
    };
  });
}

function extractGeminiResponse(json: unknown): {
  text: string;
  rawParts: GeminiPart[];
  functionCalls: Array<{ name: string; args: Record<string, unknown>; rawPart: GeminiPart }>;
} {
  if (!json || typeof json !== "object") {
    return { text: "", rawParts: [], functionCalls: [] };
  }
  const candidates = (json as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { text: "", rawParts: [], functionCalls: [] };
  }
  const parts = (candidates[0] as { content?: { parts?: unknown } })?.content?.parts;
  if (!Array.isArray(parts)) {
    return { text: "", rawParts: [], functionCalls: [] };
  }

  const rawParts: GeminiPart[] = [];
  const textChunks: string[] = [];
  const functionCalls: Array<{ name: string; args: Record<string, unknown>; rawPart: GeminiPart }> = [];

  for (const p of parts) {
    if (!p || typeof p !== "object") continue;
    const part = p as GeminiPart;
    rawParts.push(part);
    if (part.thought === true) continue;
    if (typeof part.text === "string" && part.text) {
      textChunks.push(part.text);
    }
    if (part.functionCall && typeof part.functionCall.name === "string" && part.functionCall.name.trim()) {
      functionCalls.push({
        name: part.functionCall.name.trim(),
        args: safeParseToolArgs(part.functionCall.args),
        rawPart: part,
      });
    }
  }

  return {
    text: textChunks.join("").trim(),
    rawParts,
    functionCalls,
  };
}

function buildGeminiUrls(
  model: string,
  apiKey: string,
  env: Record<string, string | undefined>,
): string[] {
  const genLangUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const vertexUrl = `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`;

  if (readEnv(env, "GEMINI_USE_VERTEX") === "1") {
    return [vertexUrl];
  }
  // Default ALL Gemini keys (`AIza...` AND `AQ....`) to `generativelanguage.googleapis.com/v1beta`!
  // Only fall back to Vertex Express if `generativelanguage` returns 401/403 on an `AQ.` key.
  return apiKey.startsWith("AQ.") ? [genLangUrl, vertexUrl] : [genLangUrl];
}

async function runGeminiSingleTurn(params: {
  apiKey: string;
  model: string;
  env: Record<string, string | undefined>;
  systemPrompt: string;
  contents: GeminiContentTurn[];
  tools?: AiToolDefinition[];
  maxTokens: number;
  temperature: number;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<
  | {
      ok: true;
      text: string;
      rawParts: GeminiPart[];
      functionCalls: Array<{ name: string; args: Record<string, unknown>; rawPart: GeminiPart }>;
    }
  | { ok: false; status?: number; reason: string }
> {
  const urls = buildGeminiUrls(params.model, params.apiKey, params.env);
  const thinkingModel = isGeminiThinkingModel(params.model);
  const effectiveMaxOutput = thinkingModel
    ? Math.max(1536, params.maxTokens)
    : params.maxTokens;

  const generationConfig: Record<string, unknown> = {
    temperature: params.temperature,
    maxOutputTokens: effectiveMaxOutput,
  };
  if (thinkingModel) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const body: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: params.systemPrompt }],
    },
    contents: params.contents,
    generationConfig,
  };

  if (Array.isArray(params.tools) && params.tools.length > 0) {
    body.tools = [{ functionDeclarations: buildGeminiFunctionDeclarations(params.tools) }];
  }

  let lastFailure: { ok: false; status?: number; reason: string } = {
    ok: false,
    reason: "network_error",
  };

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i]!;
    try {
      const res = await params.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": params.apiKey,
        },
        signal: buildAbortSignal(params.timeoutMs),
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        lastFailure = { ok: false, status: res.status, reason: `http_${res.status}` };
        // Only fall through to Vertex Express URL if `generativelanguage` returned 401/403 on an `AQ.` key
        if ((res.status === 401 || res.status === 403) && i + 1 < urls.length) {
          continue;
        }
        return lastFailure;
      }

      const json = (await res.json().catch(() => null)) as unknown;
      const parsed = extractGeminiResponse(json);
      if (!parsed.text && parsed.functionCalls.length === 0) {
        return { ok: false, status: res.status, reason: "empty_response" };
      }
      return { ok: true, ...parsed };
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      lastFailure = {
        ok: false,
        reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error",
      };
      return lastFailure;
    }
  }

  return lastFailure;
}

async function callGeminiWithToolLoop(params: {
  apiKey: string;
  model: string;
  env: Record<string, string | undefined>;
  systemPrompt: string;
  messages: AiChatMessage[];
  tools?: AiToolDefinition[];
  executeTool?: AiToolExecutor;
  maxToolRounds: number;
  maxTokens: number;
  temperature: number;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<
  | { ok: true; text: string; toolCalls: AiToolCallRecord[] }
  | { ok: false; status?: number; reason: string; toolCalls: AiToolCallRecord[] }
> {
  const contents: GeminiContentTurn[] = params.messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  const toolLog: AiToolCallRecord[] = [];
  const seenCalls = new Set<string>();
  const canUseTools =
    Boolean(params.executeTool) && Array.isArray(params.tools) && params.tools.length > 0;

  if (!canUseTools) {
    const single = await runGeminiSingleTurn({
      apiKey: params.apiKey,
      model: params.model,
      env: params.env,
      systemPrompt: params.systemPrompt,
      contents,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });
    if (!single.ok) return { ...single, toolCalls: toolLog };
    return { ok: true, text: single.text, toolCalls: toolLog };
  }

  for (let round = 0; round < params.maxToolRounds; round++) {
    const turn = await runGeminiSingleTurn({
      apiKey: params.apiKey,
      model: params.model,
      env: params.env,
      systemPrompt: params.systemPrompt,
      contents,
      tools: params.tools,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });
    if (!turn.ok) return { ...turn, toolCalls: toolLog };
    if (turn.functionCalls.length === 0) {
      return { ok: true, text: turn.text, toolCalls: toolLog };
    }

    let duplicateHit = false;
    const responseParts: GeminiPart[] = [];
    const acceptedModelParts: GeminiPart[] = [];

    for (const fc of turn.functionCalls.slice(0, 4)) {
      const sig = `${fc.name}:${stableJson(fc.args)}`;
      if (seenCalls.has(sig)) {
        duplicateHit = true;
        toolLog.push({ name: fc.name, args: fc.args, ok: false, duplicateBlocked: true });
        continue;
      }
      seenCalls.add(sig);
      acceptedModelParts.push(fc.rawPart ?? { functionCall: { name: fc.name, args: fc.args } });

      try {
        const res = await params.executeTool!(fc.name, fc.args);
        toolLog.push({ name: fc.name, args: fc.args, ok: true });
        const serialized = serializeToolResult(res);
        let parsedResp: unknown = serialized;
        try {
          parsedResp = JSON.parse(serialized);
        } catch {
          parsedResp = serialized;
        }
        responseParts.push({
          functionResponse: {
            name: fc.name,
            response: { result: parsedResp },
          },
        });
      } catch {
        toolLog.push({ name: fc.name, args: fc.args, ok: false });
        responseParts.push({
          functionResponse: {
            name: fc.name,
            response: { error: "tool_execution_failed" },
          },
        });
      }
    }

    if (acceptedModelParts.length > 0 && responseParts.length > 0) {
      contents.push({ role: "model", parts: acceptedModelParts });
      contents.push({ role: "user", parts: responseParts });
    }

    if (duplicateHit) {
      break;
    }
  }

  // Final synthesis turn with `tools` omitted so Gemini MUST write its grounded final reply
  const finalTurn = await runGeminiSingleTurn({
    apiKey: params.apiKey,
    model: params.model,
    env: params.env,
    systemPrompt: params.systemPrompt,
    contents,
    maxTokens: params.maxTokens,
    temperature: params.temperature,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });
  if (!finalTurn.ok) return { ...finalTurn, toolCalls: toolLog };
  return { ok: true, text: finalTurn.text, toolCalls: toolLog };
}

/* ─────────────────────────── Public Gateway Entrypoints ─────────────────────────── */

/**
 * Invokes configured free AI providers in priority order WITH native multi-turn
 * function calling (Gemini `functionDeclarations` + OpenAI/Groq `tools`) and a hard
 * duplicate-call / round-cap guard.
 */
export async function callAiGatewayWithTools(
  input: AiGatewayWithToolsInput,
  deps: AiGatewayDeps = {},
): Promise<AiGatewayWithToolsResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const profile = input.profile ?? "worker";
  const maxTokens = Math.min(
    Math.max(120, input.maxTokens ?? (profile === "worker" ? 1500 : 2048)),
    2400,
  );
  const rawTemp =
    typeof input.temperature === "number" && Number.isFinite(input.temperature)
      ? input.temperature
      : 0.25;
  const temperature = Math.min(0.7, Math.max(0.2, rawTemp));
  const maxToolRounds = Math.min(4, Math.max(1, input.maxToolRounds ?? 3));
  const hasTools =
    Boolean(input.executeTool) && Array.isArray(input.tools) && input.tools.length > 0;

  const configured = getConfiguredAiProviders(env);
  const attempts: AiGatewayAttempt[] = [];
  const allToolCalls: AiToolCallRecord[] = [];

  for (const provider of configured) {
    if (provider === "custom") {
      const base = readEnv(env, "AI_BASE_URL").replace(/\/+$/, "");
      const model = readEnv(env, "AI_MODEL");
      const apiKey = readEnv(env, "AI_API_KEY") || undefined;
      const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
      const out = await callOpenAiWithToolLoop({
        provider: "custom",
        url,
        apiKey,
        model,
        systemPrompt: input.systemPrompt,
        messages: input.messages,
        tools: hasTools ? input.tools : undefined,
        executeTool: hasTools ? input.executeTool : undefined,
        maxToolRounds,
        maxTokens,
        temperature,
        fetchImpl,
        timeoutMs,
      });
      allToolCalls.push(...out.toolCalls);
      attempts.push({
        provider,
        model,
        ok: out.ok,
        ...(!out.ok ? { status: out.status, reason: out.reason } : {}),
      });
      if (out.ok) {
        return { ok: true, provider, model, text: out.text, attempts, toolCalls: allToolCalls };
      }
      continue;
    }

    if (provider === "opencode") {
      const apiKey =
        readEnv(env, "OPENCODE_API_KEY") ||
        (readEnv(env, "OPENCODE_ALLOW_PUBLIC") === "1" ? "public" : "");
      if (!apiKey) continue;
      const models = dedupeModels([
        readEnv(env, "OPENCODE_MODEL"),
        "big-pickle",
        "deepseek-v4.1-flash-free",
      ]);
      for (const model of models) {
        const out = await callOpenAiWithToolLoop({
          provider: "opencode",
          url: "https://opencode.ai/zen/v1/chat/completions",
          apiKey,
          model,
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          tools: hasTools ? input.tools : undefined,
          executeTool: hasTools ? input.executeTool : undefined,
          maxToolRounds,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        allToolCalls.push(...out.toolCalls);
        attempts.push({
          provider,
          model,
          ok: out.ok,
          ...(!out.ok ? { status: out.status, reason: out.reason } : {}),
        });
        if (out.ok) {
          return { ok: true, provider, model, text: out.text, attempts, toolCalls: allToolCalls };
        }
        if (out.status === 401 || out.status === 403) break;
      }
      continue;
    }

    if (provider === "gemini") {
      const apiKey = readEnv(env, "GEMINI_API_KEY");
      if (!apiKey) continue;
      const models = dedupeModels([
        readEnv(env, "GEMINI_MODEL"),
        "gemini-3.8-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-flash-lite-latest",
        "gemini-3-flash-preview",
      ]);
      for (const model of models) {
        const out = await callGeminiWithToolLoop({
          apiKey,
          model,
          env,
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          tools: hasTools ? input.tools : undefined,
          executeTool: hasTools ? input.executeTool : undefined,
          maxToolRounds,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        allToolCalls.push(...out.toolCalls);
        attempts.push({
          provider,
          model,
          ok: out.ok,
          ...(!out.ok ? { status: out.status, reason: out.reason } : {}),
        });
        if (out.ok) {
          return { ok: true, provider, model, text: out.text, attempts, toolCalls: allToolCalls };
        }
        if (out.status === 401 || out.status === 403) break;
      }
      continue;
    }

    if (provider === "groq") {
      const apiKey = readEnv(env, "GROQ_API_KEY");
      if (!apiKey) continue;
      const configuredGroqModel = readEnv(env, "GROQ_MODEL");
      // Tool-calling turns NEVER use `qwen*` models; if all tool-capable models fail,
      // fall through cleanly to a final non-tool qwen fallback only when not looping.
      const toolCapableModels =
        profile === "admin"
          ? dedupeModels([configuredGroqModel, "openai/gpt-oss-120b", "openai/gpt-oss-20b"]).filter(
              (m) => !isQwenModel(m),
            )
          : dedupeModels([configuredGroqModel, "openai/gpt-oss-20b", "openai/gpt-oss-120b"]).filter(
              (m) => !isQwenModel(m),
            );
      const nonToolModels =
        profile === "admin"
          ? dedupeModels([
              configuredGroqModel,
              "openai/gpt-oss-120b",
              "qwen/qwen3.8-27b",
              "openai/gpt-oss-20b",
            ])
          : dedupeModels([
              configuredGroqModel,
              "openai/gpt-oss-20b",
              "qwen/qwen3.8-27b",
              "openai/gpt-oss-120b",
            ]);

      const models = hasTools ? toolCapableModels : nonToolModels;
      let groqAuthFailed = false;
      for (const model of models) {
        const out = await callOpenAiWithToolLoop({
          provider: "groq",
          url: "https://api.groq.com/openai/v1/chat/completions",
          apiKey,
          model,
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          tools: hasTools ? input.tools : undefined,
          executeTool: hasTools ? input.executeTool : undefined,
          maxToolRounds,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        allToolCalls.push(...out.toolCalls);
        attempts.push({
          provider,
          model,
          ok: out.ok,
          ...(!out.ok ? { status: out.status, reason: out.reason } : {}),
        });
        if (out.ok) {
          return { ok: true, provider, model, text: out.text, attempts, toolCalls: allToolCalls };
        }
        if (out.status === 401 || out.status === 403) {
          groqAuthFailed = true;
          break;
        }
      }
      // If tool-capable Groq models all failed (e.g. 429) and auth is valid, try non-tool qwen fallback cleanly
      if (hasTools && !groqAuthFailed) {
        const fallbackModel = "qwen/qwen3.8-27b";
        const out = await callOpenAiWithToolLoop({
          provider: "groq",
          url: "https://api.groq.com/openai/v1/chat/completions",
          apiKey,
          model: fallbackModel,
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          maxToolRounds: 1,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        attempts.push({
          provider,
          model: fallbackModel,
          ok: out.ok,
          ...(!out.ok ? { status: out.status, reason: out.reason } : {}),
        });
        if (out.ok) {
          return { ok: true, provider, model: fallbackModel, text: out.text, attempts, toolCalls: allToolCalls };
        }
      }
      continue;
    }

    if (provider === "openrouter") {
      const apiKey = readEnv(env, "OPENROUTER_API_KEY");
      if (!apiKey) continue;
      const referer = readEnv(env, "NEXT_PUBLIC_APP_URL") || "https://worker.mft.com";
      const models = dedupeModels([readEnv(env, "OPENROUTER_MODEL"), "openrouter/free"]);
      for (const model of models) {
        const out = await callOpenAiWithToolLoop({
          provider: "openrouter",
          url: "https://openrouter.ai/api/v1/chat/completions",
          apiKey,
          model,
          extraHeaders: {
            "HTTP-Referer": referer,
            "X-Title": "MFT Studio AI",
          },
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          tools: hasTools ? input.tools : undefined,
          executeTool: hasTools ? input.executeTool : undefined,
          maxToolRounds,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        allToolCalls.push(...out.toolCalls);
        attempts.push({
          provider,
          model,
          ok: out.ok,
          ...(!out.ok ? { status: out.status, reason: out.reason } : {}),
        });
        if (out.ok) {
          return { ok: true, provider, model, text: out.text, attempts, toolCalls: allToolCalls };
        }
        if (out.status === 401 || out.status === 403) break;
      }
    }
  }

  return {
    ok: false,
    provider: "local",
    model: "local-deterministic",
    text: "",
    attempts,
    toolCalls: allToolCalls,
  };
}

/**
 * Backwards-compatible text-only AI gateway (delegates to `callAiGatewayWithTools` with no tools).
 */
export async function callAiGateway(
  input: AiGatewayInput,
  deps: AiGatewayDeps = {},
): Promise<AiGatewayResult> {
  const res = await callAiGatewayWithTools(input, deps);
  return {
    ok: res.ok,
    provider: res.provider,
    model: res.model,
    text: res.text,
    attempts: res.attempts,
  };
}

/**
 * Extracts and strips an optional ```mft-actions ... ``` (or trailing ```json ... ```
 * containing `actions`/`draft`/`drafts`) JSON block from an LLM reply.
 * Never throws on malformed LLM JSON.
 */
export function extractMftActionsBlock(rawText: string): {
  reply: string;
  parsed: { actions?: unknown[]; draft?: unknown; drafts?: unknown[] } | null;
} {
  const text = String(rawText ?? "");
  const match = /```mft-actions\s*([\s\S]*?)```/i.exec(text);
  if (match) {
    const reply = text.replace(/```mft-actions[\s\S]*?```/gi, "").trim();
    try {
      const parsed = JSON.parse(match[1].trim()) as {
        actions?: unknown[];
        draft?: unknown;
        drafts?: unknown[];
      };
      if (parsed && typeof parsed === "object") {
        return { reply, parsed };
      }
      return { reply, parsed: null };
    } catch {
      return { reply, parsed: null };
    }
  }

  // Fallback: handle a trailing ```json ... ``` block ONLY if it carries actions/draft/drafts
  const jsonFence = /```json\s*([\s\S]*?)```\s*$/i.exec(text);
  if (jsonFence) {
    try {
      const parsed = JSON.parse(jsonFence[1].trim()) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        ("actions" in parsed || "draft" in parsed || "drafts" in parsed)
      ) {
        const reply = text.slice(0, jsonFence.index).trim();
        return {
          reply,
          parsed: parsed as { actions?: unknown[]; draft?: unknown; drafts?: unknown[] },
        };
      }
    } catch {
      /* ignore non-action JSON block */
    }
  }

  // Strip any truncated/unclosed trailing mft-actions fence cleanly
  const strippedUnclosed = text.replace(/```mft-actions[\s\S]*$/i, "").trim();
  return { reply: strippedUnclosed, parsed: null };
}
