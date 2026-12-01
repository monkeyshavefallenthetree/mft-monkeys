/**
 * Server-side Voice Speech-to-Text (STT) handler for `POST /api/ai/worker/transcribe`.
 *
 * Security & privacy invariants:
 * - Strictly requires a verified Firebase Bearer ID token + approved worker (`status === "approved"`).
 * - Enforces per-UID rate limiting (shares `checkWorkerRateLimit`).
 * - Strict audio MIME whitelist & 6 MB max file size.
 * - ZERO disk or Firestore persistence of audio bytes.
 * - Zero external npm dependencies (native `fetch` + `FormData`).
 *
 * Provider chain:
 * 1. Groq Whisper (`GROQ_API_KEY`): `whisper-large-v3-turbo` with Egyptian Arabic + MFT domain prompt.
 * 2. Google Gemini Audio Fallback (`GEMINI_API_KEY`, supporting both `AIza` AI Studio and `AQ.` Vertex Express
 *    with `x-goog-api-key` header — NEVER key in query string): `gemini-2.5-flash` multimodal `inlineData`.
 */

import { NextRequest, NextResponse } from "next/server";
import { extractBearerToken, verifyApprovedWorkerToken } from "./workerAiAuth";
import { checkWorkerRateLimit } from "./workerAiHandler";
import type { WorkerVoiceDialect } from "./workerAiTypes";

export const MAX_AUDIO_BYTES = 6 * 1024 * 1024; // 6 MB

export const ALLOWED_AUDIO_MIME_TYPES = new Set<string>([
  "audio/webm",
  "audio/mp4",
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/m4a",
  "audio/x-m4a",
]);

const MIME_TO_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "audio/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
};

const MFT_EGYPTIAN_WHISPER_PROMPT =
  "تاسك، تاسكات، مشروع، شيفت، شيك إن، أوفرتايم، أكونت مانجر، تقرير، إجازة، إذن تأخير، انصراف مبكر، مأمورية، لائحة، دعاء، جلوريا، MFT";

export function normalizeAudioMime(rawMime: string): string {
  const base = String(rawMime || "").split(";")[0]!.trim().toLowerCase();
  if (base === "video/webm") return "audio/webm";
  if (base === "video/mp4") return "audio/mp4";
  return base;
}

export function validateAudioFileMeta(mimeType: string, sizeBytes: number):
  | { ok: true; mime: string }
  | { ok: false; status: number; error: string } {
  const mime = normalizeAudioMime(mimeType);
  if (!mime || !ALLOWED_AUDIO_MIME_TYPES.has(mime)) {
    return {
      ok: false,
      status: 400,
      error: "Unsupported audio format. Allowed: webm, mp4, mpeg, ogg, wav, m4a.",
    };
  }
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return { ok: false, status: 400, error: "Audio clip is empty." };
  }
  if (sizeBytes > MAX_AUDIO_BYTES) {
    return { ok: false, status: 413, error: "Audio clip exceeds 6 MB maximum size." };
  }
  return { ok: true, mime };
}

function normalizeDialect(raw: unknown): WorkerVoiceDialect {
  const s = String(raw ?? "").trim();
  if (s === "ar-SA" || s === "en-US" || s === "ar-EG") return s;
  return "ar-EG";
}

function readEnv(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? "").trim();
}

export interface TranscribeAudioResult {
  ok: true;
  transcript: string;
  provider: "groq" | "gemini";
  dialect: WorkerVoiceDialect;
}

export interface TranscribeAudioFailure {
  ok: false;
  status: number;
  error: string;
}

export interface TranscribeDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  nowMs?: number;
  timeoutMs?: number;
}

function buildAbortSignal(timeoutMs: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  const ac = new AbortController();
  setTimeout(() => ac.abort(), timeoutMs);
  return ac.signal;
}

async function transcribeWithGroq(params: {
  audioBytes: Uint8Array;
  mime: string;
  dialect: WorkerVoiceDialect;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ ok: true; transcript: string } | { ok: false; reason: string }> {
  const ext = MIME_TO_EXT[params.mime] ?? "webm";
  const form = new FormData();
  const blob = new Blob([new Uint8Array(params.audioBytes)], { type: params.mime });
  form.append("file", blob, `voice.${ext}`);
  form.append("model", "whisper-large-v3-turbo");
  form.append("language", params.dialect.startsWith("en") ? "en" : "ar");
  form.append("response_format", "json");
  form.append("temperature", "0");
  if (!params.dialect.startsWith("en")) {
    form.append("prompt", MFT_EGYPTIAN_WHISPER_PROMPT);
  }

  try {
    const res = await params.fetchImpl("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: form,
      signal: buildAbortSignal(params.timeoutMs),
    });
    if (!res.ok) {
      return { ok: false, reason: `groq_http_${res.status}` };
    }
    const json = (await res.json().catch(() => null)) as { text?: unknown } | null;
    const text = typeof json?.text === "string" ? json.text.trim() : "";
    if (!text) return { ok: false, reason: "groq_empty" };
    return { ok: true, transcript: text.slice(0, 800) };
  } catch {
    return { ok: false, reason: "groq_network_error" };
  }
}

