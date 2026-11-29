/**
 * Pure 7-day Cairo working-hours & punctuality aggregator for the Worker Portal.
 *
 * Invariants:
 * 1. Strictly uses Africa/Cairo calendar days (DST-safe via cairoAtYmdMinutes / cairoYmd).
 * 2. Excludes external mission docs (`isExternalMission === true` or `id.startsWith("mission_")`).
 * 3. Strictly caps each day's counted duration by `standardHours + approvedOT`
 *    (NEVER counts pending/rejected OT or unverified client session.overtimeMinutes).
 * 4. Evaluates punctuality from the earliest clock-in of each day via `evaluateWorkerLateness`.
 */

import {
  CAIRO_TZ,
  cairoAtYmdMinutes,
  cairoDayOfWeek,
  cairoYmd,
  formatCairoTime,
} from "./cairoTime";
import {
  computeAllowedShiftMs,
  computeSessionElapsedMs,
  resolveTodayOvertimeMinutes,
} from "./shiftLifecycle";
import { evaluateWorkerLateness, type HrSettings } from "./hrShared";
import type { ExceptionRow } from "./exceptions";

export interface RawWorkSessionDoc {
  id: string;
  workerId?: string;
  date?: string;
  isActive?: boolean;
  isExternalMission?: boolean;
  startTime?: unknown;
  loginTime?: unknown;
  segmentStartAt?: unknown;
  logoutTime?: unknown;
  endTime?: unknown;
  totalWorkTime?: unknown;
  bankedWorkTime?: unknown;
  standardHours?: unknown;
}

export interface DailyHoursEntry {
  dateYmd: string;
  shortDay: string;
  shortDate: string;
  workedMs: number;
  workedHours: number;
  targetMs: number;
  targetHours: number;
  approvedOtMinutes: number;
  pctOfTarget: number;
  isToday: boolean;
  isWeekend: boolean;
  isActiveNow: boolean;
  clockInLabel: string | null;
  isLate: boolean;
  lateMinutes: number;
}

export interface WeeklyHoursSummary {
  days: DailyHoursEntry[];
  totalMs: number;
  totalHours: number;
  daysWorked: number;
  avgHoursPerWorkedDay: number;
  dailyTargetHours: number;
  onTimeDays: number;
  lateDays: number;
  punctualityPct: number | null;
  approvedOtMinutesTotal: number;
  maxBarHours: number;
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function toDateSafe(val: unknown): Date | null {
  if (!val) return null;
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val;
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return new Date(val);
  if (typeof val === "object" && val !== null) {
    if ("toDate" in val && typeof (val as { toDate: unknown }).toDate === "function") {
      const d = (val as { toDate: () => Date }).toDate();
      if (d instanceof Date && !Number.isNaN(d.getTime())) return d;
    }
    if ("seconds" in val && typeof (val as { seconds: unknown }).seconds === "number") {
      return new Date(Number((val as { seconds: number }).seconds) * 1000);
    }
  }
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return new Date(parsed);
  }
  return null;
}

function isRegularWorkDoc(doc: RawWorkSessionDoc): boolean {
  if (!doc) return false;
  if (doc.isExternalMission === true) return false;
  if (typeof doc.id === "string" && doc.id.startsWith("mission_")) return false;
  return true;
}

