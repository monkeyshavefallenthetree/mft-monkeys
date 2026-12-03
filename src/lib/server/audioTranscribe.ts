/**
 * Server-side Voice Speech-to-Text (STT) handler for `POST /api/ai/worker/transcribe`.
 *
 * Security & privacy invariants:
 * - Strictly requires a verified Firebase Bearer ID token + approved worker (`status === "approved"`).
 * - Enforces per-UID rate limiting (shares `checkWorkerRateLimit`).
 * - Strict audio MIME whitelist & 6 MB max file size.
 * - ZERO disk or Firestore persistence of audio bytes.
 * - Zero external npm dependencies (native `fetch` + `FormData`).
 * - Never exposes raw internal provider names, keys, or error traces in HTTP responses to workers.
 *
 * Provider chain:
 * 1. Groq Whisper (`GROQ_API_KEY`): `whisper-large-v3` (backup `whisper-large-v3-turbo`)
 *    with `response_format="verbose_json"`, sanitized `hints` (<= 220 chars), segment
 *    `no_speech_prob` / `avg_logprob` anti-hallucination gate, ghost-phrase stripping & 3-gram loop rejection.
 * 2. Google Gemini Audio Fallback (`GEMINI_API_KEY`, routing ALL keys `AIza` & `AQ.` to
 *    `generativelanguage.googleapis.com/v1beta` with `x-goog-api-key` header):
 *    `gemini-3.5-transcribe` -> `gemini-3.1-flash-lite`.
 */

import { NextRequest, NextResponse } from "next/server";
import { extractBearerToken, verifyApprovedWorkerToken } from "./workerAiAuth";
import { checkWorkerRateLimit } from "./workerAiHandler";
import type { WorkerVoiceDialect } from "./workerAiTypes";

export const MAX_AUDIO_BYTES = 6 * 1024 * 1024; // 6 MB
export const MAX_WHISPER_HINTS_CHARS = 220;
export const MAX_GEMINI_HINTS_CHARS = 1_200;

function sanitizeExtendedHints(rawHints: unknown, maxChars = MAX_GEMINI_HINTS_CHARS): string {
  if (typeof rawHints !== "string") return "";
  return rawHints
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>`"{}[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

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
  "تاسك، مشروع، شيفت، شيك إن، أوفرتايم، فولت، إجازة، إذن، شريف، MFT";

const WHISPER_GHOST_PATTERNS: RegExp[] = [
  /ترجمة\s+نانسي\s+قنقر/gi,
  /نانسي\s+قنقر/gi,
  /اشتركوا\s+في\s+القناة/gi,
  /لا\s+تنسوا\s+الاشتراك(?:\s+في\s+القناة)?/gi,
  /شكراً?\s+للمشاهدة/gi,
  /شكرا\s+للمشاهدة/gi,
  /thank\s+you\s+(?:very\s+much\s+)?for\s+watching[.!]*/gi,
  /thanks\s+for\s+watching[.!]*/gi,
  /subtitles\s+by\s+(?:the\s+)?amara\.org(?:\s+community)?[.!]*/gi,
  /amara\.org/gi,
  /subtitles\s+by\s+[^.\n؛،!?]*[.!]*/gi,
];

const STANDALONE_GHOST_EXACT = new Set<string>([
  "الترجمة",
  "ترجمة",
  "اشترك",
  "you",
  "bye",
  "silence",
  "[silence]",
  "(silence)",
]);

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

export function sanitizeWhisperHints(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>`"{}[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_WHISPER_HINTS_CHARS);
}

function buildWhisperPrompt(dialect: WorkerVoiceDialect, hints?: string): string {
  const cleanHints = sanitizeWhisperHints(hints);
  if (dialect.startsWith("en")) {
    return cleanHints;
  }
  if (!cleanHints) {
    return MFT_EGYPTIAN_WHISPER_PROMPT.slice(0, MAX_WHISPER_HINTS_CHARS);
  }
  const combined = `${cleanHints}، ${MFT_EGYPTIAN_WHISPER_PROMPT}`;
  return combined.slice(0, MAX_WHISPER_HINTS_CHARS).trim();
}

/**
 * Strips repetitive n-gram hallucination loops (e.g. "word word word word" or 3-gram loops
 * repeated >= 3 times consecutively) and known Whisper/YouTube silence ghost phrases.
 */
