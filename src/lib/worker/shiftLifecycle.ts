/**
 * Pure shift lifecycle & notification timing engine (mirrored across Worker & Admin repos).
 *
 * Guarantees:
 * 1. Past-day unclosed sessions immediately auto clock out capped to the shift limit / Cairo end-of-day.
 * 2. Overdue active shifts (`now >= shiftLimit + grace`) auto clock out capped at exact `shiftLimitAtMs`
 *    and STRICTLY suppress 2h check-in, idle marking, 15m warning, and shift-complete notifications
 *    (eliminating the "+6 hours after shift" 2-hour check-in bug).
 * 3. Shift-complete (`now >= shiftLimit`) and 15m pre-shift-end warnings strictly suppress the 2h check-in.
 * 4. 2-hour check-in cycle runs ONLY during an active shift while >15m remain, anchored to the authoritative
 *    Firestore `lastActiveCheckAtMs` (never mount-time `Date.now()`).
 * 5. Early-arrival protection aligns `shiftLimitAtMs` with HR-POL-2026 `requiredShiftEnd` so workers who
 *    clock in before `shiftStartTime` aren't prematurely auto-clocked-out before official shift end.
 */

import { cairoAtYmdMinutes, cairoEndOfDayMs, cairoMinutesOfDay, cairoYmd } from "./cairoTime";

/** 2-hour check-in cycle (120 minutes). */
export const CHECKIN_CYCLE_MS = 2 * 60 * 60 * 1000;
/** 10-minute early check-in window at the end of every 2 hours (600 seconds). */
export const CHECKIN_EARLY_WINDOW_SECONDS = 10 * 60;
/** Trigger point: 1h 50m into the 2h cycle (10 minutes before the 2 hours end). */
export const CHECKIN_TRIGGER_MS = CHECKIN_CYCLE_MS - CHECKIN_EARLY_WINDOW_SECONDS * 1000;
/** 15-minute warning before shift limit. */
export const SHIFT_WARNING_BEFORE_MS = 15 * 60 * 1000;
/** Default grace window after reaching shift limit before auto clock-out (2 minutes). */
export const DEFAULT_AUTO_CLOCK_OUT_GRACE_MS = 2 * 60 * 1000;

export type AutoClockOutReason = "shift_limit_reached" | "past_day_unclosed";

export type ShiftLifecycleAction =
  | "inactive"
  | "auto_clock_out"
  | "shift_complete"
  | "shift_warning_15m"
  | "checkin_due"
  | "ok";

export interface ShiftLifecycleSessionInput {
  /** Calendar date in Africa/Cairo ("YYYY-MM-DD"). */
  date: string;
  isActive: boolean;
  /** First clock-in of the day (epoch ms). */
  startTimeMs: number;
  /** Start of the currently running segment (epoch ms). */
  segmentStartMs: number;
  /** Banked work time from earlier closed segments today (ms). */
  priorMs: number;
  presenceStatus?: string | null;
  /** Authoritative epoch ms of last confirmed 2h check-in (or segment start). */
  lastActiveCheckAtMs?: number | null;
  standardHours?: number | null;
  overtimeMinutes?: number | null;
  allowedShiftMs?: number | null;
  /** Dedup: `lastActiveCheckAtMs` value for which 2h check-in push was already sent. */
  checkInNotifiedForAtMs?: number | null;
  /** Dedup: `lastActiveCheckAtMs` value for which idle notice was already sent. */
  idleNotifiedForAtMs?: number | null;
  /** Dedup: `allowedShiftMs` value for which 15m warning was already sent. */
  shiftWarningNotifiedForMs?: number | null;
  /** Dedup: `allowedShiftMs` value for which shift-complete push was already sent. */
  shiftCompleteNotifiedForMs?: number | null;
  /** Dedup: epoch ms when final auto-clock-out push was sent (truthy = already notified). */
  autoClockOutNotifiedAtMs?: number | null;
}

export interface ShiftLifecycleOptions {
  nowMs: number;
  todayCairoYmd?: string;
  standardHours?: number;
  overtimeMinutes?: number;
  autoClockOutGraceMs?: number;
  policy2026Enabled?: boolean;
  shiftStartTime?: string; // "HH:MM", default "10:00"
  lateCutoffTime?: string; // "HH:MM", default "11:00"
}

