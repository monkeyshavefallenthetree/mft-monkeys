"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Auth } from "firebase/auth";
import type { Firestore } from "firebase/firestore";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import type {
  WorkerAiAction,
  WorkerCreateTaskDraft,
  WorkerModalId,
  WorkerRequestType,
  WorkerTabId,
  WorkerTaskPriority,
} from "@/lib/server/workerAiTypes";
import {
  createTask,
  loadProjects,
  sanitizeSubtasks,
  type ProjectRow,
} from "@/lib/worker/tasks";
import { ymdToNoonUtcDate } from "@/lib/worker/taskFilters";
import { notifyAdmins } from "@/lib/worker/adminNotifications";
import { toast } from "@/lib/worker/feedback";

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
  mode?: "llm" | "local" | "guardrail";
  blocked?: boolean;
  actions?: WorkerAiAction[];
  drafts?: EditableTaskDraftState[];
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

function toEditableDrafts(
  rawDrafts: WorkerCreateTaskDraft[] | undefined,
  rawSingle: WorkerCreateTaskDraft | null | undefined,
  bubbleId: string,
  fallbackDept: string,
): EditableTaskDraftState[] {
  const list =
    Array.isArray(rawDrafts) && rawDrafts.length > 0
      ? rawDrafts
      : rawSingle
        ? [rawSingle]
        : [];
  return list.map((d, idx) => ({
    key: `${bubbleId}_draft_${idx}`,
    title: d.title || "",
    description: d.description || "",
    priority: d.priority || "medium",
    dueDate: d.dueDate || "",
    projectId: d.projectId || "",
    department: d.department || fallbackDept || "general",
    subtasks: Array.isArray(d.subtasks) ? d.subtasks.map((s) => ({ title: s.title })) : [],
    creating: false,
    createdTaskId: null,
    error: null,
  }));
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
  const [messages, setMessages] = useState<ChatBubble[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [creatingBatchMsgId, setCreatingBatchMsgId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);

  const starterChips = useMemo(() => {
    if (onShift) {
      return [
        { label: "اعمل تاسك جديد", prompt: "اعمل تاسك مراجعة التسليمات بكرة أولوية عالية" },
        { label: "متبقي كام على الشيك إن والشيفت؟", prompt: "متبقي كام على الشيك إن والشيفت اليوم؟" },
        { label: "My open tasks", prompt: "Summarize my open tasks and deadlines" },
        { label: "رصيد أذوناتي وإجازاتي", prompt: "كام رصيد أذوناتي الشهرية وإجازاتي المتاحة؟" },
      ];
    }
    if (todayCompletedSession) {
      return [
        { label: "Create a task for tomorrow", prompt: "Create a high-priority task to wrap up weekly deliverables tomorrow" },
        { label: "ملخص شيفتي اليوم", prompt: "ملخص شيفتي اليوم وحسابي" },
        { label: "My open tasks", prompt: "Summarize my open tasks and how to submit them" },
        { label: "رصيد أذوناتي وإجازاتي", prompt: "كام رصيد أذوناتي الشهرية وإجازاتي؟" },
      ];
    }
    return [
      { label: "اعمل تاسك جديد", prompt: "اعمل تاسك مراجعة المهام اليوم أولوية عالية" },
      { label: "إزاي أبدأ الشيفت؟", prompt: "إزاي أبدأ شيفت اليوم؟" },
      { label: "My open tasks", prompt: "What are my open tasks right now?" },
      { label: "Enable Push (iOS/Android)", prompt: "How do I enable push notifications on iPhone and Android?" },
    ];
  }, [onShift, todayCompletedSession]);

  // Lazily load worker-visible projects when the assistant opens (for Project dropdown on task drafts)
  useEffect(() => {
    if (!open || !db) return;
    let active = true;
    void loadProjects(db)
      .then((list) => {
        if (!active) return;
        setProjects(list.filter((p) => String(p.status || "active").toLowerCase() !== "archived"));
      })
      .catch(() => {
        /* ignore — General/no-project still works cleanly */
      });
    return () => {
      active = false;
    };
  }, [open, db]);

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

  const patchDraft = useCallback(
    (
      messageId: string,
      draftKey: string,
      updater: (d: EditableTaskDraftState) => EditableTaskDraftState,
    ) => {
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== messageId || !m.drafts) return m;
          return {
            ...m,
            drafts: m.drafts.map((d) => (d.key === draftKey ? updater(d) : d)),
          };
        }),
      );
    },
    [],
  );

  /**
   * Explicitly creates ONE self-assigned task (status="assigned") via `createTask(...)`
   * ONLY when the worker clicks "Create Task" or "Create All".
   */
  const handleCreateSingleDraft = useCallback(
    async (messageId: string, draft: EditableTaskDraftState): Promise<string | null> => {
      if (draft.creating || draft.createdTaskId) return draft.createdTaskId;
      const cleanTitle = draft.title.trim();
      if (cleanTitle.length < 2) {
        patchDraft(messageId, draft.key, (d) => ({
          ...d,
          error: "Please enter a task title (at least 2 characters).",
        }));
        return null;
      }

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
          subtasks: sanitizeSubtasks(
            draft.subtasks
              .filter((s) => s.title.trim().length > 0)
              .map((s, idx) => ({
                id: `st_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 7)}`,
                title: s.title.trim(),
                completed: false,
              })),
          ),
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
      const remaining = drafts.filter((d) => !d.createdTaskId && !d.creating);
      if (remaining.length === 0 || creatingBatchMsgId) return;
      setCreatingBatchMsgId(messageId);
      let okCount = 0;
      try {
        for (const d of remaining) {
          const createdId = await handleCreateSingleDraft(messageId, d);
          if (createdId) okCount++;
        }
        if (okCount > 1) {
          toast.success(`Created ${okCount} tasks`);
        }
      } finally {
        setCreatingBatchMsgId(null);
      }
    },
    [creatingBatchMsgId, handleCreateSingleDraft],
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
          draft?: WorkerCreateTaskDraft | null;
          drafts?: WorkerCreateTaskDraft[];
          error?: string;
        } | null;

        if (!res.ok || !data?.ok || !data.reply) {
          setErrorText(data?.error || "Assistant is temporarily busy. Please try again in a moment.");
          return;
        }

        const bubbleId = `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const editableDrafts = toEditableDrafts(
          data.drafts,
          data.draft,
          bubbleId,
          workerDepartment || "general",
        );

        const botBubble: ChatBubble = {
          id: bubbleId,
          role: "assistant",
          content: data.reply,
          mode: data.mode,
          blocked: data.blocked,
          actions: Array.isArray(data.actions) ? data.actions : [],
          drafts: editableDrafts.length > 0 ? editableDrafts : undefined,
        };
        setMessages((prev) => [...prev, botBubble]);
      } catch {
        setErrorText("Connection issue — check your network and try again.");
      } finally {
        setSending(false);
        window.setTimeout(() => inputRef.current?.focus(), 40);
      }
    },
    [auth, currentTab, messages, sending, workerDepartment],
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
            className={`flex h-[88vh] w-full flex-col overflow-hidden rounded-t-2xl border border-zinc-200 bg-white shadow-2xl sm:h-[660px] sm:max-h-[88vh] sm:w-[440px] sm:rounded-2xl dark:border-zinc-800 dark:bg-zinc-950 ${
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
            <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-4 space-y-3.5 bg-white dark:bg-zinc-950">
              {messages.length === 0 ? (
                <div className="space-y-4">
                  <div className="rounded-2xl border border-zinc-200 bg-zinc-50/80 p-4 dark:border-zinc-800 dark:bg-zinc-900/60">
                    <p className="text-sm font-bold text-zinc-900 dark:text-white">
                      Hi {workerFirstName}! أهلاً يا {workerFirstName}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                      I&apos;m your personal portal guide — ask in Arabic, English, or Franco-Arabic about your shift,
                      2-hour check-ins, leave/permission balance, push setup, or tell me to{" "}
                      <strong className="text-zinc-800 dark:text-zinc-200">create a task</strong> with a 1-click card.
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

                  return (
                    <div
                      key={m.id}
                      className={`flex flex-col ${isUser ? "items-end" : "items-start"} gap-2`}
                    >
                      <div
                        dir={rtl ? "rtl" : "ltr"}
                        className={`max-w-[90%] rounded-2xl px-3.5 py-2.5 ${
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

                                {/* Title */}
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

                                {/* Description */}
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

                                {/* Priority + Due Date + Project */}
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

                                {/* Subtasks Preview */}
                                {d.subtasks.length > 0 && (
                                  <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-2.5 dark:border-zinc-800 dark:bg-zinc-950/50">
                                    <p className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                                      Subtasks ({d.subtasks.length})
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
                                              aria-label={`Remove subtask ${st.title}`}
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

                                {/* Primary 1-Click Create OR Created Success Link */}
                                <div className="pt-0.5">
                                  {isDone ? (
                                    <button
                                      type="button"
                                      onClick={() => {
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
                <input
                  ref={inputRef}
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  maxLength={800}
                  disabled={sending}
                  dir="auto"
                  placeholder="Ask anything or say “Create a task…” / اكتب سؤالك أو اعمل تاسك…"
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
                Personal worker assistant · Tasks are saved only when you click Create Task
              </p>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
