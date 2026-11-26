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
/** Hard absolute upper bound for any single shift duration (16 hours) to prevent corrupt-field infinite shifts. */
export const MAX_ABSOLUTE_SHIFT_MS = 16 * 60 * 60 * 1000;

export type AutoClockOutReason = "shift_limit_reached" | "past_day_unclosed";

export type ShiftLifecycleAction =
  | "inactive"
  | "auto_clock_out"
  | "shift_complete"
  | "shift_warning_15m"
  | "checkin_due"
  | "ok";

export interface ShiftLifecycleSessionInput {
  /** Optional workSession doc ID (used to guard out external mission docs). */
  id?: string;
  /** External mission sessions are excluded from regular shift lifecycle notifications. */
  isExternalMission?: boolean;
  /** Calendar date in Africa/Cairo ("YYYY-MM-DD"). */
  date: string;
  isActive: boolean;
  /** First clock-in of the day (epoch ms). Missing/invalid startTimeMs returns action="inactive". */
  startTimeMs: number | null | undefined;
  /** Start of the currently running segment (epoch ms). */
  segmentStartMs?: number | null;
  /** Banked work time from earlier closed segments today (ms). */
  priorMs: number;
  presenceStatus?: string | null;
  /** Authoritative epoch ms of last confirmed 2h check-in (or segment start). */
  lastActiveCheckAtMs?: number | null;
  standardHours?: number | null;
  /** Informational only — ignored by evaluateShiftLifecycle unless explicitly approved via opts.overtimeMinutes. */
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
      ? Math.min(standardHours, 16)
      : 8;
  const otM =
    typeof overtimeMinutes === "number" && Number.isFinite(overtimeMinutes) && overtimeMinutes > 0
      ? overtimeMinutes
      : 0;
  return Math.min(MAX_ABSOLUTE_SHIFT_MS, Math.round(stdH * 3_600_000) + Math.round(otM * 60_000));
}

/**
 * Resolves authoritative ADMIN-APPROVED overtime minutes for `todayCairoYmd` from
 * `exceptionRequests`. Pending or rejected overtime requests NEVER extend a shift or
 * accrue overtime until an admin explicitly approves them (`status === "approved"`).
 * Never falls back to unverified `workSessions.overtimeMinutes`.
 */
export function resolveTodayOvertimeMinutes(
  todayCairoYmd: string,
  exceptions: ReadonlyArray<Record<string, unknown>>,
): number {
  return (exceptions || [])
    .filter(
      (x) =>
        x &&
        x.type === "overtime" &&
        String(x.exceptionDate || x.date || "").slice(0, 10) === todayCairoYmd &&
        String(x.status || "") === "approved",
    )
    .reduce((sum, x) => sum + Math.max(0, Number(x.lateMinutes ?? x.overtimeMinutes) || 0), 0);
}

/**
 * Returns today's pending (awaiting admin approval) overtime minutes purely for
 * informational UI display. Pending minutes MUST NOT extend `allowedMs` or shift end.
 */
export function resolveTodayPendingOvertimeMinutes(
  todayCairoYmd: string,
  exceptions: ReadonlyArray<Record<string, unknown>>,
): number {
  return (exceptions || [])
    .filter(
      (x) =>
        x &&
        x.type === "overtime" &&
        String(x.exceptionDate || x.date || "").slice(0, 10) === todayCairoYmd &&
        (!x.status || String(x.status) === "pending"),
    )
    .reduce((sum, x) => sum + Math.max(0, Number(x.lateMinutes ?? x.overtimeMinutes) || 0), 0);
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
    return Math.min(raw, capMs);
  }
  return raw;
}

/**
 * Evaluates what lifecycle state / action applies to a work session at `opts.nowMs`.
 * Pure & deterministic — runs identically on worker browser, admin live fallback, and server cron.
 *
 * Security & correctness guarantees:
 * - External mission docs (`isExternalMission === true` or `id.startsWith("mission_")`) and
 *   corrupt/ghost sessions with missing `startTimeMs` immediately return `action: "inactive"`
 *   with all notification flags `false` (never fabricating `segmentStartMs = nowMs`).
 * - `overtimeMinutes` comes STRICTLY from `opts.overtimeMinutes` (admin-approved requests,
 *   defaulting to `0`). Unverified `session.overtimeMinutes` is intentionally ignored.
 */
