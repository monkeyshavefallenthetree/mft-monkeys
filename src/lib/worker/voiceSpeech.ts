/**
 * Client-side Voice Assistant Engine (Zero external dependencies):
 * - Speech-to-Text (STT): Browser Web Speech API (`ar-EG`, `ar-SA`, `en-US`) + MediaRecorder Whisper fallback.
 * - Text-to-Speech (TTS): Native `window.speechSynthesis` with Egyptian Arabic (`ar-EG`) voice prioritization,
 *   markdown/code/URL/emoji stripping, iOS gesture unlock, and immediate barge-in cancellation.
 *
 * Pure helpers (`sanitizeTextForSpeech`, `pickBestVoice`, `detectDialectFromText`) are Node-safe for unit testing.
 */

import type { WorkerVoiceDialect } from "@/lib/server/workerAiTypes";

const EGYPTIAN_SPEECH_CUES =
  /(عايز|عاوز|اعمللي|اعملي|طلعلي|شوفلي|قدملي|ابعتلي|قولي|قلي|هاتلي|بكرة|بكره|النهارده|النهاردة|امبارح|كام|إزاي|ازاي|علشان|عشان|عندي|تاسك|تاسكاتي|شغلي|ساعاتي|شيفتي|محتاج|اوفرتايم|شيك\s*ان)/;

/**
 * Strips fenced code blocks, markdown syntax, URLs, `[id:...]`, and emojis
 * so `window.speechSynthesis` speaks clean, natural Arabic/Egyptian/English prose.
 */
export function sanitizeTextForSpeech(markdown: string): string {
  let s = String(markdown || "");
  // Remove fenced code blocks completely
  s = s.replace(/```[\s\S]*?```/g, " ");
  // Remove markdown links [label](url) -> label
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/|\/)[^)]+\)/g, "$1");
  // Remove raw URLs
  s = s.replace(/https?:\/\/\S+/gi, " ");
  // Remove internal [id:...] tags
  s = s.replace(/\[id:[^\]]+\]/gi, " ");
  // Strip inline markdown emphasis/code/headers/bullets/arrows
  s = s
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•·→↗]+\s*/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/[|]/g, "، ");

  // Strip emojis & pictographs (keeping Arabic, Latin, digits, basic punctuation)
  s = s.replace(/\p{Extended_Pictographic}/gu, " ");
  s = s.replace(/[\uFE0E\uFE0F\u200D]/g, "");

  // Normalize line breaks into gentle spoken pauses
  s = s
    .replace(/\r?\n+/g, ". ")
    .replace(/\s*\.\s*\.\s*/g, ". ")
    .replace(/\s+/g, " ")
    .trim();

  return s.slice(0, 1200);
}

/**
 * Detects the best TTS/UI dialect (`ar-EG` | `ar-SA` | `en-US`) from message text.
 */
export function detectDialectFromText(
  text: string,
  fallback: WorkerVoiceDialect = "ar-EG",
): WorkerVoiceDialect {
  const s = String(text || "").trim();
  if (!s) return fallback;
  const hasArabic = /[\u0600-\u06FF]/.test(s);
  if (!hasArabic) {
    return /[a-zA-Z]/.test(s) ? "en-US" : fallback;
  }
  if (EGYPTIAN_SPEECH_CUES.test(s)) {
    return "ar-EG";
  }
  return fallback === "ar-SA" ? "ar-SA" : "ar-EG";
}

export interface SpeechVoiceLike {
  lang?: string;
  name?: string;
  localService?: boolean;
  default?: boolean;
}

/**
 * Picks the highest-quality voice for the requested dialect:
 * - `ar-EG`: prioritizes `ar-EG` / Egypt voices (Microsoft Salma/Shakir, Google ar-EG, Hoda) -> any `ar-*` -> null
 * - `ar-SA`: prioritizes `ar-SA` -> `ar-EG` -> any `ar-*` -> null
 * - `en-US`: prioritizes `en-US` -> `en-GB` -> any `en-*` -> null
 */
