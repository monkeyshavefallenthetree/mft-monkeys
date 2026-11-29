"use client";

import { useState } from "react";
import { getTaskAssignerLabel, type ProjectRow, type TaskRow } from "@/lib/worker/tasks";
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
    label: "To Do",
    topBar: "bg-sky-500",
    dot: "bg-sky-500",
    countCls: "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300",
  },
  {
    id: "in-progress",
    label: "In Progress",
    topBar: "bg-amber-500",
    dot: "bg-amber-500",
    countCls: "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300",
  },
  {
    id: "pending-approval",
    label: "In Review",
    topBar: "bg-violet-500",
    dot: "bg-violet-500",
    countCls: "bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
  },
  {
    id: "completed",
    label: "Completed",
    topBar: "bg-emerald-500",
    dot: "bg-emerald-500",
    countCls: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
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
  canManageTask,
  resolveAssigneeDisplay,
  unreadChatByTaskId,
  onSelectTask,
  onStartTask,
  onSubmitApproval,
  onUndoSubmission,
}: Props) {
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  const runAction = async (taskId: string, fn: () => Promise<void>) => {
    if (busyTaskId) return;
    setBusyTaskId(taskId);
    try {
      await fn();
    } finally {
      setBusyTaskId(null);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
      {COLUMNS.map((col) => {
        const colTasks = tasks.filter((t) => normalizeTaskStatus(t.status) === col.id);

        return (
          <section
            key={col.id}
            aria-label={`${col.label} column (${colTasks.length})`}
            className="flex min-h-[420px] flex-col overflow-hidden rounded-2xl border border-zinc-200/85 bg-zinc-50/75 dark:border-zinc-800/85 dark:bg-zinc-900/45"
          >
            {/* Top accent hairline */}
            <div className={`h-0.5 w-full ${col.topBar}`} aria-hidden />

            {/* Column Header */}
            <div className="flex items-center justify-between px-3.5 py-3">
              <div className="flex items-center gap-2">
                <span className={`h-2 w-2 rounded-full ${col.dot}`} aria-hidden />
                <h3 className="text-xs font-semibold tracking-tight text-zinc-800 dark:text-zinc-100">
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
            <div className="flex-1 space-y-2.5 overflow-y-auto px-3 pb-3.5">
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
                  <p className="text-xs font-medium text-zinc-400 dark:text-zinc-500">
                    No tasks in {col.label.toLowerCase()}
                  </p>
                </div>
              ) : (
                colTasks.map((t) => {
                  const prKey = normalizeTaskPriority(t.priority);
                  const pr = PRIORITY_STYLES[prKey];
                  const due = getTaskDueStatus(t);
                  const startLabel = formatStartShort(t.startDate);
                  const isRejected =
                    normalizeTaskStatus(t.status) === "in-progress" && Boolean(t.rejectionReason);
                  const canManage = canManageTask ? canManageTask(t) : false;
                  const unreadCount = unreadChatByTaskId?.[t.id] ?? 0;

                  const projName = t.projectId
                    ? resolveProjectName(t.projectId, projects, t.projectName)
                    : t.projectName?.trim() || "";
                  const projAccent = getProjectAccent(t.projectId);

                  const subtasks = Array.isArray(t.subtasks) ? t.subtasks : [];
                  const doneSubtasks = subtasks.filter((s) => s.completed).length;
                  const subPct =
                    subtasks.length > 0 ? Math.round((doneSubtasks / subtasks.length) * 100) : 0;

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
                      onClick={() => onSelectTask(t)}
                      className="group relative cursor-pointer rounded-2xl border border-zinc-200/85 bg-white p-3.5 shadow-xs transition-all duration-150 hover:-translate-y-0.5 hover:border-zinc-300 hover:shadow-md dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700"
                    >
                      {/* Top Meta Row: Project Tag + Priority + Unread Chat */}
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {projName ? (
                            <span
                              dir="auto"
                              className={`inline-flex max-w-[140px] items-center gap-1.5 truncate rounded-lg border px-2 py-0.5 text-[10px] font-semibold ${projAccent.pill}`}
                              title={projName}
                            >
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${projAccent.dot}`}
                                aria-hidden
                              />
                              <span className="truncate">{projName}</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-lg border border-zinc-200/70 bg-zinc-50 px-2 py-0.5 text-[10px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-800/60 dark:text-zinc-400">
                              General
                            </span>
                          )}

                          {unreadCount > 0 && (
                            <span
                              className="inline-flex items-center gap-1 rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-semibold text-white tabular-nums"
                              title={`${unreadCount} unread chat message${unreadCount === 1 ? "" : "s"}`}
                            >
                              <svg
                                className="h-2.5 w-2.5"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                                strokeWidth={2}
                                aria-hidden
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  d="M8 10h.01M12 10h.01M16 10h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                                />
                              </svg>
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
                        className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-zinc-900 transition-colors group-hover:text-red-600 dark:text-zinc-50 dark:group-hover:text-red-400"
                      >
                        {t.title || "Untitled Task"}
                      </h4>

                      {/* Revision Requested Callout */}
                      {isRejected && (
                        <div className="mt-2.5 flex items-start gap-1.5 rounded-xl border border-amber-200/90 bg-amber-50/80 px-2.5 py-2 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                          <svg
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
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
                          <p dir="auto" className="min-w-0 line-clamp-2 leading-relaxed">
                            <span className="font-semibold">Changes requested:</span>{" "}
                            {String(t.rejectionReason)}
                          </p>
                        </div>
                      )}

                      {/* Subtask Micro-Bar */}
                      {subtasks.length > 0 && (
                        <div className="mt-2.5 flex items-center gap-2">
                          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                            <div
                              className={`h-full rounded-full transition-all duration-300 ${
                                doneSubtasks === subtasks.length
                                  ? "bg-emerald-500"
                                  : "bg-red-500 dark:bg-red-500"
                              }`}
                              style={{ width: `${subPct}%` }}
                            />
                          </div>
                          <span className="shrink-0 text-[10px] font-medium text-zinc-500 tabular-nums dark:text-zinc-400">
                            {doneSubtasks}/{subtasks.length} subtasks
                          </span>
                        </div>
                      )}

                      {/* Assignee & Dates */}
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                        <span className="inline-flex max-w-[145px] items-center gap-1.5 truncate">
                          <svg
                            className="h-3.5 w-3.5 shrink-0 text-zinc-400 dark:text-zinc-500"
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

                        <div className="flex items-center gap-1.5">
                          {startLabel && !due.hasDue && (
                            <span className="inline-flex items-center gap-1 rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-400">
                              Start {startLabel}
                            </span>
                          )}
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
                                  d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z"
                                />
                              </svg>
                              {due.badgeLabel}
                            </span>
                          ) : !startLabel ? (
                            <span className="text-[10px] text-zinc-400 dark:text-zinc-500">
                              No deadline
                            </span>
                          ) : null}
                        </div>
                      </div>

                      {/* Subtle Account & Assigner Attribution */}
                      {(() => {
                        const assignerLabel = getTaskAssignerLabel(t);
                        if (!assignerLabel && !t.accountName) return null;
                        return (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-500 dark:text-zinc-400">
                            {t.accountName && (
                              <span
                                dir="auto"
                                className="inline-flex max-w-[125px] items-center truncate rounded-md border border-indigo-200/80 bg-indigo-50/75 px-1.5 py-0.5 font-semibold text-indigo-700 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
                                title={`Account: ${t.accountName}`}
                              >
                                Account: {t.accountName}
                              </span>
                            )}
                            {assignerLabel && (
                              <span className="truncate rounded-md border border-zinc-200/75 bg-zinc-50/80 px-1.5 py-0.5 font-medium text-zinc-600 dark:border-zinc-800 dark:bg-zinc-800/60 dark:text-zinc-300">
                                Assigned by {assignerLabel}
                              </span>
                            )}
                          </div>
                        );
                      })()}

                      {/* Footer Inline Action (Strictly Assigned-Only / Admin / AM) */}
                      <div
                        className="mt-3 flex items-center justify-between border-t border-zinc-100 pt-2.5 dark:border-zinc-800/80"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="text-[10px] font-medium capitalize text-zinc-400 dark:text-zinc-500">
                          {t.department ? t.department.replace(/-/g, " ") : "General"}
                        </span>

                        {canManage ? (
                          <div className="flex items-center gap-1.5">
                            {normalizeTaskStatus(t.status) === "assigned" && !isUnassigned && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void runAction(t.id, () => onStartTask(t.id))}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-all hover:bg-emerald-700 active:scale-[0.98] disabled:opacity-60 cursor-pointer"
                              >
                                {isBusy ? (
                                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
                                ) : (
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
                                      d="M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.348a1.125 1.125 0 010 1.971l-11.54 6.347a1.125 1.125 0 01-1.667-.985V5.653z"
                                    />
                                  </svg>
                                )}
                                <span>Start</span>
                              </button>
                            )}

                            {normalizeTaskStatus(t.status) === "in-progress" && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void runAction(t.id, () => onSubmitApproval(t.id))}
                                className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-all hover:bg-violet-700 active:scale-[0.98] disabled:opacity-60 cursor-pointer"
                              >
                                {isBusy ? (
                                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
                                ) : (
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
                                      d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                                    />
                                  </svg>
                                )}
                                <span>Submit</span>
                              </button>
                            )}

                            {normalizeTaskStatus(t.status) === "pending-approval" &&
                              onUndoSubmission && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void runAction(t.id, () => onUndoSubmission(t.id))
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 disabled:opacity-60 cursor-pointer"
                                  title="Revert task back to In Progress"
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
                                      d="M9 15L3 9m0 0l6-6M3 9h12a6 6 0 010 12h-3"
                                    />
                                  </svg>
                                  <span>Undo</span>
                                </button>
                              )}

                            {normalizeTaskStatus(t.status) === "completed" && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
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
                                Approved
                              </span>
                            )}
                          </div>
                        ) : (
                          <span
                            className="inline-flex items-center gap-1 rounded-md border border-zinc-200/80 bg-zinc-50 px-2 py-0.5 text-[10px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-800/80 dark:text-zinc-400"
                            title="View Only — You must be assigned to edit this task"
                          >
                            <svg
                              className="h-3 w-3"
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
                            <span>View only</span>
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
