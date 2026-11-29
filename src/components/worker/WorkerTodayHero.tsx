"use client";

import { formatCairoTime } from "@/lib/worker/cairoTime";
import { formatSessionDuration } from "@/lib/worker/format";
import { formatCairoDateHeading, formatShortHoursHm } from "@/lib/worker/weeklyHours";

export interface WorkerTodayHeroStats {
  dueToday: number;
  overdue: number;
  inReview: number;
  activeProjects: number;
  completed: number;
  pending: number;
  total: number;
}

export interface WorkerTodayHeroProps {
  greeting: string;
  firstName: string;
  nowMs: number;
  onShift: boolean;
  todayCompletedSession: boolean;
  shiftBusy: boolean;
  durationMs: number;
  remainingMs: number;
  shiftPct: number;
  shiftLimitAtMs: number;
  standardHours: number;
  approvedOvertimeMinutes: number;
  pendingOvertimeMinutes: number;
  /** True ONLY when onShift && remainingMs > 15m && (due <= 10m OR idle). */
  canConfirmCheckInNow: boolean;
  showCheckInStatus: boolean;
  msUntilCheckInEnd: number;
  todayHolidayName?: string | null;
  isTodayWeekend: boolean;
  remainingPermCount: number;
  maxPermCount: number;
  remainingPermMinutes: number;
  isApprovedWorker: boolean;
  stats: WorkerTodayHeroStats;
  onClockIn: () => void;
  onClockOut: () => void;
  onOpenTimeTab: () => void;
  onConfirmCheckIn: () => void;
  onRequestOvertime: () => void;
  onRequestPermissionOrLeave: () => void;
  onLogExpense: () => void;
  onOpenPushSetup: () => void;
  onOpenAiAssistant: () => void;
  onOpenCommandPalette: () => void;
  onKpiClick: (target: "due_today" | "overdue" | "in_review" | "active_projects" | "completed") => void;
}

