"use client";

import { useEffect, useRef, useState } from "react";
import type { Firestore } from "firebase/firestore";
import { doc, runTransaction } from "firebase/firestore";
import type {
  BriefStrategyItem,
  ProjectRow,
  TaskEditItem,
  TaskRow,
  TaskSubmissionItem,
  WorkerRow,
} from "@/lib/worker/tasks";
import {
  formatEmailDisplayName,
  getTaskAssigneeIds,
  getTaskAssignerLabel,
  getTaskBriefItems,
  getTaskEditsForSubmission,
  getUnresolvedSherifEdits,
  isSherifEdit,
  sanitizeBriefItem,
  sanitizeBriefItems,
  sanitizeHttpUrl,
  sanitizeSubmission,
  sanitizeSubmissions,
  sanitizeSubtasks,
  sanitizeTaskEdits,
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
  onOpenProjectVault?: (projectId: string) => void;
  onNewAdminMessage?: () => void;
  onTaskUpdated?: () => void;
}

const STATUS_CONFIG: Record<
  "assigned" | "in-progress" | "edit" | "pending-approval" | "completed",
  { label: string; badge: string; dot: string }
> = {
  assigned: {
    label: "Assigned",
    badge:
      "border-sky-200/80 bg-sky-50/80 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300",
    dot: "bg-sky-500",
  },
  "in-progress": {
    label: "In Progress",
    badge:
      "border-blue-200/80 bg-blue-50/80 text-blue-700 dark:border-blue-900/60 dark:bg-blue-950/50 dark:text-blue-300",
    dot: "bg-blue-500",
  },
  edit: {
    label: "AM Edit",
    badge:
      "border-violet-200/80 bg-violet-50/80 text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/50 dark:text-violet-300",
    dot: "bg-violet-500",
  },
  "pending-approval": {
    label: "Review by Sherif",
    badge:
      "border-amber-200/80 bg-amber-50/80 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300",
    dot: "bg-amber-500",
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
  { id: "assigned", label: "Assigned" },
  { id: "in-progress", label: "In Progress" },
  { id: "edit", label: "AM Edit" },
  { id: "pending-approval", label: "Review by Sherif" },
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

function formatCairoTimestamp(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", {
    timeZone: "Africa/Cairo",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatExternalUrl(url?: string): string {
  return sanitizeHttpUrl(url) ?? "";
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
  onOpenProjectVault,
  onNewAdminMessage,
  onTaskUpdated,
}: Props) {
  const [activeTab, setActiveTab] = useState<"overview" | "deliverables" | "chat">("overview");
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
  const [newSubTitle, setNewSubTitle] = useState("");
  const [newSubLink, setNewSubLink] = useState("");
  const [newSubDesc, setNewSubDesc] = useState("");
  const [submissionsBusy, setSubmissionsBusy] = useState(false);
  const [editsBusy, setEditsBusy] = useState(false);
  const [selectedNewWorkerId, setSelectedNewWorkerId] = useState("");
  const [accessBusy, setAccessBusy] = useState(false);

  const lightboxDialogRef = useRef<HTMLDialogElement>(null);
  const overviewTabRef = useRef<HTMLButtonElement>(null);
  const deliverablesTabRef = useRef<HTMLButtonElement>(null);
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

  const briefItemsList: BriefStrategyItem[] = getTaskBriefItems(task);
  const submissionsList: TaskSubmissionItem[] = sanitizeSubmissions(task.submissions);
  const allEdits: TaskEditItem[] = sanitizeTaskEdits(task.edits);
  const sherifEdits = allEdits.filter((e) => isSherifEdit(e));
  const unresolvedSherifEdits = getUnresolvedSherifEdits(task);
  const unresolvedEditsCount = allEdits.filter((e) => !e.resolved).length;
  const hasSherifFeedback = Boolean(task.returnedBySherif) || sherifEdits.length > 0;
  const showEditsBanner = hasSherifFeedback || allEdits.length > 0;

  const teamNamesForAlert = (() => {
    const names = assigneeIds
      .map((id) => {
        if (id === uid) return workerName || "Team Member";
        const w = (workers || []).find((x) => x.id === id);
        return w ? `${w.firstName || ""} ${w.lastName || ""}`.trim() : "";
      })
      .filter(Boolean);
    return names.length > 0 ? names : [workerName || "Team Member"];
  })();

  const handleToggleEditResolved = async (editId: string) => {
    if (!canManage || statusKey === "completed") {
      toast.warning("للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر");
      return;
    }
    if (editsBusy) return;
    setEditsBusy(true);
    try {
      const actor = workerName || "Team Member";
      const nowIso = new Date().toISOString();
      const taskRef = doc(db, "tasks", task.id);
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(taskRef);
        if (!snap.exists()) return;
        const latestEdits = sanitizeTaskEdits(snap.data().edits);
        const updated = sanitizeTaskEdits(
          latestEdits.map((ed) => {
            if (ed.id !== editId) return ed;
            const nextResolved = !ed.resolved;
            return {
              ...ed,
              resolved: nextResolved,
              resolvedAt: nextResolved ? nowIso : undefined,
              resolvedByName: nextResolved ? actor : undefined,
            };
          }),
        );
        tx.update(taskRef, { edits: updated });
      });
      onTaskUpdated?.();
      toast.success("Edit status updated");
    } catch {
      toast.error("Failed to update edit status");
    } finally {
      setEditsBusy(false);
    }
  };

  const handleAddSubmission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage || statusKey === "completed") {
      toast.warning("للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر");
      return;
    }
    if (!newSubTitle.trim() || submissionsBusy) return;
    const safeLink = newSubLink.trim() ? sanitizeHttpUrl(newSubLink) : null;
    if (newSubLink.trim() && !safeLink) {
      toast.warning("Invalid URL — only http:// and https:// links are allowed.");
      return;
    }
    setSubmissionsBusy(true);
    try {
      const actor = workerName || "Team Member";
      const addedTitle = newSubTitle.trim();
      const nextItem = sanitizeSubmission({
        id: `sub-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: addedTitle,
        link: safeLink ?? undefined,
        description: newSubDesc.trim() || undefined,
        submittedByUid: uid,
        submittedByName: actor,
        submittedAt: new Date().toISOString(),
      });
      const taskRef = doc(db, "tasks", task.id);
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(taskRef);
        if (!snap.exists()) return;
        const latestSubs = sanitizeSubmissions(snap.data().submissions);
        const updated = sanitizeSubmissions([...latestSubs, nextItem]);
        tx.update(taskRef, { submissions: updated });
      });
      setNewSubTitle("");
      setNewSubLink("");
      setNewSubDesc("");
      onTaskUpdated?.();
      toast.success("Submission added");

      const assigner = getTaskAssignerLabel(task);
      const assignerEmail = (task.assignedByEmail || task.createdByEmail || "").trim().toLowerCase() || null;
      void notifyAdmins(db, {
        targetRoles: assignerEmail ? ["super_admin", "ops_admin"] : ["super_admin"],
        ...(assignerEmail ? { targetEmails: [assignerEmail] } : {}),
        category: "task",
        eventType: "task_submission_added",
        title: `New Deliverable Added: ${task.title || "Task"}`,
        body: `${actor} added deliverable "${addedTitle}"${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(task.id)}`,
        actorUid: uid,
        actorName: actor,
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: task.id,
        projectId: task.projectId,
        taskStage: statusKey,
        workerNames: teamNamesForAlert,
      });
    } catch {
      toast.error("Failed to add submission");
    } finally {
      setSubmissionsBusy(false);
    }
  };

  const handleDeleteSubmission = async (submissionId: string) => {
    if (!canManage || statusKey === "completed" || submissionsBusy) return;
    setSubmissionsBusy(true);
    try {
      const taskRef = doc(db, "tasks", task.id);
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(taskRef);
        if (!snap.exists()) return;
        const latestSubs = sanitizeSubmissions(snap.data().submissions);
        const updated = sanitizeSubmissions(
          latestSubs.filter((item) => item.id !== submissionId),
        );
        tx.update(taskRef, { submissions: updated });
      });
      onTaskUpdated?.();
      toast.success("Submission removed");
    } catch {
      toast.error("Failed to remove submission");
    } finally {
      setSubmissionsBusy(false);
    }
  };

  const handleAddSubtask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) {
      toast.warning("للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر");
      return;
    }
    if (!newSubtaskTitle.trim() || subtasksBusy) return;
    const safeLink = newSubtaskLink.trim() ? sanitizeHttpUrl(newSubtaskLink) : null;
    if (newSubtaskLink.trim() && !safeLink) {
      toast.warning("Invalid URL — only http:// and https:// links are allowed.");
      return;
    }
    setSubtasksBusy(true);
    try {
      const addedTitle = newSubtaskTitle.trim();
      const nextItem = sanitizeBriefItem({
        title: addedTitle,
        description: newSubtaskDesc,
        link: safeLink ?? undefined,
      });
      const taskRef = doc(db, "tasks", task.id);
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(taskRef);
        if (!snap.exists()) return;
        const latestBrief = getTaskBriefItems(snap.data() as TaskRow);
        const updatedBrief = sanitizeBriefItems([...latestBrief, nextItem]);
        const mirrorSubtasks = sanitizeSubtasks(
          updatedBrief.map((b) => ({ ...b, completed: false })),
        );
        tx.update(taskRef, {
          briefItems: updatedBrief,
          subtasks: mirrorSubtasks,
        });
      });
      setNewSubtaskTitle("");
      setNewSubtaskDesc("");
      setNewSubtaskLink("");
      onTaskUpdated?.();
      toast.success("Brief & Strategy item added");

      const assigner = getTaskAssignerLabel(task);
      const assignerEmail = (task.assignedByEmail || task.createdByEmail || "").trim().toLowerCase() || null;
      void notifyAdmins(db, {
        targetRoles: assignerEmail ? ["super_admin", "ops_admin"] : ["super_admin"],
        ...(assignerEmail ? { targetEmails: [assignerEmail] } : {}),
        category: "task",
        eventType: "brief_item_added",
        title: `Brief & Strategy Updated: ${task.title || "Task"}`,
        body: `${workerName || "Team Member"} added brief item "${addedTitle}"${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(task.id)}`,
        actorUid: uid,
        actorName: workerName || "Team Member",
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: task.id,
        projectId: task.projectId,
        taskStage: statusKey,
        workerNames: teamNamesForAlert,
      });

      const coWorkers = assigneeIds.filter((id) => id !== uid);
      if (coWorkers.length > 0) {
        void sendWebPushToWorkers(db, {
          recipientUids: coWorkers,
          title: `Brief Updated: ${task.title || "Task"}`,
          body: `${workerName || "Teammate"} added "${addedTitle}" to Brief & Strategy.`,
          tab: "tasks",
          taskId: task.id,
        });
      }
    } catch {
      toast.error("Failed to add brief item");
    } finally {
      setSubtasksBusy(false);
    }
  };

  const handleStartEditSubtask = (item: BriefStrategyItem) => {
    if (!canManage) return;
    setEditingSubtaskId(item.id);
    setEditTitle(item.title);
    setEditDesc(item.description || "");
    setEditLink(item.link || "");
  };

  const handleSaveEditSubtask = async () => {
    if (!canManage || !editingSubtaskId || !editTitle.trim() || subtasksBusy) return;
    const safeLink = editLink.trim() ? sanitizeHttpUrl(editLink) : null;
    if (editLink.trim() && !safeLink) {
      toast.warning("Invalid URL — only http:// and https:// links are allowed.");
      return;
    }
    setSubtasksBusy(true);
    try {
      const taskRef = doc(db, "tasks", task.id);
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(taskRef);
        if (!snap.exists()) return;
        const latestBrief = getTaskBriefItems(snap.data() as TaskRow);
        const updatedBrief = sanitizeBriefItems(
          latestBrief.map((item) =>
            item.id === editingSubtaskId
              ? sanitizeBriefItem({
                  ...item,
                  title: editTitle,
                  description: editDesc,
                  link: safeLink ?? undefined,
                })
              : item,
          ),
        );
        const mirrorSubtasks = sanitizeSubtasks(
          updatedBrief.map((b) => ({ ...b, completed: false })),
        );
        tx.update(taskRef, {
          briefItems: updatedBrief,
          subtasks: mirrorSubtasks,
        });
      });
      setEditingSubtaskId(null);
      setEditTitle("");
      setEditDesc("");
      setEditLink("");
      onTaskUpdated?.();
      toast.success("Brief & Strategy item updated");
    } catch {
      toast.error("Failed to update brief item");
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

  const handleDeleteSubtask = async (itemId: string) => {
    if (!canManage || subtasksBusy) return;
    setSubtasksBusy(true);
    try {
      const taskRef = doc(db, "tasks", task.id);
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(taskRef);
        if (!snap.exists()) return;
        const latestBrief = getTaskBriefItems(snap.data() as TaskRow);
        const updatedBrief = sanitizeBriefItems(
          latestBrief.filter((item) => item.id !== itemId),
        );
        const mirrorSubtasks = sanitizeSubtasks(
          updatedBrief.map((b) => ({ ...b, completed: false })),
        );
        tx.update(taskRef, {
          briefItems: updatedBrief,
          subtasks: mirrorSubtasks,
        });
      });
      onTaskUpdated?.();
    } catch {
      toast.error("Failed to delete brief item");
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

              {(unresolvedSherifEdits.length > 0 ||
                (statusKey === "edit" && Boolean(task.returnedBySherif))) && (
                <span className="inline-flex items-center gap-1 rounded-lg border border-red-300 bg-red-600 px-2 py-0.5 text-[11px] font-bold text-white shadow-xs">
                  Edits by Sherif
                  {unresolvedSherifEdits.length > 0 ? ` (${unresolvedSherifEdits.length})` : ""}
                </span>
              )}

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

              {briefItemsList.length > 0 && (
                <span className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/80 bg-white px-2.5 py-0.5 text-[11px] font-semibold text-zinc-600 tabular-nums dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                  <span>📋 {briefItemsList.length} Brief</span>
                </span>
              )}

              {submissionsList.length > 0 && (
                <span className="inline-flex items-center gap-1 rounded-lg border border-violet-200/80 bg-violet-50 px-2.5 py-0.5 text-[11px] font-semibold text-violet-700 tabular-nums dark:border-violet-800 dark:bg-violet-950/60 dark:text-violet-300">
                  <span>📎 {submissionsList.length} File{submissionsList.length === 1 ? "" : "s"}</span>
                </span>
              )}
            </div>
          </div>

          {/* Right Header Controls */}
          <div className="flex shrink-0 items-center gap-1.5">
            {task.projectId && onOpenProjectVault && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenProjectVault(task.projectId!);
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-sky-200/90 bg-sky-50/80 px-2.5 py-1.5 text-xs font-semibold text-sky-700 transition-colors hover:bg-sky-100 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300 dark:hover:bg-sky-950/80 cursor-pointer"
                title="Open Project Client Data Vault"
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
                    d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"
                  />
                </svg>
                <span className="hidden sm:inline">Client Data</span>
              </button>
            )}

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

        {/* Pinned Urgent Edits by Sherif Strip (always visible above tabs when open) */}
        {(unresolvedSherifEdits.length > 0 ||
          (statusKey === "edit" && Boolean(task.returnedBySherif))) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-red-200/90 bg-red-50/90 px-6 py-2.5 text-xs dark:border-red-900/60 dark:bg-red-950/45">
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-red-600 text-[10px] font-bold text-white">
                !
              </span>
              <p className="truncate font-semibold text-red-900 dark:text-red-200">
                Edits by Sherif
                {unresolvedSherifEdits.length > 0
                  ? ` · ${unresolvedSherifEdits.length} open item${unresolvedSherifEdits.length === 1 ? "" : "s"}`
                  : " · Revisions requested"}
              </p>
            </div>
            {activeTab !== "deliverables" && (
              <button
                type="button"
                onClick={() => setActiveTab("deliverables")}
                className="shrink-0 rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 cursor-pointer"
              >
                Review Edits &amp; Upload V2 →
              </button>
            )}
          </div>
        )}

        {/* Accessible 3-Tab Switcher (Overview & Brief | Submissions & Edits | Chat) */}
        <div
          role="tablist"
          aria-label="Task drawer sections"
          onKeyDown={(e) => {
            const order: ("overview" | "deliverables" | "chat")[] = [
              "overview",
              "deliverables",
              "chat",
            ];
            const refs = {
              overview: overviewTabRef,
              deliverables: deliverablesTabRef,
              chat: chatTabRef,
            };
            const idx = order.indexOf(activeTab);
            if (e.key === "ArrowRight") {
              e.preventDefault();
              const next = order[(idx + 1) % order.length];
              setActiveTab(next);
              refs[next].current?.focus();
            } else if (e.key === "ArrowLeft") {
              e.preventDefault();
              const next = order[(idx - 1 + order.length) % order.length];
              setActiveTab(next);
              refs[next].current?.focus();
            } else if (e.key === "Home") {
              e.preventDefault();
              setActiveTab("overview");
              overviewTabRef.current?.focus();
            } else if (e.key === "End") {
              e.preventDefault();
              setActiveTab("chat");
              chatTabRef.current?.focus();
            }
          }}
          className="flex items-center gap-4 overflow-x-auto border-b border-zinc-200/80 bg-white px-6 [scrollbar-width:none] dark:border-zinc-800 dark:bg-zinc-950"
        >
          <button
            ref={overviewTabRef}
            id="task-drawer-tab-overview"
            type="button"
            role="tab"
            aria-selected={activeTab === "overview"}
            aria-controls="task-drawer-panel-overview"
            tabIndex={activeTab === "overview" ? 0 : -1}
            onClick={() => setActiveTab("overview")}
            className={`mft-tab-btn inline-flex shrink-0 items-center gap-1.5 py-3 text-xs font-semibold cursor-pointer ${
              activeTab === "overview"
                ? "text-zinc-900 dark:text-white"
                : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
            }`}
          >
            <span>Overview &amp; Brief</span>
            {briefItemsList.length > 0 && (
              <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
                {briefItemsList.length}
              </span>
            )}
          </button>

          <button
            ref={deliverablesTabRef}
            id="task-drawer-tab-deliverables"
            type="button"
            role="tab"
            aria-selected={activeTab === "deliverables"}
            aria-controls="task-drawer-panel-deliverables"
            tabIndex={activeTab === "deliverables" ? 0 : -1}
            onClick={() => setActiveTab("deliverables")}
            className={`mft-tab-btn inline-flex shrink-0 items-center gap-1.5 py-3 text-xs font-semibold cursor-pointer ${
              activeTab === "deliverables"
                ? "text-zinc-900 dark:text-white"
                : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
            }`}
          >
            <span>Submissions &amp; Edits</span>
            {unresolvedEditsCount > 0 ? (
              <span className="rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white tabular-nums">
                {unresolvedEditsCount}
              </span>
            ) : submissionsList.length > 0 ? (
              <span className="rounded-full bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 tabular-nums dark:bg-violet-950/70 dark:text-violet-300">
                {submissionsList.length}
              </span>
            ) : null}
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
            className={`mft-tab-btn inline-flex shrink-0 items-center gap-1.5 py-3 text-xs font-semibold cursor-pointer ${
              activeTab === "chat"
                ? "text-zinc-900 dark:text-white"
                : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
            }`}
          >
            <span>Chat</span>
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
          {activeTab === "overview" ? (
            <div
              id="task-drawer-panel-overview"
              role="tabpanel"
              aria-labelledby="task-drawer-tab-overview"
              className="space-y-5"
            >
              {/* Legacy Revision Alert (only when not already covered by Edits banner) */}
              {!showEditsBanner && (statusKey === "in-progress" || statusKey === "edit") && task.rejectionReason && (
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
                        Revision Requested
                      </h4>
                      <p
                        dir="auto"
                        className="mt-1 text-xs leading-relaxed text-amber-800 dark:text-amber-300"
                      >
                        {task.rejectionReason}
                      </p>
                      <p className="mt-1.5 text-[11px] text-amber-700/80 dark:text-amber-400">
                        Update deliverables in Submissions &amp; Edits and submit back to AM Edit once resolved.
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
                          : "Assigned by your Account Manager. Click Start Task to begin working."
                        : statusKey === "in-progress"
                          ? "Add your deliverables in Task Submissions below, then submit to AM Edit."
                          : statusKey === "edit"
                            ? hasSherifFeedback
                              ? "Returned by Sherif with requested edits. Upload updated files and submit back to AM."
                              : "In AM Edit stage. Account Manager is reviewing before forwarding to Sherif."
                            : statusKey === "pending-approval"
                              ? "Forwarded to Sherif for final review & approval. Only Sherif can mark it Completed."
                              : "Approved & Completed by Sherif."}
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
                        <span>Submit to AM Edit</span>
                      </button>
                    )}

                    {statusKey === "edit" && (
                      <div className="flex flex-wrap items-center gap-2">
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
                          className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white shadow-xs transition-all active:scale-[0.98] disabled:opacity-60 cursor-pointer ${
                            hasSherifFeedback
                              ? "bg-red-600 hover:bg-red-700"
                              : "bg-violet-600 hover:bg-violet-700"
                          }`}
                        >
                          <span>
                            {hasSherifFeedback
                              ? "Submit Updated Edits to AM"
                              : "Notify AM Ready"}
                          </span>
                        </button>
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
                            className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3.5 py-2 text-xs font-semibold text-zinc-800 shadow-xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700 cursor-pointer"
                            title="Return task to In Progress"
                          >
                            <span>Back to In Progress</span>
                          </button>
                        )}
                      </div>
                    )}

                    {statusKey === "pending-approval" && (
                      <span className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-1.5 text-xs font-semibold text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-300">
                        <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse" />
                        <span>Under Review by Sherif</span>
                      </span>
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
                        <span>Approved &amp; Completed by Sherif</span>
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

              {/* Brief & Strategy Section */}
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
                        d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
                      />
                    </svg>
                    <h3 className="text-xs font-bold tracking-tight text-zinc-900 dark:text-white">
                      Brief &amp; Strategy
                    </h3>
                  </div>
                  {briefItemsList.length > 0 && (
                    <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-[11px] font-semibold text-zinc-700 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
                      {briefItemsList.length} item{briefItemsList.length === 1 ? "" : "s"}
                    </span>
                  )}
                </div>

                <div className="space-y-2">
                  {briefItemsList.map((item) => {
                    const isEditing = editingSubtaskId === item.id;
                    const safeHref = formatExternalUrl(item.link);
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
                            placeholder="Brief / Strategy title (required)"
                            className="w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs text-zinc-900 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                            autoFocus
                          />
                          <input
                            type="text"
                            dir="auto"
                            value={editDesc}
                            onChange={(e) => setEditDesc(e.target.value)}
                            placeholder="Brief details or strategy notes (optional)"
                            className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] text-zinc-700 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                          />
                          <input
                            type="text"
                            value={editLink}
                            onChange={(e) => setEditLink(e.target.value)}
                            placeholder="Reference link URL (https://..., optional)"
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
                        className="group rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 transition-colors hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-950/60 dark:hover:border-zinc-700"
                      >
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="min-w-0 flex-1">
                            <span
                              dir="auto"
                              className="block break-words text-xs font-semibold leading-snug text-zinc-800 dark:text-zinc-100"
                            >
                              {item.title}
                            </span>
                            {item.description && (
                              <div
                                dir="auto"
                                className="mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400"
                              >
                                <LinkifiedText text={item.description} />
                              </div>
                            )}
                            {safeHref && (
                              <div className="mt-1.5">
                                <a
                                  href={safeHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="inline-flex max-w-full items-center gap-1.5 truncate rounded-lg border border-sky-200/80 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 transition-colors hover:bg-sky-100 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300"
                                  title={safeHref}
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
                                    {safeHref.replace(/^https?:\/\//i, "")}
                                  </span>
                                </a>
                              </div>
                            )}
                          </div>

                          {canManage && (
                            <div className="flex shrink-0 items-center gap-1 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100">
                              <button
                                type="button"
                                onClick={() => handleStartEditSubtask(item)}
                                className="rounded-lg p-1 text-zinc-400 transition-colors hover:bg-zinc-200/80 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
                                title="Edit brief item"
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
                                title="Delete brief item"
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

                  {briefItemsList.length === 0 && (
                    <p className="py-1 text-xs text-zinc-400 dark:text-zinc-500">
                      {canManage
                        ? "No Brief & Strategy items yet. Add one below."
                        : "No Brief & Strategy items."}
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
                      placeholder="+ Brief / Strategy title (required)…"
                      className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        dir="auto"
                        value={newSubtaskDesc}
                        onChange={(e) => setNewSubtaskDesc(e.target.value)}
                        placeholder="Strategy notes / brief details (optional)…"
                        className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[11px] text-zinc-700 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                      />
                      <input
                        type="text"
                        value={newSubtaskLink}
                        onChange={(e) => setNewSubtaskLink(e.target.value)}
                        placeholder="Reference link URL (https://..., optional)…"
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
                        <span>Add Brief Item</span>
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
          ) : activeTab === "deliverables" ? (
            <div
              id="task-drawer-panel-deliverables"
              role="tabpanel"
              aria-labelledby="task-drawer-tab-deliverables"
              className="space-y-5"
            >
              {/* Full Edits by Sherif / AM Edits Interactive Checklist */}
              {showEditsBanner && (
                <section
                  className={`rounded-2xl border p-4 space-y-3 ${
                    hasSherifFeedback
                      ? "border-red-300/90 bg-red-50/85 dark:border-red-900/70 dark:bg-red-950/40"
                      : "border-violet-200/90 bg-violet-50/80 dark:border-violet-900/60 dark:bg-violet-950/35"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span
                        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-xl text-xs font-bold text-white ${
                          hasSherifFeedback ? "bg-red-600" : "bg-violet-600"
                        }`}
                      >
                        !
                      </span>
                      <div>
                        <h4
                          className={`text-xs font-bold uppercase tracking-wide ${
                            hasSherifFeedback
                              ? "text-red-900 dark:text-red-200"
                              : "text-violet-900 dark:text-violet-200"
                          }`}
                        >
                          {hasSherifFeedback ? "Edits by Sherif" : "AM Edits & Feedback"}
                        </h4>
                        <p className="text-[11px] text-zinc-600 dark:text-zinc-300">
                          Address each requested file edit, upload updated V2 links below, and submit back to AM.
                        </p>
                      </div>
                    </div>
                    {allEdits.length > 0 && (
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold tabular-nums ${
                          unresolvedEditsCount > 0
                            ? "bg-red-600 text-white"
                            : "bg-emerald-600 text-white"
                        }`}
                      >
                        {unresolvedEditsCount > 0
                          ? `${unresolvedEditsCount} open`
                          : "All edits done"}
                      </span>
                    )}
                  </div>

                  {allEdits.length > 0 ? (
                    <div className="space-y-2">
                      {allEdits.map((ed) => {
                        const fromSherif = isSherifEdit(ed);
                        const safeFileHref = sanitizeHttpUrl(ed.fileLink);
                        return (
                          <div
                            key={ed.id}
                            className={`rounded-xl border p-3 transition-colors ${
                              ed.resolved
                                ? "border-emerald-200/80 bg-white/75 opacity-80 dark:border-emerald-900/50 dark:bg-zinc-900/60"
                                : fromSherif
                                  ? "border-red-200/90 bg-white dark:border-red-900/60 dark:bg-zinc-900"
                                  : "border-violet-200/80 bg-white dark:border-violet-900/50 dark:bg-zinc-900"
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2.5">
                              <div className="min-w-0 flex-1 space-y-1.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`inline-flex items-center rounded-md px-2 py-0.5 text-[10px] font-bold ${
                                      fromSherif
                                        ? "bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300"
                                        : "bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300"
                                    }`}
                                  >
                                    {fromSherif
                                      ? "Edits by Sherif"
                                      : `Edit by ${ed.byName || "Account Manager"}`}
                                  </span>

                                  {(ed.fileName || safeFileHref) &&
                                    (safeFileHref ? (
                                      <a
                                        href={safeFileHref}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-sky-200/80 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 hover:bg-sky-100 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300"
                                      >
                                        <span>📄 File:</span>
                                        <span className="truncate">
                                          {ed.fileName || safeFileHref.replace(/^https?:\/\//i, "")}
                                        </span>
                                      </a>
                                    ) : (
                                      <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-zinc-200 bg-zinc-100 px-2 py-0.5 text-[10px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                                        <span>📄 File:</span>
                                        <span className="truncate">{ed.fileName}</span>
                                      </span>
                                    ))}

                                  {ed.createdAt && (
                                    <span className="text-[10px] text-zinc-400 tabular-nums">
                                      {formatCairoTimestamp(ed.createdAt)}
                                    </span>
                                  )}
                                </div>

                                <div
                                  dir="auto"
                                  className={`whitespace-pre-wrap text-xs leading-relaxed ${
                                    ed.resolved
                                      ? "line-through text-zinc-400 dark:text-zinc-500"
                                      : "text-zinc-800 dark:text-zinc-100"
                                  }`}
                                >
                                  <LinkifiedText text={ed.notes} />
                                </div>
                              </div>

                              {canManage && statusKey !== "completed" && (
                                <label className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[10px] font-semibold text-zinc-700 cursor-pointer hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(ed.resolved)}
                                    disabled={editsBusy}
                                    onChange={() => void handleToggleEditResolved(ed.id)}
                                    className="h-3.5 w-3.5 rounded accent-emerald-600 cursor-pointer"
                                  />
                                  <span>{ed.resolved ? "Done" : "Mark Edit Done"}</span>
                                </label>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    task.rejectionReason && (
                      <p
                        dir="auto"
                        className="rounded-xl border border-red-200/80 bg-white px-3 py-2 text-xs leading-relaxed text-red-800 dark:border-red-900/60 dark:bg-zinc-900 dark:text-red-300"
                      >
                        {task.rejectionReason}
                      </p>
                    )
                  )}
                </section>
              )}

              {/* Task Submissions Section (Deliverables & V1/V2 Links) */}
              <section className="space-y-3.5 rounded-2xl border border-violet-200/85 bg-white p-4 dark:border-violet-900/50 dark:bg-zinc-900">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-violet-100 text-xs text-violet-700 dark:bg-violet-950/70 dark:text-violet-300">
                      📎
                    </span>
                    <div>
                      <h3 className="text-xs font-bold tracking-tight text-zinc-900 dark:text-white">
                        Task Submissions
                      </h3>
                      <p className="text-[10px] text-zinc-500 dark:text-zinc-400">
                        Deliverables, Drive/Figma links, and updated revisions (V1, V2…)
                      </p>
                    </div>
                  </div>
                  <span className="rounded-full bg-violet-50 px-2.5 py-0.5 text-[11px] font-semibold text-violet-700 tabular-nums dark:bg-violet-950/60 dark:text-violet-300">
                    {submissionsList.length} file{submissionsList.length === 1 ? "" : "s"}
                  </span>
                </div>

                <div className="space-y-2">
                  {submissionsList.map((sub) => {
                    const safeHref = formatExternalUrl(sub.link);
                    const fileEdits = getTaskEditsForSubmission(task, sub);
                    const unresolvedFileEdits = fileEdits.filter((e) => !e.resolved);
                    const hasSherifFileEdit = unresolvedFileEdits.some((e) => isSherifEdit(e));

                    return (
                      <div
                        key={sub.id}
                        className={`group rounded-xl border p-3 transition-colors ${
                          hasSherifFileEdit
                            ? "border-red-300/90 bg-red-50/40 dark:border-red-900/60 dark:bg-red-950/20"
                            : "border-zinc-200/80 bg-zinc-50/70 dark:border-zinc-800 dark:bg-zinc-950/60"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                dir="auto"
                                className="text-xs font-semibold text-zinc-900 dark:text-zinc-100"
                              >
                                {sub.title}
                              </span>
                              {unresolvedFileEdits.length > 0 && (
                                <span
                                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                                    hasSherifFileEdit
                                      ? "bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300"
                                      : "bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300"
                                  }`}
                                >
                                  {unresolvedFileEdits.length}{" "}
                                  {hasSherifFileEdit
                                    ? unresolvedFileEdits.length === 1
                                      ? "Edit by Sherif"
                                      : "Edits by Sherif"
                                    : unresolvedFileEdits.length === 1
                                      ? "Edit"
                                      : "Edits"}
                                </span>
                              )}
                            </div>

                            {sub.description && (
                              <div
                                dir="auto"
                                className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400"
                              >
                                <LinkifiedText text={sub.description} />
                              </div>
                            )}

                            <div className="flex flex-wrap items-center gap-2 pt-0.5">
                              {safeHref && (
                                <a
                                  href={safeHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="inline-flex max-w-full items-center gap-1.5 truncate rounded-lg border border-sky-200/80 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 transition-colors hover:bg-sky-100 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300"
                                  title={safeHref}
                                >
                                  <span className="truncate">
                                    🔗 {safeHref.replace(/^https?:\/\//i, "")}
                                  </span>
                                </a>
                              )}
                              {(sub.submittedByName || sub.submittedAt) && (
                                <span className="text-[10px] text-zinc-400">
                                  {sub.submittedByName ? `By ${sub.submittedByName}` : ""}
                                  {sub.submittedByName && sub.submittedAt ? " · " : ""}
                                  {sub.submittedAt ? formatCairoTimestamp(sub.submittedAt) : ""}
                                </span>
                              )}
                            </div>
                          </div>

                          {canManage && statusKey !== "completed" && (
                            <button
                              type="button"
                              disabled={submissionsBusy}
                              onClick={() => void handleDeleteSubmission(sub.id)}
                              className="shrink-0 rounded-lg p-1 text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40 cursor-pointer"
                              title="Remove submission"
                              aria-label="Remove submission"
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
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {submissionsList.length === 0 && (
                    <p className="py-1 text-xs text-zinc-400 dark:text-zinc-500">
                      {canManage
                        ? "No deliverables submitted yet. Add your finished work link(s) below."
                        : "No deliverables submitted yet."}
                    </p>
                  )}
                </div>

                {canManage && statusKey !== "completed" && (
                  <form
                    onSubmit={handleAddSubmission}
                    className="space-y-2 rounded-xl border border-violet-200/70 bg-violet-50/40 p-3 dark:border-violet-900/50 dark:bg-zinc-950/60"
                  >
                    <input
                      dir="auto"
                      value={newSubTitle}
                      onChange={(e) => setNewSubTitle(e.target.value)}
                      placeholder="+ Deliverable / File title (e.g. Reel V2 Final, Landing Page Figma)…"
                      className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-violet-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        value={newSubLink}
                        onChange={(e) => setNewSubLink(e.target.value)}
                        placeholder="File link URL (https://drive.google.com/…, optional)…"
                        className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[11px] text-zinc-700 placeholder:text-zinc-400 focus:border-violet-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                      />
                      <input
                        type="text"
                        dir="auto"
                        value={newSubDesc}
                        onChange={(e) => setNewSubDesc(e.target.value)}
                        placeholder="Notes / changes made (optional)…"
                        className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[11px] text-zinc-700 placeholder:text-zinc-400 focus:border-violet-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                      />
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={!newSubTitle.trim() || submissionsBusy}
                        className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-violet-700 disabled:opacity-50 cursor-pointer"
                      >
                        <span>+ Add Submission</span>
                      </button>
                    </div>
                  </form>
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
            onClick={() => setActiveTab(activeTab === "chat" ? "overview" : "chat")}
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
            <span>{activeTab === "chat" ? "Back to Overview" : "Open Chat"}</span>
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
