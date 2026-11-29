"use client";

import React, { useMemo, useState } from "react";
import type { TaskRow } from "@/lib/worker/tasks";
import { cairoYmd } from "@/lib/worker/cairoTime";
import {
  getTaskDueStatus,
  normalizeTaskStatus,
  taskDateToCairoYmd,
} from "@/lib/worker/taskFilters";

type Props = {
  tasks: TaskRow[];
  selectedDate: Date | null;
  onSelectDate: (d: Date | null) => void;
};

const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

interface DayActivity {
  total: number;
  overdue: number;
  active: number;
  completed: number;
}

function dateToYmdLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export default function TasksCalendar({ tasks, selectedDate, onSelectDate }: Props) {
  const todayCairo = cairoYmd();
  const initialBase = selectedDate ?? new Date(`${todayCairo}T12:00:00Z`);
  const [viewMonth, setViewMonth] = useState(
    () => new Date(initialBase.getFullYear(), initialBase.getMonth(), 1),
  );

  // Aggregate per-day activity in Cairo calendar dates (matches both startDate and dueDate)
  const dayActivityMap = useMemo(() => {
    const map = new Map<string, DayActivity>();
    const bump = (ymd: string, task: TaskRow) => {
      const existing = map.get(ymd) ?? { total: 0, overdue: 0, active: 0, completed: 0 };
      existing.total++;
      const st = normalizeTaskStatus(task.status);
      if (st === "completed") {
        existing.completed++;
      } else if (getTaskDueStatus(task).isOverdue) {
        existing.overdue++;
      } else {
        existing.active++;
      }
      map.set(ymd, existing);
    };

    for (const t of tasks) {
      const startYmd = taskDateToCairoYmd(t.startDate);
      const dueYmd = taskDateToCairoYmd(t.dueDate);
      if (dueYmd) bump(dueYmd, t);
      if (startYmd && startYmd !== dueYmd) bump(startYmd, t);
    }
    return map;
  }, [tasks]);

  const selectedYmd = selectedDate ? dateToYmdLocal(selectedDate) : null;

  const daysInGrid = useMemo(() => {
    const year = viewMonth.getFullYear();
    const month = viewMonth.getMonth();

    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);

    let startOffset = firstDay.getDay() - 1;
    if (startOffset < 0) startOffset = 6;

    const cells: {
      date: Date;
      ymd: string;
      isCurrentMonth: boolean;
      isToday: boolean;
      activity: DayActivity | null;
    }[] = [];

    for (let i = 0; i < startOffset; i++) {
      const d = new Date(year, month, 1 - (startOffset - i));
      const ymd = dateToYmdLocal(d);
      cells.push({
        date: d,
        ymd,
        isCurrentMonth: false,
        isToday: ymd === todayCairo,
        activity: dayActivityMap.get(ymd) ?? null,
      });
    }

    for (let i = 1; i <= lastDay.getDate(); i++) {
      const d = new Date(year, month, i);
      const ymd = dateToYmdLocal(d);
      cells.push({
        date: d,
        ymd,
        isCurrentMonth: true,
        isToday: ymd === todayCairo,
        activity: dayActivityMap.get(ymd) ?? null,
      });
    }

    const remainder = cells.length % 7;
    if (remainder > 0) {
      const toAdd = 7 - remainder;
      for (let i = 1; i <= toAdd; i++) {
        const d = new Date(year, month + 1, i);
        const ymd = dateToYmdLocal(d);
        cells.push({
          date: d,
          ymd,
          isCurrentMonth: false,
          isToday: ymd === todayCairo,
          activity: dayActivityMap.get(ymd) ?? null,
        });
      }
    }

    return cells;
  }, [viewMonth, dayActivityMap, todayCairo]);

  const prevMonth = () =>
    setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() - 1, 1));
  const nextMonth = () =>
    setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 1));
  const jumpToToday = () => {
    const [y, m, d] = todayCairo.split("-").map(Number);
    const todayDate = new Date(y, (m || 1) - 1, d || 1);
    setViewMonth(new Date(todayDate.getFullYear(), todayDate.getMonth(), 1));
    onSelectDate(todayDate);
  };

  return (
    <div className="rounded-2xl border border-zinc-200/85 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
      {/* Header */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200/80 pb-4 dark:border-zinc-800">
        <div>
          <h3 className="text-base font-bold tracking-tight text-zinc-900 dark:text-white">
            {viewMonth.toLocaleString("en-US", { month: "long", year: "numeric" })}
          </h3>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
            Click a day to filter tasks by start or due date (Cairo time)
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={jumpToToday}
            className="rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
          >
            Today
          </button>
          <div className="inline-flex items-center rounded-xl border border-zinc-200 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-800">
            <button
              type="button"
              onClick={prevMonth}
              aria-label="Previous month"
              className="rounded-lg p-1.5 text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-white cursor-pointer"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.75}
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5L8.25 12l7.5-7.5" />
              </svg>
            </button>
            <button
              type="button"
              onClick={nextMonth}
              aria-label="Next month"
              className="rounded-lg p-1.5 text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-white cursor-pointer"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.75}
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      {/* Day-of-Week Labels */}
      <div className="mb-2 grid grid-cols-7">
        {DAY_NAMES.map((name) => (
          <div
            key={name}
            className="py-1 text-center text-[11px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500"
          >
            {name}
          </div>
        ))}
      </div>

      {/* Calendar Grid */}
      <div className="grid grid-cols-7 gap-1 sm:gap-1.5">
        {daysInGrid.map((cell) => {
          const isSelected = selectedYmd === cell.ymd;
          const act = cell.activity;

          return (
            <button
              key={cell.ymd}
              type="button"
              onClick={() => onSelectDate(isSelected ? null : cell.date)}
              aria-pressed={isSelected}
              className={`group relative flex min-h-[54px] flex-col items-center justify-between rounded-xl border p-1.5 transition-all cursor-pointer ${
                isSelected
                  ? "border-red-600 bg-red-600 text-white shadow-sm shadow-red-600/25"
                  : cell.isToday
                    ? "border-red-300/80 bg-red-50/70 text-red-700 hover:bg-red-100/70 dark:border-red-800/70 dark:bg-red-950/35 dark:text-red-300 dark:hover:bg-red-950/60"
                    : "border-transparent bg-zinc-50/50 text-zinc-800 hover:border-zinc-200 hover:bg-zinc-100/80 dark:bg-zinc-800/30 dark:text-zinc-200 dark:hover:border-zinc-700 dark:hover:bg-zinc-800/80"
              } ${!cell.isCurrentMonth && !isSelected ? "opacity-40" : ""}`}
            >
              <span className="text-xs font-semibold tabular-nums sm:text-sm">
                {cell.date.getDate()}
              </span>

              {/* Activity dots + count */}
              <div className="flex h-4 items-center justify-center gap-1">
                {act && (
                  <>
                    {act.overdue > 0 && (
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          isSelected ? "bg-white" : "bg-red-500"
                        }`}
                      />
                    )}
                    {act.active > 0 && (
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          isSelected ? "bg-amber-200" : "bg-amber-500"
                        }`}
                      />
                    )}
                    {act.completed > 0 && act.overdue === 0 && act.active === 0 && (
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          isSelected ? "bg-emerald-200" : "bg-emerald-500"
                        }`}
                      />
                    )}
                    {act.total > 1 && (
                      <span
                        className={`text-[9px] font-bold tabular-nums ${
                          isSelected ? "text-white/90" : "text-zinc-500 dark:text-zinc-400"
                        }`}
                      >
                        {act.total}
                      </span>
                    )}
                  </>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {/* Footer Legend & Clear */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/80 pt-3.5 text-xs dark:border-zinc-800">
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500 dark:text-zinc-400">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-red-500" />
            Overdue
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-amber-500" />
            Scheduled / Due
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
            Completed
          </span>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="text-[11px] font-medium text-zinc-500 tabular-nums dark:text-zinc-400">
            {selectedDate
              ? `Filtered: ${selectedDate.toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })}`
              : "Showing all scheduled tasks"}
          </span>
          {selectedDate && (
            <button
              type="button"
              onClick={() => onSelectDate(null)}
              className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-semibold text-red-700 transition-colors hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300 cursor-pointer"
            >
              Clear date
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