export function pickBestVoice<T extends SpeechVoiceLike>(
  voices: readonly T[],
  dialect: WorkerVoiceDialect,
): T | null {
  if (!voices || voices.length === 0) return null;

  const scoreVoice = (v: T): number => {
    const lang = String(v.lang || "").toLowerCase().replace("_", "-");
    const name = String(v.name || "").toLowerCase();
    let score = 0;

    if (dialect === "ar-EG") {
      if (lang === "ar-eg") score += 100;
      else if (lang.startsWith("ar-eg")) score += 90;
      else if (/egypt|salma|shakir|hoda|مصر/.test(name)) score += 85;
      else if (lang === "ar-sa" || lang === "ar-ae") score += 50;
      else if (lang.startsWith("ar")) score += 40;
      else return -1;
    } else if (dialect === "ar-SA") {
      if (lang === "ar-sa") score += 100;
      else if (lang === "ar-eg") score += 65;
      else if (lang.startsWith("ar")) score += 50;
      else return -1;
    } else {
      if (lang === "en-us") score += 100;
      else if (lang === "en-gb") score += 75;
      else if (lang.startsWith("en")) score += 55;
      else return -1;
    }

    if (/neural|natural|online|google|salma|shakir/.test(name)) score += 15;
    if (v.localService) score += 4;
    return score;
  };

  let best: { voice: T; score: number } | null = null;
  for (const v of voices) {
    const sc = scoreVoice(v);
    if (sc < 0) continue;
    if (!best || sc > best.score) {
      best = { voice: v, score: sc };
    }
  }
  return best?.voice ?? null;
}

/* ─────────────────────────── Browser Runtime Helpers ─────────────────────────── */

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

export interface BrowserSpeechRecognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognizer;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isWebSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export function isMediaRecorderSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined"
  );
}

export function isSpeechSynthesisSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

export function pickSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  for (const cand of candidates) {
    if (MediaRecorder.isTypeSupported(cand)) return cand;
  }
  return "";
}

export function createBrowserSpeechRecognizer(
  dialect: WorkerVoiceDialect,
): BrowserSpeechRecognizer | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = dialect;
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  return rec;
}

let ttsUnlocked = false;

/**
 * Unlocks `window.speechSynthesis` on iOS Safari during a user tap gesture.
 */
export function unlockSpeechSynthesis(): void {
  if (ttsUnlocked || !isSpeechSynthesisSupported()) return;
  try {
    const u = new SpeechSynthesisUtterance("");
    u.volume = 0;
    window.speechSynthesis.speak(u);
    window.speechSynthesis.cancel();
    ttsUnlocked = true;
  } catch {
    /* ignore */
  }
}

/**
 * Immediately stops any active speech playback (barge-in cancel).
 */
export function stopSpeaking(): void {
  if (!isSpeechSynthesisSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    /* ignore */
  }
}

/**
 * Speaks cleaned text aloud using the best available browser voice for the dialect.
 * Returns `true` if speech was queued, `false` if unsupported or empty.
 */
export function speakText(
  rawText: string,
  dialect: WorkerVoiceDialect,
  opts?: {
    onStart?: () => void;
    onEnd?: () => void;
    onError?: () => void;
  },
): boolean {
  if (!isSpeechSynthesisSupported()) return false;
  const cleaned = sanitizeTextForSpeech(rawText);
  if (!cleaned) return false;

  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(cleaned);
    utterance.lang = dialect;
    utterance.rate = dialect === "en-US" ? 1.02 : 0.98;
    utterance.pitch = 1;

    const voices = window.speechSynthesis.getVoices();
    const chosen = pickBestVoice(voices, dialect);
    if (chosen) {
      utterance.voice = chosen;
      utterance.lang = chosen.lang || dialect;
    }

    utterance.onstart = () => opts?.onStart?.();
    utterance.onend = () => opts?.onEnd?.();
    utterance.onerror = () => opts?.onError?.();

    window.speechSynthesis.speak(utterance);
    return true;
  } catch {
    opts?.onError?.();
    return false;
  }
}
