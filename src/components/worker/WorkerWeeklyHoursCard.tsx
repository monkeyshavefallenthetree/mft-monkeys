"use client";

import { useEffect, useMemo, useState } from "react";
import { collection, onSnapshot, query, where } from "firebase/firestore";
import type { Firestore } from "firebase/firestore";
import { addDaysToYmd } from "@/lib/worker/cairoTime";
import type { ExceptionRow } from "@/lib/worker/exceptions";
import type { HrSettings } from "@/lib/worker/hrShared";
import {
  buildWeeklyHoursSummary,
  formatShortHoursHm,
  type DailyHoursEntry,
  type RawWorkSessionDoc,
} from "@/lib/worker/weeklyHours";

export interface WorkerWeeklyHoursCardProps {
  db: Firestore;
  uid: string;
  exceptions: ExceptionRow[];
  hrSettings: HrSettings;
  todayCairoYmd: string;
  nowMs: number;
  liveToday?: {
    isActive: boolean;
    durationMs: number;
    firstClockIn: Date | null;
  } | null;
}

export default function WorkerWeeklyHoursCard({
  db,
  uid,
  exceptions,
  hrSettings,
  todayCairoYmd,
  nowMs,
  liveToday,
}: WorkerWeeklyHoursCardProps) {
  const [sessions, setSessions] = useState<RawWorkSessionDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedYmd, setSelectedYmd] = useState<string>(todayCairoYmd);

  useEffect(() => {
    if (!uid) return;
    let disposed = false;
    let unsubFallback: (() => void) | null = null;
    const windowStartYmd = addDaysToYmd(todayCairoYmd, -8);

    const qBounded = query(
      collection(db, "workSessions"),
      where("workerId", "==", uid),
      where("date", ">=", windowStartYmd),
    );
    const qFallback = query(collection(db, "workSessions"), where("workerId", "==", uid));

    const attach = (targetQ: ReturnType<typeof query>, allowFallback: boolean) =>
      onSnapshot(
        targetQ,
        (snap) => {
          const docs: RawWorkSessionDoc[] = snap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<RawWorkSessionDoc, "id">),
          }));
          setSessions(docs);
          setLoading(false);
        },
        (err) => {
          if (allowFallback && !disposed && err?.code === "failed-precondition") {
            unsubFallback = attach(qFallback, false);
            return;
          }
          console.warn("[weeklyHours listener]", err.message);
          setLoading(false);
        },
      );

    const unsub = attach(qBounded, true);
    return () => {
      disposed = true;
      unsub();
      unsubFallback?.();
    };
  }, [db, uid, todayCairoYmd]);

  const summary = useMemo(
    () =>
      buildWeeklyHoursSummary({
        uid,
        sessions,
        exceptions,
        hrSettings,
        todayCairoYmd,
        nowMs,
        liveToday,
      }),
    [uid, sessions, exceptions, hrSettings, todayCairoYmd, nowMs, liveToday],
  );

  const selectedDay: DailyHoursEntry = useMemo(
    () =>
      summary.days.find((d) => d.dateYmd === selectedYmd) ??
      summary.days[summary.days.length - 1]!,
    [summary.days, selectedYmd],
  );

  // SVG layout coordinates (responsive viewBox)
  const chartW = 560;
  const chartH = 168;
  const padTop = 18;
  const padBottom = 34;
  const padLeft = 34;
  const padRight = 14;
  const plotW = chartW - padLeft - padRight;
  const plotH = chartH - padTop - padBottom;
  const maxH = Math.max(summary.maxBarHours, summary.dailyTargetHours + 1);
  const targetY = padTop + plotH * (1 - summary.dailyTargetHours / maxH);
  const slotW = plotW / 7;
  const barW = Math.min(38, slotW * 0.56);

  return (
    <section
      aria-labelledby="weekly-hours-heading"
      className="ui-card overflow-hidden"
      id="worker-weekly-hours-card"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200/80 px-5 py-4 dark:border-zinc-800/90">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-zinc-200 bg-zinc-50 text-zinc-700 dark:border-zinc-700/80 dark:bg-zinc-800 dark:text-zinc-200">
            <svg className="h-[18px] w-[18px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"
              />
            </svg>
          </span>
          <div>
            <h3
              id="weekly-hours-heading"
              className="text-sm font-bold tracking-tight text-zinc-900 dark:text-white"
            >
              Last 7 Days · Working Hours
            </h3>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Cairo calendar days vs {summary.dailyTargetHours}h daily target (approved OT only)
            </p>
          </div>
        </div>

        {/* Summary KPI Pills */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/90 px-3 py-1.5 dark:border-zinc-800 dark:bg-zinc-950/70">
            <span className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              7-Day Total
            </span>
            <span className="font-mono text-sm font-bold tabular-nums text-zinc-950 dark:text-white">
              {formatShortHoursHm(summary.totalMs)}
            </span>
          </div>
          <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/90 px-3 py-1.5 dark:border-zinc-800 dark:bg-zinc-950/70">
            <span className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Daily Avg
            </span>
            <span className="font-mono text-sm font-bold tabular-nums text-zinc-950 dark:text-white">
              {summary.avgHoursPerWorkedDay}h
            </span>
          </div>
          <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/90 px-3 py-1.5 dark:border-zinc-800 dark:bg-zinc-950/70">
            <span className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Punctuality
            </span>
            <span
              className={`font-mono text-sm font-bold tabular-nums ${
                summary.punctualityPct === null
                  ? "text-zinc-500 dark:text-zinc-400"
                  : summary.punctualityPct >= 80
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-amber-600 dark:text-amber-400"
              }`}
            >
              {summary.punctualityPct === null
                ? "—"
                : `${summary.onTimeDays}/${summary.onTimeDays + summary.lateDays} (${summary.punctualityPct}%)`}
            </span>
          </div>
        </div>
      </div>

      {/* SVG Column Chart */}
      <div className="px-4 pt-4 pb-3 sm:px-5">
        {loading ? (
          <div className="h-[172px] w-full animate-pulse rounded-xl bg-zinc-100 dark:bg-zinc-800/70" />
        ) : (
          <div className="w-full overflow-x-auto">
            <svg
              viewBox={`0 0 ${chartW} ${chartH}`}
              className="h-auto w-full min-w-[340px] select-none"
              role="img"
              aria-label={`7-day logged hours chart totaling ${summary.totalHours} hours`}
            >
              <defs>
                <linearGradient id="mft-bar-met" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#10b981" />
                  <stop offset="100%" stopColor="#059669" />
                </linearGradient>
                <linearGradient id="mft-bar-active" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#ef4444" />
                  <stop offset="100%" stopColor="#dc2626" />
                </linearGradient>
                <linearGradient id="mft-bar-partial" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#6366f1" />
                  <stop offset="100%" stopColor="#4f46e5" />
                </linearGradient>
              </defs>

              {/* Baseline (0h) */}
              <line
                x1={padLeft}
                y1={padTop + plotH}
                x2={chartW - padRight}
                y2={padTop + plotH}
                className="stroke-zinc-200 dark:stroke-zinc-800"
                strokeWidth={1}
              />
              <text
                x={padLeft - 6}
                y={padTop + plotH + 3}
                textAnchor="end"
                className="fill-zinc-400 dark:fill-zinc-500 font-mono text-[9px]"
              >
                0h
              </text>

              {/* Half-target guide */}
              <line
                x1={padLeft}
                y1={padTop + plotH * (1 - summary.dailyTargetHours / 2 / maxH)}
                x2={chartW - padRight}
                y2={padTop + plotH * (1 - summary.dailyTargetHours / 2 / maxH)}
                className="stroke-zinc-100 dark:stroke-zinc-800/70"
                strokeWidth={1}
              />

              {/* Daily Target Dashed Line */}
              <line
                x1={padLeft}
                y1={targetY}
                x2={chartW - padRight}
                y2={targetY}
                className="stroke-amber-500/80 dark:stroke-amber-400/70"
                strokeWidth={1.25}
                strokeDasharray="4 4"
              />
              <text
                x={padLeft - 6}
                y={targetY + 3}
                textAnchor="end"
                className="fill-amber-600 dark:fill-amber-400 font-mono text-[9px] font-semibold"
              >
                {summary.dailyTargetHours}h
              </text>

              {/* 7 Daily Bars */}
              {summary.days.map((day, i) => {
                const cx = padLeft + slotW * i + slotW / 2;
                const x = cx - barW / 2;
                const ratio = Math.min(1, day.workedHours / maxH);
                const h = day.workedMs > 0 ? Math.max(5, plotH * ratio) : 0;
                const y = padTop + plotH - h;
                const isSelected = day.dateYmd === selectedDay.dateYmd;

                const fill = day.isActiveNow
                  ? "url(#mft-bar-active)"
                  : day.workedMs >= day.targetMs * 0.98
                    ? "url(#mft-bar-met)"
                    : "url(#mft-bar-partial)";

                return (
                  <g
                    key={day.dateYmd}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    aria-label={`${day.isToday ? "Today" : day.shortDay} ${day.dateYmd}: ${
                      day.workedMs > 0 ? formatShortHoursHm(day.workedMs) : "No shift logged"
                    }`}
                    onClick={() => setSelectedYmd(day.dateYmd)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedYmd(day.dateYmd);
                      }
                    }}
                    className="cursor-pointer focus-visible:outline-none"
                  >
                    {/* Invisible wider tap target */}
                    <rect
                      x={padLeft + slotW * i + 2}
                      y={padTop}
                      width={slotW - 4}
                      height={plotH + padBottom}
                      rx={8}
                      className={
                        isSelected
                          ? "fill-zinc-100/80 dark:fill-zinc-800/50"
                          : "fill-transparent hover:fill-zinc-100/50 dark:hover:fill-zinc-800/30"
                      }
                    />

                    {/* Empty/Rest bar track */}
                    <rect
                      x={x}
                      y={padTop + 4}
                      width={barW}
                      height={plotH - 4}
                      rx={7}
                      className={
                        day.isWeekend
                          ? "fill-zinc-100/60 stroke-zinc-200/80 dark:fill-zinc-900/40 dark:stroke-zinc-800"
                          : "fill-zinc-100/80 dark:fill-zinc-800/40"
                      }
                      strokeWidth={day.isWeekend ? 1 : 0}
                      strokeDasharray={day.isWeekend ? "3 3" : undefined}
                    />

                    {/* Logged Hours Bar */}
                    {h > 0 && (
                      <rect
                        x={x}
                        y={y}
                        width={barW}
                        height={h}
                        rx={7}
                        fill={fill}
                      />
                    )}

                    {/* Value label above bar */}
                    {day.workedMs > 0 && (
                      <text
                        x={cx}
                        y={Math.max(11, y - 5)}
                        textAnchor="middle"
                        className="fill-zinc-700 dark:fill-zinc-200 font-mono text-[9.5px] font-semibold"
                      >
                        {day.workedHours}h
                      </text>
                    )}

                    {/* Weekday + Date label */}
                    <text
                      x={cx}
                      y={padTop + plotH + 14}
                      textAnchor="middle"
                      className={`text-[10px] ${
                        day.isToday
                          ? "fill-red-600 dark:fill-red-400 font-bold"
                          : "fill-zinc-600 dark:fill-zinc-300 font-semibold"
                      }`}
                    >
                      {day.isToday ? "Today" : day.shortDay}
                    </text>
                    <text
                      x={cx}
                      y={padTop + plotH + 26}
                      textAnchor="middle"
                      className="fill-zinc-400 dark:fill-zinc-500 font-mono text-[8.5px]"
                    >
                      {day.shortDate}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </div>

      {/* Interactive Selected-Day Breakdown Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/80 bg-zinc-50/70 px-5 py-2.5 text-xs dark:border-zinc-800/90 dark:bg-zinc-950/50">
        <div className="flex flex-wrap items-center gap-2 text-zinc-600 dark:text-zinc-300">
          <span className="font-mono font-bold text-zinc-900 dark:text-white">
            {selectedDay.isToday ? `Today (${selectedDay.dateYmd})` : `${selectedDay.shortDay} · ${selectedDay.dateYmd}`}
          </span>
          <span className="text-zinc-300 dark:text-zinc-700">|</span>
          {selectedDay.workedMs > 0 ? (
            <>
              <span className="font-mono font-semibold tabular-nums text-zinc-800 dark:text-zinc-100">
                {formatShortHoursHm(selectedDay.workedMs)}
              </span>
              {selectedDay.clockInLabel && (
                <span className="text-zinc-500 dark:text-zinc-400">
                  Clock-in {selectedDay.clockInLabel}
                </span>
              )}
              {selectedDay.isLate ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                  +{selectedDay.lateMinutes}m late
                </span>
              ) : (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                  On time
                </span>
              )}
              {selectedDay.approvedOtMinutes > 0 && (
                <span className="rounded-full bg-sky-100 px-2 py-0.5 font-mono text-[10px] font-bold text-sky-800 dark:bg-sky-950/70 dark:text-sky-300">
                  +{selectedDay.approvedOtMinutes}m OT
                </span>
              )}
            </>
          ) : (
            <span className="text-zinc-500 dark:text-zinc-400">
              {selectedDay.isWeekend ? "Weekly rest day · No shift logged" : "No shift logged"}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3 text-[10px] font-medium text-zinc-500 dark:text-zinc-400">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-emerald-500" /> Target met
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-indigo-500" /> Partial
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-red-600" /> Live
          </span>
        </div>
      </div>
    </section>
  );
}
