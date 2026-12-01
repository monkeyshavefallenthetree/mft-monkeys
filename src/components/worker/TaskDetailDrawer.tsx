"use client";

import { useEffect, useRef, useState } from "react";
import type { Firestore } from "firebase/firestore";
import { doc, updateDoc } from "firebase/firestore";
import type { ProjectRow, Subtask, TaskRow, WorkerRow } from "@/lib/worker/tasks";
import {
  formatEmailDisplayName,
  getTaskAssigneeIds,
  getTaskAssignerLabel,
  sanitizeSubtask,
  sanitizeSubtasks,
  updateTask,
} from "@/lib/worker/tasks";
import {
  getProjectAccent,
  getTaskDueStatus,
  normalizeTaskPriority,
  normalizeTaskStatus,
  parseTaskDueDate,
  resolveProjectName,
} from "@/lib/worker/taskFilters";
import TaskChat from "./TaskChat";
import LinkifiedText from "./LinkifiedText";
import { toast } from "@/lib/worker/feedback";
import { notifyAdmins } from "@/lib/worker/adminNotifications";
import { sendWebPushToWorkers } from "@/lib/worker/webPush";

interface Props {
  db: Firestore;
  task: TaskRow | null;
  uid: string;
  workerName: string;
  workerEmail?: string;
  workerRole?: string;
  workers?: WorkerRow[];
  projects?: ProjectRow[];
  unreadChatCount?: number;
  canManage: boolean;
  /** Suspend Escape closing while an overlying modal/dialog is active. */
  suspendEscape?: boolean;
  onClose: () => void;
  onStartTask: (taskId: string) => Promise<void>;
  onSubmitApproval: (taskId: string) => Promise<void>;
  onUndoSubmission?: (taskId: string) => Promise<void>;
  onClaimTask?: (taskId: string) => Promise<void>;
  onEditTask?: (task: TaskRow) => void;
  onOpenProjectChat?: (projectId: string) => void;
  onNewAdminMessage?: () => void;
  onTaskUpdated?: () => void;
}

const STATUS_CONFIG: Record<
  "assigned" | "in-progress" | "pending-approval" | "completed",
  { label: string; badge: string; dot: string }
> = {
  assigned: {
    label: "To Do",
    badge:
      "border-sky-200/80 bg-sky-50/80 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300",
    dot: "bg-sky-500",
  },
  "in-progress": {
    label: "In Progress",
    badge:
      "border-amber-200/80 bg-amber-50/80 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300",
    dot: "bg-amber-500",
  },
  "pending-approval": {
    label: "In Review",
    badge:
      "border-violet-200/80 bg-violet-50/80 text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/50 dark:text-violet-300",
    dot: "bg-violet-500",
  },
  completed: {
    label: "Completed",
    badge:
      "border-emerald-200/80 bg-emerald-50/80 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300",
    dot: "bg-emerald-500",
  },
};

const PRIORITY_CONFIG: Record<
  "urgent" | "high" | "medium" | "low",
  { label: string; badge: string; dot: string }