function addCairoDaysYmd(baseYmd: string, deltaDays: number): string {
  const [y, m, d] = baseYmd.split("-").map(Number);
  if (!y || !m || !d) return baseYmd;
  // Calendar arithmetic in UTC noon, then format as YYYY-MM-DD (DST immune)
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function extractClosedDocMs(doc: RawWorkSessionDoc): number {
  const storedTotal =
    typeof doc.totalWorkTime === "number" && Number.isFinite(doc.totalWorkTime)
      ? Math.max(0, doc.totalWorkTime)
      : 0;
  const storedBanked =
    typeof doc.bankedWorkTime === "number" && Number.isFinite(doc.bankedWorkTime)
      ? Math.max(0, doc.bankedWorkTime)
      : 0;
  if (storedTotal > 0 || storedBanked > 0) {
    return Math.max(storedTotal, storedBanked);
  }
  const s = toDateSafe(doc.startTime) ?? toDateSafe(doc.loginTime);
  const e = toDateSafe(doc.logoutTime) ?? toDateSafe(doc.endTime);
  if (s && e && e.getTime() > s.getTime()) {
    return e.getTime() - s.getTime();
  }
  return 0;
}

export function buildWeeklyHoursSummary(params: {
  uid: string;
  sessions: RawWorkSessionDoc[];
  exceptions: ExceptionRow[];
  hrSettings: HrSettings;
  todayCairoYmd: string;
  nowMs: number;
  /** Optional live today override so the active timer updates smoothly in real time. */
  liveToday?: {
    isActive: boolean;
    durationMs: number;
    firstClockIn: Date | null;
  } | null;
}): WeeklyHoursSummary {
  const { uid, sessions, exceptions, hrSettings, todayCairoYmd, nowMs, liveToday } = params;
  const dailyTargetHours =
    typeof hrSettings.standardHours === "number" && hrSettings.standardHours > 0
      ? hrSettings.standardHours
      : 8;
  const targetMs = dailyTargetHours * 3_600_000;
  const weekendDays = Array.isArray(hrSettings.weekendDays) ? hrSettings.weekendDays : [5, 6];

  // Build last 7 Cairo calendar days ending at todayCairoYmd
  const dayYmds: string[] = [];
  for (let i = 6; i >= 0; i--) {
    dayYmds.push(addCairoDaysYmd(todayCairoYmd, -i));
  }
  const daySet = new Set(dayYmds);

  // Filter strictly to own regular sessions inside the 7-day Cairo window
  const byDate = new Map<string, RawWorkSessionDoc[]>();
  for (const s of sessions) {
    if (!isRegularWorkDoc(s)) continue;
    if (s.workerId && s.workerId !== uid) continue;
    const startDate = toDateSafe(s.startTime) ?? toDateSafe(s.loginTime);
    const ymd =
      typeof s.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.date)
        ? s.date
        : startDate
          ? cairoYmd(startDate)
          : "";
    if (!ymd || !daySet.has(ymd)) continue;
    const list = byDate.get(ymd) ?? [];
    list.push(s);
    byDate.set(ymd, list);
  }

  let totalMs = 0;
  let daysWorked = 0;
  let onTimeDays = 0;
  let lateDays = 0;
  let approvedOtMinutesTotal = 0;
  let maxHours = dailyTargetHours;

  const days: DailyHoursEntry[] = dayYmds.map((dateYmd) => {
    const isToday = dateYmd === todayCairoYmd;
    const dow = cairoDayOfWeek(dateYmd);
    const isWeekend = weekendDays.includes(dow);
    const docs = byDate.get(dateYmd) ?? [];

    // Approved-only overtime for this exact Cairo date
    const approvedOtMinutes = resolveTodayOvertimeMinutes(dateYmd, exceptions);
    const allowedMs = computeAllowedShiftMs(dailyTargetHours, approvedOtMinutes);

    let earliestClockIn: Date | null = null;
    let rawDayMs = 0;
    let isActiveNow = false;

    for (const d of docs) {
      const s = toDateSafe(d.startTime) ?? toDateSafe(d.loginTime);
      if (s && (!earliestClockIn || s.getTime() < earliestClockIn.getTime())) {
        earliestClockIn = s;
      }

      if (Boolean(d.isActive) && isToday) {
        isActiveNow = true;
        const seg = toDateSafe(d.segmentStartAt) ?? s;
        const banked =
          typeof d.bankedWorkTime === "number" && Number.isFinite(d.bankedWorkTime)
            ? Math.max(0, d.bankedWorkTime)
            : 0;
        const elapsed = computeSessionElapsedMs(
          banked,
          seg ? seg.getTime() : NaN,
          true,
          nowMs,
          allowedMs,
        );
        rawDayMs += elapsed;
      } else if (Boolean(d.isActive) && !isToday) {
        // Past unclosed doc: cap strictly at allowedMs & Cairo end-of-day
        const seg = toDateSafe(d.segmentStartAt) ?? s;
        const banked =
          typeof d.bankedWorkTime === "number" && Number.isFinite(d.bankedWorkTime)
            ? Math.max(0, d.bankedWorkTime)
            : 0;
        const endOfDay = cairoAtYmdMinutes(dateYmd, 24 * 60).getTime();
        const elapsed = computeSessionElapsedMs(
          banked,
          seg ? seg.getTime() : NaN,
          true,
          Math.min(nowMs, endOfDay),
          allowedMs,
        );
        rawDayMs += elapsed;
      } else {
        rawDayMs += extractClosedDocMs(d);
      }
    }

    // Use live today override when available so active timer ticks smoothly
    if (isToday && liveToday) {
      if (liveToday.firstClockIn) {
        if (!earliestClockIn || liveToday.firstClockIn.getTime() < earliestClockIn.getTime()) {
          earliestClockIn = liveToday.firstClockIn;
        }
      }
      if (liveToday.durationMs > 0 || liveToday.isActive) {
        rawDayMs = Math.max(rawDayMs, liveToday.durationMs);
        isActiveNow = liveToday.isActive;
      }
    }

    const cappedMs = Math.min(Math.max(0, rawDayMs), allowedMs);
    const workedHours = Math.round((cappedMs / 3_600_000) * 10) / 10;

    let isLate = false;
    let lateMinutes = 0;
    if (earliestClockIn && cappedMs > 0) {
      const lateness = evaluateWorkerLateness(earliestClockIn, hrSettings);
      isLate = lateness.isLate;
      lateMinutes = lateness.lateMinutes;
      if (!isWeekend) {
        if (isLate) lateDays++;
        else onTimeDays++;
      }
    }

    if (cappedMs > 0) {
      daysWorked++;
      totalMs += cappedMs;
      approvedOtMinutesTotal += approvedOtMinutes;
    }

    if (workedHours > maxHours) maxHours = workedHours;

    const shortDay = WEEKDAY_SHORT[dow] ?? "Day";
    const shortDate = dateYmd.slice(5);
    const pctOfTarget = targetMs > 0 ? Math.min(130, Math.round((cappedMs / targetMs) * 100)) : 0;

    return {
      dateYmd,
      shortDay,
      shortDate,
      workedMs: cappedMs,
      workedHours,
      targetMs,
      targetHours: dailyTargetHours,
      approvedOtMinutes,
      pctOfTarget,
      isToday,
      isWeekend,
      isActiveNow,
      clockInLabel: earliestClockIn ? formatCairoTime(earliestClockIn) : null,
      isLate,
      lateMinutes,
    };
  });

  const totalHours = Math.round((totalMs / 3_600_000) * 10) / 10;
  const avgHoursPerWorkedDay =
    daysWorked > 0 ? Math.round((totalMs / daysWorked / 3_600_000) * 10) / 10 : 0;
  const evaluatedWorkdays = onTimeDays + lateDays;
  const punctualityPct =
    evaluatedWorkdays > 0 ? Math.round((onTimeDays / evaluatedWorkdays) * 100) : null;

  return {
    days,
    totalMs,
    totalHours,
    daysWorked,
    avgHoursPerWorkedDay,
    dailyTargetHours,
    onTimeDays,
    lateDays,
    punctualityPct,
    approvedOtMinutesTotal,
    maxBarHours: Math.max(dailyTargetHours + 1, Math.ceil(maxHours)),
  };
}

export function formatShortHoursHm(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export function formatCairoDateHeading(nowMs: number): string {
  return new Date(nowMs).toLocaleDateString("en-US", {
    timeZone: CAIRO_TZ,
    weekday: "long",
    month: "short",
    day: "numeric",
  });
}
