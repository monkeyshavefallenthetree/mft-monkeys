"use client";

import { useState } from "react";
import { doc, getDoc, serverTimestamp, type Firestore } from "firebase/firestore";
import type {
  WorkerCreateExceptionDraft,
  WorkerOwnTaskNextStatus,
  WorkerRequestType,
  WorkerUpdateOwnTaskStatusDraft,
} from "@/lib/server/workerAiTypes";
import { getTaskAssignerLabel, updateTask, type TaskRow } from "@/lib/worker/tasks";
import { submitException } from "@/lib/worker/exceptions";
import { notifyAdmins } from "@/lib/worker/adminNotifications";
import { toast } from "@/lib/worker/feedback";

const EXCEPTION_OPTIONS: Array<{ value: WorkerRequestType; label: string }> = [
  { value: "overtime", label: "Overtime (وقت إضافي)" },
  { value: "advance_late", label: "Late Permission (إذن تأخير مسبق)" },
  { value: "early_permission", label: "Early Leave (إذن انصراف مبكر)" },
  { value: "late", label: "Late Arrival Excuse (عذر تأخير)" },
  { value: "annual_leave", label: "Annual Leave (إجازة سنوية)" },
  { value: "unpaid_leave", label: "Unpaid Leave (إجازة بدون مرتب)" },
  { value: "sick_leave", label: "Sick Leave (إجازة مرضية)" },
  { value: "emergency_leave", label: "Emergency Leave (إجازة عارضة)" },
  { value: "advance_request", label: "Salary Advance (سلفة)" },
];

export interface WorkerTaskStatusActionCardProps {
  db: Firestore;
  uid: string;
  workerName: string;
  draft: WorkerUpdateOwnTaskStatusDraft;
  onOpenTask: (taskId: string) => void;
}

/**
 * Editable 1-click confirmation card for `update_own_task_status`.
 * Strictly allows ONLY `"in-progress"` or `"edit"` (AM Edit) — workers can NEVER mark `"completed"`.
 */
