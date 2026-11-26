"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Auth } from "firebase/auth";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import type {
  WorkerAiAction,
  WorkerModalId,
  WorkerRequestType,
  WorkerTabId,
} from "@/lib/server/workerAiGuard";

interface ChatBubble {
  id: string;
  role: "user" | "assistant";
  content: string;
  mode?: "llm" | "local" | "guardrail";
  blocked?: boolean;
  actions?: WorkerAiAction[];
}

export interface WorkerAiAssistantProps {
  auth: Auth;
  workerFirstName: string;
  currentTab: WorkerTabId;
  onShift: boolean;
  todayCompletedSession: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Strictly UI-navigation callbacks — NEVER mutate shift/check-in/OT/DB state! */
  onSwitchTab: (tab: WorkerTabId) => void;
  onOpenRequest: (requestType: WorkerRequestType) => void;
  onOpenModal: (modal: WorkerModalId) => void;
  onOpenPushSetup: () => void;
  onOpenTask: (taskId: string) => void;
}

function hasArabic(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

/**
 * Safe React inline markdown renderer (bold `**...**` and inline code `` `...` ``).
 * Zero `dangerouslySetInnerHTML`.
 */
function renderInlineMarkdown(line: string, keyPrefix: string) {
  const parts: React.ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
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

export default function WorkerAiAssistant({
  auth,
  workerFirstName,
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
  const [messages, setMessages] = useState<ChatBubble[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);

  const starterChips = useMemo(() => {
    if (onShift) {
      return [
        { label: "متبقي كام على الشيك إن والشيفت؟", prompt: "متبقي كام على الشيك إن والشيفت اليوم؟" },
        { label: "My open tasks", prompt: "Summarize my open tasks and deadlines" },
        { label: "إزاي أطلب وقت إضافي؟", prompt: "إزاي أطلب وقت إضافي (Overtime) وهل بيُحتسب فورًا؟" },
        { label: "رصيد أذوناتي وإجازاتي", prompt: "كام رصيد أذوناتي الشهرية وإجازاتي المتاحة؟" },
      ];
    }
    if (todayCompletedSession) {
      return [
        { label: "ملخص شيفتي اليوم", prompt: "ملخص شيفتي اليوم وحسابي" },
        { label: "My open tasks", prompt: "Summarize my open tasks and how to submit them" },
        { label: "رصيد أذوناتي وإجازاتي", prompt: "كام رصيد أذوناتي الشهرية وإجازاتي؟" },
        { label: "تفعيل إشعارات الموبايل", prompt: "إزاي أفعل إشعارات الموبايل على iPhone و Android؟" },
      ];
    }
    return [
      { label: "إزاي أبدأ الشيفت؟", prompt: "إزاي أبدأ شيفت اليوم؟" },
      { label: "My open tasks", prompt: "What are my open tasks right now?" },
      { label: "رصيد أذوناتي وإجازاتي", prompt: "كام رصيد أذوناتي الشهرية وإجازاتي؟" },
      { label: "Enable Push (iOS/Android)", prompt: "How do I enable push notifications on iPhone and Android?" },
    ];
  }, [onShift, todayCompletedSession]);

  // Focus input on open & dismiss on Escape
  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 60);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpenChange]);

  // Scroll to bottom when new messages arrive
  useEffect(() => {
    if (!open) return;
    listEndRef.current?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth" });
  }, [messages, sending, open, reducedMotion]);

  const executeSafeAction = useCallback(
    (action: WorkerAiAction) => {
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
    [onOpenChange, onSwitchTab, onOpenRequest, onOpenModal, onOpenPushSetup, onOpenTask],
  );

  const sendMessage = useCallback(
    async (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed || sending) return;
      setErrorText(null);

      const userBubble: ChatBubble = {
        id: `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        role: "user",
        content: trimmed,
      };
      const priorHistory = messages.slice(-8).map((m) => ({ role: m.role, content: m.content }));
      setMessages((prev) => [...prev, userBubble]);
      setInput("");
      setSending(true);

      try {
        const idToken = await auth.currentUser?.getIdToken();
        if (!idToken) {
          setErrorText("Please sign in again to use MFT Assistant.");
          return;
        }

        const res = await fetch("/api/ai/worker", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            message: trimmed,
            history: priorHistory,
            currentTab,
          }),
        });

        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          reply?: string;
          blocked?: boolean;
          mode?: "llm" | "local" | "guardrail";
          actions?: WorkerAiAction[];
          error?: string;
        } | null;

        if (!res.ok || !data?.ok || !data.reply) {
          setErrorText(data?.error || "Assistant is temporarily busy. Please try again in a moment.");
          return;
        }

        const botBubble: ChatBubble = {
          id: `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          role: "assistant",
          content: data.reply,
          mode: data.mode,
          blocked: data.blocked,
          actions: Array.isArray(data.actions) ? data.actions : [],
        };
        setMessages((prev) => [...prev, botBubble]);
      } catch {
        setErrorText("Connection issue — check your network and try again.");
      } finally {
        setSending(false);
        window.setTimeout(() => inputRef.current?.focus(), 40);
      }
    },
    [auth, currentTab, messages, sending],
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage(input);
  };

  return (
    <>
      {/* Floating Launcher FAB (positioned cleanly above mobile bottom nav) */}
      {!open && (
        <button
          type="button"
          onClick={() => onOpenChange(true)}
          aria-label="Open MFT Assistant"
          title="MFT Assistant — Personal Help"
          className={`fixed bottom-20 right-4 z-40 lg:bottom-6 lg:right-6 inline-flex items-center gap-2 rounded-full border border-zinc-900 bg-zinc-900 px-4 py-3 text-xs font-bold text-white shadow-xl shadow-zinc-900/25 hover:bg-red-600 hover:border-red-600 dark:border-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-red-600 dark:hover:text-white dark:hover:border-red-600 cursor-pointer ${
            reducedMotion ? "" : "transition-all duration-200 hover:-translate-y-0.5 active:scale-95"
          }`}
        >
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-red-600 text-[11px] text-white dark:bg-zinc-900 dark:text-white">
            ✦
          </span>
          <span>MFT Assistant</span>
        </button>
      )}

      {/* Accessible Slide-Over / Floating Panel Dialog */}
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-end bg-black/45 backdrop-blur-[2px] sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) onOpenChange(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="worker-ai-title"
            className={`flex h-[86vh] w-full flex-col overflow-hidden rounded-t-2xl border border-zinc-200 bg-white shadow-2xl sm:h-[620px] sm:max-h-[85vh] sm:w-[420px] sm:rounded-2xl dark:border-zinc-800 dark:bg-zinc-950 ${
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
                      <span aria-hidden>🛡️</span>
                      Personal · Your Data Only
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {messages.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setMessages([]);
                      setErrorText(null);
                    }}
                    title="Clear conversation"
                    className="rounded-lg px-2 py-1 text-[11px] font-semibold text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white cursor-pointer"
                  >
                    Clear
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  aria-label="Close MFT Assistant"
                  className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white cursor-pointer"
                >
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>

            {/* Messages Feed */}
            <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3.5 bg-white dark:bg-zinc-950">
              {messages.length === 0 ? (
                <div className="space-y-4">
                  <div className="rounded-2xl border border-zinc-200 bg-zinc-50/80 p-4 dark:border-zinc-800 dark:bg-zinc-900/60">
                    <p className="text-sm font-bold text-zinc-900 dark:text-white">
                      Hi {workerFirstName}! 👋 أهلاً يا {workerFirstName}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                      I&apos;m your personal portal guide — ask in Arabic or English about your shift, 2-hour check-ins,
                      tasks, leave/permission balance, overtime requests, or mobile push setup.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                      Quick questions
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
                  return (
                    <div
                      key={m.id}
                      className={`flex flex-col ${isUser ? "items-end" : "items-start"} gap-1.5`}
                    >
                      <div
                        dir={rtl ? "rtl" : "ltr"}
                        className={`max-w-[88%] rounded-2xl px-3.5 py-2.5 ${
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
                          <SafeMarkdown text={m.content} />
                        )}
                      </div>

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

              {sending && (
                <div className="flex items-start">
                  <div className="inline-flex items-center gap-2 rounded-2xl border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                    <span className="h-2 w-2 rounded-full bg-red-500 animate-pulse" />
                    Thinking…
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
              className="border-t border-zinc-200 bg-zinc-50/80 p-3 dark:border-zinc-800 dark:bg-zinc-900/80"
            >
              <div className="flex items-center gap-2">
                <input
                  ref={inputRef}
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  maxLength={800}
                  dir="auto"
                  placeholder="Ask about your shift, tasks, leave… / اسأل عن شيفتك أو مهامك"
                  className="flex-1 rounded-xl border border-zinc-300 bg-white px-3.5 py-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-red-600 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                />
                <button
                  type="submit"
                  disabled={sending || !input.trim()}
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-zinc-900 text-white hover:bg-red-600 disabled:opacity-40 dark:bg-red-600 dark:hover:bg-red-500 transition-colors cursor-pointer"
                  aria-label="Send message"
                >
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14m-6-6l6 6-6 6" />
                  </svg>
                </button>
              </div>
              <p className="mt-1.5 text-center text-[10px] text-zinc-400">
                Read-only personal helper · Cannot view other workers or change approvals
              </p>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
