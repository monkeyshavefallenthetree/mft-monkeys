/**
 * Server-side Neural Text-to-Speech (TTS) engine for `POST /api/ai/worker/tts`.
 *
 * Security & privacy invariants:
 * - Strictly requires a verified Firebase Bearer ID token + approved worker (`status === "approved"`).
 * - Enforces per-UID rate limiting (`checkWorkerRateLimit`).
 * - ZERO persistence of spoken text or generated audio.
 * - ZERO internal `X-TTS-Provider` / `X-TTS-Model` headers or API keys leaked to workers.
 *
 * Provider chain:
 * 1. Google Gemini Neural TTS (`GEMINI_API_KEY` on `generativelanguage.googleapis.com/v1beta`
 *    with `x-goog-api-key` header):
 *      - Primary: `gemini-3.8-flash-lite-tts` (returns `audio/wav` or L16 PCM)
 *      - Fallback: `gemini-3.1-flash-tts-preview` (`audio/l16; rate=24000; channels=1` wrapped in 44-byte RIFF WAV header)
 * 2. Optional Groq Orpheus TTS (`GROQ_ORPHEUS_TTS_ENABLED === "1"` + `GROQ_API_KEY`):
 *      - `canopylabs/orpheus-arabic-saudi` / `canopylabs/orpheus-v1-english`
 */

import { NextRequest, NextResponse } from "next/server";
import { sanitizeTextForSpeech } from "@/lib/worker/voiceSpeech";
import { extractBearerToken, verifyApprovedWorkerToken } from "./workerAiAuth";
import { checkWorkerRateLimit } from "./workerAiHandler";
import type { WorkerVoiceDialect } from "./workerAiTypes";

const DEFAULT_TTS_TIMEOUT_MS = 20_000;
const MAX_TTS_INPUT_CHARS = 900;

function readEnv(env: Record<string, string | undefined>, key: string): string {
  return String(env[key] ?? "").trim();
}

function normalizeDialect(raw: unknown): WorkerVoiceDialect {
  const s = String(raw ?? "").trim();
  if (s === "ar-SA" || s === "en-US" || s === "ar-EG") return s;
  return "ar-EG";
}

function buildAbortSignal(timeoutMs: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  const ac = new AbortController();
  setTimeout(() => ac.abort(), timeoutMs);
  return ac.signal;
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes (`audio/l16`) with a standard 44-byte RIFF/WAVE header.
 */
export function pcm16ToWavBuffer(
  pcmBytes: Uint8Array,
  sampleRate = 24000,
  channels = 1,
): Buffer {
  const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 24000;
  const safeChannels = Number.isFinite(channels) && channels > 0 ? Math.round(channels) : 1;
  const bitsPerSample = 16;
  const blockAlign = safeChannels * (bitsPerSample / 8);
  const byteRate = safeRate * blockAlign;
  const dataSize = pcmBytes.byteLength;

  // Allocate a dedicated ArrayBuffer so `byteOffset` is always 0 (safe for both Buffer & DataView(buf.buffer))
  const out = Buffer.from(new ArrayBuffer(44 + dataSize));
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + dataSize, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16); // PCM subchunk1 size
  out.writeUInt16LE(1, 20); // PCM format
  out.writeUInt16LE(safeChannels, 22);
  out.writeUInt32LE(safeRate, 24);
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(bitsPerSample, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(dataSize, 40);
  if (dataSize > 0) {
    out.set(pcmBytes, 44);
  }
  return out;
}

function isRiffWav(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  );
}

function parsePcmMimeParams(mimeType: string): { sampleRate: number; channels: number } {
  const rateMatch = /rate=(\d+)/i.exec(mimeType);
  const chanMatch = /channels=(\d+)/i.exec(mimeType);
  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
  const channels = chanMatch ? Number(chanMatch[1]) : 1;
  return {
    sampleRate: Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : 24000,
    channels: Number.isFinite(channels) && channels >= 1 && channels <= 2 ? channels : 1,
  };
}

function buildGeminiTtsPrompt(text: string, dialect: WorkerVoiceDialect): string {
  if (dialect === "en-US") {
    return `Read aloud naturally and clearly in English: ${text}`;
  }
  if (dialect === "ar-SA") {
    return `Read aloud naturally in clear Modern Standard Arabic: ${text}`;
  }
  return `Read aloud naturally in Egyptian Arabic: ${text}`;
}