export function WorkerTaskStatusActionCard({
  db,
  uid,
  workerName,
  draft,
  onOpenTask,
}: WorkerTaskStatusActionCardProps) {
  const [nextStatus, setNextStatus] = useState<WorkerOwnTaskNextStatus>(draft.nextStatus);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleConfirm = async () => {
    if (busy || done) return;
    setBusy(true);
    setError(null);
    try {
      // Load current task to attach accurate AM assigner attribution on admin notification
      const snap = await getDoc(doc(db, "tasks", draft.taskId)).catch(() => null);
      const existingTask: TaskRow | null =
        snap && snap.exists() ? ({ id: snap.id, ...snap.data() } as TaskRow) : null;

      if (existingTask?.status === "completed") {
        setError("This task is already approved & completed by Sherif.");
        setBusy(false);
        return;
      }
      if (existingTask?.status === "pending-approval") {
        setError("This task is currently under Review by Sherif.");
        setBusy(false);
        return;
      }

      const actor = workerName || "Team Member";
      const finishedAtIso = new Date().toISOString();
      const patch =
        nextStatus === "edit"
          ? {
              status: "edit",
              finishedAt: serverTimestamp(),
              finishedByUid: uid,
              finishedByName: actor,
              submittedForEditAt: serverTimestamp(),
            }
          : { status: "in-progress", startedAt: serverTimestamp() };

      await updateTask(db, draft.taskId, patch);

      const assigner = getTaskAssignerLabel(existingTask);
      const assignerEmail = existingTask?.assignedByEmail || existingTask?.createdByEmail || null;
      const title = existingTask?.title || draft.taskTitle;

      void notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "task",
        eventType: nextStatus === "edit" ? "task_submitted_edit" : "task_started",
        title:
          nextStatus === "edit"
            ? `Submitted to AM Edit: ${title}`
            : `Task Started: ${title}`,
        body:
          nextStatus === "edit"
            ? `${actor} finished "${title}" and submitted it to AM Edit${assigner ? ` · Assigned by ${assigner}` : ""}.`
            : `${actor} started working on "${title}"${existingTask?.projectName ? ` (${existingTask.projectName})` : ""}${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(draft.taskId)}`,
        actorUid: uid,
        actorName: actor,
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: draft.taskId,
        projectId: existingTask?.projectId,
        taskStage: nextStatus,
        workerNames: [actor],
        finishedAtIso: nextStatus === "edit" ? finishedAtIso : undefined,
      });

      setDone(true);
      toast.success(
        nextStatus === "edit" ? "Submitted to AM Edit" : "Task started",
        { description: title },
      );
    } catch {
      setError("Could not update task status. Make sure you are assigned to this task.");
      toast.error("Could not update task status");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`rounded-2xl border p-3.5 space-y-2.5 transition-colors ${
        done
          ? "border-emerald-200 bg-emerald-50/50 dark:border-emerald-900/60 dark:bg-emerald-950/25"
          : "border-zinc-200/90 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900/90"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-zinc-800 dark:text-zinc-100">
          <svg className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
          </svg>
          <span>Update Task Status</span>
        </span>
        <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-300">
          Own Task Only
        </span>
      </div>

      <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950/60">
        <p dir="auto" className="text-xs font-bold text-zinc-900 dark:text-zinc-100">
          {draft.taskTitle}
        </p>
        {draft.projectName && (
          <p className="mt-0.5 text-[10px] font-medium text-zinc-500 dark:text-zinc-400">
            {draft.projectName}
          </p>
        )}
      </div>

      <div>
        <label className="mb-1 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
          Target Stage (Sherif approves completion)
        </label>
        <div className="grid grid-cols-2 gap-1.5">
          {(
            [
              { value: "in-progress", label: "In Progress (بدء)" },
              { value: "edit", label: "AM Edit (تسليم)" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              disabled={done || busy}
              onClick={() => setNextStatus(opt.value)}
              className={`rounded-xl border px-2.5 py-1.5 text-[11px] font-bold transition cursor-pointer disabled:opacity-65 ${
                nextStatus === opt.value
                  ? "border-red-500 bg-red-50 text-red-700 dark:border-red-500 dark:bg-red-950/50 dark:text-red-300"
                  : "border-zinc-200 bg-zinc-50 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {error && <p className="text-[11px] font-semibold text-red-600 dark:text-red-400">{error}</p>}

      {done ? (
        <button
          type="button"
          onClick={() => onOpenTask(draft.taskId)}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 cursor-pointer"
        >
          <span>Updated ✓ · Open Task →</span>
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleConfirm()}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-zinc-900 px-3 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-red-600 disabled:opacity-60 dark:bg-red-600 dark:hover:bg-red-700 cursor-pointer"
        >
          <span>
            {busy
              ? "Updating…"
              : nextStatus === "edit"
                ? "Submit to AM Edit"
                : "Start Task"}
          </span>
        </button>
      )}
    </div>
  );
}

export interface WorkerExceptionRequestCardProps {
  db: Firestore;
  uid: string;
  workerName: string;
  workerEmail: string;
  draft: WorkerCreateExceptionDraft;
  onViewRequests: () => void;
}

/**
 * Editable 1-click confirmation card for `create_exception_request`.
 * Strictly executes via `submitException(...)` with `workerId: uid` and `status: "pending"`.
 */
