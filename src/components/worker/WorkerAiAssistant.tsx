"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Auth } from "firebase/auth";
import type { Firestore } from "firebase/firestore";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import type {
  WorkerAiAction,
  WorkerAiDraft,
  WorkerCreateExceptionDraft,
  WorkerCreateTaskDraft,
  WorkerGeneratePersonalReportDraft,
  WorkerModalId,
  WorkerRequestType,
  WorkerTabId,
  WorkerTaskPriority,
  WorkerUpdateOwnTaskStatusDraft,
  WorkerVoiceDialect,
} from "@/lib/server/workerAiTypes";
import {
  createTask,
  loadProjects,
  sanitizeBriefItems,
  sanitizeSubtasks,
  type ProjectRow,
} from "@/lib/worker/tasks";
import { ymdToNoonUtcDate } from "@/lib/worker/taskFilters";
import { notifyAdmins } from "@/lib/worker/adminNotifications";
import { toast } from "@/lib/worker/feedback";
import {
  createBrowserSpeechRecognizer,
  detectDialectFromText,
  isMediaRecorderSupported,
  isSpeechSynthesisSupported,
  isWebSpeechRecognitionSupported,
  pickSupportedAudioMimeType,
  speakTextWithNeuralTts,
  startMicVadMonitor,
  stopSpeaking,
  unlockAudioPlayback,
  VOICE_SILENCE_RMS_FLOOR,
  type BrowserSpeechRecognizer,
  type MicVadMonitor,
} from "@/lib/worker/voiceSpeech";
import {
  WorkerExceptionRequestCard,
  WorkerTaskStatusActionCard,
} from "./WorkerAiActionCards";
import {
  buildSavedWorkerSession,
  createWorkerSessionId,
  deleteWorkerAiSessionFromCloud,
  exportWorkerSessionsDebugJson,
  listWorkerAiSessionsFromCloud,
  loadLocalWorkerSessions,
  removeLocalWorkerSession,
  saveWorkerAiSessionToCloud,
  upsertLocalWorkerSession,
  workerArchiveStorageKey,
  type SavedWorkerChatSession,
} from "@/lib/worker/workerAiChatStorage";
import {
  buildWorkerMemorySignature,
  extractWorkerChatSessionMemory,
  type WorkerChatSessionMemory,
} from "@/lib/worker/workerAiChatMemory";
import { WorkerAiReportCard } from "./WorkerAiReportCard";

export const WORKER_AI_STORAGE_PREFIX = "mft_worker_ai_v1_";
const MAX_STORED_TURNS = 25;
const MAX_RECORD_SECONDS = 45;

export function clearWorkerAiHistory(uid: string): void {
  if (typeof window === "undefined" || !uid) return;
  try {
    window.localStorage.removeItem(`${WORKER_AI_STORAGE_PREFIX}${uid}`);
    window.localStorage.removeItem(workerArchiveStorageKey(uid));
  } catch {
    /* ignore storage failures */
  }
}

interface EditableTaskDraftState {
  key: string;
  title: string;
  description: string;
  priority: WorkerTaskPriority;
  dueDate: string;
  projectId: string;
  department: string;
  subtasks: Array<{ title: string }>;
  creating: boolean;
  createdTaskId: string | null;
  error: string | null;
}

interface ChatBubble {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt?: number;
  mode?: "llm" | "local" | "guardrail";
  blocked?: boolean;
  actions?: WorkerAiAction[];
  /** Editable `create_task` cards (1-click Create Task / Create All). */
  drafts?: EditableTaskDraftState[];
  /** Self-scoped `update_own_task_status` cards (NEVER `completed`). */
  taskStatusDrafts?: WorkerUpdateOwnTaskStatusDraft[];
  /** Self-scoped `create_exception_request` cards (`status: "pending"`). */
  exceptionDrafts?: WorkerCreateExceptionDraft[];
  /** Self-scoped `generate_personal_report` cards (CSV + Print/PDF). */
  reportDrafts?: WorkerGeneratePersonalReportDraft[];
  inputSource?: "text" | "voice";
  feedback?: "up" | "down";
  feedbackNote?: string;
}

export interface WorkerAiAssistantProps {
  auth: Auth;
  db: Firestore;
  uid: string;
  workerFirstName: string;
  workerFullName: string;
  workerEmail?: string;
  workerRole?: string;
  workerDepartment?: string;
  currentTab: WorkerTabId;
  onShift: boolean;
  todayCompletedSession: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Strictly UI-navigation callbacks — shift/check-in/OT/DB mutations never happen silently. */
  onSwitchTab: (tab: WorkerTabId) => void;
  onOpenRequest: (requestType: WorkerRequestType) => void;
  onOpenModal: (modal: WorkerModalId) => void;
  onOpenPushSetup: () => void;
  onOpenTask: (taskId: string) => void;
}

