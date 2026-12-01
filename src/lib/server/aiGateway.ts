/**
 * Shared Multi-Provider Free AI Gateway (zero external npm dependencies; native `fetch`).
 *
 * Supported free providers (tried in `AI_PROVIDER_ORDER`, default:
 * custom -> opencode -> groq -> gemini -> openrouter -> local fallback):
 *   1. Custom OpenAI-compatible (`AI_BASE_URL` + `AI_MODEL` + optional `AI_API_KEY`)
 *   2. OpenCode Zen (`OPENCODE_API_KEY` or `OPENCODE_ALLOW_PUBLIC=1`, default `big-pickle`)
 *   3. Groq Free Tier (`GROQ_API_KEY`, worker default `openai/gpt-oss-20b`)
 *   4. Google Gemini Free Tier (`GEMINI_API_KEY`, fallback `gemini-2.5-flash` -> `gemini-3-flash-preview` -> `gemini-2.5-flash-lite`)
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

export interface AiGatewayInput {
  systemPrompt: string;
  messages: AiChatMessage[];
  /** Default worker-safe ceiling to stay comfortably under Groq 8,000 TPM. */
  maxTokens?: number;
  /** Never 0 (Groq rejects/degrades at 0); clamped to [0.2, 0.7]. */
  temperature?: number;
  /** Role profile determines default Groq model (`openai/gpt-oss-20b` for worker). */
  profile?: "worker" | "admin";
}

export interface AiGatewayResult {
  ok: boolean;
  provider: AiProviderId | "local";
  model: string;
  text: string;
  attempts: AiGatewayAttempt[];
}

export interface AiGatewayDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

const DEFAULT_PROVIDER_ORDER: AiProviderId[] = [
  "custom",
  "opencode",
  "groq",
  "gemini",
  "openrouter",
];

const DEFAULT_TIMEOUT_MS = 14_000;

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

function extractGeminiContent(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const candidates = (json as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return "";
  const parts = (candidates[0] as { content?: { parts?: unknown } })?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text?: unknown }).text ?? "") : ""))
    .join("")
    .trim();
}

function buildAbortSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

async function callOpenAiCompatible(params: {
  provider: Exclude<AiProviderId, "gemini">;
  url: string;
  apiKey?: string;
  model: string;
  extraHeaders?: Record<string, string>;
  systemPrompt: string;
  messages: AiChatMessage[];
  maxTokens: number;
  temperature: number;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ ok: true; text: string } | { ok: false; status?: number; reason: string }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(params.extraHeaders ?? {}),
  };
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  try {
    const res = await params.fetchImpl(params.url, {
      method: "POST",
      headers,
      signal: buildAbortSignal(params.timeoutMs),
      body: JSON.stringify({
        model: params.model,
        temperature: params.temperature,
        max_tokens: params.maxTokens,
        messages: [
          { role: "system", content: params.systemPrompt },
          ...params.messages.map((m) => ({ role: m.role, content: m.content })),
        ],
      }),
    });

    if (!res.ok) {
      return { ok: false, status: res.status, reason: `http_${res.status}` };
    }
    const json = (await res.json().catch(() => null)) as unknown;
    const text = extractOpenAiContent(json);
    if (!text) {
      return { ok: false, status: res.status, reason: "empty_response" };
    }
    return { ok: true, text };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return {
      ok: false,
      reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error",
    };
  }
}

async function callGeminiNative(params: {
  apiKey: string;
  model: string;
  systemPrompt: string;
  messages: AiChatMessage[];
  maxTokens: number;
  temperature: number;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ ok: true; text: string } | { ok: false; status?: number; reason: string }> {
  const isVertexExpress = params.apiKey.startsWith("AQ.");
  const url = isVertexExpress
    ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(params.model)}:generateContent`
    : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(params.model)}:generateContent`;
  try {
    const res = await params.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": params.apiKey,
      },
      signal: buildAbortSignal(params.timeoutMs),
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: params.systemPrompt }],
        },
        contents: params.messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        generationConfig: {
          temperature: params.temperature,
          maxOutputTokens: params.maxTokens,
        },
      }),
    });

    if (!res.ok) {
      return { ok: false, status: res.status, reason: `http_${res.status}` };
    }
    const json = (await res.json().catch(() => null)) as unknown;
    const text = extractGeminiContent(json);
    if (!text) {
      return { ok: false, status: res.status, reason: "empty_response" };
    }
    return { ok: true, text };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return {
      ok: false,
      reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error",
    };
  }
}

/**
 * Invokes configured free AI providers in order with soft fallthrough on any
 * auth/quota/rate-limit/model/network error. Returns `{ ok: false, provider: "local" }`
 * when no external providers succeed so the caller can render its deterministic local reply.
 */