export function cleanWhisperTranscriptText(rawText: string): string {
  let s = String(rawText || "").trim();
  if (!s) return "";

  for (const re of WHISPER_GHOST_PATTERNS) {
    s = s.replace(re, " ");
  }

  // Strip standalone "الترجمة" when it appears alone or as a subtitle tag
  s = s.replace(/(?:^|\s)الترجمة(?:\s*[:.\-–—]*\s*|$)/g, " ");

  s = s.replace(/\s+/g, " ").replace(/^[\s.,،؛:!?-]+|[\s.,،؛:!?-]+$/g, "").trim();
  if (!s) return "";

  const lower = s.toLowerCase();
  if (STANDALONE_GHOST_EXACT.has(lower)) return "";

  // Collapse or reject consecutive 1-3 word loops (3-gram loop hallucination guard)
  const words = s.split(" ").filter(Boolean);
  if (words.length >= 6) {
    for (let n = 1; n <= 3; n++) {
      if (words.length < n * 3) continue;
      let runStart = -1;
      let i = 0;
      const outWords: string[] = [];
      while (i < words.length) {
        if (i + n * 3 <= words.length) {
          const gram = words.slice(i, i + n).join(" ").toLowerCase();
          let repeats = 1;
          while (
            i + (repeats + 1) * n <= words.length &&
            words.slice(i + repeats * n, i + (repeats + 1) * n).join(" ").toLowerCase() === gram
          ) {
            repeats++;
          }
          if (repeats >= 3) {
            // Entire utterance is just a hallucinated loop -> discard completely
            if (repeats * n >= words.length - 1 && runStart === -1) {
              return "";
            }
            // Otherwise keep one instance and skip the remaining repeated loop
            outWords.push(...words.slice(i, i + n));
            i += repeats * n;
            runStart = i;
            continue;
          }
        }
        outWords.push(words[i]!);
        i++;
      }
      if (runStart !== -1) {
        s = outWords.join(" ").trim();
        break;
      }
    }
  }

  return s.slice(0, 800);
}

export interface WhisperVerboseSegment {
  text?: unknown;
  no_speech_prob?: unknown;
  avg_logprob?: unknown;
}

/**
 * Evaluates a Whisper `verbose_json` (or plain `json`) payload, rejecting segments with
 * high `no_speech_prob` or low confidence (`avg_logprob`) and cleaning ghost phrases.
 */
export function extractFilteredWhisperTranscript(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const obj = payload as { text?: unknown; segments?: unknown };

  if (Array.isArray(obj.segments) && obj.segments.length > 0) {
    const keptParts: string[] = [];
    for (const rawSeg of obj.segments) {
      if (!rawSeg || typeof rawSeg !== "object") continue;
      const seg = rawSeg as WhisperVerboseSegment;
      const noSpeech =
        typeof seg.no_speech_prob === "number" && Number.isFinite(seg.no_speech_prob)
          ? seg.no_speech_prob
          : 0;
      const avgLogprob =
        typeof seg.avg_logprob === "number" && Number.isFinite(seg.avg_logprob)
          ? seg.avg_logprob
          : 0;

      if (noSpeech > 0.65) continue;
      if (noSpeech > 0.45 && avgLogprob < -0.95) continue;

      const segText = cleanWhisperTranscriptText(typeof seg.text === "string" ? seg.text : "");
      if (segText) keptParts.push(segText);
    }
    return cleanWhisperTranscriptText(keptParts.join(" "));
  }

  return cleanWhisperTranscriptText(typeof obj.text === "string" ? obj.text : "");
}

export interface TranscribeAudioResult {
  ok: true;
  transcript: string;
  emptySpeech?: boolean;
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
  hints?: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ ok: true; transcript: string } | { ok: false; emptySilence?: boolean; reason: string }> {
  const ext = MIME_TO_EXT[params.mime] ?? "webm";
  const prompt = buildWhisperPrompt(params.dialect, params.hints);
  const models = ["whisper-large-v3", "whisper-large-v3-turbo"] as const;

  for (const model of models) {
    const form = new FormData();
    const blob = new Blob([new Uint8Array(params.audioBytes)], { type: params.mime });
    form.append("file", blob, `voice.${ext}`);
    form.append("model", model);
    form.append("language", params.dialect.startsWith("en") ? "en" : "ar");
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    if (prompt) {
      form.append("prompt", prompt);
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
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          return { ok: false, reason: `groq_http_${res.status}` };
        }
        continue;
      }
      const json = (await res.json().catch(() => null)) as unknown;
      const text = extractFilteredWhisperTranscript(json);
      if (text) {
        return { ok: true, transcript: text.slice(0, 800) };
      }
      // Whisper returned HTTP 200 but audio was silence or filtered hallucination -> let Gemini confirm
      return { ok: false, emptySilence: true, reason: "groq_empty_or_filtered" };
    } catch {
      continue;
    }
  }
  return { ok: false, reason: "groq_failed" };
}