export default function WorkerTodayHero({
  greeting,
  firstName,
  nowMs,
  onShift,
  todayCompletedSession,
  shiftBusy,
  durationMs,
  remainingMs,
  shiftPct,
  shiftLimitAtMs,
  standardHours,
  approvedOvertimeMinutes,
  pendingOvertimeMinutes,
  canConfirmCheckInNow,
  showCheckInStatus,
  msUntilCheckInEnd,
  todayHolidayName,
  isTodayWeekend,
  remainingPermCount,
  maxPermCount,
  remainingPermMinutes,
  isApprovedWorker,
  stats,
  onClockIn,
  onClockOut,
  onOpenTimeTab,
  onConfirmCheckIn,
  onRequestOvertime,
  onRequestPermissionOrLeave,
  onLogExpense,
  onOpenPushSetup,
  onOpenAiAssistant,
  onOpenCommandPalette,
  onKpiClick,
}: WorkerTodayHeroProps) {
  const dateHeading = formatCairoDateHeading(nowMs);
  const shiftEndLabel = formatCairoTime(new Date(shiftLimitAtMs));

  const kpis: Array<{
    id: "due_today" | "overdue" | "in_review" | "active_projects" | "completed";
    label: string;
    value: number;
    hint: string;
    tone: string;
    iconPath: string;
    highlight?: boolean;
  }> = [
    {
      id: "due_today",
      label: "Due Today",
      value: stats.dueToday,
      hint: stats.dueToday > 0 ? "Focus today" : "Nothing due",
      tone:
        stats.dueToday > 0
          ? "text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/50 border-amber-200/80 dark:border-amber-900/60"
          : "text-zinc-500 dark:text-zinc-400 bg-zinc-100/80 dark:bg-zinc-800/70 border-zinc-200/70 dark:border-zinc-700/70",
      iconPath: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
      highlight: stats.dueToday > 0,
    },
    {
      id: "overdue",
      label: "Overdue",
      value: stats.overdue,
      hint: stats.overdue > 0 ? "Needs action" : "All on track",
      tone:
        stats.overdue > 0
          ? "text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/50 border-red-200/80 dark:border-red-900/60"
          : "text-zinc-500 dark:text-zinc-400 bg-zinc-100/80 dark:bg-zinc-800/70 border-zinc-200/70 dark:border-zinc-700/70",
      iconPath: "M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z",
      highlight: stats.overdue > 0,
    },
    {
      id: "in_review",
      label: "In Review",
      value: stats.inReview,
      hint: stats.inReview > 0 ? "Awaiting approval" : "None waiting",
      tone: "text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/50 border-indigo-200/80 dark:border-indigo-900/60",
      iconPath: "M15 12a3 3 0 11-6 0 3 3 0 016 0z M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z",
    },
    {
      id: "active_projects",
      label: "Active Projects",
      value: stats.activeProjects,
      hint: "Group by project",
      tone: "text-sky-600 dark:text-sky-400 bg-sky-50 dark:bg-sky-950/50 border-sky-200/80 dark:border-sky-900/60",
      iconPath: "M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z",
    },
    {
      id: "completed",
      label: "Completed",
      value: stats.completed,
      hint: stats.total > 0 ? `${Math.round((stats.completed / stats.total) * 100)}% of ${stats.total}` : "0 tasks",
      tone: "text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200/80 dark:border-emerald-900/60",
      iconPath: "M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z",
    },
  ];

  return (
    <section
      aria-labelledby="tasks-heading"
      id="worker-today-hero"
      className="space-y-3 animate-fade-in"
    >
      {/* Top Executive Studio Card: Greeting + Live Shift Focus */}
      <div className="relative overflow-hidden rounded-2xl border border-zinc-200/90 bg-white shadow-sm dark:border-zinc-800/90 dark:bg-zinc-900/95">
        {/* Subtle studio top accent hairline */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-red-600 via-rose-500 to-amber-500/80"
          aria-hidden
        />

        <div className="grid grid-cols-1 gap-5 p-5 lg:grid-cols-12 lg:items-center sm:p-6">
          {/* Left: Personal Greeting & Summary */}
          <div className="lg:col-span-6 space-y-2.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 text-[11px] font-semibold text-zinc-600 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-300">
                <svg className="h-3 w-3 text-zinc-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                </svg>
                <span>{dateHeading}</span>
                <span className="text-zinc-400 dark:text-zinc-500">· Cairo</span>
              </span>

              {todayHolidayName && (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700 dark:border-emerald-900/70 dark:bg-emerald-950/60 dark:text-emerald-300">
                  <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" />
                  </svg>
                  Holiday: {todayHolidayName}
                </span>
              )}

              {!todayHolidayName && isTodayWeekend && (
                <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300">
                  Rest Day
                </span>
              )}
            </div>

            <div>
              <h1
                id="tasks-heading"
                className="text-xl font-extrabold tracking-tight text-zinc-950 sm:text-2xl dark:text-white"
              >
                {greeting}, {firstName}
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-zinc-600 sm:text-sm dark:text-zinc-400">
                {stats.pending > 0 ? (
                  <>
                    You have{" "}
                    <strong className="font-semibold text-zinc-900 dark:text-zinc-100">
                      {stats.pending} active task{stats.pending === 1 ? "" : "s"}
                    </strong>
                    {stats.overdue > 0 ? (
                      <>
                        {" "}
                        including{" "}
                        <strong className="font-semibold text-red-600 dark:text-red-400">
                          {stats.overdue} overdue
                        </strong>
                      </>
                    ) : null}
                    {stats.inReview > 0 ? ` and ${stats.inReview} in review` : ""}.
                  </>
                ) : stats.inReview > 0 ? (
                  <>
                    All active work submitted — {stats.inReview} task
                    {stats.inReview === 1 ? " is" : "s are"} awaiting review.
                  </>
                ) : (
                  <>You&apos;re all caught up — zero open tasks right now.</>
                )}
              </p>
            </div>

            {/* Quick Action Bar */}
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <button
                type="button"
                onClick={onRequestOvertime}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-amber-300 hover:bg-amber-50 hover:text-amber-800 dark:border-zinc-700/80 dark:bg-zinc-800/70 dark:text-zinc-200 dark:hover:border-amber-800 dark:hover:bg-amber-950/40 dark:hover:text-amber-300 cursor-pointer"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                <span>Overtime</span>
              </button>

              <button
                type="button"
                onClick={onRequestPermissionOrLeave}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-violet-300 hover:bg-violet-50 hover:text-violet-800 dark:border-zinc-700/80 dark:bg-zinc-800/70 dark:text-zinc-200 dark:hover:border-violet-800 dark:hover:bg-violet-950/40 dark:hover:text-violet-300 cursor-pointer"
                title={`Monthly permission balance: ${remainingPermCount}/${maxPermCount} (${remainingPermMinutes}m left)`}
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                </svg>
                <span>Leave / Permission</span>
                <span className="rounded-md bg-zinc-200/80 px-1 py-px font-mono text-[10px] font-bold tabular-nums text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200">
                  {remainingPermCount}/{maxPermCount}
                </span>
              </button>

              <button
                type="button"
                onClick={onLogExpense}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-sky-300 hover:bg-sky-50 hover:text-sky-800 dark:border-zinc-700/80 dark:bg-zinc-800/70 dark:text-zinc-200 dark:hover:border-sky-800 dark:hover:bg-sky-950/40 dark:hover:text-sky-300 cursor-pointer"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l6-6m-5.5.5h.01m4.99 5h.01M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16l3.5-2 3.5 2 3.5-2 3.5 2z" />
                </svg>
                <span>Log Expense</span>
              </button>

              <button
                type="button"
                onClick={onOpenPushSetup}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700/80 dark:bg-zinc-800/70 dark:text-zinc-200 dark:hover:bg-zinc-700/80 cursor-pointer"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                </svg>
                <span>Push Setup</span>
              </button>

              {isApprovedWorker && (
                <button
                  type="button"
                  onClick={onOpenAiAssistant}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-red-300 hover:bg-red-50 hover:text-red-700 dark:border-zinc-700/80 dark:bg-zinc-800/70 dark:text-zinc-200 dark:hover:border-red-800 dark:hover:bg-red-950/40 dark:hover:text-red-300 cursor-pointer"
                >
                  <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" />
                  </svg>
                  <span>AI Helper</span>
                </button>
              )}

              <button
                type="button"
                onClick={onOpenCommandPalette}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-700/80 dark:bg-zinc-800/70 dark:text-zinc-300 dark:hover:bg-zinc-700/80 cursor-pointer"
                title="Open Quick Command Palette (Ctrl/Cmd + K)"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <span>Quick Jump</span>
                <kbd className="rounded border border-zinc-300/90 bg-white px-1 py-px font-mono text-[9px] font-semibold text-zinc-500 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
                  ⌘K
                </kbd>
              </button>
            </div>
          </div>

          {/* Right: Live Shift Status & Controls */}
          <div className="lg:col-span-6">
            <div className="rounded-2xl border border-zinc-200/90 bg-zinc-50/80 p-4 dark:border-zinc-800 dark:bg-zinc-950/75">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    {onShift ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        Active Shift
                      </span>
                    ) : todayCompletedSession ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                        <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                        Completed Today
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                        Not Started
                      </span>
                    )}

                    {approvedOvertimeMinutes > 0 && (
                      <span className="rounded-full bg-sky-100 px-2 py-0.5 font-mono text-[10px] font-bold text-sky-800 dark:bg-sky-950/70 dark:text-sky-300">
                        +{approvedOvertimeMinutes}m Approved OT
                      </span>
                    )}
                    {pendingOvertimeMinutes > 0 && (
                      <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300">
                        +{pendingOvertimeMinutes}m OT Pending
                      </span>
                    )}
                  </div>

                  <div className="mt-2 flex items-baseline gap-2.5">
                    <span className="font-mono text-2xl font-black tracking-tight tabular-nums text-zinc-950 sm:text-3xl dark:text-white">
                      {onShift
                        ? formatSessionDuration(durationMs)
                        : todayCompletedSession
                          ? formatShortHoursHm(durationMs)
                          : "00:00:00"}
                    </span>
                    <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                      {onShift
                        ? `Ends ~${shiftEndLabel} Cairo`
                        : todayCompletedSession
                          ? `Logged of ${standardHours}h shift`
                          : `${standardHours}h daily target`}
                    </span>
                  </div>
                </div>

                {/* Primary Shift CTA */}
                <div className="flex items-center gap-2 shrink-0">
                  {onShift ? (
                    <>
                      <button
                        type="button"
                        onClick={onOpenTimeTab}
                        className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                      >
                        Shift Details
                      </button>
                      <button
                        type="button"
                        onClick={onClockOut}
                        disabled={shiftBusy}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-900 px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-zinc-800 disabled:opacity-60 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
                      >
                        <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z M9 10a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4z" />
                        </svg>
                        Clock Out
                      </button>
                    </>
                  ) : todayCompletedSession ? (
                    <button
                      type="button"
                      onClick={onOpenTimeTab}
                      className="rounded-xl border border-zinc-200 bg-white px-3.5 py-2 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                    >
                      View Time Log →
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onClockIn}
                      disabled={shiftBusy}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-sm shadow-emerald-600/20 transition-all hover:bg-emerald-500 active:scale-[0.98] disabled:opacity-60 cursor-pointer"
                    >
                      <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                        <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      {shiftBusy ? "Starting…" : "Clock In"}
                    </button>
                  )}
                </div>
              </div>

              {/* Progress Bar */}
              <div className="mt-3">
                <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                  <span className="font-mono tabular-nums">{shiftPct}% of shift</span>
                  <span className="font-mono tabular-nums">
                    {onShift
                      ? `${formatShortHoursHm(remainingMs)} remaining`
                      : todayCompletedSession
                        ? "One regular shift per Cairo day"
                        : "Ready when you are"}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-200/80 dark:bg-zinc-800">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      onShift && remainingMs < 15 * 60_000
                        ? "bg-gradient-to-r from-amber-500 to-orange-500"
                        : "bg-gradient-to-r from-emerald-500 to-teal-500"
                    }`}
                    style={{ width: `${onShift || todayCompletedSession ? shiftPct : 0}%` }}
                  />
                </div>
              </div>

              {/* 2-Hour Presence Check-In Strip (Strictly gated: Confirm button ONLY when due <=10m or idle!) */}
              {onShift && showCheckInStatus && (
                <div
                  className={`mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                    canConfirmCheckInNow
                      ? "border-red-300 bg-red-50/90 text-red-900 dark:border-red-800 dark:bg-red-950/50 dark:text-red-200"
                      : "border-zinc-200/80 bg-white/80 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/70 dark:text-zinc-300"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        canConfirmCheckInNow ? "bg-red-600 animate-ping" : "bg-emerald-500"
                      }`}
                    />
                    <span className="truncate font-semibold">
                      {canConfirmCheckInNow
                        ? "2h Check-in due now"
                        : "Next 2h check-in"}
                    </span>
                    <span className="font-mono text-[11px] font-bold tabular-nums">
                      {formatSessionDuration(msUntilCheckInEnd)}
                    </span>
                  </div>

                  {canConfirmCheckInNow ? (
                    <button
                      type="button"
                      onClick={onConfirmCheckIn}
                      className="rounded-lg bg-red-600 px-3 py-1 text-[11px] font-bold text-white shadow-xs transition hover:bg-red-700 cursor-pointer"
                    >
                      Confirm Check-in
                    </button>
                  ) : (
                    <span className="text-[10px] font-medium text-zinc-400 dark:text-zinc-500">
                      Unlocks in last 10m
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Clickable 5-Card Workload KPI Strip */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
        {kpis.map((k) => (
          <button
            key={k.id}
            type="button"
            onClick={() => onKpiClick(k.id)}
            className="group flex items-center gap-3 rounded-2xl border border-zinc-200/90 bg-white p-3.5 text-left shadow-xs transition-all hover:-translate-y-0.5 hover:border-zinc-300 hover:shadow-md dark:border-zinc-800/90 dark:bg-zinc-900/95 dark:hover:border-zinc-700 cursor-pointer"
          >
            <span
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${k.tone}`}
              aria-hidden
            >
              <svg className="h-[18px] w-[18px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
                <path strokeLinecap="round" strokeLinejoin="round" d={k.iconPath} />
              </svg>
            </span>
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                <span className="truncate">{k.label}</span>
                {k.highlight && (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" />
                )}
              </p>
              <p className="font-mono text-xl font-extrabold leading-tight tabular-nums text-zinc-950 dark:text-white">
                {k.value}
              </p>
              <p className="truncate text-[10px] text-zinc-400 dark:text-zinc-500 group-hover:text-zinc-600 dark:group-hover:text-zinc-300 transition-colors">
                {k.hint}
              </p>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}