export function evaluateShiftLifecycle(
  session: ShiftLifecycleSessionInput,
  opts: ShiftLifecycleOptions,
): ShiftLifecycleEvaluation {
  const nowMs = opts.nowMs;
  const todayCairoYmd = opts.todayCairoYmd || cairoYmd(new Date(nowMs));

  const standardHours =
    typeof opts.standardHours === "number" && Number.isFinite(opts.standardHours) && opts.standardHours > 0
      ? Math.min(opts.standardHours, 16)
      : typeof session.standardHours === "number" &&
          Number.isFinite(session.standardHours) &&
          session.standardHours > 0
        ? Math.min(session.standardHours, 16)
        : 8;

  // Approved-only overtime: NEVER fall back to unverified `session.overtimeMinutes`.
  const overtimeMinutes = Math.max(
    0,
    typeof opts.overtimeMinutes === "number" && Number.isFinite(opts.overtimeMinutes)
      ? opts.overtimeMinutes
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
  const isExternalMission =
    session.isExternalMission === true || Boolean(session.id?.startsWith("mission_"));
  const hasValidStart =
    typeof session.startTimeMs === "number" &&
    Number.isFinite(session.startTimeMs) &&
    session.startTimeMs > 0;

  // Reject inactive, external mission, or corrupt/ghost sessions without a valid startTimeMs
  if (!session.isActive || isExternalMission || !hasValidStart) {
    const safeCap = Math.min(priorMs, allowedMs);
    return {
      action: "inactive",
      autoClockOutReason: null,
      standardHours,
      overtimeMinutes,
      allowedMs,
      shiftLimitAtMs: hasValidStart ? (session.startTimeMs as number) + allowedMs : nowMs,
      autoClockOutDeadlineMs: (hasValidStart ? (session.startTimeMs as number) + allowedMs : nowMs) + graceMs,
      rawElapsedMs: priorMs,
      cappedElapsedMs: safeCap,
      cappedLogoutMs: nowMs,
      cappedTotalWorkTimeMs: safeCap,
      autoClockOutSecondsRemaining: 0,
      lastCheckInMs: hasValidStart ? (session.startTimeMs as number) : 0,
      checkInSecondsRemaining: CHECKIN_EARLY_WINDOW_SECONDS,
      shouldSendAutoClockOutPush: false,
      shouldSendShiftCompletePush: false,
      shouldSendWarningPush: false,
      shouldSendCheckInPush: false,
      shouldMarkIdle: false,
    };
  }

  const startTimeMs = session.startTimeMs as number;
  const sessionDate = session.date || cairoYmd(new Date(startTimeMs));
  const segmentStartMs =
    typeof session.segmentStartMs === "number" &&
    Number.isFinite(session.segmentStartMs) &&
    session.segmentStartMs > 0
      ? session.segmentStartMs
      : startTimeMs;

  const normalLimitAtMs = segmentStartMs + Math.max(0, allowedMs - priorMs);
  let shiftLimitAtMs = normalLimitAtMs;

  // Early-arrival protection: if worker clocked in before shiftStartTime (e.g. 09:00 for 10:00 shift)
  // under HR-POL-2026, do not auto-clock-out before the official shift end (18:00 + approved OT).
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
  const rawElapsedMs = priorMs + Math.max(0, nowMs - segmentStartMs);
  const cappedElapsedMs = Math.min(rawElapsedMs, allowedMs);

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

  // Priority 1: Past-day unclosed session (session.date < todayCairoYmd)
  if (sessionDate < todayCairoYmd) {
    const endOfDayMs = cairoEndOfDayMs(sessionDate);
    const cappedLogoutMs = Math.max(segmentStartMs, Math.min(shiftLimitAtMs, endOfDayMs));
    const segmentSpanMs = Math.max(0, cappedLogoutMs - segmentStartMs);
    const cappedTotalWorkTimeMs = Math.min(Math.max(priorMs, priorMs + segmentSpanMs), allowedMs);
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
    const cappedTotalWorkTimeMs = Math.min(Math.max(priorMs, rawElapsedMs), allowedMs);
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
      cappedTotalWorkTimeMs: Math.min(Math.max(priorMs, rawElapsedMs), allowedMs),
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