async function transcribeWithGemini(params: {
  audioBytes: Uint8Array;
  mime: string;
  dialect: WorkerVoiceDialect;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ ok: true; transcript: string } | { ok: false; reason: string }> {
  const isVertexExpress = params.apiKey.startsWith("AQ.");
  const models = isVertexExpress
    ? ["gemini-2.5-flash", "gemini-2.0-flash"]
    : ["gemini-2.5-flash", "gemini-2.5-flash-lite"];

  const base64Audio = Buffer.from(params.audioBytes).toString("base64");
  const geminiMime = params.mime === "audio/m4a" || params.mime === "audio/x-m4a"
    ? "audio/mp4"
    : params.mime === "audio/x-wav"
      ? "audio/wav"
      : params.mime === "audio/mp3"
        ? "audio/mpeg"
        : params.mime;

  const promptText =
    params.dialect === "en-US"
      ? "Transcribe this voice clip verbatim in English. Output ONLY the spoken transcript text with zero extra commentary."
      : params.dialect === "ar-SA"
        ? "اكتب تفريغًا حرفيًا دقيقًا لهذا التسجيل الصوتي باللغة العربية فقط بدون أي شرح أو إضافات."
        : "اكتب تفريغًا حرفيًا دقيقًا لهذا التسجيل الصوتي باللهجة المصرية أو العربية كما نطقها المتحدث (احتفظ بمصطلحات العمل مثل تاسك، مشروع، شيفت، أوفرتايم، MFT). اكتب النص المنطوق فقط بدون أي تعليق.";

  for (const model of models) {
    const url = isVertexExpress
      ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`
      : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    try {
      const res = await params.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": params.apiKey,
        },
        signal: buildAbortSignal(params.timeoutMs),
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                { text: promptText },
                { inlineData: { mimeType: geminiMime, data: base64Audio } },
              ],
            },
          ],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 400,
          },
        }),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          return { ok: false, reason: `gemini_http_${res.status}` };
        }
        continue;
      }
      const json = (await res.json().catch(() => null)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      } | null;
      const parts = json?.candidates?.[0]?.content?.parts;
      const text = Array.isArray(parts)
        ? parts
            .map((p) => (typeof p?.text === "string" ? p.text : ""))
            .join("")
            .trim()
        : "";
      if (text) {
        return { ok: true, transcript: text.slice(0, 800) };
      }
    } catch {
      continue;
    }
  }
  return { ok: false, reason: "gemini_failed" };
}

/**
 * Pure transcription pipeline: validates audio meta, tries Groq Whisper then Gemini Audio.
 */
export async function transcribeAudioBuffer(
  params: {
    audioBytes: Uint8Array;
    mimeType: string;
    dialect?: WorkerVoiceDialect;
  },
  deps: TranscribeDeps = {},
): Promise<TranscribeAudioResult | TranscribeAudioFailure> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const timeoutMs = deps.timeoutMs ?? 20_000;
  const dialect = normalizeDialect(params.dialect);

  const check = validateAudioFileMeta(params.mimeType, params.audioBytes.byteLength);
  if (!check.ok) {
    return check;
  }

  const groqKey = readEnv(env, "GROQ_API_KEY");
  const geminiKey = readEnv(env, "GEMINI_API_KEY");

  if (!groqKey && !geminiKey) {
    return {
      ok: false,
      status: 503,
      error: "Server voice transcription is not configured. Use browser live voice or type your message.",
    };
  }

  if (groqKey) {
    const groqOut = await transcribeWithGroq({
      audioBytes: params.audioBytes,
      mime: check.mime,
      dialect,
      apiKey: groqKey,
      fetchImpl,
      timeoutMs,
    });
    if (groqOut.ok) {
      return { ok: true, transcript: groqOut.transcript, provider: "groq", dialect };
    }
  }

  if (geminiKey) {
    const gemOut = await transcribeWithGemini({
      audioBytes: params.audioBytes,
      mime: check.mime,
      dialect,
      apiKey: geminiKey,
      fetchImpl,
      timeoutMs,
    });
    if (gemOut.ok) {
      return { ok: true, transcript: gemOut.transcript, provider: "gemini", dialect };
    }
  }

  return {
    ok: false,
    status: 502,
    error: "Could not transcribe audio right now. Please try again or type your message.",
  };
}

/**
 * Route handler for `POST /api/ai/worker/transcribe`.
 */
export async function handleWorkerTranscribeRequest(
  req: NextRequest,
  deps: TranscribeDeps = {},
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

  // 3. Parse multipart FormData audio upload
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Expected multipart/form-data with an 'audio' file." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const audioField = form.get("audio") ?? form.get("file");
  if (!audioField || typeof audioField === "string") {
    return NextResponse.json(
      { ok: false, error: "Missing audio file in form data." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const dialect = normalizeDialect(form.get("dialect"));
  const mimeType = audioField.type || "audio/webm";

  // Check declared size before buffering into memory
  const preCheck = validateAudioFileMeta(mimeType, audioField.size);
  if (!preCheck.ok) {
    return NextResponse.json(
      { ok: false, error: preCheck.error },
      { status: preCheck.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  const audioBytes = new Uint8Array(await audioField.arrayBuffer());
  const result = await transcribeAudioBuffer(
    { audioBytes, mimeType, dialect },
    { fetchImpl, env, nowMs, timeoutMs: deps.timeoutMs },
  );

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: result.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  return NextResponse.json(result, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}
