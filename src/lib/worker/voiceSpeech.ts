/**
 * Client-side Voice Assistant Engine (Zero external dependencies):
 * - Speech-to-Text (STT):
 *   1. Server AI Voice (MediaRecorder + WebAudio `AudioContext`/`AnalyserNode` live RMS bars +
 *      ~1.8s post-speech silence VAD via `startMicVadMonitor` -> `/api/ai/worker/transcribe`).
 *   2. Optional Browser Live Web Speech API (`ar-EG`, `ar-SA`, `en-US`).
 * - Text-to-Speech (TTS):
 *   1. Server Neural Egyptian Arabic TTS (`POST /api/ai/worker/tts` -> unlocked `<audio>` playback
 *      with instant `AbortController` barge-in cancellation).
 *   2. Hardened Browser `window.speechSynthesis` fallback (`onvoiceschanged` hydration, 60ms post-cancel
 *      defer to beat Chromium silent-drop race, `<= 180`-char sentence chunking to beat 15s freeze bug,
 *      and Arabic voice presence guard so English voices never garble Arabic).
 *
 * Pure helpers (`sanitizeTextForSpeech`, `chunkTextForSpeech`, `pickBestVoice`, `hasArabicVoice`,
 * `detectDialectFromText`, `computeRmsLevel`) are Node-safe for unit testing.
 */

import type { WorkerVoiceDialect } from "@/lib/server/workerAiTypes";

const EGYPTIAN_SPEECH_CUES =
  /(عايز|عاوز|اعمللي|اعملي|طلعلي|شوفلي|قدملي|ابعتلي|قولي|قلي|هاتلي|بكرة|بكره|النهارده|النهاردة|امبارح|كام|إزاي|ازاي|علشان|عشان|عندي|تاسك|تاسكاتي|شغلي|ساعاتي|شيفتي|محتاج|اوفرتايم|شيك\s*ان)/;

export const DEFAULT_SPEECH_CHUNK_MAX_CHARS = 180;
export const POST_CANCEL_SPEAK_DEFER_MS = 60;
export const DEFAULT_VAD_SILENCE_MS = 1800;
export const VOICE_SILENCE_RMS_FLOOR = 0.015;

/**
 * Strips fenced code blocks, markdown syntax, URLs, `[id:...]`, and emojis
 * so TTS engines speak clean, natural Arabic/Egyptian/English prose.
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
 * Splits cleaned speech text into natural sentence/clause chunks <= `maxChars` (default 180)
 * so Chromium's `speechSynthesis` 15-second utterance freeze bug never stalls playback.
 */