function hasArabic(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

function loadSavedMessages(uid: string): ChatBubble[] {
  if (typeof window === "undefined" || !uid) return [];
  try {
    const raw = window.localStorage.getItem(`${WORKER_AI_STORAGE_PREFIX}${uid}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: ChatBubble[] = [];
    for (const item of parsed.slice(-MAX_STORED_TURNS)) {
      if (!item || typeof item !== "object") continue;
      const b = item as ChatBubble;
      if ((b.role !== "user" && b.role !== "assistant") || typeof b.content !== "string" || !b.id) {
        continue;
      }
      out.push({
        ...b,
        drafts: Array.isArray(b.drafts)
          ? b.drafts.map((d) => ({ ...d, creating: false, error: null }))
          : undefined,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function saveMessages(uid: string, list: ChatBubble[]): void {
  if (typeof window === "undefined" || !uid) return;
  try {
    const trimmed = list.slice(-MAX_STORED_TURNS).map((m) => ({
      ...m,
      drafts: m.drafts?.map((d) => ({ ...d, creating: false, error: null })),
    }));
    window.localStorage.setItem(`${WORKER_AI_STORAGE_PREFIX}${uid}`, JSON.stringify(trimmed));
  } catch {
    /* ignore storage quota failures */
  }
}

/**
 * Safe React inline markdown renderer (bold `**...**`, inline code `` `...` ``, and safe `http(s)` links).
 * Zero `dangerouslySetInnerHTML`.
 */
function sanitizeSafeHttpLink(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function renderInlineMarkdown(line: string, keyPrefix: string) {
  const parts: React.ReactNode[] = [];
  const tokenRe = /(\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s)<>]+|\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("[") && token.includes("](")) {
      const m = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token);
      const safeHref = m ? sanitizeSafeHttpLink(m[2]!) : null;
      if (m && safeHref) {
        parts.push(
          <a
            key={`${keyPrefix}-a-${idx++}`}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-red-600 underline underline-offset-2 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
          >
            {m[1]}
          </a>,
        );
      } else {
        parts.push(token);
      }
    } else if (/^https?:\/\//i.test(token)) {
      const cleanUrl = token.replace(/[.,،؛!?]+$/, "");
      const trailing = token.slice(cleanUrl.length);
      const safeHref = sanitizeSafeHttpLink(cleanUrl);
      if (safeHref) {
        parts.push(
          <a
            key={`${keyPrefix}-u-${idx++}`}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            dir="ltr"
            className="break-all font-semibold text-red-600 underline underline-offset-2 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
          >
            {cleanUrl}
          </a>,
        );
        if (trailing) parts.push(trailing);
      } else {
        parts.push(token);
      }
    } else if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(
        <strong key={`${keyPrefix}-b-${idx++}`} className="font-bold text-zinc-950 dark:text-white">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code
          key={`${keyPrefix}-c-${idx++}`}
          dir="ltr"
          className="rounded bg-zinc-200/80 px-1 py-0.5 font-mono text-[11px] font-semibold text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
        >
          {token.slice(1, -1)}
        </code>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }
  return parts;
}

function SafeMarkdown({ text }: { text: string }) {
  const blocks = text.split(/\n{2,}/);
  return (
    <div className="space-y-2 text-[13px] leading-relaxed">
      {blocks.map((block, bi) => {
        const lines = block.split("\n").filter((l) => l.trim().length > 0);
        if (lines.length === 0) return null;
        const isBulletList = lines.every((l) => /^\s*[-*•]\s+/.test(l));
        const isOrderedList = lines.every((l) => /^\s*\d+[.)]\s+/.test(l));

        if (isBulletList) {
          return (
            <ul key={`b-${bi}`} className="list-disc space-y-1 ps-4">
              {lines.map((l, li) => (
                <li key={`li-${bi}-${li}`}>
                  {renderInlineMarkdown(l.replace(/^\s*[-*•]\s+/, ""), `bl-${bi}-${li}`)}
                </li>
              ))}
            </ul>
          );
        }

        if (isOrderedList) {
          return (
            <ol key={`o-${bi}`} className="list-decimal space-y-1 ps-4">
              {lines.map((l, li) => (
                <li key={`ol-${bi}-${li}`}>
                  {renderInlineMarkdown(l.replace(/^\s*\d+[.)]\s+/, ""), `ol-${bi}-${li}`)}
                </li>
              ))}
            </ol>
          );
        }

        return (
          <p key={`p-${bi}`} className="whitespace-pre-line">
            {lines.map((l, li) => (
              <span key={`ln-${bi}-${li}`}>
                {li > 0 && <br />}
                {renderInlineMarkdown(l, `ln-${bi}-${li}`)}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}

function splitWorkerDrafts(
  rawDrafts: WorkerAiDraft[] | undefined,
  rawSingle: WorkerAiDraft | null | undefined,
  bubbleId: string,
  fallbackDept: string,
): {
  taskDrafts: EditableTaskDraftState[];
  taskStatusDrafts: WorkerUpdateOwnTaskStatusDraft[];
  exceptionDrafts: WorkerCreateExceptionDraft[];
  reportDrafts: WorkerGeneratePersonalReportDraft[];
} {
  const list: WorkerAiDraft[] =
    Array.isArray(rawDrafts) && rawDrafts.length > 0
      ? rawDrafts
      : rawSingle
        ? [rawSingle]
        : [];

  const taskDrafts: EditableTaskDraftState[] = [];
  const taskStatusDrafts: WorkerUpdateOwnTaskStatusDraft[] = [];
  const exceptionDrafts: WorkerCreateExceptionDraft[] = [];
  const reportDrafts: WorkerGeneratePersonalReportDraft[] = [];

  list.forEach((d, idx) => {
    if (!d || typeof d !== "object") return;
    if (d.kind === "create_task") {
      const td = d as WorkerCreateTaskDraft;
      taskDrafts.push({
        key: `${bubbleId}_draft_${idx}`,
        title: td.title || "",
        description: td.description || "",
        priority: td.priority || "medium",
        dueDate: td.dueDate || "",
        projectId: td.projectId || "",
        department: td.department || fallbackDept || "general",
        subtasks: Array.isArray(td.subtasks) ? td.subtasks.map((s) => ({ title: s.title })) : [],
        creating: false,
        createdTaskId: null,
        error: null,
      });
    } else if (d.kind === "update_own_task_status") {
      taskStatusDrafts.push(d);
    } else if (d.kind === "create_exception_request") {
      exceptionDrafts.push(d);
    } else if (d.kind === "generate_personal_report") {
      reportDrafts.push(d);
    }
  });

  return { taskDrafts, taskStatusDrafts, exceptionDrafts, reportDrafts };
}

function fmtElapsedSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function WorkerAiAssistant({
  auth,
  db,
  uid,
  workerFirstName,
  workerFullName,
  workerEmail,
  workerRole,
  workerDepartment,
  currentTab,
  onShift,
  todayCompletedSession,
  open,
  onOpenChange,
  onSwitchTab,
  onOpenRequest,
  onOpenModal,
  onOpenPushSetup,
  onOpenTask,
}: WorkerAiAssistantProps) {
  const reducedMotion = useReducedMotion();
  const [messages, setMessages] = useState<ChatBubble[]>(() => loadSavedMessages(uid));
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [creatingBatchMsgId, setCreatingBatchMsgId] = useState<string | null>(null);

  // Saved multi-session archive, per-chat isolated memory & problem feedback state
  const [savedSessions, setSavedSessions] = useState<SavedWorkerChatSession[]>(() =>
    uid ? loadLocalWorkerSessions(uid) : [],
  );
  const [activeSessionId, setActiveSessionId] = useState<string>(() => {
    if (uid && loadSavedMessages(uid).length > 0) {
      const latest = loadLocalWorkerSessions(uid)[0];
      if (latest?.id) return latest.id;
    }
    return createWorkerSessionId();
  });
  const [activeSessionCreatedAt, setActiveSessionCreatedAt] = useState<number>(() => {
    if (uid && loadSavedMessages(uid).length > 0) {
      const latest = loadLocalWorkerSessions(uid)[0];
      if (latest?.createdAt) return latest.createdAt;
    }
    return Date.now();
  });
  const [loadedSessionMemory, setLoadedSessionMemory] = useState<WorkerChatSessionMemory | null>(() => {
    if (uid && loadSavedMessages(uid).length > 0) {
      return loadLocalWorkerSessions(uid)[0]?.memory ?? null;
    }
    return null;
  });
  const [sessionPinnedNotes, setSessionPinnedNotes] = useState<string[]>(() => {
    if (uid && loadSavedMessages(uid).length > 0) {
      return loadLocalWorkerSessions(uid)[0]?.memory?.pinnedNotes ?? [];
    }
    return [];
  });
  const [memoryOffset, setMemoryOffset] = useState(0);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryNoteInput, setMemoryNoteInput] = useState("");
  const lastCloudSyncedSigRef = useRef<string>(
    (() => {
      if (!uid) return "";
      const initialMsgs = loadSavedMessages(uid);
      if (initialMsgs.length === 0) return "";
      const latest = loadLocalWorkerSessions(uid)[0];
      if (!latest?.id) return "";
      const lastM = initialMsgs[initialMsgs.length - 1];
      return `${latest.id}|${initialMsgs.length}|${lastM?.id ?? ""}|${lastM?.feedback ?? ""}|${lastM?.feedbackNote ?? ""}|${buildWorkerMemorySignature(latest.memory)}`;
    })(),
  );
  const [showHistory, setShowHistory] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<"all" | "flagged">("all");
  const [historySearch, setHistorySearch] = useState("");
  const [historyLoading, setHistoryLoading] = useState(false);
  const [openFeedbackMsgIds, setOpenFeedbackMsgIds] = useState<Record<string, boolean>>({});
  const [feedbackDraftNotes, setFeedbackDraftNotes] = useState<Record<string, string>>({});

  // Voice Assistant state (Egyptian Arabic مصري + AI Voice Whisper/Gemini STT default)
  const [dialect, setDialect] = useState<WorkerVoiceDialect>("ar-EG");
  const [sttMode, setSttMode] = useState<"browser" | "whisper">("whisper");
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [micLevel, setMicLevel] = useState(0);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [voiceMenuOpen, setVoiceMenuOpen] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const recognizerRef = useRef<BrowserSpeechRecognizer | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const vadMonitorRef = useRef<MicVadMonitor | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const handsFreeRef = useRef(handsFree);
  const openRef = useRef(open);
  const dialectRef = useRef(dialect);
  const sttModeRef = useRef(sttMode);
  const projectHintsRef = useRef("");

  const projectHints = useMemo(
    () =>
      Array.from(
        new Set(
          projects
            .map((p) => String(p.name || (p.title as string) || "").trim())
            .filter(Boolean),
        ),
      )
        .join(", ")
        .slice(0, 1_200),
    [projects],
  );

  useEffect(() => {
    projectHintsRef.current = projectHints;
  }, [projectHints]);

  useEffect(() => {
    handsFreeRef.current = handsFree;
  }, [handsFree]);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    dialectRef.current = dialect;
  }, [dialect]);

  useEffect(() => {
    sttModeRef.current = sttMode;
  }, [sttMode]);

  // Hydrate saved sessions from Firestore on open (gracefully merges with local sessions)
  useEffect(() => {
    if (!open || !uid) return;
    let cancelled = false;
    void (async () => {
      const cloud = await listWorkerAiSessionsFromCloud(db, uid);
      if (cancelled || cloud.length === 0) return;
      setSavedSessions((prev) => {
        const merged = new Map<string, SavedWorkerChatSession>();
        for (const s of prev) merged.set(s.id, s);
        for (const s of cloud) {
          const cur = merged.get(s.id);
          if (!cur || s.updatedAt > cur.updatedAt) merged.set(s.id, s);
        }
        return Array.from(merged.values()).sort((a, b) => b.updatedAt - a.updatedAt);
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [open, uid, db]);

  const activeSessionMemory = useMemo<WorkerChatSessionMemory | null>(() => {
    const resetAt = loadedSessionMemory?.memoryResetAt;
    const baseMemory: WorkerChatSessionMemory = {
      summary: loadedSessionMemory?.summary || "",
      facts: loadedSessionMemory?.facts ?? [],
      pinnedNotes: sessionPinnedNotes,
      activeTopics: loadedSessionMemory?.activeTopics ?? [],
      ...(loadedSessionMemory?.memoryCleared ? { memoryCleared: true } : {}),
      ...(resetAt ? { memoryResetAt: resetAt } : {}),
      updatedAt: loadedSessionMemory?.updatedAt ?? activeSessionCreatedAt,
    };
    const slice = messages
      .slice(memoryOffset)
      .filter((m) => !resetAt || !m.createdAt || m.createdAt > resetAt);
    if (slice.length === 0) {
      if (loadedSessionMemory?.memoryCleared && sessionPinnedNotes.length === 0) {
        return baseMemory;
      }
      return sessionPinnedNotes.length > 0 || loadedSessionMemory ? baseMemory : null;
    }
    const extracted = extractWorkerChatSessionMemory(slice, baseMemory);
    return {
      ...extracted,
      ...(resetAt ? { memoryResetAt: resetAt } : {}),
    };
  }, [loadedSessionMemory, sessionPinnedNotes, activeSessionCreatedAt, messages, memoryOffset]);

  // Persist last 25 turns per uid in localStorage + multi-session archive & dirty-checked cloud sync
  useEffect(() => {
    if (!uid) return;
    saveMessages(uid, messages);
    if (messages.length === 0) return;
    const baseMem: WorkerChatSessionMemory | null =
      loadedSessionMemory || sessionPinnedNotes.length > 0
        ? {
            summary: loadedSessionMemory?.summary || "",
            facts: loadedSessionMemory?.facts ?? [],
            pinnedNotes: sessionPinnedNotes,
            activeTopics: loadedSessionMemory?.activeTopics ?? [],
            ...(loadedSessionMemory?.memoryCleared ? { memoryCleared: true } : {}),
            ...(loadedSessionMemory?.memoryResetAt
              ? { memoryResetAt: loadedSessionMemory.memoryResetAt }
              : {}),
            updatedAt: loadedSessionMemory?.updatedAt ?? activeSessionCreatedAt,
          }
        : null;
    const sessionObj = buildSavedWorkerSession({
      id: activeSessionId,
      ownerUid: uid,
      ownerEmail: workerEmail,
      ownerName: workerFullName || workerFirstName,
      role: workerRole || "member",
      createdAt: activeSessionCreatedAt,
      existingMemory: baseMem,
      memoryOverride: activeSessionMemory,
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt ?? Date.now(),
        mode: m.mode,
        blocked: m.blocked,
        actions: m.actions,
        inputSource: m.inputSource,
        feedback: m.feedback,
        feedbackNote: m.feedbackNote,
      })),
    });
    const nextArchive = upsertLocalWorkerSession(uid, sessionObj);
    setSavedSessions(nextArchive);

    // Hash ALL messages' feedback/notes (not just lastM) so flagging any earlier turn syncs to Super Admin's audit view
    const allFeedbackSig = messages
      .map((m) => (m.feedback || m.feedbackNote ? `${m.id}:${m.feedback ?? ""}:${m.feedbackNote ?? ""}` : ""))
      .filter(Boolean)
      .join(";");
    const lastM = messages[messages.length - 1];
    const nextSig = `${activeSessionId}|${messages.length}|${lastM?.id ?? ""}|${allFeedbackSig}|${buildWorkerMemorySignature(sessionObj.memory)}`;
    if (nextSig === lastCloudSyncedSigRef.current) {
      return;
    }

    const timer = window.setTimeout(() => {
      lastCloudSyncedSigRef.current = nextSig;
      void saveWorkerAiSessionToCloud(db, sessionObj);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [
    uid,
    messages,
    activeSessionId,
    activeSessionCreatedAt,
    loadedSessionMemory,
    sessionPinnedNotes,
    activeSessionMemory,
    db,
    workerEmail,
    workerFullName,
    workerFirstName,
    workerRole,
  ]);

  // Pre-warm speechSynthesis voices list on browsers that populate asynchronously
  useEffect(() => {
    if (!isSpeechSynthesisSupported()) return;
    const warm = () => {
      try {
        window.speechSynthesis.getVoices();
      } catch {
        /* ignore */
      }
    };
    warm();
    window.speechSynthesis.addEventListener?.("voiceschanged", warm);
    return () => {
      window.speechSynthesis.removeEventListener?.("voiceschanged", warm);
    };
  }, []);

  const clearRecordTimer = useCallback(() => {
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
  }, []);

  const stopAllVoiceActivity = useCallback(
    (opts?: { disableHandsFree?: boolean }) => {
      stopSpeaking();
      setSpeakingMsgId(null);
      clearRecordTimer();
      setInterimText("");
      setMicLevel(0);
      setListening(false);
      setRecordSeconds(0);
      if (opts?.disableHandsFree) {
        handsFreeRef.current = false;
        setHandsFree(false);
      }

      if (vadMonitorRef.current) {
        vadMonitorRef.current.stop();
        vadMonitorRef.current = null;
      }

      if (recognizerRef.current) {
        try {
          recognizerRef.current.onresult = null;
          recognizerRef.current.onerror = null;
          recognizerRef.current.onend = null;
          recognizerRef.current.abort();
        } catch {
          /* ignore */
        }
        recognizerRef.current = null;
      }

      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        try {
          mediaRecorderRef.current.onstop = null;
          mediaRecorderRef.current.stop();
        } catch {
          /* ignore */
        }
      }
      mediaRecorderRef.current = null;

      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
      }
      audioChunksRef.current = [];
    },
    [clearRecordTimer],
  );

  // Stop voice cleanly on panel close or unmount
  useEffect(() => {
    if (!open) {
      const id = window.setTimeout(() => stopAllVoiceActivity({ disableHandsFree: true }), 0);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [open, stopAllVoiceActivity]);

  useEffect(() => () => stopAllVoiceActivity({ disableHandsFree: true }), [stopAllVoiceActivity]);

  const starterChips = useMemo(() => {
    if (onShift) {
      return [
        { label: "اعمل تاسك جديد", prompt: "اعمل تاسك مراجعة التسليمات بكرة أولوية عالية" },
        { label: "طلعلي تقرير ساعاتي", prompt: "طلعلي تقرير ساعاتي وشيفتاتي الأسبوع ده" },
        { label: "قدملي طلب أوفرتايم", prompt: "قدملي طلب أوفرتايم ساعة النهارده عشان تسليم المشروع" },
        { label: "متبقي كام على الشيك إن؟", prompt: "متبقي كام على الشيك إن والشيفت اليوم؟" },
      ];
    }
    if (todayCompletedSession) {
      return [
        { label: "طلعلي تقرير شغلي", prompt: "طلعلي تقرير شغلي وساعاتي الأسبوع ده" },
        { label: "Create a task for tomorrow", prompt: "Create a high-priority task to wrap up weekly deliverables tomorrow" },
        { label: "My open tasks", prompt: "Summarize my open tasks and how to submit them" },
        { label: "رصيد أذوناتي وإجازاتي", prompt: "كام رصيد أذوناتي الشهرية وإجازاتي؟" },
      ];
    }
    return [
      { label: "اعمل تاسك جديد", prompt: "اعمل تاسك مراجعة المهام اليوم أولوية عالية" },
      { label: "طلعلي تقرير شغلي", prompt: "طلعلي تقرير شغلي وتاسكاتي الأسبوع ده" },
      { label: "إزاي أبدأ الشيفت؟", prompt: "إزاي أبدأ شيفت اليوم؟" },
      { label: "Enable Push (iOS/Android)", prompt: "How do I enable push notifications on iPhone and Android?" },
    ];
  }, [onShift, todayCompletedSession]);

  // Lazily load worker-visible projects when the assistant opens (for Project dropdown on task drafts)
  useEffect(() => {
    if (!open || !db) return;
    let active = true;
    loadProjects(db)
      .then((list) => {
        if (active) setProjects(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, db]);

  useEffect(() => {
    if (!open) return;
    const id = window.setTimeout(() => inputRef.current?.focus(), 60);
    return () => window.clearTimeout(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        stopAllVoiceActivity({ disableHandsFree: true });
        onOpenChange(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange, stopAllVoiceActivity]);

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth" });
  }, [messages, sending, open, reducedMotion, interimText]);

  const executeSafeAction = useCallback(
    (action: WorkerAiAction) => {
      stopAllVoiceActivity({ disableHandsFree: true });
      onOpenChange(false);
      if (action.type === "switch_tab") {
        onSwitchTab(action.tab);
      } else if (action.type === "open_request") {
        onOpenRequest(action.requestType);
      } else if (action.type === "open_modal") {
        onOpenModal(action.modal);
      } else if (action.type === "open_push_setup") {
        onOpenPushSetup();
      } else if (action.type === "open_task") {
        onOpenTask(action.taskId);
      }
    },
    [onOpenChange, onSwitchTab, onOpenRequest, onOpenModal, onOpenPushSetup, onOpenTask, stopAllVoiceActivity],
  );

  const patchDraft = useCallback(
    (
      messageId: string,
      draftKey: string,
      updater: (d: EditableTaskDraftState) => EditableTaskDraftState,
    ) => {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.drafts
            ? {
                ...m,
                drafts: m.drafts.map((d) => (d.key === draftKey ? updater(d) : d)),
              }
            : m,
        ),
      );
    },
    [],
  );

  const handleCreateSingleDraft = useCallback(
    async (messageId: string, draft: EditableTaskDraftState): Promise<string | null> => {
      const cleanTitle = draft.title.trim();
      if (!cleanTitle) {
        patchDraft(messageId, draft.key, (d) => ({ ...d, error: "Task title is required." }));
        return null;
      }
      if (draft.createdTaskId || draft.creating) return draft.createdTaskId;

      patchDraft(messageId, draft.key, (d) => ({ ...d, creating: true, error: null }));
      try {
        const matchedProject = draft.projectId
          ? projects.find((p) => p.id === draft.projectId) ?? null
          : null;
        const projName = matchedProject
          ? String(matchedProject.name || (matchedProject.title as string) || "")
          : "";
        const pAccountId =
          typeof matchedProject?.accountId === "string" && matchedProject.accountId.trim()
            ? matchedProject.accountId.trim()
            : null;
        const pAccountName =
          (typeof matchedProject?.accountName === "string" && matchedProject.accountName.trim()) ||
          (pAccountId &&
            typeof matchedProject?.clientName === "string" &&
            matchedProject.clientName.trim()) ||
          null;

        const actorName = workerFullName || workerFirstName || "Team Member";
        const actorEmail = (auth.currentUser?.email || workerEmail || "").trim().toLowerCase() || null;

        const cleanedChecklist = draft.subtasks
          .filter((s) => s.title.trim().length > 0)
          .map((s, idx) => ({
            id: `brief_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 7)}`,
            title: s.title.trim(),
            completed: false,
          }));

        const createdId = await createTask(db, {
          title: cleanTitle,
          description: draft.description.trim(),
          projectId: matchedProject?.id || undefined,
          projectName: projName,
          accountId: pAccountId,
          accountName: pAccountName,
          department: draft.department || workerDepartment || "general",
          priority: draft.priority,
          assignedTo: uid,
          assignedWorkerIds: [uid],
          assignedWorkerName: actorName,
          dueDate: draft.dueDate ? ymdToNoonUtcDate(draft.dueDate) : null,
          briefItems: sanitizeBriefItems(cleanedChecklist),
          subtasks: sanitizeSubtasks(cleanedChecklist),
          createdBy: uid,
          createdByName: actorName,
          createdByEmail: actorEmail,
          createdByRole: workerRole,
        });

        void notifyAdmins(db, {
          targetRoles: ["super_admin", "ops_admin"],
          category: "task",
          eventType: "task_created_by_worker",
          title: `New Task Created: ${cleanTitle}`,
          body: `${actorName} created task "${cleanTitle}" (assigned to ${actorName})${projName ? ` in ${projName}` : ""} · Assigned by ${actorName}.`,
          href: `/admin/tasks?task=${encodeURIComponent(createdId)}`,
          actorUid: uid,
          actorName,
          assignedByName: actorName,
          assignedByEmail: actorEmail,
          taskId: createdId,
          projectId: matchedProject?.id || undefined,
          taskStage: "assigned",
          workerNames: [actorName],
        });

        patchDraft(messageId, draft.key, (d) => ({
          ...d,
          creating: false,
          createdTaskId: createdId,
          error: null,
        }));
        toast.success("Task created", { description: cleanTitle });
        return createdId;
      } catch (err) {
        const msg =
          err instanceof Error && err.message.toLowerCase().includes("permission")
            ? "Permission denied — please sign in again or check your project."
            : "Could not create task. Check your connection and try again.";
        patchDraft(messageId, draft.key, (d) => ({ ...d, creating: false, error: msg }));
        toast.error("Couldn't create task");
        return null;
      }
    },
    [
      auth,
      db,
      patchDraft,
      projects,
      uid,
      workerDepartment,
      workerEmail,
      workerFirstName,
      workerFullName,
      workerRole,
    ],
  );

  const handleCreateAllDrafts = useCallback(
    async (messageId: string, drafts: EditableTaskDraftState[]) => {
      const pending = drafts.filter((d) => !d.createdTaskId && !d.creating);
      if (pending.length === 0) return;
      setCreatingBatchMsgId(messageId);
      let okCount = 0;
      try {
        for (const d of pending) {
          const id = await handleCreateSingleDraft(messageId, d);
          if (id) okCount++;
        }
        if (okCount > 1) {
          toast.success(`Created ${okCount} tasks`);
        }
      } finally {
        setCreatingBatchMsgId(null);
      }
    },
    [handleCreateSingleDraft],
  );

  // Ref bridge so hands-free TTS onEnd can re-arm voice capture cleanly without circular deps
  const startVoiceCaptureRef = useRef<() => void>(() => {});

  const speakAssistantReply = useCallback(
    (msgId: string, replyText: string, rearmHandsFree: boolean) => {
      const targetDialect = detectDialectFromText(replyText, dialectRef.current);
      void speakTextWithNeuralTts({
        text: replyText,
        dialect: targetDialect,
        getIdToken: async () => (auth.currentUser ? auth.currentUser.getIdToken() : null),
        onStart: () => setSpeakingMsgId(msgId),
        onEnd: () => {
          setSpeakingMsgId((cur) => (cur === msgId ? null : cur));
          if (rearmHandsFree && handsFreeRef.current && openRef.current) {
            window.setTimeout(() => {
              if (handsFreeRef.current && openRef.current) {
                startVoiceCaptureRef.current();
              }
            }, 350);
          }
        },
        onError: () => {
          setSpeakingMsgId((cur) => (cur === msgId ? null : cur));
        },
      });
    },
    [auth],
  );

  const sendMessage = useCallback(
    async (rawText: string, opts?: { fromVoice?: boolean }) => {
      const text = rawText.trim();
      if (!text || sending) return;

      const user = auth.currentUser;
      if (!user) {
        setErrorText("Session expired — please sign in again.");
        return;
      }

      stopSpeaking();
      setSpeakingMsgId(null);
      setErrorText(null);
      setInput("");
      const nowTs = Date.now();
      const userBubble: ChatBubble = {
        id: `u_${nowTs}_${Math.random().toString(36).slice(2, 6)}`,
        role: "user",
        content: text,
        createdAt: nowTs,
        inputSource: opts?.fromVoice ? "voice" : "text",
      };
      setMessages((prev) => [...prev, userBubble]);
      setSending(true);

      const useVoiceMode = Boolean(opts?.fromVoice || handsFreeRef.current);

      try {
        const idToken = await user.getIdToken();
        const historyPayload = messages
          .slice(-8)
          .map((m) => ({ role: m.role, content: m.content.slice(0, 400) }));

        const res = await fetch("/api/ai/worker", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            message: text,
            currentTab,
            history: historyPayload,
            dialect: dialectRef.current,
            voiceMode: useVoiceMode,
            sessionId: activeSessionId,
            ...(activeSessionMemory ? { sessionMemory: activeSessionMemory } : {}),
          }),
        });

        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          reply?: string;
          mode?: "llm" | "local" | "guardrail";
          blocked?: boolean;
          actions?: WorkerAiAction[];
          draft?: WorkerAiDraft | null;
          drafts?: WorkerAiDraft[];
          error?: string;
        } | null;

        if (!res.ok || !data?.ok || !data.reply) {
          setErrorText(data?.error || "Assistant is temporarily busy. Please try again in a moment.");
          return;
        }

        const bubbleId = `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const split = splitWorkerDrafts(
          data.drafts,
          data.draft,
          bubbleId,
          workerDepartment || "general",
        );

        const botBubble: ChatBubble = {
          id: bubbleId,
          role: "assistant",
          content: data.reply,
          createdAt: Date.now(),
          mode: data.mode,
          blocked: data.blocked,
          actions: Array.isArray(data.actions) ? data.actions : [],
          drafts: split.taskDrafts.length > 0 ? split.taskDrafts : undefined,
          taskStatusDrafts: split.taskStatusDrafts.length > 0 ? split.taskStatusDrafts : undefined,
          exceptionDrafts: split.exceptionDrafts.length > 0 ? split.exceptionDrafts : undefined,
          reportDrafts: split.reportDrafts.length > 0 ? split.reportDrafts : undefined,
        };
        setMessages((prev) => [...prev, botBubble]);

        if (autoSpeak || useVoiceMode) {
          speakAssistantReply(bubbleId, data.reply, Boolean(handsFreeRef.current));
        }
      } catch {
        setErrorText("Connection issue — check your network and try again.");
      } finally {
        setSending(false);
        if (!handsFreeRef.current) {
          window.setTimeout(() => inputRef.current?.focus(), 40);
        }
      }
    },
    [
      activeSessionId,
      activeSessionMemory,
      auth,
      autoSpeak,
      currentTab,
      messages,
      sending,
      speakAssistantReply,
      workerDepartment,
    ],
  );

  const transcribeRecordedBlob = useCallback(
    async (blob: Blob, mimeType: string) => {
      const user = auth.currentUser;
      if (!user) {
        setErrorText("Session expired — please sign in again.");
        return;
      }
      if (blob.size < 200) {
        return;
      }
      setTranscribing(true);
      setErrorText(null);
      try {
        const idToken = await user.getIdToken();
        const form = new FormData();
        const ext = mimeType.includes("mp4") ? "mp4" : mimeType.includes("ogg") ? "ogg" : "webm";
        form.append("audio", blob, `voice.${ext}`);
        form.append("dialect", dialectRef.current);
        if (projectHintsRef.current) {
          form.append("hints", projectHintsRef.current);
        }

        const res = await fetch("/api/ai/worker/transcribe", {
          method: "POST",
          headers: { Authorization: `Bearer ${idToken}` },
          body: form,
        });
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          transcript?: string;
          emptySpeech?: boolean;
          error?: string;
        } | null;

        if (res.ok && data?.ok && (data.emptySpeech || !data.transcript?.trim())) {
          if (handsFreeRef.current) {
            handsFreeRef.current = false;
            setHandsFree(false);
          }
          setErrorText(
            dialectRef.current === "en-US"
              ? "No clear speech detected — please speak closer to the mic."
              : "ما سمعتش كلام واضح — قرّب من المايك وجرّب تاني.",
          );
          return;
        }

        if (!res.ok || !data?.ok || !data.transcript?.trim()) {
          setErrorText(
            data?.error ||
              "Could not transcribe audio — try Live voice mode or type your message.",
          );
          return;
        }
        await sendMessage(data.transcript.trim(), { fromVoice: true });
      } catch {
        setErrorText("Voice upload failed — check your connection and try again.");
      } finally {
        setTranscribing(false);
      }
    },
    [auth, sendMessage],
  );

  const startWhisperRecording = useCallback(async () => {
    if (!isMediaRecorderSupported()) {
      setErrorText("Microphone recording is not supported in this browser.");
      return;
    }
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      mediaStreamRef.current = stream;
      const mime = pickSupportedAudioMimeType();
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      const resolvedMime = recorder.mimeType || mime || "audio/webm";
      audioChunksRef.current = [];

      if (vadMonitorRef.current) {
        vadMonitorRef.current.stop();
        vadMonitorRef.current = null;
      }
      vadMonitorRef.current = startMicVadMonitor(stream, {
        silenceMs: 1800,
        speechRmsFloor: VOICE_SILENCE_RMS_FLOOR,
        onLevel: (lvl) => setMicLevel(lvl),
        onAutoStopSilence: () => {
          if (mediaRecorderRef.current?.state === "recording") {
            try {
              mediaRecorderRef.current.stop();
            } catch {
              /* ignore */
            }
          }
        },
      });

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };
      recorder.onstop = () => {
        clearRecordTimer();
        setListening(false);
        setRecordSeconds(0);
        setMicLevel(0);
        const vadStats = vadMonitorRef.current ? vadMonitorRef.current.stop() : null;
        vadMonitorRef.current = null;
        const chunks = audioChunksRef.current;
        audioChunksRef.current = [];
        if (mediaStreamRef.current) {
          mediaStreamRef.current.getTracks().forEach((t) => t.stop());
          mediaStreamRef.current = null;
        }
        // Skip dead-silence clips cleanly before uploading to Whisper/Gemini
        if (
          vadStats &&
          vadStats.vadActive &&
          !vadStats.heardSpeech &&
          vadStats.peakRms < VOICE_SILENCE_RMS_FLOOR
        ) {
          if (handsFreeRef.current) {
            handsFreeRef.current = false;
            setHandsFree(false);
          }
          setErrorText(
            dialectRef.current === "en-US"
              ? "No speech detected — tap the mic when you are ready."
              : "لم يتم التقاط صوت — اضغط المايك لما تكون جاهز تتكلم.",
          );
          return;
        }
        const blob = new Blob(chunks, { type: resolvedMime });
        void transcribeRecordedBlob(blob, resolvedMime);
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setListening(true);
      setRecordSeconds(0);
      clearRecordTimer();
      let sec = 0;
      recordTimerRef.current = window.setInterval(() => {
        sec += 1;
        setRecordSeconds(sec);
        if (sec >= MAX_RECORD_SECONDS && mediaRecorderRef.current?.state === "recording") {
          mediaRecorderRef.current.stop();
        }
      }, 1000);
    } catch {
      setErrorText("Microphone permission denied — allow microphone access to use voice.");
      setListening(false);
      setMicLevel(0);
    }
  }, [clearRecordTimer, transcribeRecordedBlob]);

  const startBrowserRecognition = useCallback(() => {
    const rec = createBrowserSpeechRecognizer(dialectRef.current);
    if (!rec) {
      void startWhisperRecording();
      return;
    }
    recognizerRef.current = rec;
    let finalTranscript = "";
    let lastInterim = "";

    rec.onresult = (ev) => {
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const piece = res?.[0]?.transcript ?? "";
        if (res?.isFinal) {
          finalTranscript += `${piece} `;
        } else {
          interim += piece;
        }
      }
      lastInterim = interim;
      setInterimText((finalTranscript + interim).trim());
    };

    rec.onerror = (ev) => {
      clearRecordTimer();
      setListening(false);
      setRecordSeconds(0);
      setInterimText("");
      recognizerRef.current = null;
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        setErrorText("Microphone permission denied.");
        handsFreeRef.current = false;
        setHandsFree(false);
      } else if (ev.error !== "no-speech" && ev.error !== "aborted") {
        // Fallback to Whisper recording automatically if Web Speech fails
        if (isMediaRecorderSupported()) {
          setSttMode("whisper");
          toast.info("Switched to Whisper مصري voice mode");
        }
      }
    };

    rec.onend = () => {
      clearRecordTimer();
      setListening(false);
      setRecordSeconds(0);
      recognizerRef.current = null;
      const textToSend = (
        finalTranscript.trim()
          ? `${finalTranscript.trim()} ${lastInterim.trim()}`
          : finalTranscript || lastInterim
      ).trim();
      setInterimText("");
      if (textToSend) {
        void sendMessage(textToSend, { fromVoice: true });
      }
    };

    try {
      rec.start();
      setListening(true);
      setRecordSeconds(0);
      setErrorText(null);
      clearRecordTimer();
      let sec = 0;
      recordTimerRef.current = window.setInterval(() => {
        sec += 1;
        setRecordSeconds(sec);
        if (sec >= MAX_RECORD_SECONDS && recognizerRef.current) {
          try {
            recognizerRef.current.stop();
          } catch {
            /* ignore */
          }
        }
      }, 1000);
    } catch {
      recognizerRef.current = null;
      void startWhisperRecording();
    }
  }, [clearRecordTimer, sendMessage, startWhisperRecording]);

  const startVoiceCapture = useCallback(() => {
    unlockAudioPlayback();
    stopSpeaking();
    setSpeakingMsgId(null);
    setErrorText(null);
    if (sttModeRef.current === "browser" && isWebSpeechRecognitionSupported()) {
      startBrowserRecognition();
    } else if (isMediaRecorderSupported()) {
      void startWhisperRecording();
    } else if (isWebSpeechRecognitionSupported()) {
      startBrowserRecognition();
    } else {
      setErrorText("Voice input is not supported in this browser.");
    }
  }, [startBrowserRecognition, startWhisperRecording]);

  useEffect(() => {
    startVoiceCaptureRef.current = startVoiceCapture;
  }, [startVoiceCapture]);

  const handleMicToggle = useCallback(() => {
    unlockAudioPlayback();
    if (listening) {
      // Stop gracefully so recognition/recorder submits captured clip
      if (recognizerRef.current) {
        try {
          recognizerRef.current.stop();
        } catch {
          stopAllVoiceActivity();
        }
      } else if (mediaRecorderRef.current && mediaRecorderRef.current.state === "recording") {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          stopAllVoiceActivity();
        }
      } else {
        stopAllVoiceActivity();
      }
      return;
    }
    if (speakingMsgId) {
      // Barge-in cancel TTS immediately and start listening
      stopSpeaking();
      setSpeakingMsgId(null);
    }
    startVoiceCapture();
  }, [listening, speakingMsgId, startVoiceCapture, stopAllVoiceActivity]);

  const handleToggleHandsFree = useCallback(() => {
    unlockAudioPlayback();
    if (handsFree) {
      stopAllVoiceActivity({ disableHandsFree: true });
    } else {
      handsFreeRef.current = true;
      setHandsFree(true);
      setAutoSpeak(true);
      startVoiceCapture();
    }
  }, [handsFree, startVoiceCapture, stopAllVoiceActivity]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    unlockAudioPlayback();
    void sendMessage(input);
  };

  const resolvedActorEmail = (auth.currentUser?.email || workerEmail || "").trim().toLowerCase();
  const resolvedActorName = workerFullName || workerFirstName || "Team Member";
  const webSpeechAvailable = isWebSpeechRecognitionSupported();
  const ttsAvailable = true;

  return (
    <>
      {/* Accessible Slide-Over / Floating Panel Dialog (launched from clean Header AI button or ⌘K) */}
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-end bg-black/45 backdrop-blur-[2px] sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              stopAllVoiceActivity({ disableHandsFree: true });
              onOpenChange(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="worker-ai-title"
            className={`flex h-[88vh] w-full flex-col overflow-hidden rounded-t-2xl border border-zinc-200 bg-white shadow-2xl sm:h-[680px] sm:max-h-[88vh] sm:w-[450px] sm:rounded-2xl dark:border-zinc-800 dark:bg-zinc-950 ${
              reducedMotion ? "" : "animate-scale-in"
            }`}
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50/90 px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900/90">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-zinc-900 text-sm font-black text-white shadow-sm dark:bg-red-600">
                  ✦
                </div>
                <div className="min-w-0">
                  <h2 id="worker-ai-title" className="text-sm font-extrabold tracking-tight text-zinc-900 dark:text-white">
                    MFT Assistant
                  </h2>
                  <div className="mt-0.5 flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/60 dark:text-emerald-300">
                      <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
                      </svg>
                      Personal · Your Data Only
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const next = !showHistory;
                    setShowHistory(next);
                    if (next && uid) {
                      setHistoryLoading(true);
                      void listWorkerAiSessionsFromCloud(db, uid)
                        .then((cloud) => {
                          const localList = loadLocalWorkerSessions(uid);
                          const merged = new Map<string, SavedWorkerChatSession>();
                          for (const s of localList) merged.set(s.id, s);
                          for (const s of cloud) {
                            const cur = merged.get(s.id);
                            if (!cur || s.updatedAt > cur.updatedAt) merged.set(s.id, s);
                          }
                          setSavedSessions(
                            Array.from(merged.values()).sort((a, b) => b.updatedAt - a.updatedAt),
                          );
                        })
                        .finally(() => setHistoryLoading(false));
                    }
                  }}
                  title="Browse saved chat sessions & flagged issues"
                  className={`rounded-lg px-2 py-1 text-[11px] font-semibold cursor-pointer ${
                    showHistory
                      ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                      : "text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white"
                  }`}
                >
                  🕘 History{savedSessions.length > 0 ? ` (${savedSessions.length})` : ""}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    stopAllVoiceActivity({ disableHandsFree: true });
                    lastCloudSyncedSigRef.current = "";
                    setMessages([]);
                    setErrorText(null);
                    setLoadedSessionMemory(null);
                    setSessionPinnedNotes([]);
                    setMemoryOffset(0);
                    setMemoryNoteInput("");
                    setMemoryOpen(false);
                    setShowHistory(false);
                    setActiveSessionId(createWorkerSessionId());
                    setActiveSessionCreatedAt(Date.now());
                  }}
                  title="Start a new isolated chat with fresh memory"
                  className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-700 cursor-pointer"
                >
                  + New Chat
                </button>
                <button
                  type="button"
                  onClick={() => {
                    stopAllVoiceActivity({ disableHandsFree: true });
                    onOpenChange(false);
                  }}
                  aria-label="Close MFT Assistant"
                  className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white cursor-pointer"
                >
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>

            {/* Compact Voice & Dialect Bar (مصري | عربي | EN + single Voice Settings popover) */}
            <div className="relative flex items-center justify-between gap-2 border-b border-zinc-200/80 bg-zinc-50/60 px-3 py-1.5 text-[10px] dark:border-zinc-800/80 dark:bg-zinc-900/60">
              <div className="inline-flex items-center rounded-lg border border-zinc-200 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-950" role="group" aria-label="Voice dialect">
                {(
                  [
                    { id: "ar-EG", label: "مصري" },
                    { id: "ar-SA", label: "عربي" },
                    { id: "en-US", label: "EN" },
                  ] as const
                ).map((dOpt) => (
                  <button
                    key={dOpt.id}
                    type="button"
                    onClick={() => setDialect(dOpt.id)}
                    className={`rounded-md px-2 py-0.5 font-bold transition cursor-pointer ${
                      dialect === dOpt.id
                        ? "bg-red-600 text-white shadow-xs"
                        : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                    }`}
                  >
                    {dOpt.label}
                  </button>
                ))}
              </div>

              <div className="relative flex items-center gap-1.5">
                {handsFree && (
                  <button
                    type="button"
                    onClick={handleToggleHandsFree}
                    className="rounded-lg bg-red-600 px-2 py-0.5 font-bold text-white shadow-xs cursor-pointer"
                  >
                    ● Hands-Free
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setVoiceMenuOpen((v) => !v)}
                  aria-expanded={voiceMenuOpen}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-semibold transition cursor-pointer ${
                    voiceMenuOpen || autoSpeak || handsFree
                      ? "border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300"
                      : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                  }`}
                >
                  <span>🎙️ Voice</span>
                  <span className="text-[9px] opacity-70">{voiceMenuOpen ? "▴" : "▾"}</span>
                </button>

                {voiceMenuOpen && (
                  <div className="absolute right-0 top-full z-20 mt-1.5 w-56 space-y-1.5 rounded-xl border border-zinc-200 bg-white p-2.5 text-[11px] shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                    {webSpeechAvailable && (
                      <button
                        type="button"
                        onClick={() => setSttMode((m) => (m === "browser" ? "whisper" : "browser"))}
                        className="flex w-full items-center justify-between rounded-lg border border-zinc-200/80 bg-zinc-50 px-2.5 py-1.5 font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
                      >
                        <span>STT Engine</span>
                        <span className="font-bold text-violet-700 dark:text-violet-300">
                          {sttMode === "whisper" ? "Whisper مصري" : "Live STT"}
                        </span>
                      </button>
                    )}

                    {ttsAvailable && (
                      <button
                        type="button"
                        onClick={() => {
                          unlockAudioPlayback();
                          setAutoSpeak((v) => {
                            if (v) {
                              stopSpeaking();
                              setSpeakingMsgId(null);
                            }
                            return !v;
                          });
                        }}
                        aria-pressed={autoSpeak}
                        className="flex w-full items-center justify-between rounded-lg border border-zinc-200/80 bg-zinc-50 px-2.5 py-1.5 font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
                      >
                        <span>🔊 Auto-Speak</span>
                        <span className={autoSpeak ? "font-bold text-emerald-600" : "text-zinc-400"}>
                          {autoSpeak ? "On" : "Off"}
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        handleToggleHandsFree();
                        setVoiceMenuOpen(false);
                      }}
                      aria-pressed={handsFree}
                      className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 font-bold cursor-pointer ${
                        handsFree
                          ? "border-red-500 bg-red-600 text-white"
                          : "border-zinc-200/80 bg-zinc-50 text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                      }`}
                    >
                      <span>Hands-Free</span>
                      <span>{handsFree ? "On" : "Off"}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Saved Chat History & Problem Review Panel */}
            {showHistory && (
              <div className="border-b border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900/95">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="font-bold text-zinc-900 dark:text-white">
                      Saved Chats ({savedSessions.length})
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setHistoryFilter(historyFilter === "all" ? "flagged" : "all")
                      }
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold cursor-pointer ${
                        historyFilter === "flagged"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-zinc-200/80 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                      }`}
                    >
                      {historyFilter === "flagged" ? "⚠ Flagged Only" : "All"}
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    {savedSessions.length > 0 && (
                      <button
                        type="button"
                        onClick={() => exportWorkerSessionsDebugJson(savedSessions)}
                        className="rounded border border-zinc-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
                      >
                        ⬇ Export JSON
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowHistory(false)}
                      className="text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
                    >
                      Close
                    </button>
                  </div>
                </div>
                <input
                  type="text"
                  value={historySearch}
                  onChange={(e) => setHistorySearch(e.target.value)}
                  placeholder="Search saved chats or flagged notes…"
                  className="mt-2 w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] text-zinc-800 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                />
                <div className="mt-2 max-h-48 space-y-1.5 overflow-y-auto">
                  {historyLoading ? (
                    <p className="py-2 text-center text-[11px] text-zinc-500">Syncing…</p>
                  ) : (
                    (() => {
                      const q = historySearch.trim().toLowerCase();
                      const filtered = savedSessions.filter((s) => {
                        if (historyFilter === "flagged" && (s.flaggedCount ?? 0) === 0) return false;
                        if (!q) return true;
                        const hay = [
                          s.title,
                          s.memorySummary ?? "",
                          ...(s.memory?.facts ?? []),
                          ...(s.memory?.pinnedNotes ?? []),
                          ...s.messages.map((m) => `${m.content} ${m.feedbackNote ?? ""}`),
                        ]
                          .join(" ")
                          .toLowerCase();
                        return hay.includes(q);
                      });
                      if (filtered.length === 0) {
                        return (
                          <p className="py-2 text-center text-[11px] text-zinc-500">
                            No saved sessions match.
                          </p>
                        );
                      }
                      return filtered.map((s) => {
                        const memCount =
                          (s.memory?.facts?.length ?? 0) + (s.memory?.pinnedNotes?.length ?? 0);
                        const memSnippet = s.memorySummary || s.memory?.summary || "";
                        return (
                        <div
                          key={s.id}
                          className={`flex items-start justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${
                            s.id === activeSessionId
                              ? "border-red-300 bg-red-50/70 dark:border-red-800 dark:bg-red-950/30"
                              : "border-zinc-200/80 bg-white dark:border-zinc-800 dark:bg-zinc-950"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              stopAllVoiceActivity({ disableHandsFree: true });
                              const sliced = s.messages.slice(-MAX_STORED_TURNS).map((msg) => ({
                                id: msg.id,
                                role: msg.role,
                                content: msg.content,
                                createdAt: msg.createdAt,
                                mode: msg.mode,
                                blocked: msg.blocked,
                                actions: msg.actions,
                                inputSource: msg.inputSource,
                                feedback: msg.feedback,
                                feedbackNote: msg.feedbackNote,
                              }));
                              const lastM = sliced[sliced.length - 1];
                              lastCloudSyncedSigRef.current = `${s.id}|${sliced.length}|${lastM?.id ?? ""}|${lastM?.feedback ?? ""}|${lastM?.feedbackNote ?? ""}|${buildWorkerMemorySignature(s.memory)}`;
                              setActiveSessionId(s.id);
                              setActiveSessionCreatedAt(s.createdAt || Date.now());
                              setLoadedSessionMemory(s.memory ?? null);
                              setSessionPinnedNotes(s.memory?.pinnedNotes ?? []);
                              setMemoryOffset(0);
                              setMessages(sliced);
                              setShowHistory(false);
                            }}
                            className="min-w-0 flex-1 text-left cursor-pointer"
                          >
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-semibold text-zinc-900 dark:text-zinc-100">
                                {s.title}
                              </span>
                              {memCount > 0 && (
                                <span className="shrink-0 rounded-full bg-violet-100 px-1.5 font-mono text-[9px] font-semibold text-violet-800 dark:bg-violet-900/40 dark:text-violet-300">
                                  🧠 {memCount}
                                </span>
                              )}
                              {(s.flaggedCount ?? 0) > 0 && (
                                <span className="shrink-0 rounded-full bg-amber-100 px-1.5 font-mono text-[9px] font-bold text-amber-800">
                                  ⚠ {s.flaggedCount}
                                </span>
                              )}
                            </div>
                            <p className="truncate text-[10px] text-zinc-500">
                              {new Date(s.updatedAt).toLocaleString()} · {s.messageCount} msgs
                            </p>
                            {memSnippet && (
                              <p className="truncate text-[10px] text-violet-700 dark:text-violet-300">
                                🧠 {memSnippet}
                              </p>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              removeLocalWorkerSession(uid, s.id);
                              setSavedSessions((prev) => prev.filter((x) => x.id !== s.id));
                              void deleteWorkerAiSessionFromCloud(db, s.id);
                              if (s.id === activeSessionId) {
                                lastCloudSyncedSigRef.current = "";
                                setMessages([]);
                                setLoadedSessionMemory(null);
                                setSessionPinnedNotes([]);
                                setMemoryOffset(0);
                                setActiveSessionId(createWorkerSessionId());
                                setActiveSessionCreatedAt(Date.now());
                              }
                            }}
                            title="Delete saved chat"
                            className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-red-100 hover:text-red-700 cursor-pointer"
                          >
                            🗑
                          </button>
                        </div>
                        );
                      });
                    })()
                  )}
                </div>
              </div>
            )}

            {/* Per-Chat Isolated Memory Bar */}
            {!showHistory && (
              <div className="border-b border-zinc-200/80 bg-zinc-50/70 px-3.5 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-900/50">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setMemoryOpen((v) => !v)}
                    className="flex min-w-0 items-center gap-1.5 text-left text-[11px] font-semibold text-zinc-700 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white cursor-pointer"
                  >
                    <span>🧠 Chat Memory</span>
                    <span className="rounded-full bg-violet-100 px-1.5 py-0.2 font-mono text-[9.5px] font-bold text-violet-800 dark:bg-violet-900/50 dark:text-violet-300">
                      {(activeSessionMemory?.facts.length ?? 0) +
                        (activeSessionMemory?.pinnedNotes?.length ?? 0)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setMemoryOpen((v) => !v)}
                    className="text-[10.5px] font-medium text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
                  >
                    {memoryOpen ? "Hide" : "Inspect"}
                  </button>
                </div>
                {memoryOpen && (
                  <div className="mt-2 space-y-2 border-t border-zinc-200/70 pt-2 dark:border-zinc-800">
                    <p className="text-[10.5px] text-zinc-500 dark:text-zinc-400">
                      {activeSessionMemory?.summary
                        ? activeSessionMemory.summary
                        : "Isolated memory for this chat only. Pin a reminder or keep chatting to retain context here."}
                    </p>
                    {activeSessionMemory?.pinnedNotes && activeSessionMemory.pinnedNotes.length > 0 && (
                      <div className="space-y-1">
                        {activeSessionMemory.pinnedNotes.map((note, idx) => (
                          <div
                            key={`wpin-${idx}`}
                            className="flex items-center justify-between gap-2 rounded-md border border-violet-200/80 bg-violet-50/70 px-2 py-1 text-[10.5px] text-violet-950 dark:border-violet-800/60 dark:bg-violet-950/30 dark:text-violet-200"
                          >
                            <span className="min-w-0 break-words">{note}</span>
                            <button
                              type="button"
                              onClick={() =>
                                setSessionPinnedNotes((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="shrink-0 text-[11px] font-bold text-violet-500 hover:text-red-600 cursor-pointer"
                              title="Remove note"
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    {activeSessionMemory?.facts && activeSessionMemory.facts.length > 0 && (
                      <ul className="max-h-20 space-y-1 overflow-y-auto pr-1 text-[10.5px] text-zinc-700 dark:text-zinc-300">
                        {activeSessionMemory.facts.map((fact, idx) => (
                          <li
                            key={`wfact-${idx}`}
                            className="rounded border border-zinc-200/70 bg-white px-2 py-1 dark:border-zinc-800 dark:bg-zinc-950"
                          >
                            {fact}
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={memoryNoteInput}
                        onChange={(e) => setMemoryNoteInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            const clean = memoryNoteInput.replace(/\s+/g, " ").trim().slice(0, 160);
                            if (!clean) return;
                            setSessionPinnedNotes((prev) =>
                              prev.some((n) => n.toLowerCase() === clean.toLowerCase())
                                ? prev
                                : [clean, ...prev].slice(0, 6),
                            );
                            setMemoryNoteInput("");
                            toast.success("Pinned to this chat's memory");
                          }
                        }}
                        maxLength={160}
                        placeholder="Remember note for this chat…"
                        className="flex-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[10.5px] text-zinc-800 placeholder:text-zinc-400 focus:border-violet-400 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                      />
                      <button
                        type="button"
                        disabled={!memoryNoteInput.trim()}
                        onClick={() => {
                          const clean = memoryNoteInput.replace(/\s+/g, " ").trim().slice(0, 160);
                          if (!clean) return;
                          setSessionPinnedNotes((prev) =>
                            prev.some((n) => n.toLowerCase() === clean.toLowerCase())
                              ? prev
                              : [clean, ...prev].slice(0, 6),
                          );
                          setMemoryNoteInput("");
                          toast.success("Pinned to this chat's memory");
                        }}
                        className="rounded-md bg-violet-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-violet-700 disabled:opacity-40 cursor-pointer"
                      >
                        Save
                      </button>
                      {activeSessionMemory && (
                        <button
                          type="button"
                          onClick={() => {
                            const resetTs = Date.now();
                            setLoadedSessionMemory({
                              summary: "",
                              facts: [],
                              pinnedNotes: [],
                              activeTopics: [],
                              memoryCleared: true,
                              memoryResetAt: resetTs,
                              updatedAt: resetTs,
                            });
                            setSessionPinnedNotes([]);
                            setMemoryOffset(messages.length);
                            toast.success("Memory cleared for this chat");
                          }}
                          className="rounded-md border border-zinc-300 px-2 py-1 text-[10px] font-semibold text-zinc-600 hover:border-red-300 hover:text-red-600 dark:border-zinc-700 dark:text-zinc-300 cursor-pointer"
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Messages Feed */}
            <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-4 space-y-3.5 bg-white dark:bg-zinc-950">
              {messages.length === 0 ? (
                <div className="space-y-4">
                  <div className="rounded-2xl border border-zinc-200 bg-zinc-50/80 p-4 dark:border-zinc-800 dark:bg-zinc-900/60">
                    <p className="text-sm font-bold text-zinc-900 dark:text-white">
                      Hi {workerFirstName}! أهلاً يا {workerFirstName}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                      اتكلم معايا بالصوت أو الكتابة (<strong className="text-zinc-800 dark:text-zinc-200">مصري / عربي / EN</strong>) — أقدر أجهزلك{" "}
                      <strong className="text-zinc-800 dark:text-zinc-200">تاسكات</strong>، أبدأ أو أسلّم تاسك للمراجعة، أجهز{" "}
                      <strong className="text-zinc-800 dark:text-zinc-200">طلبات الأوفرتايم والإجازات</strong>، أو أطلعلك{" "}
                      <strong className="text-zinc-800 dark:text-zinc-200">تقريرك الشخصي CSV / PDF</strong> بضغطة واحدة.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                      Quick prompts
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {starterChips.map((chip) => (
                        <button
                          key={chip.label}
                          type="button"
                          disabled={sending}
                          dir={hasArabic(chip.label) ? "rtl" : "ltr"}
                          onClick={() => void sendMessage(chip.prompt)}
                          className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-800 shadow-xs hover:border-red-500 hover:bg-red-50/40 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-red-500 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                messages.map((m) => {
                  const isUser = m.role === "user";
                  const rtl = hasArabic(m.content);
                  const pendingDraftCount = (m.drafts ?? []).filter((d) => !d.createdTaskId).length;
                  const isSpeakingThis = speakingMsgId === m.id;

                  return (
                    <div
                      key={m.id}
                      className={`flex flex-col ${isUser ? "items-end" : "items-start"} gap-2`}
                    >
                      <div
                        dir={rtl ? "rtl" : "ltr"}
                        className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 ${
                          isUser
                            ? "bg-zinc-900 text-white dark:bg-red-600 text-[13px] leading-relaxed"
                            : m.blocked
                              ? "border border-amber-300 bg-amber-50/90 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
                              : "border border-zinc-200 bg-zinc-50 text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200"
                        }`}
                      >
                        {isUser ? (
                          <p className="whitespace-pre-wrap">{m.content}</p>
                        ) : (
                          <>
                            <SafeMarkdown text={m.content} />
                            <div className="mt-1.5 flex items-center justify-end gap-1.5" dir="ltr">
                              <button
                                type="button"
                                onClick={() => {
                                  setMessages((prev) =>
                                    prev.map((x) => (x.id === m.id ? { ...x, feedback: "up" } : x)),
                                  );
                                }}
                                title="Accurate reply"
                                className={`rounded px-1 py-0.5 text-[10.5px] cursor-pointer ${
                                  m.feedback === "up"
                                    ? "bg-emerald-100 text-emerald-700"
                                    : "text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-zinc-800"
                                }`}
                              >
                                👍
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setMessages((prev) =>
                                    prev.map((x) => (x.id === m.id ? { ...x, feedback: "down" } : x)),
                                  );
                                  setOpenFeedbackMsgIds((prev) => ({ ...prev, [m.id]: true }));
                                }}
                                title="Flag wrong reply / voice issue"
                                className={`rounded px-1 py-0.5 text-[10.5px] cursor-pointer ${
                                  m.feedback === "down"
                                    ? "bg-amber-100 text-amber-800"
                                    : "text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-zinc-800"
                                }`}
                              >
                                👎
                              </button>
                              {ttsAvailable && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    unlockAudioPlayback();
                                    if (isSpeakingThis) {
                                      stopSpeaking();
                                      setSpeakingMsgId(null);
                                    } else {
                                      speakAssistantReply(m.id, m.content, false);
                                    }
                                  }}
                                  aria-label={isSpeakingThis ? "Stop speaking" : "Read reply aloud"}
                                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold transition cursor-pointer ${
                                    isSpeakingThis
                                      ? "bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300"
                                      : "text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                                  }`}
                                >
                                  <span>{isSpeakingThis ? "⏹ Stop" : "🔊 Speak"}</span>
                                </button>
                              )}
                            </div>
                            {(openFeedbackMsgIds[m.id] || m.feedbackNote) && m.feedback === "down" && (
                              <div dir="ltr" className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50/80 p-1.5 text-[10.5px]">
                                {openFeedbackMsgIds[m.id] ? (
                                  <div className="flex items-center gap-1.5">
                                    <input
                                      type="text"
                                      value={feedbackDraftNotes[m.id] ?? m.feedbackNote ?? ""}
                                      onChange={(e) =>
                                        setFeedbackDraftNotes((prev) => ({
                                          ...prev,
                                          [m.id]: e.target.value,
                                        }))
                                      }
                                      placeholder="What went wrong?"
                                      className="flex-1 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10.5px] text-zinc-800"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const note = (
                                          feedbackDraftNotes[m.id] ??
                                          m.feedbackNote ??
                                          ""
                                        )
                                          .trim()
                                          .slice(0, 240);
                                        setMessages((prev) =>
                                          prev.map((x) =>
                                            x.id === m.id
                                              ? {
                                                  ...x,
                                                  feedback: "down",
                                                  ...(note ? { feedbackNote: note } : {}),
                                                }
                                              : x,
                                          ),
                                        );
                                        setOpenFeedbackMsgIds((prev) => ({
                                          ...prev,
                                          [m.id]: false,
                                        }));
                                        toast.success("Issue note saved");
                                      }}
                                      className="rounded bg-amber-600 px-2 py-0.5 text-[10px] font-bold text-white cursor-pointer"
                                    >
                                      Save
                                    </button>
                                  </div>
                                ) : (
                                  <span className="text-amber-900">⚠ {m.feedbackNote}</span>
                                )}
                              </div>
                            )}
                          </>
                        )}
                      </div>

                      {/* Editable Create Task Draft Card(s) */}
                      {!isUser && m.drafts && m.drafts.length > 0 && (
                        <div className="w-full space-y-2.5 pt-0.5">
                          {m.drafts.length > 1 && pendingDraftCount > 1 && (
                            <div className="flex items-center justify-between rounded-xl border border-zinc-200 bg-zinc-50/90 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900/90">
                              <span className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                                {pendingDraftCount} task drafts ready
                              </span>
                              <button
                                type="button"
                                disabled={creatingBatchMsgId === m.id}
                                onClick={() => void handleCreateAllDrafts(m.id, m.drafts!)}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-bold text-white shadow-xs transition hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                              >
                                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2} aria-hidden>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                                </svg>
                                {creatingBatchMsgId === m.id
                                  ? "Creating…"
                                  : `Create All (${pendingDraftCount})`}
                              </button>
                            </div>
                          )}

                          {m.drafts.map((d) => {
                            const isDone = Boolean(d.createdTaskId);
                            return (
                              <div
                                key={d.key}
                                className={`rounded-2xl border p-3.5 space-y-2.5 transition-colors ${
                                  isDone
                                    ? "border-emerald-200 bg-emerald-50/50 dark:border-emerald-900/60 dark:bg-emerald-950/25"
                                    : "border-zinc-200/90 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900/90"
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-zinc-800 dark:text-zinc-100">
                                    <svg className="h-3.5 w-3.5 text-red-600 dark:text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                                    </svg>
                                    <span>Create Task</span>
                                  </span>
                                  <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] font-semibold text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                                    Assigned to You · To Do
                                  </span>
                                </div>

                                <div>
                                  <label className="sr-only" htmlFor={`${d.key}-title`}>
                                    Task Title
                                  </label>
                                  <input
                                    id={`${d.key}-title`}
                                    type="text"
                                    dir="auto"
                                    disabled={isDone || d.creating}
                                    value={d.title}
                                    onChange={(e) =>
                                      patchDraft(m.id, d.key, (cur) => ({
                                        ...cur,
                                        title: e.target.value,
                                        error: null,
                                      }))
                                    }
                                    placeholder="Task title"
                                    className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs font-semibold text-zinc-900 focus:border-red-500 focus:bg-white focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100 dark:focus:border-red-500"
                                  />
                                </div>

                                <div>
                                  <label className="sr-only" htmlFor={`${d.key}-desc`}>
                                    Task Description
                                  </label>
                                  <textarea
                                    id={`${d.key}-desc`}
                                    rows={2}
                                    dir="auto"
                                    disabled={isDone || d.creating}
                                    value={d.description}
                                    onChange={(e) =>
                                      patchDraft(m.id, d.key, (cur) => ({
                                        ...cur,
                                        description: e.target.value,
                                      }))
                                    }
                                    placeholder="Optional notes or details…"
                                    className="w-full resize-none rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-[11px] text-zinc-700 focus:border-red-500 focus:bg-white focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-200 dark:focus:border-red-500"
                                  />
                                </div>

                                <div className="grid grid-cols-2 gap-2">
                                  <div>
                                    <label
                                      htmlFor={`${d.key}-priority`}
                                      className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400"
                                    >
                                      Priority
                                    </label>
                                    <select
                                      id={`${d.key}-priority`}
                                      disabled={isDone || d.creating}
                                      value={d.priority}
                                      onChange={(e) =>
                                        patchDraft(m.id, d.key, (cur) => ({
                                          ...cur,
                                          priority: e.target.value as WorkerTaskPriority,
                                        }))
                                      }
                                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
                                    >
                                      <option value="urgent">Urgent</option>
                                      <option value="high">High</option>
                                      <option value="medium">Medium</option>
                                      <option value="low">Low</option>
                                    </select>
                                  </div>

                                  <div>
                                    <label
                                      htmlFor={`${d.key}-due`}
                                      className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400"
                                    >
                                      Due Date (Cairo)
                                    </label>
                                    <input
                                      id={`${d.key}-due`}
                                      type="date"
                                      disabled={isDone || d.creating}
                                      value={d.dueDate}
                                      onChange={(e) =>
                                        patchDraft(m.id, d.key, (cur) => ({
                                          ...cur,
                                          dueDate: e.target.value,
                                        }))
                                      }
                                      className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 font-mono text-[11px] text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
                                    />
                                  </div>
                                </div>

                                <div>
                                  <label
                                    htmlFor={`${d.key}-project`}
                                    className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400"
                                  >
                                    Project
                                  </label>
                                  <select
                                    id={`${d.key}-project`}
                                    disabled={isDone || d.creating}
                                    value={d.projectId}
                                    onChange={(e) =>
                                      patchDraft(m.id, d.key, (cur) => ({
                                        ...cur,
                                        projectId: e.target.value,
                                      }))
                                    }
                                    className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-[11px] font-medium text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
                                  >
                                    <option value="">General (No Project)</option>
                                    {projects.map((p) => (
                                      <option key={p.id} value={p.id}>
                                        {String(p.name || (p.title as string) || p.id)}
                                      </option>
                                    ))}
                                  </select>
                                </div>

                                {d.subtasks.length > 0 && (
                                  <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-2.5 dark:border-zinc-800 dark:bg-zinc-950/50">
                                    <p className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                                      Brief &amp; Strategy ({d.subtasks.length})
                                    </p>
                                    <ul className="space-y-1">
                                      {d.subtasks.map((st, si) => (
                                        <li
                                          key={`${d.key}-st-${si}`}
                                          className="flex items-center justify-between gap-2 text-[11px] text-zinc-700 dark:text-zinc-300"
                                        >
                                          <span dir="auto" className="flex items-center gap-1.5 truncate">
                                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-400" />
                                            <span className="truncate">{st.title}</span>
                                          </span>
                                          {!isDone && !d.creating && (
                                            <button
                                              type="button"
                                              aria-label={`Remove brief item ${st.title}`}
                                              onClick={() =>
                                                patchDraft(m.id, d.key, (cur) => ({
                                                  ...cur,
                                                  subtasks: cur.subtasks.filter((_, idx) => idx !== si),
                                                }))
                                              }
                                              className="shrink-0 rounded p-0.5 text-zinc-400 hover:bg-zinc-200/70 hover:text-red-600 dark:hover:bg-zinc-800 cursor-pointer"
                                            >
                                              <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                                              </svg>
                                            </button>
                                          )}
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                )}

                                {d.error && (
                                  <p className="text-[11px] font-semibold text-red-600 dark:text-red-400">
                                    {d.error}
                                  </p>
                                )}

                                <div className="pt-0.5">
                                  {isDone ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        stopAllVoiceActivity({ disableHandsFree: true });
                                        onOpenChange(false);
                                        onOpenTask(d.createdTaskId!);
                                      }}
                                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800 transition hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 cursor-pointer"
                                    >
                                      <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.4} aria-hidden>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                                      </svg>
                                      <span>Created ✓ · View in Tasks →</span>
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={d.creating || creatingBatchMsgId === m.id}
                                      onClick={() => void handleCreateSingleDraft(m.id, d)}
                                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-red-600 px-3 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                                    >
                                      <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2} aria-hidden>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                                      </svg>
                                      <span>{d.creating ? "Creating…" : "Create Task"}</span>
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Self-Scoped Task Status Update Cards */}
                      {!isUser && m.taskStatusDrafts && m.taskStatusDrafts.length > 0 && (
                        <div className="w-full space-y-2.5 pt-0.5">
                          {m.taskStatusDrafts.map((sd, idx) => (
                            <WorkerTaskStatusActionCard
                              key={`${m.id}_status_${idx}`}
                              db={db}
                              uid={uid}
                              workerName={resolvedActorName}
                              draft={sd}
                              onOpenTask={(tid) => {
                                stopAllVoiceActivity({ disableHandsFree: true });
                                onOpenChange(false);
                                onOpenTask(tid);
                              }}
                            />
                          ))}
                        </div>
                      )}

                      {/* Self-Scoped Exception / Leave / Overtime Request Cards */}
                      {!isUser && m.exceptionDrafts && m.exceptionDrafts.length > 0 && (
                        <div className="w-full space-y-2.5 pt-0.5">
                          {m.exceptionDrafts.map((ed, idx) => (
                            <WorkerExceptionRequestCard
                              key={`${m.id}_exc_${idx}`}
                              db={db}
                              uid={uid}
                              workerName={resolvedActorName}
                              workerEmail={resolvedActorEmail}
                              draft={ed}
                              onViewRequests={() => {
                                stopAllVoiceActivity({ disableHandsFree: true });
                                onOpenChange(false);
                                onSwitchTab("exceptions");
                              }}
                            />
                          ))}
                        </div>
                      )}

                      {/* Self-Scoped Personal Report Cards (CSV + Print/PDF) */}
                      {!isUser && m.reportDrafts && m.reportDrafts.length > 0 && (
                        <div className="w-full space-y-2.5 pt-0.5">
                          {m.reportDrafts.map((rd, idx) => (
                            <WorkerAiReportCard
                              key={`${m.id}_rep_${idx}`}
                              db={db}
                              uid={uid}
                              workerName={resolvedActorName}
                              draft={rd}
                            />
                          ))}
                        </div>
                      )}

                      {!isUser && m.actions && m.actions.length > 0 && (
                        <div className="flex max-w-[92%] flex-wrap gap-1.5 pt-0.5">
                          {m.actions.map((act, ai) => (
                            <button
                              key={`${m.id}-act-${ai}`}
                              type="button"
                              dir={hasArabic(act.label) ? "rtl" : "ltr"}
                              onClick={() => executeSafeAction(act)}
                              className="inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-[11px] font-bold text-emerald-900 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200 dark:hover:bg-emerald-900/60 transition-colors cursor-pointer"
                            >
                              <span aria-hidden>↗</span>
                              <span>{act.label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}

              {(listening || transcribing) && (
                <div className="rounded-xl border border-red-200 bg-red-50/80 px-3 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
                  <div className="flex items-center justify-between gap-2 font-bold">
                    <span className="inline-flex items-center gap-2">
                      <span className="h-2 w-2 rounded-full bg-red-600 animate-ping" />
                      <span>
                        {transcribing
                          ? "جاري تفريغ الصوت (Whisper)…"
                          : sttMode === "whisper"
                            ? `Recording (${dialect})…`
                            : `Listening (${dialect})…`}
                      </span>
                    </span>
                    {listening && (
                      <div className="flex items-center gap-2">
                        {sttMode === "whisper" && (
                          <div className="flex h-3.5 items-end gap-0.5" aria-hidden>
                            {[0.45, 0.75, 1, 0.8, 0.5].map((scale, bi) => {
                              const pct = Math.max(20, Math.min(100, Math.round(micLevel * scale * 100)));
                              return (
                                <span
                                  key={bi}
                                  style={{ height: `${pct}%` }}
                                  className="w-1 rounded-full bg-red-600 transition-all duration-75 dark:bg-red-400"
                                />
                              );
                            })}
                          </div>
                        )}
                        <span className="font-mono text-[11px] tabular-nums">
                          {fmtElapsedSec(recordSeconds)}
                        </span>
                      </div>
                    )}
                  </div>
                  {interimText && (
                    <p dir="auto" className="mt-1 text-[11px] font-medium text-zinc-700 dark:text-zinc-200">
                      {interimText}
                    </p>
                  )}
                </div>
              )}

              {sending && (
                <div className="flex items-start">
                  <div className="inline-flex items-center gap-1.5 rounded-2xl border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                    <span className="h-1.5 w-1.5 rounded-full bg-red-600 animate-pulse" />
                    <span>Thinking…</span>
                  </div>
                </div>
              )}

              {errorText && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                  {errorText}
                </div>
              )}

              <div ref={listEndRef} />
            </div>

            {/* Composer */}
            <form
              onSubmit={handleSubmit}
              className="border-t border-zinc-200 bg-zinc-50/90 p-3 dark:border-zinc-800 dark:bg-zinc-900/90"
            >
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={sending || transcribing}
                  onClick={handleMicToggle}
                  aria-label={listening ? "Stop voice input" : "Start voice input"}
                  title={listening ? "Stop & send voice" : `Speak (${dialect})`}
                  className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border shadow-xs transition cursor-pointer disabled:opacity-45 ${
                    listening
                      ? "border-red-600 bg-red-600 text-white animate-pulse"
                      : "border-zinc-300 bg-white text-zinc-700 hover:border-red-500 hover:text-red-600 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                  }`}
                >
                  {listening ? (
                    <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24" aria-hidden>
                      <rect x="6" y="6" width="12" height="12" rx="2" />
                    </svg>
                  ) : (
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z" />
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 10v2a7 7 0 01-14 0v-2m7 9v4m-4 0h8" />
                    </svg>
                  )}
                </button>

                <input
                  ref={inputRef}
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  maxLength={800}
                  disabled={sending}
                  dir="auto"
                  placeholder="اتكلم مصري أو اكتب… (تاسك / تقرير / طلب)"
                  aria-label="Message MFT Assistant"
                  className="flex-1 rounded-xl border border-zinc-300 bg-white px-3.5 py-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder:text-zinc-500"
                />
                <button
                  type="submit"
                  disabled={sending || !input.trim()}
                  aria-label="Send message"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-600 text-white shadow-sm transition-colors hover:bg-red-700 disabled:opacity-45 cursor-pointer"
                >
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14m-6-6l6 6-6 6" />
                  </svg>
                </button>
              </div>
              <p className="mt-1.5 text-center text-[10px] text-zinc-400 dark:text-zinc-500">
                Personal worker assistant · Actions save only when you click confirm
              </p>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