export async function callAiGateway(
  input: AiGatewayInput,
  deps: AiGatewayDeps = {},
): Promise<AiGatewayResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const profile = input.profile ?? "worker";
  const maxTokens = Math.min(Math.max(120, input.maxTokens ?? (profile === "worker" ? 650 : 1100)), 1400);
  const rawTemp = typeof input.temperature === "number" && Number.isFinite(input.temperature) ? input.temperature : 0.3;
  const temperature = Math.min(0.7, Math.max(0.2, rawTemp));

  const configured = getConfiguredAiProviders(env);
  const attempts: AiGatewayAttempt[] = [];

  for (const provider of configured) {
    if (provider === "custom") {
      const base = readEnv(env, "AI_BASE_URL").replace(/\/+$/, "");
      const model = readEnv(env, "AI_MODEL");
      const apiKey = readEnv(env, "AI_API_KEY") || undefined;
      const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
      const out = await callOpenAiCompatible({
        provider: "custom",
        url,
        apiKey,
        model,
        systemPrompt: input.systemPrompt,
        messages: input.messages,
        maxTokens,
        temperature,
        fetchImpl,
        timeoutMs,
      });
      attempts.push({ provider, model, ok: out.ok, ...(!out.ok ? { status: out.status, reason: out.reason } : {}) });
      if (out.ok) return { ok: true, provider, model, text: out.text, attempts };
      continue;
    }

    if (provider === "opencode") {
      const apiKey = readEnv(env, "OPENCODE_API_KEY") || (readEnv(env, "OPENCODE_ALLOW_PUBLIC") === "1" ? "public" : "");
      if (!apiKey) continue;
      const models = dedupeModels([
        readEnv(env, "OPENCODE_MODEL"),
        "big-pickle",
        "deepseek-v4.1-flash-free",
      ]);
      for (const model of models) {
        const out = await callOpenAiCompatible({
          provider: "opencode",
          url: "https://opencode.ai/zen/v1/chat/completions",
          apiKey,
          model,
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        attempts.push({ provider, model, ok: out.ok, ...(!out.ok ? { status: out.status, reason: out.reason } : {}) });
        if (out.ok) return { ok: true, provider, model, text: out.text, attempts };
        // If workspace/key is blocked (401/403), skip remaining OpenCode models immediately
        if (out.status === 401 || out.status === 403) break;
      }
      continue;
    }

    if (provider === "groq") {
      const apiKey = readEnv(env, "GROQ_API_KEY");
      if (!apiKey) continue;
      const models =
        profile === "admin"
          ? dedupeModels([readEnv(env, "GROQ_MODEL"), "openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"])
          : dedupeModels([readEnv(env, "GROQ_MODEL"), "openai/gpt-oss-20b", "qwen/qwen3.8-27b"]);
      for (const model of models) {
        const out = await callOpenAiCompatible({
          provider: "groq",
          url: "https://api.groq.com/openai/v1/chat/completions",
          apiKey,
          model,
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        attempts.push({ provider, model, ok: out.ok, ...(!out.ok ? { status: out.status, reason: out.reason } : {}) });
        if (out.ok) return { ok: true, provider, model, text: out.text, attempts };
        if (out.status === 401 || out.status === 403) break;
      }
      continue;
    }

    if (provider === "gemini") {
      const apiKey = readEnv(env, "GEMINI_API_KEY");
      if (!apiKey) continue;
      const isVertexExpress = apiKey.startsWith("AQ.");
      const models = isVertexExpress
        ? dedupeModels([
            readEnv(env, "GEMINI_MODEL"),
            "gemini-2.5-flash",
            "gemini-2.5-flash-lite",
            "gemini-2.0-flash",
          ])
        : dedupeModels([
            readEnv(env, "GEMINI_MODEL"),
            "gemini-2.5-flash",
            "gemini-3-flash-preview",
            "gemini-2.5-flash-lite",
            "gemini-2.0-flash",
          ]);
      for (const model of models) {
        const out = await callGeminiNative({
          apiKey,
          model,
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        attempts.push({ provider, model, ok: out.ok, ...(!out.ok ? { status: out.status, reason: out.reason } : {}) });
        if (out.ok) return { ok: true, provider, model, text: out.text, attempts };
        if (out.status === 401 || out.status === 403) break;
      }
      continue;
    }

    if (provider === "openrouter") {
      const apiKey = readEnv(env, "OPENROUTER_API_KEY");
      if (!apiKey) continue;
      const referer = readEnv(env, "NEXT_PUBLIC_APP_URL") || "https://worker.mft.com";
      const models = dedupeModels([readEnv(env, "OPENROUTER_MODEL"), "openrouter/free"]);
      for (const model of models) {
        const out = await callOpenAiCompatible({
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
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        attempts.push({ provider, model, ok: out.ok, ...(!out.ok ? { status: out.status, reason: out.reason } : {}) });
        if (out.ok) return { ok: true, provider, model, text: out.text, attempts };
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