export interface ShiftLifecycleEvaluation {
  action: ShiftLifecycleAction;
  autoClockOutReason: AutoClockOutReason | null;
  standardHours: number;
  overtimeMinutes: number;
  /** Allowed paid shift duration in ms (`standardHours * 1h + overtimeMinutes * 1m`). */
  allowedMs: number;
  /** Exact epoch ms when the active shift hits its limit (includes early-arrival protection). */
  shiftLimitAtMs: number;
  /** Exact wall-clock epoch ms when auto clock-out executes (`shiftLimitAtMs + graceMs`). */
  autoClockOutDeadlineMs: number;
  /** Uncapped elapsed ms (`priorMs + max(0, nowMs - segmentStartMs)`). */
  rawElapsedMs: number;
  /** Elapsed ms capped at `allowedMs` (and Cairo end-of-day for past-day sessions). */
  cappedElapsedMs: number;
  /** Exact logout timestamp (epoch ms) to persist on auto clock-out. */
  cappedLogoutMs: number;
  /** Exact `totalWorkTime` / `bankedWorkTime` (ms) to persist on auto clock-out. */
  cappedTotalWorkTimeMs: number;
  /** Wall-clock seconds remaining until auto clock-out when action === "shift_complete". */
  autoClockOutSecondsRemaining: number;
  /** Authoritative check-in cycle start (epoch ms). */
  lastCheckInMs: number;
  /** Seconds remaining in the 10-min check-in window when action === "checkin_due". */
  checkInSecondsRemaining: number;
  shouldSendAutoClockOutPush: boolean;
  shouldSendShiftCompletePush: boolean;
  shouldSendWarningPush: boolean;
  shouldSendCheckInPush: boolean;
  shouldMarkIdle: boolean;
}

