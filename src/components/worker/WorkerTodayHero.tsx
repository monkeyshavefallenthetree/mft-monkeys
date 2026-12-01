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
  onOpenPushSetup?: () => void;
  onOpenAiAssistant?: () => void;
  onOpenCommandPalette?: () => void;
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
  stats,
  onClockIn,
  onClockOut,
  onOpenTimeTab,
  onConfirmCheckIn,
  onRequestOvertime,
  onRequestPermissionOrLeave,
  onLogExpense,
  onKpiClick,
}: WorkerTodayHeroProps) {
  const dateHeading = formatCairoDateHeading(nowMs);
  const shiftEndLabel = formatCairoTime(new Date(shiftLimitAtMs));

  const summaryPills: Array<{
    id: "due_today" | "overdue" | "in_review" | "completed";
    label: string;
    value: number;
    dot: string;
    accentCls: string;
  }> = [
    {
      id: "due_today",
      label: "Due Today",
      value: stats.dueToday,
      dot: stats.dueToday > 0 ? "bg-amber-500" : "bg-zinc-300 dark:bg-zinc-600",
      accentCls:
        stats.dueToday > 0
          ? "text-amber-700 dark:text-amber-300"
          : "text-zinc-700 dark:text-zinc-300",
    },
    {
      id: "overdue",
      label: "Overdue",
      value: stats.overdue,
      dot: stats.overdue > 0 ? "bg-red-500" : "bg-zinc-300 dark:bg-zinc-600",
      accentCls:
        stats.overdue > 0 ? "text-red-600 dark:text-red-400" : "text-zinc-700 dark:text-zinc-300",
    },
    {
      id: "in_review",
      label: "In Review",
      value: stats.inReview,
      dot: stats.inReview > 0 ? "bg-violet-500" : "bg-zinc-300 dark:bg-zinc-600",
      accentCls:
        stats.inReview > 0
          ? "text-violet-700 dark:text-violet-300"
          : "text-zinc-700 dark:text-zinc-300",
    },
    {
      id: "completed",
      label: "Completed",
      value: stats.completed,
      dot: "bg-emerald-500",
      accentCls: "text-emerald-700 dark:text-emerald-400",
    },
  ];

  return (
    <section
      aria-labelledby="tasks-heading"
      id="worker-today-hero"
      className="space-y-2.5 animate-fade-in"
    >
      {/* Slim 1-Band Studio Command Strip */}
      <div className="relative overflow-hidden rounded-2xl border border-zinc-200/80 bg-white px-4 py-3.5 shadow-xs sm:px-5 dark:border-zinc-800/80 dark:bg-zinc-900/95">
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-red-600/90 via-rose-500/80 to-amber-500/70"
          aria-hidden
        />

        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          {/* Left: Greeting + Date + 3 Real Work Actions */}
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
              <h1
                id="tasks-heading"
                className="text-base font-extrabold tracking-tight text-zinc-950 sm:text-lg dark:text-white"
              >
                {greeting}, {firstName}
              </h1>
              <span className="text-[11px] font-medium text-zinc-400 dark:text-zinc-500">
                {dateHeading} · Cairo
              </span>
              {todayHolidayName && (
                <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                  Holiday: {todayHolidayName}
                </span>
              )}
              {!todayHolidayName && isTodayWeekend && (
                <span className="rounded-full bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 dark:bg-sky-950/50 dark:text-sky-300">
                  Rest Day
                </span>
              )}
            </div>

            {/* Only the 3 real daily work actions */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={onRequestOvertime}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/85 bg-zinc-50/80 px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-amber-300 hover:bg-amber-50 hover:text-amber-800 dark:border-zinc-700/80 dark:bg-zinc-800/60 dark:text-zinc-200 dark:hover:border-amber-800 dark:hover:bg-amber-950/40 dark:hover:text-amber-300 cursor-pointer"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                <span>Overtime</span>
              </button>

              <button
                type="button"
                onClick={onRequestPermissionOrLeave}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/85 bg-zinc-50/80 px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-violet-300 hover:bg-violet-50 hover:text-violet-800 dark:border-zinc-700/80 dark:bg-zinc-800/60 dark:text-zinc-200 dark:hover:border-violet-800 dark:hover:bg-violet-950/40 dark:hover:text-violet-300 cursor-pointer"
                title={`Monthly permission balance: ${remainingPermCount}/${maxPermCount} (${remainingPermMinutes}m left)`}
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                </svg>
                <span>Leave / Permission</span>
                <span className="rounded bg-zinc-200/80 px-1 py-px font-mono text-[10px] font-bold tabular-nums text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200">
                  {remainingPermCount}/{maxPermCount}
                </span>
              </button>

              <button
                type="button"
                onClick={onLogExpense}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/85 bg-zinc-50/80 px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-sky-300 hover:bg-sky-50 hover:text-sky-800 dark:border-zinc-700/80 dark:bg-zinc-800/60 dark:text-zinc-200 dark:hover:border-sky-800 dark:hover:bg-sky-950/40 dark:hover:text-sky-300 cursor-pointer"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l6-6m-5.5.5h.01m4.99 5h.01M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16l3.5-2 3.5 2 3.5-2 3.5 2z" />
                </svg>
                <span>Expense</span>
              </button>
            </div>
          </div>

          {/* Right: Compact Live Shift Timer & Primary Control */}
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-zinc-200/80 bg-zinc-50/75 px-3.5 py-2.5 dark:border-zinc-800 dark:bg-zinc-950/70">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                {onShift ? (
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
                    <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                    On Shift
                  </span>
                ) : todayCompletedSession ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
                    ✓ Shift Done
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                    <span className="h-2 w-2 rounded-full bg-amber-500" />
                    Not Clocked In
                  </span>
                )}

                {approvedOvertimeMinutes > 0 && (
                  <span className="rounded-full bg-sky-100 px-1.5 py-px font-mono text-[10px] font-bold text-sky-800 dark:bg-sky-950/70 dark:text-sky-300">
                    +{approvedOvertimeMinutes}m OT
                  </span>
                )}
                {pendingOvertimeMinutes > 0 && (
                  <span className="rounded-full border border-amber-200 bg-amber-50 px-1.5 py-px font-mono text-[10px] font-bold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300">
                    +{pendingOvertimeMinutes}m Pending
                  </span>
                )}
              </div>

              <div className="mt-0.5 flex items-baseline gap-2">
                <span className="font-mono text-lg font-extrabold tracking-tight tabular-nums text-zinc-950 dark:text-white">
                  {onShift
                    ? formatSessionDuration(durationMs)
                    : todayCompletedSession
                      ? formatShortHoursHm(durationMs)
                      : "00:00:00"}
                </span>
                <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  {onShift
                    ? `Ends ~${shiftEndLabel} · ${formatShortHoursHm(remainingMs)} left`
                    : todayCompletedSession
                      ? `of ${standardHours}h`
                      : `${standardHours}h target`}
                </span>
              </div>

              {(onShift || todayCompletedSession) && (
                <div className="mt-1.5 h-1 w-40 max-w-full overflow-hidden rounded-full bg-zinc-200/80 dark:bg-zinc-800">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      onShift && remainingMs < 15 * 60_000 ? "bg-amber-500" : "bg-emerald-500"
                    }`}
                    style={{ width: `${shiftPct}%` }}
                  />
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5 ml-auto">
              {onShift && showCheckInStatus && canConfirmCheckInNow && (
                <button
                  type="button"
                  onClick={onConfirmCheckIn}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-3 py-1.5 text-xs font-bold text-white shadow-xs transition hover:bg-red-700 cursor-pointer"
                  title="Confirm 2-hour presence check-in"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-white animate-ping" />
                  <span>Check-in ({formatSessionDuration(msUntilCheckInEnd)})</span>
                </button>
              )}

              {onShift ? (
                <>
                  <button
                    type="button"
                    onClick={onOpenTimeTab}
                    className="rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                  >
                    Details
                  </button>
                  <button
                    type="button"
                    onClick={onClockOut}
                    disabled={shiftBusy}
                    className="rounded-xl bg-zinc-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-zinc-800 disabled:opacity-60 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
                  >
                    Clock Out
                  </button>
                </>
              ) : todayCompletedSession ? (
                <button
                  type="button"
                  onClick={onOpenTimeTab}
                  className="rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
                >
                  Time Log →
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onClockIn}
                  disabled={shiftBusy}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-bold text-white shadow-xs hover:bg-emerald-500 disabled:opacity-60 cursor-pointer"
                >
                  <span>{shiftBusy ? "Starting…" : "Clock In"}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ONE Unified 4-Pill Compact Summary Row */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {summaryPills.map((pill) => (
          <button
            key={pill.id}
            type="button"
            onClick={() => onKpiClick(pill.id)}
            className="flex items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2 text-left transition-colors hover:border-zinc-300 hover:bg-zinc-50/70 dark:border-zinc-800/80 dark:bg-zinc-900/90 dark:hover:border-zinc-700 cursor-pointer"
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <span className={`h-2 w-2 shrink-0 rounded-full ${pill.dot}`} aria-hidden />
              <span className="truncate text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                {pill.label}
              </span>
            </span>
            <span className={`font-mono text-base font-extrabold tabular-nums ${pill.accentCls}`}>
              {pill.value}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