function buildGeminiSttUrls(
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

async function transcribeWithGemini(params: {
  audioBytes: Uint8Array;
  mime: string;
  dialect: WorkerVoiceDialect;
  hints?: string;
  apiKey: string;
  env: Record<string, string | undefined>;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ ok: true; transcript: string } | { ok: false; emptySilence?: boolean; reason: string }> {
  const configuredSttModel = readEnv(params.env, "GEMINI_STT_MODEL");
  const models = Array.from(
    new Set([configuredSttModel, "gemini-3.5-transcribe", "gemini-3.1-flash-lite"].filter(Boolean)),
  );

  const base64Audio = Buffer.from(params.audioBytes).toString("base64");
  const geminiMime =
    params.mime === "audio/m4a" || params.mime === "audio/x-m4a"
      ? "audio/mp4"
      : params.mime === "audio/x-wav"
        ? "audio/wav"
        : params.mime === "audio/mp3"
          ? "audio/mpeg"
          : params.mime;

  const cleanHints = sanitizeWhisperHints(params.hints);
  const hintsSuffix = cleanHints ? ` أسماء ومصطلحات محتملة: ${cleanHints}.` : "";
  const promptText =
    params.dialect === "en-US"
      ? `Transcribe this voice clip verbatim in English. Output ONLY the spoken transcript text (or empty string if silence).${cleanHints ? ` Possible terms: ${cleanHints}.` : ""}`
      : params.dialect === "ar-SA"
        ? `اكتب تفريغًا حرفيًا دقيقًا لهذا التسجيل الصوتي باللغة العربية فقط بدون أي شرح أو إضافات (أو نص فارغ إذا كان صمتًا).${hintsSuffix}`
        : `اكتب تفريغًا حرفيًا دقيقًا لهذا التسجيل الصوتي باللهجة المصرية أو العربية كما نطقها المتحدث (احتفظ بمصطلحات العمل مثل تاسك، مشروع، شيفت، أوفرتايم، فولت، MFT). اكتب النص المنطوق فقط بدون أي تعليق أو إضافات (أو نص فارغ إذا كان صمتًا).${hintsSuffix}`;

  for (const model of models) {
    const urls = buildGeminiSttUrls(model, params.apiKey, params.env);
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
          if ((res.status === 401 || res.status === 403) && i + 1 < urls.length) {
            continue;
          }
          if (res.status === 401 || res.status === 403) {
            return { ok: false, reason: `gemini_http_${res.status}` };
          }
          break;
        }
        const json = (await res.json().catch(() => null)) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        } | null;
        const parts = json?.candidates?.[0]?.content?.parts;
        const rawText = Array.isArray(parts)
          ? parts
              .map((p) => (typeof p?.text === "string" ? p.text : ""))
              .join("")
              .trim()
          : "";
        const cleaned = cleanWhisperTranscriptText(rawText);
        if (cleaned) {
          return { ok: true, transcript: cleaned.slice(0, 800) };
        }
        // Valid 200 response with empty text -> genuine silence!
        return { ok: false, emptySilence: true, reason: "gemini_empty_silence" };
      } catch {
        break;
      }
    }
  }
  return { ok: false, reason: "gemini_failed" };
}

/**
 * Pure transcription pipeline: validates audio meta, tries Groq Whisper (`verbose_json` +
 * anti-hallucination gate) then Gemini STT (`gemini-3.5-transcribe` -> `gemini-3.1-flash-lite`).
 */
export async function transcribeAudioBuffer(
  params: {
    audioBytes: Uint8Array;
    mimeType: string;
    dialect?: WorkerVoiceDialect;
    hints?: string;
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

  const preferGroq = readEnv(env, "VOICE_STT_PROVIDER").toLowerCase() === "groq";
  const order: Array<"gemini" | "groq"> = preferGroq ? ["groq", "gemini"] : ["gemini", "groq"];
  let sawEmptySilenceProvider: "groq" | "gemini" | null = null;

  for (const provider of order) {
    if (provider === "gemini") {
      if (!geminiKey) continue;
      const gemOut = await transcribeWithGemini({
        audioBytes: params.audioBytes,
        mime: check.mime,
        dialect,
        hints: sanitizeExtendedHints(params.hints),
        apiKey: geminiKey,
        env,
        fetchImpl,
        timeoutMs,
      });
      if (gemOut.ok) {
        return { ok: true, transcript: gemOut.transcript, provider: "gemini", dialect };
      }
      if (gemOut.emptySilence) {
        sawEmptySilenceProvider = "gemini";
        return {
          ok: true,
          transcript: "",
          emptySpeech: true,
          provider: "gemini",
          dialect,
        };
      }
    } else {
      if (!groqKey) continue;
      const groqOut = await transcribeWithGroq({
        audioBytes: params.audioBytes,
        mime: check.mime,
        dialect,
        hints: params.hints,
        apiKey: groqKey,
        fetchImpl,
        timeoutMs,
      });
      if (groqOut.ok) {
        return { ok: true, transcript: groqOut.transcript, provider: "groq", dialect };
      }
      if (groqOut.emptySilence) {
        sawEmptySilenceProvider = "groq";
      }
    }
  }

  if (sawEmptySilenceProvider) {
    return {
      ok: true,
      transcript: "",
      emptySpeech: true,
      provider: sawEmptySilenceProvider,
      dialect,
    };
  }

  return {
    ok: false,
    status: 502,
    error: "Could not transcribe audio right now. Please try again or type your message.",
  };
}

/**
 * Route handler for `POST /api/ai/worker/transcribe`.
 * Never leaks internal `provider`/`model`/env metadata or raw upstream error details.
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
  const rawHints = form.get("hints");
  const hints = typeof rawHints === "string" ? sanitizeExtendedHints(rawHints) : "";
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
    { audioBytes, mimeType, dialect, hints },
    { fetchImpl, env, nowMs, timeoutMs: deps.timeoutMs },
  );

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: result.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      transcript: result.transcript,
      ...(result.emptySpeech ? { emptySpeech: true } : {}),
      dialect: result.dialect,
    },
    {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