function parseHmMinutes(hm: string | undefined, fallbackMin: number): number {
  if (!hm) return fallbackMin;
  const parts = String(hm).split(":");
  const h = parseInt(parts[0] || "", 10);
  const m = parseInt(parts[1] || "0", 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return fallbackMin;
  return h * 60 + m;
}

export function computeAllowedShiftMs(standardHours = 8, overtimeMinutes = 0): number {
  const stdH =
    typeof standardHours === "number" && Number.isFinite(standardHours) && standardHours > 0
      ? standardHours
      : 8;
  const otM =
    typeof overtimeMinutes === "number" && Number.isFinite(overtimeMinutes) && overtimeMinutes > 0
      ? overtimeMinutes
      : 0;
  return Math.round(stdH * 3_600_000) + Math.round(otM * 60_000);
}

/**
 * Resolves authoritative overtime minutes for `todayCairoYmd` from `exceptionRequests`
 * (summing all non-rejected today overtime requests so HR approvals count even before
 * `workSessions.overtimeMinutes` catches up, and rejected OT stops extending the shift).
 * Falls back to `sessionOvertimeMinutes` only when no today overtime request docs exist.
 */
export function resolveTodayOvertimeMinutes(
  todayCairoYmd: string,
  exceptions: ReadonlyArray<Record<string, unknown>>,
  sessionOvertimeMinutes?: number | null,
): number {
  const todayOtRequests = (exceptions || []).filter(
    (x) => x && x.type === "overtime" && String(x.exceptionDate || "") === todayCairoYmd,
  );
  if (todayOtRequests.length > 0) {
    return todayOtRequests
      .filter((x) => String(x.status || "pending") !== "rejected")
      .reduce((sum, x) => sum + Math.max(0, Number(x.lateMinutes) || 0), 0);
  }
  return typeof sessionOvertimeMinutes === "number" &&
    Number.isFinite(sessionOvertimeMinutes) &&
    sessionOvertimeMinutes > 0
    ? Math.round(sessionOvertimeMinutes)
    : 0;
}

export function computeSessionElapsedMs(
  priorMs: number,
  segmentStartMs: number,
  isActive: boolean,
  nowMs: number,
  capMs?: number,
): number {
  const safePrior = Number.isFinite(priorMs) && priorMs > 0 ? priorMs : 0;
  const running =
    isActive && Number.isFinite(segmentStartMs) ? Math.max(0, nowMs - segmentStartMs) : 0;
  const raw = safePrior + running;
  if (typeof capMs === "number" && Number.isFinite(capMs) && capMs > 0) {
    return Math.min(raw, Math.max(safePrior, capMs));
  }
  return raw;
}

/**
 * Evaluates what lifecycle state / action applies to a work session at `opts.nowMs`.
 * Pure & deterministic — runs identically on worker browser, admin live fallback, and server cron.
 */
export function evaluateShiftLifecycle(
  session: ShiftLifecycleSessionInput,
  opts: ShiftLifecycleOptions,
): ShiftLifecycleEvaluation {
  const nowMs = opts.nowMs;
  const todayCairoYmd = opts.todayCairoYmd || cairoYmd(new Date(nowMs));
  const sessionDate = session.date || cairoYmd(new Date(session.startTimeMs || nowMs));

  const standardHours =
    typeof opts.standardHours === "number" && Number.isFinite(opts.standardHours) && opts.standardHours > 0
      ? opts.standardHours
      : typeof session.standardHours === "number" &&
          Number.isFinite(session.standardHours) &&
          session.standardHours > 0
        ? session.standardHours
        : 8;

  const overtimeMinutes = Math.max(
    0,
    typeof opts.overtimeMinutes === "number" && Number.isFinite(opts.overtimeMinutes)
      ? opts.overtimeMinutes
      : typeof session.overtimeMinutes === "number" && Number.isFinite(session.overtimeMinutes)
        ? session.overtimeMinutes
        : 0,
  );

  const allowedMs = computeAllowedShiftMs(standardHours, overtimeMinutes);
  const graceMs =
    typeof opts.autoClockOutGraceMs === "number" &&
    Number.isFinite(opts.autoClockOutGraceMs) &&
    opts.autoClockOutGraceMs >= 0
      ? opts.autoClockOutGraceMs
      : DEFAULT_AUTO_CLOCK_OUT_GRACE_MS;

  const priorMs = Number.isFinite(session.priorMs) && session.priorMs > 0 ? session.priorMs : 0;
  const startTimeMs = Number.isFinite(session.startTimeMs) ? session.startTimeMs : nowMs;
  const segmentStartMs = Number.isFinite(session.segmentStartMs) ? session.segmentStartMs : startTimeMs;

  const normalLimitAtMs = segmentStartMs + Math.max(0, allowedMs - priorMs);
  let shiftLimitAtMs = normalLimitAtMs;

  // Early-arrival protection: if worker clocked in before shiftStartTime (e.g. 09:00 for 10:00 shift)
  // under HR-POL-2026, do not auto-clock-out before the official shift end (18:00 + OT).
  if (opts.policy2026Enabled !== false) {
    const shiftStartMin = parseHmMinutes(opts.shiftStartTime, 10 * 60);
    const firstClockInMin = cairoMinutesOfDay(new Date(startTimeMs));
    if (firstClockInMin < shiftStartMin) {
      const officialEndMs =
        cairoAtYmdMinutes(sessionDate, shiftStartMin + Math.round(standardHours * 60)).getTime() +
        Math.round(overtimeMinutes * 60_000);
      if (officialEndMs > shiftLimitAtMs) {
        shiftLimitAtMs = officialEndMs;
      }
    }
  }

  const autoClockOutDeadlineMs = shiftLimitAtMs + graceMs;
  const rawElapsedMs = priorMs + (session.isActive ? Math.max(0, nowMs - segmentStartMs) : 0);
  const cappedElapsedMs = Math.min(rawElapsedMs, Math.max(priorMs, allowedMs));

  const lastCheckInMs =
    typeof session.lastActiveCheckAtMs === "number" &&
    Number.isFinite(session.lastActiveCheckAtMs) &&
    session.lastActiveCheckAtMs > 0
      ? session.lastActiveCheckAtMs
      : segmentStartMs;

  const base: ShiftLifecycleEvaluation = {
    action: "ok",
    autoClockOutReason: null,
    standardHours,
    overtimeMinutes,
    allowedMs,
    shiftLimitAtMs,
    autoClockOutDeadlineMs,
    rawElapsedMs,
    cappedElapsedMs,
    cappedLogoutMs: Math.min(nowMs, shiftLimitAtMs),
    cappedTotalWorkTimeMs: cappedElapsedMs,
    autoClockOutSecondsRemaining: 0,
    lastCheckInMs,
    checkInSecondsRemaining: CHECKIN_EARLY_WINDOW_SECONDS,
    shouldSendAutoClockOutPush: false,
    shouldSendShiftCompletePush: false,
    shouldSendWarningPush: false,
    shouldSendCheckInPush: false,
    shouldMarkIdle: false,
  };

  if (!session.isActive) {
    return { ...base, action: "inactive" };
  }

  // Priority 1: Past-day unclosed session (session.date < todayCairoYmd)
  if (sessionDate < todayCairoYmd) {
    const endOfDayMs = cairoEndOfDayMs(sessionDate);
    const cappedLogoutMs = Math.max(segmentStartMs, Math.min(shiftLimitAtMs, endOfDayMs));
    const segmentSpanMs = Math.max(0, cappedLogoutMs - segmentStartMs);
    const cappedTotalWorkTimeMs = Math.min(Math.max(priorMs, priorMs + segmentSpanMs), Math.max(priorMs, allowedMs));
    return {
      ...base,
      action: "auto_clock_out",
      autoClockOutReason: "past_day_unclosed",
      cappedElapsedMs: cappedTotalWorkTimeMs,
      cappedLogoutMs,
      cappedTotalWorkTimeMs,
      shouldSendAutoClockOutPush: !session.autoClockOutNotifiedAtMs,
    };
  }

  // Priority 2: Overdue shift auto clock-out (now >= shiftLimitAtMs + graceMs)
  // Strictly suppresses 2h check-in, idle marking, 15m warning, and shift-complete push.
  if (nowMs >= autoClockOutDeadlineMs) {
    const cappedLogoutMs = Math.max(segmentStartMs, shiftLimitAtMs);
    const cappedTotalWorkTimeMs = Math.min(Math.max(priorMs, rawElapsedMs), Math.max(priorMs, allowedMs));
    return {
      ...base,
      action: "auto_clock_out",
      autoClockOutReason: "shift_limit_reached",
      cappedElapsedMs: cappedTotalWorkTimeMs,
      cappedLogoutMs,
      cappedTotalWorkTimeMs,
      shouldSendAutoClockOutPush: !session.autoClockOutNotifiedAtMs,
    };
  }

  // Priority 3: Shift limit reached, within grace countdown before auto clock-out
  // Strictly suppresses 2h check-in and idle marking.
  if (nowMs >= shiftLimitAtMs) {
    const autoClockOutSecondsRemaining = Math.max(
      0,
      Math.ceil((autoClockOutDeadlineMs - nowMs) / 1000),
    );
    return {
      ...base,
      action: "shift_complete",
      cappedLogoutMs: Math.max(segmentStartMs, shiftLimitAtMs),
      cappedTotalWorkTimeMs: Math.min(Math.max(priorMs, rawElapsedMs), Math.max(priorMs, allowedMs)),
      autoClockOutSecondsRemaining,
      shouldSendShiftCompletePush: session.shiftCompleteNotifiedForMs !== allowedMs,
    };
  }

  // Priority 4: Within 15 minutes of shift end — warn, and suppress 2h check-in renewal prompt
  if (nowMs >= shiftLimitAtMs - SHIFT_WARNING_BEFORE_MS) {
    return {
      ...base,
      action: "shift_warning_15m",
      shouldSendWarningPush: session.shiftWarningNotifiedForMs !== allowedMs,
    };
  }

  // Priority 5: Active-shift 2-hour check-in cycle (ONLY when >15m remain before shift end)
  const elapsedSinceCheckIn = Math.max(0, nowMs - lastCheckInMs);
  if (elapsedSinceCheckIn >= CHECKIN_TRIGGER_MS) {
    const msUntilCycleEnd = Math.max(0, CHECKIN_CYCLE_MS - elapsedSinceCheckIn);
    const checkInSecondsRemaining = Math.ceil(msUntilCycleEnd / 1000);
    const shouldSendCheckInPush = session.checkInNotifiedForAtMs !== lastCheckInMs;
    const shouldMarkIdle =
      checkInSecondsRemaining <= 0 &&
      session.presenceStatus !== "idle" &&
      session.idleNotifiedForAtMs !== lastCheckInMs;

    return {
      ...base,
      action: "checkin_due",
      checkInSecondsRemaining,
      shouldSendCheckInPush,
      shouldMarkIdle,
    };
  }

  return base;
}
