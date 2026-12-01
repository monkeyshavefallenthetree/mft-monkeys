"use client";

import { useState } from "react";
import {
  getTaskAssignerLabel,
  getTaskBriefItems,
  getUnresolvedSherifEdits,
  sanitizeSubmissions,
  type ProjectRow,
  type TaskRow,
} from "@/lib/worker/tasks";
import {
  getProjectAccent,
  getTaskDueStatus,
  normalizeTaskPriority,
  normalizeTaskStatus,
  parseTaskDueDate,
  resolveProjectName,
} from "@/lib/worker/taskFilters";

interface Props {
  tasks: TaskRow[];
  projects?: ProjectRow[];
  /** When true, render a clean 4-column active Kanban (Completed moves to the Archive bar underneath). */
  hideCompletedColumn?: boolean;
  canManageTask?: (task: TaskRow) => boolean;
  resolveAssigneeDisplay?: (task: TaskRow) => string;
  unreadChatByTaskId?: Record<string, number>;
  onSelectTask: (task: TaskRow) => void;
  onStartTask: (taskId: string) => Promise<void>;
  onSubmitApproval: (taskId: string) => Promise<void>;
  onUndoSubmission?: (taskId: string) => Promise<void>;
}

const COLUMNS = [
  {
    id: "assigned",
    label: "Assigned",
    topBar: "bg-sky-500",
    dot: "bg-sky-500",
    countCls: "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300",
    workerDropAllowed: false,
  },
  {
    id: "in-progress",
    label: "In Progress",
    topBar: "bg-blue-500",
    dot: "bg-blue-500",
    countCls: "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300",
    workerDropAllowed: true,
  },
  {
    id: "edit",
    label: "AM Edit",
    topBar: "bg-violet-500",
    dot: "bg-violet-500",
    countCls: "bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
    workerDropAllowed: true,
  },
  {
    id: "pending-approval",
    label: "Review by Sherif",
    topBar: "bg-amber-500",
    dot: "bg-amber-500",
    countCls: "bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300",
    workerDropAllowed: false,
  },
  {
    id: "completed",
    label: "Completed",
    topBar: "bg-emerald-500",
    dot: "bg-emerald-500",
    countCls: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
    workerDropAllowed: false,
  },
] as const;

const PRIORITY_STYLES: Record<
  "urgent" | "high" | "medium" | "low",
  { label: string; dot: string; cls: string }
> = {
  urgent: {
    label: "Urgent",
    dot: "bg-red-500",
    cls: "border-red-200/80 bg-red-50/80 text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300",
  },
  high: {
    label: "High",
    dot: "bg-orange-500",
    cls: "border-orange-200/80 bg-orange-50/80 text-orange-700 dark:border-orange-900/60 dark:bg-orange-950/50 dark:text-orange-300",
  },
  medium: {
    label: "Medium",
    dot: "bg-sky-500",
    cls: "border-sky-200/80 bg-sky-50/80 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300",
  },
  low: {
    label: "Low",
    dot: "bg-zinc-400",
    cls: "border-zinc-200/80 bg-zinc-100/80 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300",
  },
};

function formatStartShort(val: unknown): string | null {
  const d = parseTaskDueDate(val);
  if (!d) return null;
  return d.toLocaleDateString("en-US", {
    timeZone: "Africa/Cairo",
    month: "short",
    day: "numeric",
  });
}