export function chunkTextForSpeech(
  text: string,
  maxChars: number = DEFAULT_SPEECH_CHUNK_MAX_CHARS,
): string[] {
  const safeMax = Math.max(40, Math.min(400, Math.round(maxChars)));
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  if (normalized.length <= safeMax) return [normalized];

  const sentences = normalized
    .split(/(?<=[.!?؟؛])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";

  const pushOversized = (segment: string) => {
    const clauses = segment
      .split(/(?<=[,،;:])\s+/)
      .map((c) => c.trim())
      .filter(Boolean);

    for (const clause of clauses) {
      if (clause.length <= safeMax) {
        if (!current) {
          current = clause;
        } else if (current.length + 1 + clause.length <= safeMax) {
          current = `${current} ${clause}`;
        } else {
          chunks.push(current);
          current = clause;
        }
        continue;
      }

      const words = clause.split(" ").filter(Boolean);
      for (const word of words) {
        if (word.length > safeMax) {
          if (current) {
            chunks.push(current);
            current = "";
          }
          for (let offset = 0; offset < word.length; offset += safeMax) {
            chunks.push(word.slice(offset, offset + safeMax));
          }
          continue;
        }
        if (!current) {
          current = word;
        } else if (current.length + 1 + word.length <= safeMax) {
          current = `${current} ${word}`;
        } else {
          chunks.push(current);
          current = word;
        }
      }
    }
  };

  for (const sentence of sentences) {
    if (sentence.length <= safeMax) {
      if (!current) {
        current = sentence;
      } else if (current.length + 1 + sentence.length <= safeMax) {
        current = `${current} ${sentence}`;
      } else {
        chunks.push(current);
        current = sentence;
      }
    } else {
      if (current) {
        chunks.push(current);
        current = "";
      }
      pushOversized(sentence);
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

/**
 * Computes normalized RMS energy `[0..1]` from an `AnalyserNode.getByteTimeDomainData` buffer
 * (centered around 128). Pure & Node-safe for deterministic unit tests.
 */
export function computeRmsLevel(timeDomainBytes: Uint8Array): number {
  if (!timeDomainBytes || timeDomainBytes.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < timeDomainBytes.length; i++) {
    const centered = (timeDomainBytes[i]! - 128) / 128;
    sumSq += centered * centered;
  }
  const rms = Math.sqrt(sumSq / timeDomainBytes.length);
  return Math.min(1, Math.max(0, rms));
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
 * Returns true if at least one installed browser voice supports Arabic.
 */
export function hasArabicVoice(voices: readonly SpeechVoiceLike[]): boolean {
  for (const v of voices) {
    const lang = String(v.lang || "").toLowerCase().replace("_", "-");
    const name = String(v.name || "").toLowerCase();
    if (
      lang.startsWith("ar") ||
      /arabic|egypt|salma|shakir|hoda|hamed|maged|tarik|laila|عربي|مصر/.test(name)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Arabic voice presence guard: ensures browser fallback TTS refuses to feed Arabic script
 * into an English-only voice (which produces silent drops or garbled audio on Windows/Linux).
 */
export function hasCompatibleBrowserVoice(
  voices: readonly SpeechVoiceLike[],
  dialect: WorkerVoiceDialect,
  text = "",
): boolean {
  if (!voices || voices.length === 0) return false;
  const needsArabic = dialect !== "en-US" || /[\u0600-\u06FF]/.test(String(text || ""));
  if (needsArabic) {
    return Boolean(
      pickBestVoice(voices, dialect === "en-US" ? "ar-EG" : dialect) || hasArabicVoice(voices),
    );
  }
  return Boolean(pickBestVoice(voices, "en-US"));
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

function getAudioContextCtor(): (typeof AudioContext) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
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

/* ─────────────────────────── WebAudio Live RMS & Silence VAD Monitor ─────────────────────────── */

export interface MicVadStats {
  vadActive: boolean;
  heardSpeech: boolean;
  peakRms: number;
}

export interface MicVadMonitor {
  stop: () => MicVadStats;
}

export interface MicVadMonitorOptions {
  /** Post-speech silence duration before invoking `onAutoStopSilence` (ms, default ~1800ms). */
  silenceMs?: number;
  /** RMS threshold above which audio counts as speech (default `VOICE_SILENCE_RMS_FLOOR`). */
  speechRmsFloor?: number;
  /** Live normalized mic level `[0..1]` for waveform UI bars. */
  onLevel?: (level01: number) => void;
  /** Invoked once after post-speech silence reaches `silenceMs`. */
  onAutoStopSilence?: () => void;
}

/**
 * Attaches a WebAudio `AudioContext` + `AnalyserNode` to an active `MediaStream` to:
 * - Drive real-time RMS volume bars (`onLevel`).
 * - Auto-stop after ~1.8s of post-speech silence (`onAutoStopSilence`) for true Hands-Free AI Voice.
 * - Return `{ vadActive, heardSpeech, peakRms }` on `stop()` so dead-silence clips are skipped before upload.
 */
export function startMicVadMonitor(
  stream: MediaStream,
  opts: MicVadMonitorOptions = {},
): MicVadMonitor {
  const silenceMs = Math.max(800, Math.min(5000, opts.silenceMs ?? DEFAULT_VAD_SILENCE_MS));
  const speechFloor = opts.speechRmsFloor ?? VOICE_SILENCE_RMS_FLOOR;
  const AudioCtxCtor = getAudioContextCtor();

  if (!AudioCtxCtor) {
    return {
      stop: () => ({ vadActive: false, heardSpeech: true, peakRms: 1 }),
    };
  }

  let audioCtx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let timeDomainBuf: Uint8Array<ArrayBuffer> | null = null;
  let intervalId: number | null = null;
  let stopped = false;
  let vadActive = false;
  let heardSpeech = false;
  let speechFrames = 0;
  let peakRms = 0;
  let autoStopFired = false;
  let lastSpeechAtMs = Date.now();

  try {
    audioCtx = new AudioCtxCtor();
    if (audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => {});
    }
    source = audioCtx.createMediaStreamSource(stream);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.72;
    source.connect(analyser);
    timeDomainBuf = new Uint8Array(new ArrayBuffer(analyser.fftSize));
    vadActive = true;

    intervalId = window.setInterval(() => {
      if (stopped || !analyser || !timeDomainBuf) return;
      analyser.getByteTimeDomainData(timeDomainBuf);
      const rms = computeRmsLevel(timeDomainBuf);
      if (rms > peakRms) peakRms = rms;

      // Scale RMS into expressive [0..1] visual meter level
      const visualLevel = Math.min(1, Math.max(0, rms * 6.5));
      opts.onLevel?.(visualLevel);

      const now = Date.now();
      if (rms >= speechFloor) {
        speechFrames += 1;
        lastSpeechAtMs = now;
        if (speechFrames >= 2) {
          heardSpeech = true;
        }
      } else if (heardSpeech && !autoStopFired && now - lastSpeechAtMs >= silenceMs) {
        autoStopFired = true;
        opts.onAutoStopSilence?.();
      }
    }, 65);
  } catch {
    vadActive = false;
  }

  return {
    stop: (): MicVadStats => {
      if (!stopped) {
        stopped = true;
        if (intervalId !== null && typeof window !== "undefined") {
          window.clearInterval(intervalId);
          intervalId = null;
        }
        try {
          source?.disconnect();
        } catch {
          /* ignore */
        }
        if (audioCtx) {
          void audioCtx.close().catch(() => {});
          audioCtx = null;
        }
        source = null;
        analyser = null;
        opts.onLevel?.(0);
      }
      return { vadActive, heardSpeech, peakRms };
    },
  };
}

/* ─────────────────────────── Audio & TTS Playback Engine ─────────────────────────── */

let ttsUnlocked = false;
let audioUnlocked = false;
let speechGeneration = 0;
let activeTtsAbort: AbortController | null = null;
let activeAudioEl: HTMLAudioElement | null = null;
let activeAudioUrl: string | null = null;
let activeSpeakTimer: number | null = null;

// Tiny 44-byte + 2-byte silent WAV data URI for iOS/Safari HTMLAudioElement gesture unlock
const SILENT_WAV_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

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
 * Unlocks BOTH `<audio>` / `AudioContext` (for server Neural TTS on iOS/Android/Safari)
 * AND `window.speechSynthesis` (fallback) inside a user tap gesture.
 */
export function unlockAudioPlayback(): void {
  unlockSpeechSynthesis();
  if (audioUnlocked || typeof window === "undefined") return;
  audioUnlocked = true;
  try {
    const AudioCtxCtor = getAudioContextCtor();
    if (AudioCtxCtor) {
      const ctx = new AudioCtxCtor();
      if (ctx.state === "suspended") {
        void ctx.resume().finally(() => void ctx.close().catch(() => {}));
      } else {
        void ctx.close().catch(() => {});
      }
    }
  } catch {
    /* ignore */
  }
  try {
    const a = new Audio(SILENT_WAV_DATA_URI);
    a.volume = 0;
    a.muted = true;
    const p = a.play();
    if (p && typeof p.then === "function") {
      void p
        .then(() => {
          a.pause();
        })
        .catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

function cleanupActiveAudio(): void {
  if (activeAudioEl) {
    try {
      activeAudioEl.onplay = null;
      activeAudioEl.onended = null;
      activeAudioEl.onerror = null;
      activeAudioEl.pause();
      activeAudioEl.src = "";
    } catch {
      /* ignore */
    }
    activeAudioEl = null;
  }
  if (activeAudioUrl) {
    try {
      URL.revokeObjectURL(activeAudioUrl);
    } catch {
      /* ignore */
    }
    activeAudioUrl = null;
  }
}

/**
 * Immediately stops ALL active speech playback — aborts any in-flight `/api/ai/worker/tts`
 * request, halts `<audio>`, cancels deferred timers, and cancels `window.speechSynthesis` (barge-in).
 */
export function stopSpeaking(): void {
  speechGeneration += 1;
  if (activeSpeakTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(activeSpeakTimer);
    activeSpeakTimer = null;
  }
  if (activeTtsAbort) {
    try {
      activeTtsAbort.abort();
    } catch {
      /* ignore */
    }
    activeTtsAbort = null;
  }
  cleanupActiveAudio();
  if (isSpeechSynthesisSupported()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
  }
}

function waitForBrowserVoices(timeoutMs = 350): Promise<SpeechSynthesisVoice[]> {
  if (!isSpeechSynthesisSupported()) return Promise.resolve([]);
  const immediate = window.speechSynthesis.getVoices();
  if (immediate.length > 0) return Promise.resolve(immediate);

  return new Promise<SpeechSynthesisVoice[]>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.speechSynthesis.removeEventListener?.("voiceschanged", onChange);
      window.clearTimeout(timer);
      resolve(window.speechSynthesis.getVoices());
    };
    const onChange = () => {
      if (window.speechSynthesis.getVoices().length > 0) finish();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    window.speechSynthesis.addEventListener?.("voiceschanged", onChange);
  });
}

/**
 * Hardened browser `window.speechSynthesis` fallback:
 * - Hydrates voices via `onvoiceschanged` before selecting.
 * - Guards against missing Arabic OS voices (refuses to feed Arabic text to an English voice).
 * - Defers `speak()` by 60ms after `cancel()` to avoid Chromium's silent-drop race condition.
 * - Speaks `<= 180`-char chunks sequentially to avoid Chrome's 15-second freeze bug.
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

  const chunks = chunkTextForSpeech(cleaned, DEFAULT_SPEECH_CHUNK_MAX_CHARS);
  if (chunks.length === 0) return false;

  stopSpeaking();
  const gen = speechGeneration;

  const runWithVoices = (voices: SpeechSynthesisVoice[]) => {
    if (gen !== speechGeneration) return;

    const chosen = pickBestVoice(voices, dialect);
    // Arabic voice presence guard: if OS has voices installed but NONE are Arabic,
    // never let an English voice garble or go silently stuck on Arabic script.
    if (voices.length > 0 && !hasCompatibleBrowserVoice(voices, dialect, cleaned)) {
      opts?.onEnd?.();
      return;
    }

    let startedFired = false;
    let index = 0;

    const speakNextChunk = () => {
      if (gen !== speechGeneration) return;
      if (index >= chunks.length) {
        opts?.onEnd?.();
        return;
      }
      const chunk = chunks[index++]!;
      try {
        const utterance = new SpeechSynthesisUtterance(chunk);
        utterance.lang = chosen?.lang || dialect;
        utterance.rate = dialect === "en-US" ? 1.02 : 0.98;
        utterance.pitch = 1;
        if (chosen) utterance.voice = chosen;

        utterance.onstart = () => {
          if (gen !== speechGeneration) return;
          if (!startedFired) {
            startedFired = true;
            opts?.onStart?.();
          }
        };
        utterance.onend = () => {
          if (gen !== speechGeneration) return;
          speakNextChunk();
        };
        utterance.onerror = () => {
          if (gen !== speechGeneration) return;
          opts?.onError?.();
        };

        window.speechSynthesis.speak(utterance);
      } catch {
        if (gen === speechGeneration) opts?.onError?.();
      }
    };

    // 60ms post-cancel defer avoids Chromium's synchronous cancel()+speak() silent-drop bug
    activeSpeakTimer = window.setTimeout(() => {
      activeSpeakTimer = null;
      if (gen !== speechGeneration) return;
      speakNextChunk();
    }, POST_CANCEL_SPEAK_DEFER_MS);
  };

  const immediateVoices = window.speechSynthesis.getVoices();
  if (immediateVoices.length > 0) {
    runWithVoices(immediateVoices);
  } else {
    void waitForBrowserVoices(350).then(runWithVoices);
  }

  return true;
}

export interface NeuralTtsPlaybackParams {
  text: string;
  dialect: WorkerVoiceDialect;
  getIdToken: () => Promise<string | null>;
  endpoint?: string;
  onStart?: () => void;
  onEnd?: () => void;
  onError?: () => void;
}

/**
 * Primary Neural Egyptian Arabic / Arabic / English TTS player via `POST /api/ai/worker/tts`:
 * - Plays server-synthesized `audio/wav` through `<audio>` (identical quality across Windows,
 *   Mac, Linux, Android & iOS Safari with ZERO OS Arabic voice dependency).
 * - Supports instant `AbortController` barge-in cancellation via `stopSpeaking()`.
 * - Falls back seamlessly to hardened Browser `speechSynthesis` (`speakText`) if the server
 *   returns 503 or audio playback is unavailable.
 */
export async function speakTextWithNeuralTts(
  params: NeuralTtsPlaybackParams,
): Promise<boolean> {
  const cleaned = sanitizeTextForSpeech(params.text);
  if (!cleaned) {
    params.onEnd?.();
    return false;
  }

  stopSpeaking();
  const gen = speechGeneration;
  const controller = new AbortController();
  activeTtsAbort = controller;

  const fallbackToBrowser = (): boolean => {
    if (gen !== speechGeneration) return false;
    if (isSpeechSynthesisSupported()) {
      return speakText(cleaned, params.dialect, {
        onStart: params.onStart,
        onEnd: params.onEnd,
        onError: params.onError,
      });
    }
    params.onEnd?.();
    return false;
  };

  try {
    const idToken = await params.getIdToken();
    if (gen !== speechGeneration) return false;
    if (!idToken) {
      if (activeTtsAbort === controller) activeTtsAbort = null;
      return fallbackToBrowser();
    }

    const res = await fetch(params.endpoint ?? "/api/ai/worker/tts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ text: cleaned, dialect: params.dialect }),
      signal: controller.signal,
    });

    if (gen !== speechGeneration) return false;
    if (activeTtsAbort === controller) activeTtsAbort = null;

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!res.ok || !ct.includes("audio/")) {
      return fallbackToBrowser();
    }

    const blob = await res.blob();
    if (gen !== speechGeneration) return false;
    if (!blob || blob.size < 44) {
      return fallbackToBrowser();
    }

    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    activeAudioEl = audio;
    activeAudioUrl = url;

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      audio.onplay = () => {
        if (gen !== speechGeneration) return;
        params.onStart?.();
        done(true);
      };

      audio.onended = () => {
        if (gen !== speechGeneration) return;
        cleanupActiveAudio();
        params.onEnd?.();
        done(true);
      };

      audio.onerror = () => {
        if (gen !== speechGeneration) return;
        cleanupActiveAudio();
        done(fallbackToBrowser());
      };

      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {
          if (gen !== speechGeneration) {
            done(false);
            return;
          }
          cleanupActiveAudio();
          done(fallbackToBrowser());
        });
      }
    });
  } catch (err) {
    if (activeTtsAbort === controller) activeTtsAbort = null;
    if (gen !== speechGeneration) return false;
    if (err instanceof Error && err.name === "AbortError") {
      return false;
    }
    return fallbackToBrowser();
  }
}