function buildGeminiTtsUrls(
  model: string,
  apiKey: string,
  env: Record<string, string | undefined>,
): string[] {
  const genLangUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const vertexUrl = `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
  if (readEnv(env, "GEMINI_USE_VERTEX") === "1") {
    return [vertexUrl];
  }
  return apiKey.startsWith("AQ.") ? [genLangUrl, vertexUrl] : [genLangUrl];
}

export interface SynthesizeTtsResult {
  ok: true;
  audioBuffer: Buffer;
  audioBytes: Uint8Array;
  mimeType: "audio/wav";
  provider: "gemini" | "groq";
  model: string;
}

export interface SynthesizeTtsFailure {
  ok: false;
  status: number;
  error: string;
}

export interface WorkerTtsDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  nowMs?: number;
  timeoutMs?: number;
}

const MAX_TTS_CACHE_ENTRIES = 24;
const ttsAudioCache = new Map<string, SynthesizeTtsResult>();

export function resetWorkerTtsCache(): void {
  ttsAudioCache.clear();
}

function getCachedTtsResult(key: string): SynthesizeTtsResult | null {
  const hit = ttsAudioCache.get(key);
  if (!hit) return null;
  const cloned = Buffer.from(hit.audioBuffer);
  return {
    ...hit,
    audioBuffer: cloned,
    audioBytes: cloned,
  };
}

function setCachedTtsResult(key: string, res: SynthesizeTtsResult): void {
  if (ttsAudioCache.size >= MAX_TTS_CACHE_ENTRIES) {
    const oldest = ttsAudioCache.keys().next().value;
    if (oldest !== undefined) ttsAudioCache.delete(oldest);
  }
  const cloned = Buffer.from(res.audioBuffer);
  ttsAudioCache.set(key, {
    ...res,
    audioBuffer: cloned,
    audioBytes: cloned,
  });
}

async function synthesizeWithGemini(params: {
  text: string;
  dialect: WorkerVoiceDialect;
  apiKey: string;
  env: Record<string, string | undefined>;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<SynthesizeTtsResult | null> {
  const configuredModel = readEnv(params.env, "GEMINI_TTS_MODEL");
  const models = Array.from(
    new Set(
      [
        configuredModel,
        "gemini-3.8-flash-tts",
        "gemini-2.5-flash-preview-tts",
        "gemini-3.8-flash-lite-tts",
        "gemini-3.1-flash-tts-preview",
      ].filter(Boolean),
    ),
  );
  const voiceName = params.dialect === "en-US" ? "Puck" : "Aoede";
  const promptText = buildGeminiTtsPrompt(params.text, params.dialect);

  for (const model of models) {
    const urls = buildGeminiTtsUrls(model, params.apiKey, params.env);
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
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: promptText }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName,
                  },
                },
              },
            },
          }),
        });

        if (!res.ok) {
          if ((res.status === 401 || res.status === 403) && i + 1 < urls.length) {
            continue;
          }
          if (res.status === 401 || res.status === 403) {
            return null;
          }
          break;
        }

        const json = (await res.json().catch(() => null)) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                inlineData?: { mimeType?: string; data?: string };
              }>;
            };
          }>;
        } | null;

        const parts = json?.candidates?.[0]?.content?.parts;
        if (!Array.isArray(parts)) break;
        const audioPart = parts.find(
          (p) => typeof p?.inlineData?.data === "string" && p.inlineData.data.length > 0,
        );
        if (!audioPart?.inlineData?.data) break;

        const rawBytes = Buffer.from(audioPart.inlineData.data, "base64");
        if (rawBytes.byteLength === 0) break;

        const mime = String(audioPart.inlineData.mimeType || "").toLowerCase();
        if (isRiffWav(rawBytes) || mime === "audio/wav" || mime === "audio/x-wav") {
          return {
            ok: true,
            audioBuffer: rawBytes,
            audioBytes: rawBytes,
            mimeType: "audio/wav",
            provider: "gemini",
            model,
          };
        }

        const { sampleRate, channels } = parsePcmMimeParams(mime);
        const wavBuf = pcm16ToWavBuffer(rawBytes, sampleRate, channels);
        return {
          ok: true,
          audioBuffer: wavBuf,
          audioBytes: wavBuf,
          mimeType: "audio/wav",
          provider: "gemini",
          model,
        };
      } catch {
        break;
      }
    }
  }
  return null;
}

async function synthesizeWithGroqOrpheus(params: {
  text: string;
  dialect: WorkerVoiceDialect;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<SynthesizeTtsResult | null> {
  const model =
    params.dialect === "en-US"
      ? "canopylabs/orpheus-v1-english"
      : "canopylabs/orpheus-arabic-saudi";
  const voice = params.dialect === "en-US" ? "troy" : "fahad";

  try {
    const res = await params.fetchImpl("https://api.groq.com/openai/v1/audio/speech", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      },
      signal: buildAbortSignal(params.timeoutMs),
      body: JSON.stringify({
        model,
        voice,
        input: params.text,
        response_format: "wav",
      }),
    });
    if (!res.ok) return null;
    const arr = new Uint8Array(await res.arrayBuffer());
    if (arr.byteLength === 0) return null;
    const buf = isRiffWav(arr) ? Buffer.from(arr) : pcm16ToWavBuffer(arr, 24000, 1);
    return {
      ok: true,
      audioBuffer: buf,
      audioBytes: buf,
      mimeType: "audio/wav",
      provider: "groq",
      model,
    };
  } catch {
    return null;
  }
}

/**
 * Pure server TTS pipeline (`gemini-3.8-flash-lite-tts` -> `gemini-3.1-flash-tts-preview`
 * -> optional Groq Orpheus when `GROQ_ORPHEUS_TTS_ENABLED === "1"`).
 */
export async function synthesizeSpeechBuffer(
  params: {
    text: string;
    dialect?: WorkerVoiceDialect;
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  },
  deps: WorkerTtsDeps = {},
): Promise<SynthesizeTtsResult | SynthesizeTtsFailure> {
  const fetchImpl = params.fetchImpl ?? deps.fetchImpl ?? fetch;
  const env = params.env ?? deps.env ?? process.env;
  const timeoutMs = params.timeoutMs ?? deps.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
  const dialect = normalizeDialect(params.dialect);

  const cleaned = sanitizeTextForSpeech(params.text).slice(0, MAX_TTS_INPUT_CHARS).trim();
  if (!cleaned) {
    return { ok: false, status: 400, error: "Nothing to speak." };
  }

  const geminiKey = readEnv(env, "GEMINI_API_KEY");
  const groqKey = readEnv(env, "GROQ_API_KEY");
  const orpheusEnabled = readEnv(env, "GROQ_ORPHEUS_TTS_ENABLED") === "1";

  if (!geminiKey && !(orpheusEnabled && groqKey)) {
    return {
      ok: false,
      status: 503,
      error: "Server voice playback is not configured.",
    };
  }

  const cacheKey = `${dialect}:${cleaned}`;
  const cached = getCachedTtsResult(cacheKey);
  if (cached) {
    return cached;
  }

  if (geminiKey) {
    const gemOut = await synthesizeWithGemini({
      text: cleaned,
      dialect,
      apiKey: geminiKey,
      env,
      fetchImpl,
      timeoutMs,
    });
    if (gemOut) {
      setCachedTtsResult(cacheKey, gemOut);
      return gemOut;
    }
  }

  if (orpheusEnabled && groqKey) {
    const groqOut = await synthesizeWithGroqOrpheus({
      text: cleaned,
      dialect,
      apiKey: groqKey,
      fetchImpl,
      timeoutMs,
    });
    if (groqOut) {
      setCachedTtsResult(cacheKey, groqOut);
      return groqOut;
    }
  }

  return {
    ok: false,
    status: 503,
    error: "Neural voice playback temporarily unavailable.",
  };
}

/**
 * Route handler for `POST /api/ai/worker/tts`.
 * NEVER leaks internal `X-TTS-Provider` / `X-TTS-Model` headers or raw upstream details to workers.
 */
export async function handleWorkerTtsRequest(
  req: NextRequest,
  deps: WorkerTtsDeps = {},
): Promise<NextResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now();

  // 1. Verify Firebase Bearer ID token & approved worker status
  const token = extractBearerToken(req.headers.get("authorization"));
  const auth = await verifyApprovedWorkerToken(token, { fetchImpl, env });
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  // 2. Enforce per-UID rate limit
  const rl = checkWorkerRateLimit(auth.uid, nowMs);
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: "Too many requests right now. Please wait a moment and try again." },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(rl.retryAfterSec),
        },
      },
    );
  }

  // 3. Parse JSON body
  let body: Record<string, unknown>;
  try {
    const raw = (await req.json()) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json(
        { ok: false, error: "Invalid request payload." },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
    body = raw as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON body." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const text = String(body.text ?? "").trim();
  if (!text) {
    return NextResponse.json(
      { ok: false, error: "Missing text to speak." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  const dialect = normalizeDialect(body.dialect);

  // 4. Synthesize neural WAV audio
  const result = await synthesizeSpeechBuffer({
    text,
    dialect,
    fetchImpl,
    env,
    timeoutMs: deps.timeoutMs,
  });

  if (!result.ok) {
    if (result.status === 400) {
      return NextResponse.json(
        { ok: false, error: result.error },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      { ok: false, fallback: "browser" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  return new NextResponse(new Uint8Array(result.audioBuffer), {
    status: 200,
    headers: {
      "Content-Type": "audio/wav",
      "Cache-Control": "no-store",
    },
  });
}