export function WorkerExceptionRequestCard({
  db,
  uid,
  workerName,
  workerEmail,
  draft,
  onViewRequests,
}: WorkerExceptionRequestCardProps) {
  const [exceptionType, setExceptionType] = useState<WorkerRequestType>(draft.exceptionType);
  const [date, setDate] = useState(draft.date);
  const [endDate, setEndDate] = useState(draft.endDate || "");
  const [minutes, setMinutes] = useState(String(draft.requestedMinutes ?? 60));
  const [leaveDays, setLeaveDays] = useState(String(draft.leaveDays ?? 1));
  const [amount, setAmount] = useState(draft.amount ? String(draft.amount) : "");
  const [reason, setReason] = useState(draft.reason || "");
  const [busy, setBusy] = useState(false);
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isMinuteType =
    exceptionType === "overtime" ||
    exceptionType === "advance_late" ||
    exceptionType === "early_permission" ||
    exceptionType === "late";
  const isLeaveType =
    exceptionType === "annual_leave" ||
    exceptionType === "unpaid_leave" ||
    exceptionType === "sick_leave" ||
    exceptionType === "emergency_leave";
  const isAdvance = exceptionType === "advance_request";

  const handleSubmit = async () => {
    if (busy || submittedId) return;
    const cleanReason = reason.trim();
    if (cleanReason.length < 3) {
      setError("Please enter a short reason before submitting (at least 3 characters).");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setError("Please select a valid Cairo date.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const parsedMins = isMinuteType ? Math.min(480, Math.max(15, Math.round(Number(minutes) || 60))) : null;
      const parsedDays = isLeaveType ? Math.min(30, Math.max(0.5, Number(leaveDays) || 1)) : null;
      const parsedAmount = isAdvance && Number(amount) > 0 ? Math.min(100_000, Math.round(Number(amount))) : null;

      const id = await submitException(db, {
        workerId: uid,
        workerName: workerName || "Team Member",
        workerEmail: workerEmail || "",
        type: exceptionType,
        lateMinutes: parsedMins,
        exceptionDate: date,
        endDate: isLeaveType && endDate && endDate >= date ? endDate : null,
        reason: cleanReason,
        supportingEvidence: null,
        requestedAmount: parsedAmount,
        leaveDays: parsedDays,
      });

      setSubmittedId(id);
      toast.success("Request submitted for HR approval", {
        description: `${exceptionType.replace(/_/g, " ")} · ${date}`,
      });
    } catch {
      setError("Could not submit request. Check your connection and try again.");
      toast.error("Could not submit request");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`rounded-2xl border p-3.5 space-y-2.5 transition-colors ${
        submittedId
          ? "border-emerald-200 bg-emerald-50/50 dark:border-emerald-900/60 dark:bg-emerald-950/25"
          : "border-zinc-200/90 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900/90"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-zinc-800 dark:text-zinc-100">
          <svg className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
          </svg>
          <span>Submit HR / Exception Request</span>
        </span>
        <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
          Pending HR Approval
        </span>
      </div>

      <div>
        <label className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
          Request Type
        </label>
        <select
          disabled={Boolean(submittedId) || busy}
          value={exceptionType}
          onChange={(e) => setExceptionType(e.target.value as WorkerRequestType)}
          className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
        >
          {EXCEPTION_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
            Date (Cairo)
          </label>
          <input
            type="date"
            disabled={Boolean(submittedId) || busy}
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 font-mono text-[11px] text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
          />
        </div>

        {isMinuteType && (
          <div>
            <label className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
              Minutes
            </label>
            <input
              type="number"
              min={15}
              max={480}
              step={15}
              disabled={Boolean(submittedId) || busy}
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
              className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 font-mono text-[11px] text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
            />
          </div>
        )}

        {isLeaveType && (
          <div>
            <label className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
              Leave Days
            </label>
            <input
              type="number"
              min={0.5}
              max={30}
              step={0.5}
              disabled={Boolean(submittedId) || busy}
              value={leaveDays}
              onChange={(e) => setLeaveDays(e.target.value)}
              className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 font-mono text-[11px] text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
            />
          </div>
        )}

        {isAdvance && (
          <div>
            <label className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
              Amount (EGP)
            </label>
            <input
              type="number"
              min={1}
              max={100000}
              disabled={Boolean(submittedId) || busy}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="e.g. 1500"
              className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 font-mono text-[11px] text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
            />
          </div>
        )}
      </div>

      {isLeaveType && Number(leaveDays) > 1 && (
        <div>
          <label className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
            End Date (Optional)
          </label>
          <input
            type="date"
            disabled={Boolean(submittedId) || busy}
            value={endDate}
            min={date}
            onChange={(e) => setEndDate(e.target.value)}
            className="w-full rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 font-mono text-[11px] text-zinc-800 focus:border-red-500 focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
          />
        </div>
      )}

      <div>
        <label className="mb-0.5 block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
          Reason / السبب
        </label>
        <textarea
          rows={2}
          dir="auto"
          disabled={Boolean(submittedId) || busy}
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
            setError(null);
          }}
          placeholder="Write a brief reason for HR review…"
          className="w-full resize-none rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-[11px] text-zinc-800 focus:border-red-500 focus:bg-white focus:outline-none disabled:opacity-70 dark:border-zinc-700/80 dark:bg-zinc-950/70 dark:text-zinc-100"
        />
      </div>

      {error && <p className="text-[11px] font-semibold text-red-600 dark:text-red-400">{error}</p>}

      {submittedId ? (
        <button
          type="button"
          onClick={onViewRequests}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 cursor-pointer"
        >
          <span>Submitted ✓ · View Requests →</span>
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleSubmit()}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-red-600 px-3 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-red-700 disabled:opacity-60 cursor-pointer"
        >
          <span>{busy ? "Submitting…" : "Submit Request"}</span>
        </button>
      )}
    </div>
  );
}