> = {
  urgent: {
    label: "Urgent",
    dot: "bg-red-500",
    badge:
      "border-red-200/80 bg-red-50/80 text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300",
  },
  high: {
    label: "High",
    dot: "bg-orange-500",
    badge:
      "border-orange-200/80 bg-orange-50/80 text-orange-700 dark:border-orange-900/60 dark:bg-orange-950/50 dark:text-orange-300",
  },
  medium: {
    label: "Medium",
    dot: "bg-sky-500",
    badge:
      "border-sky-200/80 bg-sky-50/80 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300",
  },
  low: {
    label: "Low",
    dot: "bg-zinc-400",
    badge:
      "border-zinc-200/80 bg-zinc-100/80 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  },
};

const WORKFLOW_STEPS = [
  { id: "assigned", label: "To Do" },
  { id: "in-progress", label: "In Progress" },
  { id: "pending-approval", label: "In Review" },
  { id: "completed", label: "Completed" },
] as const;

function formatStartDate(val: unknown): { formatted: string; hasStart: boolean } {
  const d = parseTaskDueDate(val);
  if (!d) return { formatted: "Immediate", hasStart: false };
  return {
    formatted: d.toLocaleDateString("en-US", {
      timeZone: "Africa/Cairo",
      month: "short",
      day: "numeric",
      year: "numeric",
    }),
    hasStart: true,
  };
}

function formatExternalUrl(url?: string): string {
  if (!url) return "";
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export default function TaskDetailDrawer({
  db,
  task,
  uid,
  workerName,
  workerEmail,
  workerRole,
  workers,
  projects = [],
  unreadChatCount = 0,
  canManage,
  suspendEscape = false,
  onClose,
  onStartTask,
  onSubmitApproval,
  onUndoSubmission,
  onClaimTask,
  onEditTask,
  onOpenProjectChat,
  onNewAdminMessage,
  onTaskUpdated,
}: Props) {
  const [activeTab, setActiveTab] = useState<"details" | "chat">("details");
  const [lightboxPhoto, setLightboxPhoto] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState("");
  const [newSubtaskDesc, setNewSubtaskDesc] = useState("");
  const [newSubtaskLink, setNewSubtaskLink] = useState("");
  const [editingSubtaskId, setEditingSubtaskId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [editLink, setEditLink] = useState("");
  const [subtasksBusy, setSubtasksBusy] = useState(false);
  const [selectedNewWorkerId, setSelectedNewWorkerId] = useState("");
  const [accessBusy, setAccessBusy] = useState(false);

  const lightboxDialogRef = useRef<HTMLDialogElement>(null);
  const detailsTabRef = useRef<HTMLButtonElement>(null);
  const chatTabRef = useRef<HTMLButtonElement>(null);

  // Sync native <dialog> lightbox (modern-web-guidance: dialog)
  useEffect(() => {
    const dialog = lightboxDialogRef.current;
    if (!dialog) return;
    if (lightboxPhoto) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [lightboxPhoto]);

  useEffect(() => {
    if (!task) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented || lightboxPhoto || suspendEscape) return;
      if (typeof document !== "undefined" && document.querySelector("dialog[open]")) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [task, lightboxPhoto, suspendEscape, onClose]);

  if (!task) return null;

  const statusKey = normalizeTaskStatus(task.status);
  const priorityKey = normalizeTaskPriority(task.priority);
  const st = STATUS_CONFIG[statusKey];
  const pr = PRIORITY_CONFIG[priorityKey];
  const start = formatStartDate(task.startDate);
  const due = getTaskDueStatus(task);
  const dueFormatted = due.dueDate
    ? due.dueDate.toLocaleDateString("en-US", {
        timeZone: "Africa/Cairo",
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "No deadline";

  const projectDisplay = task.projectId
    ? resolveProjectName(task.projectId, projects, task.projectName)
    : task.projectName?.trim() || "";
  const projectAccent = getProjectAccent(task.projectId);

  const assigneeIds = getTaskAssigneeIds(task);
  const isUnassigned =
    assigneeIds.length === 0 &&
    (!task.assignedWorkerName || task.assignedWorkerName.toLowerCase() === "unassigned") &&
    (!task.workerName ||
      (typeof task.workerName === "string" && task.workerName.toLowerCase() === "unassigned"));

  const getWorkerLabel = (id: string) => {
    if (id === uid) return workerName ? `${workerName} (You)` : "You";
    const w = (workers || []).find((x) => x.id === id);
    if (w) {
      const full = `${w.firstName ?? ""} ${w.lastName ?? ""}`.trim();
      if (full) return full;
    }
    return id;
  };

  const assigneeDisplay = (() => {
    if (assigneeIds.length > 0) {
      return assigneeIds.map(getWorkerLabel).join(", ");
    }
    if (task.assignedWorkerName && task.assignedWorkerName.toLowerCase() !== "unassigned") {
      return task.assignedWorkerName;
    }
    if (
      task.workerName &&
      typeof task.workerName === "string" &&
      task.workerName.toLowerCase() !== "unassigned"
    ) {
      return task.workerName;
    }
    return "Unassigned";
  })();

  const availableWorkersToAdd = (workers || []).filter(
    (w) => (!w.status || w.status === "approved") && !assigneeIds.includes(w.id),
  );

  const handleUpdateAccessAssignees = async (nextIds: string[], addedWorkerId?: string) => {
    if (!canManage || accessBusy) return;
    if (nextIds.length === 0) {
      toast.warning("يجب أن يظل شخص واحد على الأقل معيناً على التاسك");
      return;
    }
    setAccessBusy(true);
    try {
      const names = nextIds
        .map((id) => {
          const w = (workers || []).find((x) => x.id === id);
          if (w) return `${w.firstName ?? ""} ${w.lastName ?? ""}`.trim() || id;
          return id === uid ? workerName || "Worker" : id;
        })
        .join(", ");
      const assignedToVal = nextIds.length === 1 ? nextIds[0] : nextIds;
      await updateTask(
        db,
        task.id,
        {
          assignedTo: assignedToVal,
          assignedWorkerIds: nextIds,
          assignedWorkerName: names || "Unassigned",
        },
        addedWorkerId
          ? {
              assignedWorkerIds: [addedWorkerId],
              senderName: workerName,
              taskTitle: task.title || "Task",
              priority: task.priority,
              currentUid: uid,
              message: `${workerName || "Team Member"} granted you access & assigned you to task: ${task.title || "Task"}`,
            }
          : undefined,
        {
          actor: {
            uid,
            email: workerEmail,
            name: workerName || "Team Member",
            role: workerRole,
          },
          prevTask: task,
          nextAssigneeIds: nextIds,
          nextAssignedWorkerName: names || "Unassigned",
        },
      );
      setSelectedNewWorkerId("");
      onTaskUpdated?.();
      toast.success(
        addedWorkerId
          ? "تم منح الصلاحية وإضافة الموظف للتاسك"
          : "تم تحديث قائمة المعينين على التاسك",
      );
    } catch {
      toast.error("تعذر تحديث صلاحيات التاسك");
    } finally {
      setAccessBusy(false);
    }
  };

  const subtasksList: Subtask[] = task.subtasks || [];
  const completedSubtasksCount = subtasksList.filter((s) => s.completed).length;
  const subtasksPercent =
    subtasksList.length > 0 ? Math.round((completedSubtasksCount / subtasksList.length) * 100) : 0;

  const handleToggleSubtask = async (subtaskId: string) => {
    if (!canManage) {
      toast.warning("للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر");
      return;
    }
    if (subtasksBusy) return;
    setSubtasksBusy(true);
    try {
      const current = sanitizeSubtasks(task.subtasks);
      const targetSt = current.find((s) => s.id === subtaskId);
      const nextCompleted = targetSt ? !targetSt.completed : true;
      const updated = current.map((item) =>
        item.id === subtaskId ? { ...item, completed: !item.completed } : item,
      );
      await updateDoc(doc(db, "tasks", task.id), { subtasks: sanitizeSubtasks(updated) });
      task.subtasks = updated;
      onTaskUpdated?.();

      const doneCount = updated.filter((s) => s.completed).length;
      const statusVerb = nextCompleted ? "completed" : "reopened";
      const assigner = getTaskAssignerLabel(task);
      const assignerEmail = task.assignedByEmail || task.createdByEmail || null;
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "task",
        eventType: "subtask_toggled",
        title: `Checklist Updated: ${task.title || "Task"}`,
        body: `${workerName || "Team Member"} ${statusVerb} "${targetSt?.title || "subtask"}" (${doneCount}/${updated.length} done)${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(task.id)}`,
        actorUid: uid,
        actorName: workerName || "Team Member",
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: task.id,
        projectId: task.projectId,
      });

      const coWorkers = assigneeIds.filter((id) => id !== uid);
      if (coWorkers.length > 0) {
        void sendWebPushToWorkers(db, {
          recipientUids: coWorkers,
          title: `Checklist Updated: ${task.title || "Task"}`,
          body: `${workerName || "Teammate"} ${statusVerb} "${targetSt?.title || "subtask"}" (${doneCount}/${updated.length} done).`,
          tab: "tasks",
          taskId: task.id,
        });
      }
    } catch {
      toast.error("Failed to update checklist item");
    } finally {
      setSubtasksBusy(false);
    }
  };

  const handleAddSubtask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) {
      toast.warning("للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر");
      return;
    }
    if (!newSubtaskTitle.trim() || subtasksBusy) return;
    setSubtasksBusy(true);
    try {
      const addedTitle = newSubtaskTitle.trim();
      const current = sanitizeSubtasks(task.subtasks);
      const newSubtask = sanitizeSubtask({
        title: addedTitle,
        description: newSubtaskDesc,
        link: newSubtaskLink,
        completed: false,
      });
      const updated = [...current, newSubtask];
      await updateDoc(doc(db, "tasks", task.id), { subtasks: sanitizeSubtasks(updated) });
      task.subtasks = updated;
      setNewSubtaskTitle("");
      setNewSubtaskDesc("");
      setNewSubtaskLink("");
      onTaskUpdated?.();
      toast.success("Checklist item added");

      const assigner = getTaskAssignerLabel(task);
      const assignerEmail = task.assignedByEmail || task.createdByEmail || null;
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "task",
        eventType: "subtask_added",
        title: `Subtask Added: ${task.title || "Task"}`,
        body: `${workerName || "Team Member"} added checklist item "${addedTitle}"${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(task.id)}`,
        actorUid: uid,
        actorName: workerName || "Team Member",
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: task.id,
        projectId: task.projectId,
      });

      const coWorkers = assigneeIds.filter((id) => id !== uid);
      if (coWorkers.length > 0) {
        void sendWebPushToWorkers(db, {
          recipientUids: coWorkers,
          title: `Subtask Added: ${task.title || "Task"}`,
          body: `${workerName || "Teammate"} added "${addedTitle}" to the checklist.`,
          tab: "tasks",
          taskId: task.id,
        });
      }
    } catch {
      toast.error("Failed to add checklist item");
    } finally {
      setSubtasksBusy(false);
    }
  };

  const handleStartEditSubtask = (item: Subtask) => {
    if (!canManage) return;
    setEditingSubtaskId(item.id);
    setEditTitle(item.title);
    setEditDesc(item.description || "");
    setEditLink(item.link || "");
  };

  const handleSaveEditSubtask = async () => {
    if (!canManage || !editingSubtaskId || !editTitle.trim() || subtasksBusy) return;
    setSubtasksBusy(true);
    try {
      const current = sanitizeSubtasks(task.subtasks);
      const updated = current.map((item) =>
        item.id === editingSubtaskId
          ? sanitizeSubtask({
              ...item,
              title: editTitle,
              description: editDesc,
              link: editLink,
            })
          : item,
      );
      await updateDoc(doc(db, "tasks", task.id), { subtasks: sanitizeSubtasks(updated) });
      task.subtasks = updated;
      setEditingSubtaskId(null);
      setEditTitle("");
      setEditDesc("");
      setEditLink("");
      onTaskUpdated?.();
      toast.success("Checklist item updated");
    } catch {
      toast.error("Failed to update checklist item");
    } finally {
      setSubtasksBusy(false);
    }
  };

  const handleCancelEditSubtask = () => {
    setEditingSubtaskId(null);
    setEditTitle("");
    setEditDesc("");
    setEditLink("");
  };

  const handleDeleteSubtask = async (subtaskId: string) => {
    if (!canManage || subtasksBusy) return;
    setSubtasksBusy(true);
    try {
      const updated = sanitizeSubtasks(subtasksList.filter((item) => item.id !== subtaskId));
      await updateDoc(doc(db, "tasks", task.id), { subtasks: updated });
      task.subtasks = updated;
      onTaskUpdated?.();
    } catch {
      toast.error("Failed to delete checklist item");
    } finally {
      setSubtasksBusy(false);
    }
  };

  const currentStepIdx = WORKFLOW_STEPS.findIndex((s) => s.id === statusKey);

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40 bg-zinc-950/45 backdrop-blur-xs transition-opacity animate-fade-in"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }}
      />

      {/* Studio Slide-Over Drawer */}
      <div
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l border-zinc-200/85 bg-white shadow-2xl overscroll-contain animate-slide-up dark:border-zinc-800 dark:bg-zinc-950"
        role="dialog"
        aria-modal="true"
        aria-labelledby="task-drawer-title"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="flex items-start justify-between gap-4 border-b border-zinc-200/85 bg-zinc-50/75 px-6 py-5 dark:border-zinc-800 dark:bg-zinc-900/70">
          <div className="min-w-0 flex-1">
            {/* Project badge + Access pill */}
            <div className="flex flex-wrap items-center gap-2">
              {projectDisplay && (
                <span
                  dir="auto"
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-0.5 text-[11px] font-semibold ${projectAccent.pill}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${projectAccent.dot}`} aria-hidden />
                  <span className="max-w-[200px] truncate">{projectDisplay}</span>
                </span>
              )}

              <span
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11px] font-semibold ${st.badge}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} aria-hidden />
                {st.label}
              </span>

              <span
                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-semibold ${pr.badge}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${pr.dot}`} aria-hidden />
                {pr.label}
              </span>

              {task.department && (
                <span className="rounded-lg border border-zinc-200/80 bg-white px-2 py-0.5 text-[11px] font-medium capitalize text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                  {task.department.replace(/-/g, " ")}
                </span>
              )}

              {task.accountName && (
                <span
                  dir="auto"
                  className="inline-flex max-w-[180px] items-center truncate rounded-lg border border-indigo-200/80 bg-indigo-50/80 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
                  title={`Account: ${task.accountName}`}
                >
                  Account: {task.accountName}
                </span>
              )}
            </div>

            <h2
              id="task-drawer-title"
              dir="auto"
              className="mt-2.5 text-lg font-bold leading-snug tracking-tight text-zinc-900 dark:text-white"
            >
              {task.title || "Untitled Task"}
            </h2>

            {/* Permission + Subtask progress summary line */}
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {canManage ? (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200/80 bg-emerald-50/80 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300">
                  <svg
                    className="h-3.5 w-3.5"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    aria-hidden
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z"
                    />
                  </svg>
                  <span>Full Access · لديك صلاحية التعديل</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200/80 bg-amber-50/80 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                  <svg
                    className="h-3.5 w-3.5"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    aria-hidden
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z"
                    />
                  </svg>
                  <span>View Only · للعرض فقط</span>
                </span>
              )}

              {subtasksList.length > 0 && (
                <span className="inline-flex items-center gap-2 rounded-lg border border-zinc-200/80 bg-white px-2.5 py-0.5 text-[11px] font-semibold text-zinc-600 tabular-nums dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                  <span>
                    {completedSubtasksCount}/{subtasksList.length} subtasks
                  </span>
                  <span className="h-1.5 w-10 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
                    <span
                      className={`block h-full rounded-full transition-all duration-300 ${
                        subtasksPercent === 100 ? "bg-emerald-500" : "bg-red-500"
                      }`}
                      style={{ width: `${subtasksPercent}%` }}
                    />
                  </span>
                  <span>{subtasksPercent}%</span>
                </span>
              )}
            </div>
          </div>

          {/* Right Header Controls */}
          <div className="flex shrink-0 items-center gap-1.5">
            {task.projectId && onOpenProjectChat && (
              <button
                type="button"
                onClick={() => onOpenProjectChat(task.projectId!)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:border-red-300 hover:bg-red-50 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:border-red-800 dark:hover:bg-red-950/40 cursor-pointer"
                title="Open Project Group Chat"
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={1.75}
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M8.625 12a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H8.25m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H12m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 01-2.555-.337A5.972 5.972 0 015.41 20.97a5.969 5.969 0 01-.474-.065 4.48 4.48 0 00.978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25z"
                  />
                </svg>
                <span className="hidden sm:inline">Project Chat</span>
              </button>
            )}

            {canManage && onEditTask && (
              <button
                type="button"
                onClick={() => onEditTask(task)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                title="Edit or Reassign Task"
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={1.75}
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487zm0 0L19.5 7.125"
                  />
                </svg>
                <span className="hidden sm:inline">Edit</span>
              </button>
            )}

            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }}
              aria-label="Close drawer"
              className="rounded-xl p-2 text-zinc-400 transition-colors hover:bg-zinc-200/70 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
            >
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.75}
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </header>

        {/* Workflow Progress Stepper */}
        <div className="border-b border-zinc-200/80 bg-white px-6 py-3.5 dark:border-zinc-800 dark:bg-zinc-950">
          <div className="flex items-center justify-between">
            {WORKFLOW_STEPS.map((step, idx) => {
              const isPast = idx < currentStepIdx;
              const isCurrent = idx === currentStepIdx;

              return (
                <div key={step.id} className="flex flex-1 items-center last:flex-none">
                  <div className="flex items-center gap-2">
                    <div
                      className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums transition-all ${
                        isPast
                          ? "bg-emerald-600 text-white"
                          : isCurrent
                            ? "bg-red-600 text-white ring-4 ring-red-100 dark:ring-red-950/80"
                            : "border border-zinc-200 bg-zinc-50 text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-500"
                      }`}
                    >
                      {isPast ? (
                        <svg
                          className="h-3.5 w-3.5"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2.2}
                          aria-hidden
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M4.5 12.75l6 6 9-13.5"
                          />
                        </svg>
                      ) : (
                        idx + 1
                      )}
                    </div>
                    <span
                      className={`hidden text-[11px] font-semibold sm:inline ${
                        isCurrent
                          ? "text-zinc-900 dark:text-white"
                          : isPast
                            ? "text-zinc-600 dark:text-zinc-300"
                            : "text-zinc-400 dark:text-zinc-500"
                      }`}
                    >
                      {step.label}
                    </span>
                  </div>
                  {idx < WORKFLOW_STEPS.length - 1 && (
                    <div
                      className={`mx-2.5 h-0.5 flex-1 rounded-full ${
                        idx < currentStepIdx ? "bg-emerald-500" : "bg-zinc-200 dark:bg-zinc-800"
                      }`}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Accessible Tabs (modern-web-guidance: tabs) */}
        <div
          role="tablist"
          aria-label="Task drawer sections"
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              e.preventDefault();
              const next = activeTab === "details" ? "chat" : "details";
              setActiveTab(next);
              (next === "details" ? detailsTabRef : chatTabRef).current?.focus();
            } else if (e.key === "Home") {
              e.preventDefault();
              setActiveTab("details");
              detailsTabRef.current?.focus();
            } else if (e.key === "End") {
              e.preventDefault();
              setActiveTab("chat");
              chatTabRef.current?.focus();
            }
          }}
          className="flex items-center gap-4 border-b border-zinc-200/80 bg-white px-6 dark:border-zinc-800 dark:bg-zinc-950"
        >
          <button
            ref={detailsTabRef}
            id="task-drawer-tab-details"
            type="button"
            role="tab"
            aria-selected={activeTab === "details"}
            aria-controls="task-drawer-panel-details"
            tabIndex={activeTab === "details" ? 0 : -1}
            onClick={() => setActiveTab("details")}
            className={`mft-tab-btn py-3 text-xs font-semibold cursor-pointer ${
              activeTab === "details"
                ? "text-zinc-900 dark:text-white"
                : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
            }`}
          >
            Directive Details
          </button>
          <button
            ref={chatTabRef}
            id="task-drawer-tab-chat"
            type="button"
            role="tab"
            aria-selected={activeTab === "chat"}
            aria-controls="task-drawer-panel-chat"
            tabIndex={activeTab === "chat" ? 0 : -1}
            onClick={() => setActiveTab("chat")}
            className={`mft-tab-btn inline-flex items-center gap-1.5 py-3 text-xs font-semibold cursor-pointer ${
              activeTab === "chat"
                ? "text-zinc-900 dark:text-white"
                : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
            }`}
          >
            <span>Task Discussion</span>
            {unreadChatCount > 0 ? (
              <span className="rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-semibold text-white tabular-nums">
                {unreadChatCount}
              </span>
            ) : (
              <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                Live
              </span>
            )}
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {activeTab === "details" ? (
            <div
              id="task-drawer-panel-details"
              role="tabpanel"
              aria-labelledby="task-drawer-tab-details"
              className="space-y-5"
            >
              {/* Revision Alert */}
              {statusKey === "in-progress" && task.rejectionReason && (
                <div className="rounded-2xl border border-amber-200/90 bg-amber-50/80 p-4 dark:border-amber-900/60 dark:bg-amber-950/35">
                  <div className="flex items-start gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-300">
                      <svg
                        className="h-4 w-4"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={1.75}
                        aria-hidden
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"
                        />
                      </svg>
                    </span>
                    <div className="min-w-0 flex-1">
                      <h4 className="text-xs font-bold uppercase tracking-wide text-amber-900 dark:text-amber-200">
                        Revision Requested by Admin
                      </h4>
                      <p
                        dir="auto"
                        className="mt-1 text-xs leading-relaxed text-amber-800 dark:text-amber-300"
                      >
                        {task.rejectionReason}
                      </p>
                      <p className="mt-1.5 text-[11px] text-amber-700/80 dark:text-amber-400">
                        Update deliverables and re-submit for review once resolved.
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* Workflow Status Action Card */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-200/85 bg-zinc-50/75 p-4 dark:border-zinc-800 dark:bg-zinc-900/60">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-zinc-900 dark:text-white">
                    Workflow Action
                  </p>
                  <p dir="auto" className="mt-0.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                    {!canManage
                      ? "وضع العرض فقط — يمكنك مشاهدة تفاصيل التاسك، ولا يمكنك التعديل عليها إلا بعد تعيينك من أحد المعينين أو الأدمن أو الأكونت مانجر."
                      : statusKey === "assigned"
                        ? isUnassigned
                          ? "This directive is currently unassigned."
                          : "Ready to start. Click Start Task to begin tracking progress."
                        : statusKey === "in-progress"
                          ? "Actively in progress. Submit for review when deliverables are ready."
                          : statusKey === "pending-approval"
                            ? "Submitted for admin review. Need more edits? Use Undo Submission."
                            : "Approved and completed."}
                  </p>
                </div>

                {canManage ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {statusKey === "assigned" && isUnassigned && onClaimTask && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={async () => {
                          setActionBusy(true);
                          try {
                            await onClaimTask(task.id);
                          } finally {
                            setActionBusy(false);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-white transition-all hover:bg-zinc-800 active:scale-[0.98] disabled:opacity-60 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
                      >
                        Claim &amp; Start
                      </button>
                    )}

                    {statusKey === "assigned" && !isUnassigned && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={async () => {
                          setActionBusy(true);
                          try {
                            await onStartTask(task.id);
                          } finally {
                            setActionBusy(false);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-all hover:bg-emerald-700 active:scale-[0.98] disabled:opacity-60 cursor-pointer"
                      >
                        <svg
                          className="h-3.5 w-3.5"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                          aria-hidden
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.348a1.125 1.125 0 010 1.971l-11.54 6.347a1.125 1.125 0 01-1.667-.985V5.653z"
                          />
                        </svg>
                        <span>Start Task</span>
                      </button>
                    )}

                    {statusKey === "in-progress" && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={async () => {
                          setActionBusy(true);
                          try {
                            await onSubmitApproval(task.id);
                          } finally {
                            setActionBusy(false);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-all hover:bg-violet-700 active:scale-[0.98] disabled:opacity-60 cursor-pointer"
                      >
                        <svg
                          className="h-3.5 w-3.5"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                          aria-hidden
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                          />
                        </svg>
                        <span>Submit for Review</span>
                      </button>
                    )}

                    {statusKey === "pending-approval" && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-xl border border-violet-200 bg-violet-50 px-3 py-1.5 text-xs font-semibold text-violet-700 dark:border-violet-800/80 dark:bg-violet-950/60 dark:text-violet-300">
                          <span className="h-2 w-2 rounded-full bg-violet-500 animate-pulse" />
                          In Review
                        </span>
                        {onUndoSubmission && (
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={async () => {
                              setActionBusy(true);
                              try {
                                await onUndoSubmission(task.id);
                              } finally {
                                setActionBusy(false);
                              }
                            }}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-800 shadow-xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700 cursor-pointer"
                            title="Undo submission and return task to In Progress"
                          >
                            <svg
                              className="h-3.5 w-3.5"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              strokeWidth={1.75}
                              aria-hidden
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M9 15L3 9m0 0l6-6M3 9h12a6 6 0 010 12h-3"
                              />
                            </svg>
                            <span>Undo Submission</span>
                          </button>
                        )}
                      </div>
                    )}

                    {statusKey === "completed" && (
                      <span className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-1.5 text-xs font-semibold text-emerald-700 dark:border-emerald-800/70 dark:bg-emerald-950/50 dark:text-emerald-300">
                        <svg
                          className="h-3.5 w-3.5"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                          aria-hidden
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M4.5 12.75l6 6 9-13.5"
                          />
                        </svg>
                        <span>Approved &amp; Done</span>
                      </span>
                    )}
                  </div>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200/80 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-300">
                    <svg
                      className="h-3.5 w-3.5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={1.75}
                      aria-hidden
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z"
                      />
                    </svg>
                    <span>للعرض فقط</span>
                  </span>
                )}
              </div>

              {/* Meta Grid */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-2xl border border-zinc-200/80 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
                  <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                    Start Date
                  </p>
                  <p className="mt-1 text-xs font-semibold text-zinc-900 tabular-nums dark:text-white">
                    {start.formatted}
                  </p>
                </div>

                <div className="rounded-2xl border border-zinc-200/80 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
                  <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                    Deadline
                  </p>
                  <p className="mt-1 text-xs font-semibold text-zinc-900 tabular-nums dark:text-white">
                    {dueFormatted}
                  </p>
                  {due.hasDue && (
                    <span
                      className={`mt-1 inline-block rounded-md px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                        due.tone === "overdue"
                          ? "bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300"
                          : due.tone === "today"
                            ? "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300"
                            : due.tone === "completed"
                              ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                              : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                      }`}
                    >
                      {due.badgeLabel}
                    </span>
                  )}
                </div>

                <div className="rounded-2xl border border-zinc-200/80 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
                  <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                    Assigned To
                  </p>
                  <p
                    className="mt-1 truncate text-xs font-semibold text-zinc-900 dark:text-white"
                    title={assigneeDisplay}
                  >
                    {isUnassigned ? (
                      <span className="text-amber-600 dark:text-amber-400">Unassigned</span>
                    ) : (
                      assigneeDisplay
                    )}
                  </p>
                </div>

                <div className="rounded-2xl border border-zinc-200/80 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
                  <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                    Assigned By
                  </p>
                  {(() => {
                    const assigner = getTaskAssignerLabel(task);
                    const isSelfAssigner =
                      (task.assignedBy && task.assignedBy === uid) ||
                      (!task.assignedBy && task.createdBy === uid);
                    const displayAssigner = isSelfAssigner
                      ? "You"
                      : assigner || "Administration";
                    const creator =
                      (typeof task.createdByName === "string" && task.createdByName.trim()) ||
                      formatEmailDisplayName(task.createdByEmail);
                    const showCreatorSub =
                      Boolean(creator) &&
                      Boolean(assigner) &&
                      creator!.toLowerCase() !== assigner!.toLowerCase();
                    return (
                      <>
                        <p
                          className="mt-1 truncate text-xs font-semibold text-zinc-900 dark:text-white"
                          title={task.assignedByEmail || displayAssigner}
                        >
                          {displayAssigner}
                        </p>
                        {showCreatorSub && (
                          <p className="mt-0.5 truncate text-[10px] text-zinc-400 dark:text-zinc-500">
                            Created by {task.createdBy === uid ? "You" : creator}
                          </p>
                        )}
                      </>
                    );
                  })()}
                </div>
              </div>

              {/* Subtasks / Checklist Section */}
              <section className="space-y-3.5 rounded-2xl border border-zinc-200/85 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <svg
                      className="h-4 w-4 text-zinc-500 dark:text-zinc-400"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={1.75}
                      aria-hidden
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                      />
                    </svg>
                    <h3 className="text-xs font-bold tracking-tight text-zinc-900 dark:text-white">
                      Checklist &amp; Subtasks
                    </h3>
                  </div>
                  {subtasksList.length > 0 && (
                    <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-[11px] font-semibold text-zinc-700 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
                      {completedSubtasksCount}/{subtasksList.length} · {subtasksPercent}%
                    </span>
                  )}
                </div>

                {subtasksList.length > 0 && (
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                    <div
                      style={{ width: `${subtasksPercent}%` }}
                      className={`h-full rounded-full transition-all duration-300 ${
                        subtasksPercent === 100 ? "bg-emerald-500" : "bg-red-500"
                      }`}
                    />
                  </div>
                )}

                <div className="space-y-2">
                  {subtasksList.map((item) => {
                    const isEditing = editingSubtaskId === item.id;
                    if (isEditing) {
                      return (
                        <div
                          key={item.id}
                          className="space-y-2 rounded-xl border border-red-400 bg-white p-3 shadow-xs dark:border-red-500/70 dark:bg-zinc-950"
                        >
                          <input
                            type="text"
                            dir="auto"
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                            placeholder="Subtask title (required)"
                            className="w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs text-zinc-900 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                            autoFocus
                          />
                          <input
                            type="text"
                            dir="auto"
                            value={editDesc}
                            onChange={(e) => setEditDesc(e.target.value)}
                            placeholder="Description or notes (optional)"
                            className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] text-zinc-700 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                          />
                          <input
                            type="text"
                            value={editLink}
                            onChange={(e) => setEditLink(e.target.value)}
                            placeholder="Link URL (e.g. figma.com/... or PR link, optional)"
                            className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] text-sky-600 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-sky-400"
                          />
                          <div className="flex justify-end gap-1.5 pt-1">
                            <button
                              type="button"
                              onClick={handleCancelEditSubtask}
                              className="rounded-lg border border-zinc-200 px-2.5 py-1 text-[11px] font-semibold text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={handleSaveEditSubtask}
                              disabled={!editTitle.trim() || subtasksBusy}
                              className="rounded-lg bg-red-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-red-700 disabled:opacity-40 cursor-pointer"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={item.id}
                        className={`group rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 transition-colors dark:border-zinc-800 dark:bg-zinc-950/60 ${
                          item.completed
                            ? "opacity-75"
                            : "hover:border-zinc-300 dark:hover:border-zinc-700"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2.5">
                          <label
                            className={`flex min-w-0 flex-1 items-start gap-2.5 select-none ${
                              canManage ? "cursor-pointer" : "cursor-default"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={item.completed}
                              disabled={!canManage}
                              onChange={() => void handleToggleSubtask(item.id)}
                              className={`mt-0.5 h-4 w-4 shrink-0 rounded accent-emerald-600 ${
                                canManage ? "cursor-pointer" : "cursor-not-allowed opacity-60"
                              }`}
                            />
                            <div className="min-w-0 flex-1">
                              <span
                                dir="auto"
                                className={`block break-words text-xs font-medium leading-snug ${
                                  item.completed
                                    ? "line-through text-zinc-400 dark:text-zinc-500"
                                    : "text-zinc-800 dark:text-zinc-100"
                                }`}
                              >
                                {item.title}
                              </span>
                              {item.description && (
                                <div
                                  dir="auto"
                                  className={`mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-relaxed ${
                                    item.completed
                                      ? "line-through text-zinc-400 dark:text-zinc-500"
                                      : "text-zinc-500 dark:text-zinc-400"
                                  }`}
                                >
                                  <LinkifiedText text={item.description} />
                                </div>
                              )}
                              {item.link && (
                                <div className="mt-1.5">
                                  <a
                                    href={formatExternalUrl(item.link)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onClick={(e) => e.stopPropagation()}
                                    className="inline-flex max-w-full items-center gap-1.5 truncate rounded-lg border border-sky-200/80 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 transition-colors hover:bg-sky-100 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300"
                                    title={item.link}
                                  >
                                    <svg
                                      className="h-3 w-3 shrink-0"
                                      fill="none"
                                      viewBox="0 0 24 24"
                                      stroke="currentColor"
                                      strokeWidth={1.75}
                                      aria-hidden
                                    >
                                      <path
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                        d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25"
                                      />
                                    </svg>
                                    <span className="truncate">
                                      {item.link.replace(/^https?:\/\//i, "")}
                                    </span>
                                  </a>
                                </div>
                              )}
                            </div>
                          </label>

                          {canManage && (
                            <div className="flex shrink-0 items-center gap-1 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100">
                              <button
                                type="button"
                                onClick={() => handleStartEditSubtask(item)}
                                className="rounded-lg p-1 text-zinc-400 transition-colors hover:bg-zinc-200/80 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
                                title="Edit subtask"
                              >
                                <svg
                                  className="h-3.5 w-3.5"
                                  fill="none"
                                  viewBox="0 0 24 24"
                                  stroke="currentColor"
                                  strokeWidth={1.75}
                                  aria-hidden
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z"
                                  />
                                </svg>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteSubtask(item.id)}
                                className="rounded-lg p-1 text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40 cursor-pointer"
                                title="Delete subtask"
                              >
                                <svg
                                  className="h-3.5 w-3.5"
                                  fill="none"
                                  viewBox="0 0 24 24"
                                  stroke="currentColor"
                                  strokeWidth={1.75}
                                  aria-hidden
                                >
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    d="M6 18L18 6M6 6l12 12"
                                  />
                                </svg>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {subtasksList.length === 0 && (
                    <p className="py-1 text-xs text-zinc-400 dark:text-zinc-500">
                      {canManage ? "No checklist items yet. Add one below." : "No checklist items."}
                    </p>
                  )}
                </div>

                {canManage && (
                  <form
                    onSubmit={handleAddSubtask}
                    className="space-y-2 rounded-xl border border-zinc-200/85 bg-zinc-50/60 p-3 dark:border-zinc-800 dark:bg-zinc-950/60"
                  >
                    <input
                      dir="auto"
                      value={newSubtaskTitle}
                      onChange={(e) => setNewSubtaskTitle(e.target.value)}
                      placeholder="+ Subtask title (required)…"
                      className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        dir="auto"
                        value={newSubtaskDesc}
                        onChange={(e) => setNewSubtaskDesc(e.target.value)}
                        placeholder="Notes or criteria (optional)…"
                        className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[11px] text-zinc-700 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                      />
                      <input
                        type="text"
                        value={newSubtaskLink}
                        onChange={(e) => setNewSubtaskLink(e.target.value)}
                        placeholder="Link URL (figma, PR, doc, optional)…"
                        className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[11px] text-zinc-700 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                      />
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={!newSubtaskTitle.trim() || subtasksBusy}
                        className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-zinc-800 disabled:opacity-50 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
                      >
                        <svg
                          className="h-3.5 w-3.5"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                          aria-hidden
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M12 4.5v15m7.5-7.5h-15"
                          />
                        </svg>
                        <span>Add Subtask</span>
                      </button>
                    </div>
                  </form>
                )}
              </section>

              {/* Task Directives / Description */}
              <section className="space-y-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  Task Directives
                </h3>
                <div
                  dir="auto"
                  className="whitespace-pre-wrap rounded-2xl border border-zinc-200/80 bg-zinc-50/70 p-4 text-sm leading-relaxed text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-200"
                >
                  <LinkifiedText text={task.description} placeholder="No description provided." />
                </div>
              </section>

              {/* Attachment Preview */}
              {task.photo && (
                <section className="space-y-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    Attachment Preview
                  </h3>
                  <button
                    type="button"
                    className="group relative block max-w-sm overflow-hidden rounded-2xl border border-zinc-200/85 bg-zinc-100 text-left dark:border-zinc-800 dark:bg-zinc-900 cursor-pointer"
                    onClick={() => setLightboxPhoto(String(task.photo))}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={String(task.photo)}
                      alt="Task attachment"
                      className="max-h-60 w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                    />
                    <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/40 opacity-0 transition-opacity group-hover:opacity-100">
                      <span className="rounded-xl bg-white/95 px-3 py-1.5 text-xs font-semibold text-zinc-900 shadow-sm">
                        Click to expand
                      </span>
                    </div>
                  </button>
                </section>
              )}

              {/* Task Access & Assignees Manager */}
              <section className="space-y-3 rounded-2xl border border-zinc-200/85 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
                <div className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    <svg
                      className="h-4 w-4"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={1.75}
                      aria-hidden
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M15 19.128a9.38 9.38 0 002.625.372 9.337 9.337 0 004.121-.952 4.125 4.125 0 00-7.533-2.493M15 19.128v-.003c0-1.113-.285-2.16-.786-3.07M15 19.128v.106A12.318 12.318 0 018.624 21c-2.331 0-4.512-.645-6.374-1.766l-.001-.109a6.375 6.375 0 0111.964-3.07M12 6.375a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zm8.25 2.25a2.625 2.625 0 11-5.25 0 2.625 2.625 0 015.25 0z"
                      />
                    </svg>
                  </span>
                  <div className="min-w-0 flex-1">
                    <h3 className="text-xs font-bold text-zinc-900 dark:text-white">
                      Task Access &amp; Assignees · صلاحيات الوصول والمشاركين
                    </h3>
                    <p dir="auto" className="mt-0.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                      {canManage
                        ? "بصفتك معيناً على هذه المهمة (أو أدمن / أكونت مانجر)، يمكنك إضافة زملائك لمنحهم صلاحية التعديل والعمل عليها."
                        : "الأشخاص المذكورون أدناه (أو الأدمن أو الأكونت مانجر) هم فقط من يملكون صلاحية التعديل أو إضافتك للتاسك."}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {assigneeIds.length === 0 ? (
                    <span className="rounded-lg border border-amber-200/80 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                      لا يوجد موظفون معينون حالياً ({assigneeDisplay})
                    </span>
                  ) : (
                    assigneeIds.map((wId) => (
                      <span
                        key={wId}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200/85 bg-zinc-50 px-2.5 py-1 text-xs font-semibold text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                      >
                        <svg
                          className="h-3.5 w-3.5 text-zinc-400"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={1.75}
                          aria-hidden
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"
                          />
                        </svg>
                        <span>{getWorkerLabel(wId)}</span>
                        {canManage && assigneeIds.length > 1 && (
                          <button
                            type="button"
                            disabled={accessBusy}
                            onClick={() =>
                              void handleUpdateAccessAssignees(
                                assigneeIds.filter((id) => id !== wId),
                              )
                            }
                            aria-label={`Remove ${getWorkerLabel(wId)}`}
                            className="ml-0.5 rounded p-0.5 text-zinc-400 transition-colors hover:text-red-600 cursor-pointer"
                            title="إزالة الصلاحية من هذا الموظف"
                          >
                            <svg
                              className="h-3 w-3"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              strokeWidth={2}
                              aria-hidden
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M6 18L18 6M6 6l12 12"
                              />
                            </svg>
                          </button>
                        )}
                      </span>
                    ))
                  )}
                </div>

                {canManage && availableWorkersToAdd.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 pt-3 dark:border-zinc-800">
                    <select
                      value={selectedNewWorkerId}
                      onChange={(e) => setSelectedNewWorkerId(e.target.value)}
                      className="min-w-[200px] flex-1 rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs text-zinc-900 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                    >
                      <option value="">
                        + اختر موظفاً لمنحه صلاحية التعديل على التاسك (Assign)…
                      </option>
                      {availableWorkersToAdd.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.firstName} {w.lastName} {w.role ? `(${w.role})` : ""}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!selectedNewWorkerId || accessBusy}
                      onClick={() => {
                        if (!selectedNewWorkerId) return;
                        const next = Array.from(new Set([...assigneeIds, selectedNewWorkerId]));
                        void handleUpdateAccessAssignees(next, selectedNewWorkerId);
                      }}
                      className="rounded-xl bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50 cursor-pointer"
                    >
                      {accessBusy ? "جاري الإضافة…" : "+ منح صلاحية وتعيين"}
                    </button>
                  </div>
                )}
              </section>
            </div>
          ) : (
            <div
              id="task-drawer-panel-chat"
              role="tabpanel"
              aria-labelledby="task-drawer-tab-chat"
              className="overflow-hidden rounded-2xl border border-zinc-200/85 bg-white dark:border-zinc-800 dark:bg-zinc-900"
            >
              <TaskChat
                db={db}
                taskId={task.id}
                taskTitle={task.title}
                uid={uid}
                workerName={workerName}
                assigneeIds={assigneeIds}
                onNewAdminMessage={onNewAdminMessage}
              />
            </div>
          )}
        </div>

        {/* Footer */}
        <footer className="flex items-center justify-between border-t border-zinc-200/85 bg-zinc-50/75 px-6 py-3.5 dark:border-zinc-800 dark:bg-zinc-900/70">
          <button
            type="button"
            onClick={() => setActiveTab(activeTab === "details" ? "chat" : "details")}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-600 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white cursor-pointer"
          >
            <svg
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={1.75}
              aria-hidden
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M8.625 12a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H8.25m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H12m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 01-2.555-.337A5.972 5.972 0 015.41 20.97a5.969 5.969 0 01-.474-.065 4.48 4.48 0 00.978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25z"
              />
            </svg>
            <span>{activeTab === "details" ? "Open Discussion" : "Back to Details"}</span>
          </button>

          <div className="flex items-center gap-2">
            {canManage && onEditTask && (
              <button
                type="button"
                onClick={() => onEditTask(task)}
                className="rounded-xl border border-zinc-200 bg-white px-3.5 py-2 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
              >
                Edit / Reassign
              </button>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }}
              className="rounded-xl bg-zinc-900 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-zinc-800 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
            >
              Done
            </button>
          </div>
        </footer>
      </div>

      {/* Native <dialog> Attachment Lightbox (modern-web-guidance: dialog) */}
      <dialog
        ref={lightboxDialogRef}
        aria-label="Attachment image preview"
        onCancel={(e) => {
          e.preventDefault();
          setLightboxPhoto(null);
        }}
        onClick={(e) => {
          const dialog = lightboxDialogRef.current;
          if (!dialog || e.target !== dialog || (e.clientX === 0 && e.clientY === 0)) return;
          const rect = dialog.getBoundingClientRect();
          const outside =
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom;
          if (outside) setLightboxPhoto(null);
        }}
        className="m-auto max-h-[92vh] max-w-4xl overflow-visible rounded-2xl bg-transparent p-0 backdrop:bg-zinc-950/80 backdrop:backdrop-blur-sm overscroll-contain"
      >
        {lightboxPhoto && (
          <div className="relative">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={lightboxPhoto}
              alt="Enlarged attachment"
              className="max-h-[85vh] max-w-full rounded-2xl object-contain shadow-2xl"
            />
            <button
              type="button"
              onClick={() => setLightboxPhoto(null)}
              aria-label="Close image preview"
              className="absolute -top-3 -right-3 flex h-9 w-9 items-center justify-center rounded-full border border-zinc-200 bg-white text-zinc-900 shadow-lg transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white dark:hover:bg-zinc-800 cursor-pointer"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}
      </dialog>
    </>
  );
}