export default function TaskBoardView({
  tasks,
  projects = [],
  hideCompletedColumn = false,
  canManageTask,
  resolveAssigneeDisplay,
  unreadChatByTaskId,
  onSelectTask,
  onStartTask,
  onSubmitApproval,
  onUndoSubmission,
}: Props) {
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<string | null>(null);
  const visibleColumns = hideCompletedColumn
    ? COLUMNS.filter((c) => c.id !== "completed")
    : COLUMNS;

  const runAction = async (taskId: string, fn: () => Promise<void>) => {
    if (busyTaskId) return;
    setBusyTaskId(taskId);
    try {
      await fn();
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDropOnColumn = (targetColId: (typeof COLUMNS)[number]["id"]) => {
    const taskId = draggingId;
    setDraggingId(null);
    setDragOverCol(null);
    if (!taskId) return;
    const task = tasks.find((x) => x.id === taskId);
    if (!task) return;
    if (canManageTask && !canManageTask(task)) return;

    const cur = normalizeTaskStatus(task.status);
    if (cur === targetColId) return;
    // Workers NEVER drag into "completed" or "pending-approval"
    if (targetColId === "completed" || targetColId === "pending-approval") return;

    if (cur === "assigned" && targetColId === "in-progress") {
      void runAction(task.id, () => onStartTask(task.id));
    } else if (cur === "in-progress" && targetColId === "edit") {
      void runAction(task.id, () => onSubmitApproval(task.id));
    } else if (cur === "edit" && targetColId === "in-progress" && onUndoSubmission) {
      void runAction(task.id, () => onUndoSubmission(task.id));
    }
  };

  return (
    <div
      className={`grid grid-cols-1 gap-3.5 md:grid-cols-2 ${
        visibleColumns.length === 4 ? "xl:grid-cols-4" : "xl:grid-cols-5"
      }`}
    >
      {visibleColumns.map((col) => {
        const colTasks = tasks.filter((t) => normalizeTaskStatus(t.status) === col.id);
        const isDropTarget = dragOverCol === col.id && col.workerDropAllowed;

        return (
          <section
            key={col.id}
            aria-label={`${col.label} column (${colTasks.length})`}
            onDragOver={(e) => {
              if (!col.workerDropAllowed || !draggingId) return;
              e.preventDefault();
              if (dragOverCol !== col.id) setDragOverCol(col.id);
            }}
            onDragLeave={() => {
              if (dragOverCol === col.id) setDragOverCol(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              handleDropOnColumn(col.id);
            }}
            className={`flex min-h-[420px] flex-col overflow-hidden rounded-2xl border transition-colors ${
              isDropTarget
                ? "border-red-400 bg-red-50/40 dark:border-red-500/70 dark:bg-red-950/20"
                : "border-zinc-200/85 bg-zinc-50/75 dark:border-zinc-800/85 dark:bg-zinc-900/45"
            }`}
          >
            {/* Top accent hairline */}
            <div className={`h-0.5 w-full ${col.topBar}`} aria-hidden />

            {/* Column Header */}
            <div className="flex items-center justify-between px-3 py-3">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className={`h-2 w-2 shrink-0 rounded-full ${col.dot}`} aria-hidden />
                <h3 className="truncate text-xs font-semibold tracking-tight text-zinc-800 dark:text-zinc-100">
                  {col.label}
                </h3>
              </div>
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${col.countCls}`}
              >
                {colTasks.length}
              </span>
            </div>

            {/* Cards Stack */}
            <div className="flex-1 space-y-2.5 overflow-y-auto px-2.5 pb-3.5">
              {colTasks.length === 0 ? (
                <div className="flex h-36 flex-col items-center justify-center rounded-xl border border-dashed border-zinc-200/90 bg-white/40 p-4 text-center dark:border-zinc-800 dark:bg-zinc-950/20">
                  <svg
                    className="mb-1.5 h-5 w-5 text-zinc-300 dark:text-zinc-700"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    aria-hidden
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"
                    />
                  </svg>
                  <p className="text-[11px] font-medium text-zinc-400 dark:text-zinc-500">
                    No tasks in {col.label.toLowerCase()}
                  </p>
                </div>
              ) : (
                colTasks.map((t) => {
                  const statusKey = normalizeTaskStatus(t.status);
                  const prKey = normalizeTaskPriority(t.priority);
                  const pr = PRIORITY_STYLES[prKey];
                  const due = getTaskDueStatus(t);
                  const startLabel = formatStartShort(t.startDate);
                  const sherifEdits = getUnresolvedSherifEdits(t);
                  const hasSherifEdits =
                    statusKey === "edit" && (t.returnedBySherif === true || sherifEdits.length > 0);
                  const isLegacyRevision =
                    (statusKey === "in-progress" || statusKey === "edit") &&
                    !hasSherifEdits &&
                    Boolean(t.rejectionReason);
                  const canManage = canManageTask ? canManageTask(t) : false;
                  const canDrag =
                    canManage &&
                    (statusKey === "assigned" || statusKey === "in-progress" || statusKey === "edit");
                  const unreadCount = unreadChatByTaskId?.[t.id] ?? 0;

                  const projName = t.projectId
                    ? resolveProjectName(t.projectId, projects, t.projectName)
                    : t.projectName?.trim() || "";
                  const projAccent = getProjectAccent(t.projectId);

                  const briefItems = getTaskBriefItems(t);
                  const submissions = sanitizeSubmissions(t.submissions);

                  const assigneeLabel = resolveAssigneeDisplay
                    ? resolveAssigneeDisplay(t)
                    : t.assignedWorkerName && t.assignedWorkerName.toLowerCase() !== "unassigned"
                      ? t.assignedWorkerName
                      : "Unassigned";
                  const isUnassigned = assigneeLabel === "Unassigned";
                  const isBusy = busyTaskId === t.id;

                  return (
                    <article
                      key={t.id}
                      draggable={canDrag}
                      onDragStart={() => {
                        if (canDrag) setDraggingId(t.id);
                      }}
                      onDragEnd={() => {
                        setDraggingId(null);
                        setDragOverCol(null);
                      }}
                      onClick={() => onSelectTask(t)}
                      className={`group relative cursor-pointer rounded-2xl border bg-white p-3 shadow-xs transition-all duration-150 hover:-translate-y-0.5 hover:shadow-md dark:bg-zinc-900 ${
                        hasSherifEdits
                          ? "border-red-300/90 ring-1 ring-red-500/20 dark:border-red-800/80"
                          : "border-zinc-200/85 hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700"
                      }`}
                    >
                      {/* Top Meta Row */}
                      <div className="mb-2 flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {projName ? (
                            <span
                              dir="auto"
                              className={`inline-flex max-w-[115px] items-center gap-1 truncate rounded-lg border px-1.5 py-0.5 text-[10px] font-semibold ${projAccent.pill}`}
                              title={projName}
                            >
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${projAccent.dot}`}
                                aria-hidden
                              />
                              <span className="truncate">{projName}</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-lg border border-zinc-200/70 bg-zinc-50 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-800/60 dark:text-zinc-400">
                              General
                            </span>
                          )}

                          {unreadCount > 0 && (
                            <span
                              className="inline-flex items-center gap-1 rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-semibold text-white tabular-nums"
                              title={`${unreadCount} unread chat message${unreadCount === 1 ? "" : "s"}`}
                            >
                              {unreadCount}
                            </span>
                          )}
                        </div>

                        <span
                          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${pr.cls}`}
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${pr.dot}`} aria-hidden />
                          {pr.label}
                        </span>
                      </div>

                      {/* Title */}
                      <h4
                        dir="auto"
                        className="line-clamp-2 text-[13px] font-semibold leading-snug text-zinc-900 transition-colors group-hover:text-red-600 dark:text-zinc-50 dark:group-hover:text-red-400"
                      >
                        {t.title || "Untitled Task"}
                      </h4>

                      {/* Prominent Edits by Sherif Banner */}
                      {hasSherifEdits && (
                        <div className="mt-2 rounded-xl border border-red-200 bg-red-50/90 px-2.5 py-1.5 text-[10.5px] text-red-900 dark:border-red-900/70 dark:bg-red-950/45 dark:text-red-200">
                          <p className="font-bold flex items-center gap-1">
                            <span className="h-1.5 w-1.5 rounded-full bg-red-600 animate-pulse" />
                            <span>
                              Edits by Sherif{sherifEdits.length > 0 ? ` (${sherifEdits.length})` : ""}
                            </span>
                          </p>
                          {sherifEdits[0] ? (
                            <p dir="auto" className="mt-0.5 line-clamp-2 text-[10px] text-red-800/90 dark:text-red-300">
                              📄 {sherifEdits[0].fileName}: {sherifEdits[0].notes}
                            </p>
                          ) : t.rejectionReason ? (
                            <p dir="auto" className="mt-0.5 line-clamp-2 text-[10px] text-red-800/90 dark:text-red-300">
                              {String(t.rejectionReason)}
                            </p>
                          ) : null}
                        </div>
                      )}

                      {/* Legacy Revision Requested Callout */}
                      {isLegacyRevision && (
                        <div className="mt-2 flex items-start gap-1.5 rounded-xl border border-amber-200/90 bg-amber-50/80 px-2.5 py-1.5 text-[10.5px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                          <p dir="auto" className="min-w-0 line-clamp-2 leading-relaxed">
                            <span className="font-semibold">Edits requested:</span>{" "}
                            {String(t.rejectionReason)}
                          </p>
                        </div>
                      )}

                      {/* Brief & Strategy + Submissions Micro-Chips */}
                      {(briefItems.length > 0 || submissions.length > 0) && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px]">
                          {briefItems.length > 0 && (
                            <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                              Brief: {briefItems.length}
                            </span>
                          )}
                          {submissions.length > 0 && (
                            <span className="rounded-md bg-sky-50 px-1.5 py-0.5 font-semibold text-sky-700 dark:bg-sky-950/50 dark:text-sky-300">
                              Files: {submissions.length}
                            </span>
                          )}
                        </div>
                      )}

                      {/* Assignee & Dates */}
                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
                        <span className="inline-flex max-w-[125px] items-center gap-1 truncate">
                          {isUnassigned ? (
                            <span className="rounded-md bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                              Unassigned
                            </span>
                          ) : (
                            <span className="truncate font-medium text-zinc-700 dark:text-zinc-300">
                              {assigneeLabel}
                            </span>
                          )}
                        </span>

                        {due.hasDue ? (
                          <span
                            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                              due.tone === "overdue"
                                ? "bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300"
                                : due.tone === "today"
                                  ? "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300"
                                  : due.tone === "soon"
                                    ? "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
                                    : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                            }`}
                            title={`Due ${due.shortDate}`}
                          >
                            {due.badgeLabel}
                          </span>
                        ) : startLabel ? (
                          <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                            {startLabel}
                          </span>
                        ) : null}
                      </div>

                      {/* Account & Assigner Attribution */}
                      {(() => {
                        const assignerLabel = getTaskAssignerLabel(t);
                        if (!assignerLabel && !t.accountName) return null;
                        return (
                          <div className="mt-2 flex flex-wrap items-center gap-1 text-[10px] text-zinc-500 dark:text-zinc-400">
                            {t.accountName && (
                              <span
                                dir="auto"
                                className="inline-flex max-w-[110px] items-center truncate rounded-md border border-indigo-200/80 bg-indigo-50/75 px-1.5 py-0.5 font-semibold text-indigo-700 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
                              >
                                {t.accountName}
                              </span>
                            )}
                            {assignerLabel && (
                              <span className="truncate rounded-md border border-zinc-200/75 bg-zinc-50/80 px-1.5 py-0.5 font-medium text-zinc-600 dark:border-zinc-800 dark:bg-zinc-800/60 dark:text-zinc-300">
                                AM: {assignerLabel}
                              </span>
                            )}
                          </div>
                        );
                      })()}

                      {/* Footer Inline Action */}
                      <div
                        className="mt-2.5 flex items-center justify-between border-t border-zinc-100 pt-2 dark:border-zinc-800/80"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="truncate text-[10px] font-medium capitalize text-zinc-400 dark:text-zinc-500">
                          {t.department ? t.department.replace(/-/g, " ") : "General"}
                        </span>

                        {canManage ? (
                          <div className="flex items-center gap-1">
                            {statusKey === "assigned" && !isUnassigned && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void runAction(t.id, () => onStartTask(t.id))}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2 py-1 text-[10.5px] font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-60 cursor-pointer"
                              >
                                <span>Start</span>
                              </button>
                            )}

                            {statusKey === "in-progress" && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void runAction(t.id, () => onSubmitApproval(t.id))}
                                className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2 py-1 text-[10.5px] font-semibold text-white transition hover:bg-violet-700 disabled:opacity-60 cursor-pointer"
                              >
                                <span>To AM Edit</span>
                              </button>
                            )}

                            {statusKey === "edit" && (
                              <>
                                {hasSherifEdits ? (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void runAction(t.id, () => onSubmitApproval(t.id))}
                                    className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-2 py-1 text-[10.5px] font-semibold text-white transition hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                                  >
                                    <span>Resubmit</span>
                                  </button>
                                ) : onUndoSubmission ? (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void runAction(t.id, () => onUndoSubmission(t.id))}
                                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[10.5px] font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
                                  >
                                    <span>Undo</span>
                                  </button>
                                ) : null}
                              </>
                            )}

                            {statusKey === "pending-approval" && (
                              <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                                Sherif Review
                              </span>
                            )}

                            {statusKey === "completed" && (
                              <span className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                                ✓ By Sherif
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="rounded-md border border-zinc-200/80 bg-zinc-50 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-800/80 dark:text-zinc-400">
                            View only
                          </span>
                        )}
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
