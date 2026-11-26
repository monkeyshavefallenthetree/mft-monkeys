import {
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import type { DocumentData, Firestore, QueryDocumentSnapshot } from "firebase/firestore";
import { cairoDayGap, cairoMinutesOfDay, cairoYmd, formatCairoTime } from "./cairoTime";
import {
  CHECKIN_TRIGGER_MS,
  computeAllowedShiftMs,
  evaluateShiftLifecycle,
  resolveTodayOvertimeMinutes,
  type AutoClockOutReason,
} from "./shiftLifecycle";
import type { HrSettings } from "./hrShared";

/**
 * A worker's attendance record for one Cairo calendar day (strictly ONE regular shift per day).
 *
 * `priorMs` (`bankedWorkTime` in Firestore) holds any legacy banked duration and `segmentStart`
 * (`segmentStartAt` in Firestore) is when the running shift started, so
 * `totalWorkTime = priorMs + (now - segmentStart)` never loses elapsed time when a phone screen
 * locks, a tab closes, or the worker attaches from a second device. Once ended (`isActive: false`),
 * today's shift cannot be reopened.
 */
export type WorkSessionState = {
  id: string;
  /** Calendar date in Africa/Cairo ("YYYY-MM-DD"). */
  date: string;
  /** First clock-in of the day (used for lateness + "started at"). */
  startTime: Date;
  /** Start of the currently running segment. */
  segmentStart: Date;
  /** Work time banked from earlier closed segments today (ms). */
  priorMs: number;
  isActive: boolean;
  workerId?: string;
  workerName?: string;
  presenceStatus?: string;
  standardHours?: number;
  overtimeMinutes?: number;
  allowedShiftMs?: number;
  autoClockedOut?: boolean;
  autoClockOutReason?: AutoClockOutReason | null;
  /** Authoritative epoch ms of last confirmed 2h check-in (or segment start). */
  lastActiveCheckAtMs?: number | null;
  /** Notification deduplication markers synced from Firestore. */
  checkInNotifiedForAtMs?: number | null;
  idleNotifiedForAtMs?: number | null;
  shiftWarningNotifiedForMs?: number | null;
  shiftCompleteNotifiedForMs?: number | null;
  autoClockOutNotifiedAtMs?: number | null;
};

export type InitWorkSessionResult =
  | { status: "started" | "attached"; state: WorkSessionState }
  | { status: "already_completed_today"; state: WorkSessionState };

export type EndWorkSessionResult = {
  state: WorkSessionState;
  /** True ONLY when this transaction actually transitioned `isActive: true -> false`. */
  didTransition: boolean;
};

export type RemoteTodaySession = {
  state: WorkSessionState;
  taskIds: string[];
  taskNote: string;
  /** Authoritative epoch ms of last confirmed 2h check-in (or segment start). */
  lastCheckInMs: number;
};

export type EndWorkSessionOptions = {
  nowMs?: number;
  autoClockOut?: boolean;
  reason?: AutoClockOutReason | null;
  cappedLogoutTime?: Date;
  cappedTotalWorkTimeMs?: number;
  /** Approved shift cap (ms) for manual clock-out totalWorkTime capping. */
  maxTotalWorkTimeMs?: number;
  markAutoClockOutNotified?: boolean;
};

export type ReconciledPastSession = {
  id: string;
  date: string;
  cappedLogoutMs: number;
  cappedTotalWorkTimeMs: number;
  didTransition: boolean;
  shouldSendAutoClockOutPush: boolean;
};

function toDateSafe(val: unknown): Date | null {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  if (
    typeof val === "object" &&
    val !== null &&
    "toDate" in val &&
    typeof (val as { toDate: unknown }).toDate === "function"
  ) {
    const d = (val as { toDate: () => Date }).toDate();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
  }
  if (typeof val === "object" && val !== null && "seconds" in val) {
    const secs = Number((val as { seconds: unknown }).seconds);
    if (Number.isFinite(secs)) return new Date(secs * 1000);
  }
  if (typeof val === "string" || typeof val === "number") {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function toFiniteMs(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  const d = toDateSafe(val);
  return d ? d.getTime() : null;
}

function isRegularClockInDoc(id: string, data: DocumentData): boolean {
  return !id.startsWith("mission_") && data?.isExternalMission !== true;
}

function parseHmMin(hm: string | undefined, fallback: number): number {
  if (!hm) return fallback;
  const [hStr, mStr] = String(hm).split(":");
  const h = parseInt(hStr || "", 10);
  const m = parseInt(mStr || "0", 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return fallback;
  return h * 60 + m;
}

function computeAttendanceStatus(
  clockInDate: Date,
  hrSettings?: Partial<HrSettings> | null,
): { isLate: boolean; attendanceStatus: "on-time" | "late" | "very-late" } {
  const shiftStartMin = parseHmMin(hrSettings?.shiftStartTime, 10 * 60);
  const grace =
    typeof hrSettings?.gracePeriodMinutes === "number" && Number.isFinite(hrSettings.gracePeriodMinutes)
      ? hrSettings.gracePeriodMinutes
      : 60;
  const second =
    typeof hrSettings?.secondThresholdMinutes === "number" && Number.isFinite(hrSettings.secondThresholdMinutes)
      ? hrSettings.secondThresholdMinutes
      : 120;
  const clockMin = cairoMinutesOfDay(clockInDate);
  const lateCutoff = shiftStartMin + grace;
  const veryLateCutoff = shiftStartMin + Math.max(second, grace);
  if (clockMin <= lateCutoff) {
    return { isLate: false, attendanceStatus: "on-time" };
  }
  if (clockMin > veryLateCutoff) {
    return { isLate: true, attendanceStatus: "very-late" };
  }
  return { isLate: true, attendanceStatus: "late" };
}

function extractDocClosedWorkMs(data: DocumentData): number {
  const storedTotal = typeof data.totalWorkTime === "number" && Number.isFinite(data.totalWorkTime)
    ? Math.max(0, data.totalWorkTime)
    : 0;
  const storedBanked = typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
    ? Math.max(0, data.bankedWorkTime)
    : 0;
  if (storedTotal > 0 || storedBanked > 0) {
    return Math.max(storedTotal, storedBanked);
  }
  const s = toDateSafe(data.startTime) ?? toDateSafe(data.loginTime);
  const e = toDateSafe(data.logoutTime) ?? toDateSafe(data.endTime);
  if (s && e && e.getTime() > s.getTime()) {
    return e.getTime() - s.getTime();
  }
  return 0;
}

/**
 * Reconstructs today's authoritative WorkSessionState from one or more Firestore docs
 * for `(uid, today)`. Preserves the earliest `startTime`/`loginTime` of the day,
 * consolidates any secondary closed legacy docs from the same Cairo day, and never
 * resets `segmentStart` when the shift is already active.
 */
export function buildRemoteTodaySession(
  uid: string,
  docs: Array<{ id: string; data: DocumentData }>,
  dateYmd: string = cairoYmd(),
): RemoteTodaySession | null {
  const regularDocs = docs.filter((d) => isRegularClockInDoc(d.id, d.data));
  if (regularDocs.length === 0) return null;

  const deterministicId = `${uid}_${dateYmd}`;

  // Always preserve the earliest clock-in timestamp across any docs created today
  let earliestStart: Date | null = null;
  for (const d of regularDocs) {
    const s =
      toDateSafe(d.data.startTime) ??
      toDateSafe(d.data.loginTime) ??
      toDateSafe(d.data.createdAt);
    if (s && (!earliestStart || s.getTime() < earliestStart.getTime())) {
      earliestStart = s;
    }
  }
  const startTime = earliestStart ?? new Date();

  // Prefer the currently active deterministic doc, then any active doc, then deterministic doc, then latest updated
  const sorted = [...regularDocs].sort((a, b) => {
    const aUpd = toDateSafe(a.data.lastUpdated)?.getTime() ?? toDateSafe(a.data.loginTime)?.getTime() ?? 0;
    const bUpd = toDateSafe(b.data.lastUpdated)?.getTime() ?? toDateSafe(b.data.loginTime)?.getTime() ?? 0;
    return bUpd - aUpd;
  });
  const primary =
    regularDocs.find((d) => Boolean(d.data.isActive) && d.id === deterministicId) ??
    regularDocs.find((d) => Boolean(d.data.isActive)) ??
    regularDocs.find((d) => d.id === deterministicId) ??
    sorted[0]!;

  const data = primary.data;
  const isActive = Boolean(data.isActive);
  let priorMs = 0;
  let segmentStart = startTime;

  if (isActive) {
    const explicitSegStart = toDateSafe(data.segmentStartAt);
    if (explicitSegStart) {
      segmentStart = explicitSegStart;
      priorMs = typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
        ? Math.max(0, data.bankedWorkTime)
        : 0;
    } else {
      // Legacy active session without explicit `segmentStartAt`
      const logoutDate = toDateSafe(data.logoutTime);
      const lastLoginDate = toDateSafe(data.lastLoginTime);
      if (!logoutDate) {
        priorMs = 0;
        segmentStart = startTime;
      } else if (lastLoginDate && lastLoginDate.getTime() >= logoutDate.getTime()) {
        const lastUpd = toDateSafe(data.lastUpdated) ?? lastLoginDate;
        const alreadyInSeg = Math.max(0, lastUpd.getTime() - lastLoginDate.getTime());
        const storedTotal = typeof data.totalWorkTime === "number" ? data.totalWorkTime : 0;
        priorMs =
          typeof data.bankedWorkTime === "number"
            ? Math.max(0, data.bankedWorkTime)
            : Math.max(0, storedTotal - alreadyInSeg);
        segmentStart = lastLoginDate;
      } else {
        priorMs = 0;
        segmentStart = startTime;
      }
    }
  } else {
    priorMs = extractDocClosedWorkMs(data);
    segmentStart = toDateSafe(data.logoutTime) ?? toDateSafe(data.endTime) ?? startTime;
  }

  // Consolidate any secondary closed legacy docs for the exact same Cairo date so worker & admin totals match
  for (const other of regularDocs) {
    if (other.id === primary.id) continue;
    if (Boolean(other.data.isActive)) continue;
    const otherEnd = toDateSafe(other.data.logoutTime) ?? toDateSafe(other.data.endTime);
    // Only add if the secondary doc closed strictly before the primary segment started (non-overlapping)
    if (!otherEnd || otherEnd.getTime() <= segmentStart.getTime()) {
      priorMs += extractDocClosedWorkMs(other.data);
    }
  }

  const rawShiftTasks = Array.isArray(data.shiftTasks) ? data.shiftTasks : [];
  const taskIds = rawShiftTasks
    .map((t: unknown) => (t && typeof t === "object" && "id" in t ? String((t as { id: unknown }).id || "") : ""))
    .filter(Boolean);
  const taskNote = typeof data.currentTaskNote === "string" ? data.currentTaskNote : "";

  // Prefer explicit numeric `lastActiveCheckAtMs` so Firestore `serverTimestamp()` local-echo `null`
  // never falls back to an hours-old `segmentStart` and triggers false check-in alerts.
  const explicitCheckMs =
    typeof data.lastActiveCheckAtMs === "number" && Number.isFinite(data.lastActiveCheckAtMs) && data.lastActiveCheckAtMs > 0
      ? data.lastActiveCheckAtMs
      : null;
  const tsCheckMs = toDateSafe(data.lastActiveCheckAt)?.getTime() ?? null;
  const fallbackCheckMs = isActive ? segmentStart.getTime() : startTime.getTime();
  const lastCheckInMs =
    explicitCheckMs && tsCheckMs
      ? Math.max(explicitCheckMs, tsCheckMs)
      : (explicitCheckMs ?? tsCheckMs ?? fallbackCheckMs);

  const standardHours =
    typeof data.standardHours === "number" && Number.isFinite(data.standardHours) && data.standardHours > 0
      ? data.standardHours
      : undefined;
  const overtimeMinutes =
    typeof data.overtimeMinutes === "number" && Number.isFinite(data.overtimeMinutes) && data.overtimeMinutes >= 0
      ? data.overtimeMinutes
      : undefined;
  const allowedShiftMs =
    typeof data.allowedShiftMs === "number" && Number.isFinite(data.allowedShiftMs) && data.allowedShiftMs > 0
      ? data.allowedShiftMs
      : undefined;

  return {
    state: {
      id: primary.id,
      date: typeof data.date === "string" && data.date ? data.date : dateYmd,
      startTime,
      segmentStart,
      priorMs,
      isActive,
      workerId: uid,
      workerName: typeof data.workerName === "string" ? data.workerName : undefined,
      presenceStatus: typeof data.presenceStatus === "string" ? data.presenceStatus : undefined,
      standardHours,
      overtimeMinutes,
      allowedShiftMs,
      autoClockedOut: Boolean(data.autoClockedOut),
      autoClockOutReason:
        data.autoClockOutReason === "shift_limit_reached" || data.autoClockOutReason === "past_day_unclosed"
          ? data.autoClockOutReason
          : null,
      lastActiveCheckAtMs: lastCheckInMs,
      checkInNotifiedForAtMs: toFiniteMs(data.checkInNotifiedForAtMs),
      idleNotifiedForAtMs: toFiniteMs(data.idleNotifiedForAtMs),
      shiftWarningNotifiedForMs: toFiniteMs(data.shiftWarningNotifiedForMs),
      shiftCompleteNotifiedForMs: toFiniteMs(data.shiftCompleteNotifiedForMs),
      autoClockOutNotifiedAtMs: toFiniteMs(data.autoClockOutNotifiedAt),
    },
    taskIds,
    taskNote,
    lastCheckInMs,
  };
}

/** Total worked time today, including the running segment. Optionally capped at `capMs`. */
export function workedMs(
  session: WorkSessionState | null,
  now = Date.now(),
  capMs?: number,
): number {
  if (!session) return 0;
  const safePrior = Number.isFinite(session.priorMs) && session.priorMs > 0 ? session.priorMs : 0;
  const running = session.isActive ? Math.max(0, now - session.segmentStart.getTime()) : 0;
  const raw = safePrior + running;
  if (typeof capMs === "number" && Number.isFinite(capMs) && capMs > 0) {
    return Math.min(raw, capMs);
  }
  return raw;
}

/**
 * Fetches today's shift session directly from Firestore (keyed by Africa/Cairo date).
 */
export async function fetchTodayWorkSession(
  db: Firestore,
  uid: string,
  now = new Date(),
): Promise<RemoteTodaySession | null> {
  if (!uid) return null;
  const today = cairoYmd(now);
  const deterministicRef = doc(db, "workSessions", `${uid}_${today}`);
  const q = query(
    collection(db, "workSessions"),
    where("workerId", "==", uid),
    where("date", "==", today),
  );

  const [directRes, queryRes] = await Promise.allSettled([
    Promise.race([
      getDoc(deterministicRef),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
    ]),
    Promise.race([
      getDocs(q),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
    ]),
  ]);

  const byId = new Map<string, { id: string; data: DocumentData }>();
  if (directRes.status === "fulfilled" && directRes.value && directRes.value.exists()) {
    const dData = directRes.value.data();
    if (dData.workerId === uid && dData.date === today) {
      byId.set(directRes.value.id, { id: directRes.value.id, data: dData });
    }
  }
  if (queryRes.status === "fulfilled" && queryRes.value) {
    queryRes.value.forEach((d: QueryDocumentSnapshot<DocumentData>) => {
      byId.set(d.id, { id: d.id, data: d.data() });
    });
  }

  return buildRemoteTodaySession(uid, Array.from(byId.values()), today);
}

/**
 * Subscribes in real time to today's workSession(s) for `uid` (for the given Cairo `dateYmd`)
 * so starting, confirming check-ins, overtime extensions, or ending a shift on one device
 * or via server cron immediately syncs across all other open devices/tabs.
 */
export function subscribeTodayWorkSession(
  db: Firestore,
  uid: string,
  onChange: (remote: RemoteTodaySession | null) => void,
  dateYmd: string = cairoYmd(),
): () => void {
  if (!uid) return () => {};
  const q = query(
    collection(db, "workSessions"),
    where("workerId", "==", uid),
    where("date", "==", dateYmd),
  );
  return onSnapshot(
    q,
    (snap) => {
      const docs = snap.docs.map((d) => ({ id: d.id, data: d.data() }));
      onChange(buildRemoteTodaySession(uid, docs, dateYmd));
    },
    () => {
      /* ignore transient snapshot errors */
    },
  );
}

/**
 * Finds and atomically auto-closes any unclosed (`isActive == true`) sessions belonging
 * to `uid` from previous Cairo calendar days (`date < todayCairoYmd`), capping their
 * logout time and `totalWorkTime` to the approved shift limit / end of that Cairo day.
 *
 * Truthfulness & rule guarantees:
 * - Runs each close inside `runTransaction` verifying `isActive === true` so duplicate tabs
 *   and server cron never double-notify.
 * - Ghost/corrupt docs missing `startTime` & `loginTime` are silently cleaned up (no push).
 * - Past sessions older than 2 Cairo days are closed silently (no stale-history push spam).
 * - Uses ONLY admin-approved overtime from `approvedExceptions` (default 0; never trusts
 *   unverified `workSessions.overtimeMinutes`) and never mutates forbidden rule keys.
 */
export async function reconcileStalePastSessions(
  db: Firestore,
  uid: string,
  hrSettings?: Partial<HrSettings> | null,
  nowMs: number = Date.now(),
  approvedExceptions?: ReadonlyArray<Record<string, unknown>>,
): Promise<ReconciledPastSession[]> {
  if (!uid) return [];
  const todayCairo = cairoYmd(new Date(nowMs));
  const reconciled: ReconciledPastSession[] = [];

  try {
    const q = query(
      collection(db, "workSessions"),
      where("workerId", "==", uid),
      where("isActive", "==", true),
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      const initialData = d.data();
      if (!isRegularClockInDoc(d.id, initialData)) continue;
      const initialStart = toDateSafe(initialData.startTime) ?? toDateSafe(initialData.loginTime);
      const initialDocDate =
        typeof initialData.date === "string" && initialData.date
          ? initialData.date
          : initialStart
            ? cairoYmd(initialStart)
            : "";
      // Only skip if it clearly has a date >= todayCairo AND a valid startTime
      if (initialDocDate && initialDocDate >= todayCairo && initialStart) continue;

      const sessionRef = doc(db, "workSessions", d.id);
      const txOut = await runTransaction(db, async (tx) => {
        const freshSnap = await tx.get(sessionRef);
        if (!freshSnap.exists()) return null;
        const data = freshSnap.data();
        if (data.isActive !== true || !isRegularClockInDoc(d.id, data)) return null;

        const startDate = toDateSafe(data.startTime) ?? toDateSafe(data.loginTime);
        const docDate =
          typeof data.date === "string" && data.date
            ? data.date
            : startDate
              ? cairoYmd(startDate)
              : todayCairo;

        // Ghost/corrupt session with missing startTime & loginTime -> silent cleanup
        if (!startDate) {
          tx.update(sessionRef, {
            isActive: false,
            presenceStatus: "offline",
            segmentStartAt: null,
            autoClockedOut: true,
            autoClockOutReason: "invalid_or_unapproved_cleanup",
            autoClockedOutAt: serverTimestamp(),
            autoClockOutNotifiedAt: serverTimestamp(),
            completedAt: serverTimestamp(),
            lastUpdated: serverTimestamp(),
          });
          return {
            id: d.id,
            date: docDate,
            cappedLogoutMs: nowMs,
            cappedTotalWorkTimeMs: 0,
            didTransition: true,
            shouldSendAutoClockOutPush: false,
          } satisfies ReconciledPastSession;
        }

        if (docDate >= todayCairo) return null;

        const segStart = toDateSafe(data.segmentStartAt) ?? startDate;
        const priorMs =
          typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
            ? Math.max(0, data.bankedWorkTime)
            : 0;
        const stdHours =
          typeof data.standardHours === "number" && data.standardHours > 0
            ? data.standardHours
            : hrSettings?.standardHours || 8;
        const approvedOtMins = approvedExceptions
          ? resolveTodayOvertimeMinutes(docDate, approvedExceptions)
          : 0;

        const ev = evaluateShiftLifecycle(
          {
            id: d.id,
            isExternalMission: data.isExternalMission === true,
            date: docDate,
            isActive: true,
            startTimeMs: startDate.getTime(),
            segmentStartMs: segStart.getTime(),
            priorMs,
            presenceStatus: typeof data.presenceStatus === "string" ? data.presenceStatus : null,
            lastActiveCheckAtMs: toFiniteMs(data.lastActiveCheckAtMs) ?? toFiniteMs(data.lastActiveCheckAt),
            standardHours: stdHours,
            autoClockOutNotifiedAtMs: toFiniteMs(data.autoClockOutNotifiedAt),
          },
          {
            nowMs,
            todayCairoYmd: todayCairo,
            standardHours: stdHours,
            overtimeMinutes: approvedOtMins,
            policy2026Enabled: hrSettings?.policy2026Enabled,
            shiftStartTime: hrSettings?.shiftStartTime,
            lateCutoffTime: undefined,
          },
        );

        if (ev.action !== "auto_clock_out") return null;
        const logoutDate = new Date(ev.cappedLogoutMs);
        const dayGap = cairoDayGap(docDate, todayCairo);
        const isRecentPast = dayGap >= 1 && dayGap <= 2;
        const shouldNotify = ev.shouldSendAutoClockOutPush && isRecentPast;

        tx.update(sessionRef, {
          isActive: false,
          logoutTime: logoutDate,
          endTime: logoutDate,
          bankedWorkTime: ev.cappedTotalWorkTimeMs,
          totalWorkTime: ev.cappedTotalWorkTimeMs,
          segmentStartAt: null,
          presenceStatus: "offline",
          autoClockedOut: true,
          autoClockOutReason: "past_day_unclosed",
          autoClockedOutAt: serverTimestamp(),
          completedAt: serverTimestamp(),
          lastUpdated: serverTimestamp(),
          ...(shouldNotify || !isRecentPast ? { autoClockOutNotifiedAt: serverTimestamp() } : {}),
        });

        return {
          id: d.id,
          date: docDate,
          cappedLogoutMs: ev.cappedLogoutMs,
          cappedTotalWorkTimeMs: ev.cappedTotalWorkTimeMs,
          didTransition: true,
          shouldSendAutoClockOutPush: shouldNotify,
        } satisfies ReconciledPastSession;
      });

      if (txOut) reconciled.push(txOut);
    }
  } catch (err) {
    console.warn("[session] reconcileStalePastSessions warning:", err);
  }

  return reconciled;
}

/**
 * Pure server-clock-safe start-time & initial-elapsed resolver for `initWorkSession`.
 * Always trusts a valid server-aligned `requestedStartTime` and `nowMs` regardless of
 * local device clock skew, preventing skewed `Date.now()` from either discarding
 * `requestedStartTime` or inflating `initialElapsedMs` at second 0 of a fresh shift.
 */
export function resolveSessionStartClock(opts?: {
  requestedStartTime?: Date;
  nowMs?: number;
  fallbackNowMs?: number;
}): { clickNow: Date; nowMs: number; initialElapsedMs: number } {
  const hasValidReq =
    opts?.requestedStartTime instanceof Date &&
    !Number.isNaN(opts.requestedStartTime.getTime());
  const hasValidNow = typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs);
  const fallbackMs =
    typeof opts?.fallbackNowMs === "number" && Number.isFinite(opts.fallbackNowMs)
      ? opts.fallbackNowMs
      : Date.now();

  const clickNow = hasValidReq
    ? opts!.requestedStartTime!
    : new Date(hasValidNow ? opts!.nowMs! : fallbackMs);
  const nowMs = hasValidNow
    ? Math.max(opts!.nowMs!, clickNow.getTime())
    : clickNow.getTime();
  const initialElapsedMs = Math.max(0, nowMs - clickNow.getTime());
  return { clickNow, nowMs, initialElapsedMs };
}

/**
 * Transaction-safe clock-in / active-session attach for today's Cairo date.
 *
 * Enforces STRICTLY ONE regular shift per Cairo calendar day:
 * - If no doc exists yet for `workSessions/{uid}_{cairoToday}` -> creates it atomically
 *   with `overtimeMinutes: 0`, `isExternalMission: false`, and fires ONE deduped
 *   `worker_clock_in` admin notification (`dedupeDocId: shift_clockin_${id}`).
 * - If an active session already exists -> attaches seamlessly (reload / 2nd device)
 *   without resetting `startTime`, `segmentStartAt`, `bankedWorkTime`, `presenceStatus`,
 *   or writing forbidden keys (`workerId`, `date`, `overtimeMinutes`, `allowedShiftMs`,
 *   `isExternalMission`), and does NOT fire a duplicate clock-in admin notification.
 * - If today's session already ended (`isActive: false`) -> REFUSES to reopen with ZERO
 *   Firestore writes and ZERO notifications, returning `{ status: "already_completed_today", state }`.
 */
export async function initWorkSession(
  db: Firestore,
  worker: {
    uid: string;
    firstName?: string;
    lastName?: string;
    email?: string;
    department?: string;
    role?: string;
  },
  shiftPlan?: {
    selectedTasks?: Array<{ id: string; title: string; projectName?: string }>;
    note?: string;
    sendNotification?: boolean;
    /** Exact timestamp when the worker clicked "Start Shift" (server-clock aligned). */
    requestedStartTime?: Date;
    /** Current server-aligned epoch ms (avoids local device clock skew in initial elapsed time). */
    nowMs?: number;
    hrSettings?: Partial<HrSettings> | null;
    /** Approved-only overtime minutes (informational for local live elapsed cap on attach; NEVER written to Firestore on create/update). */
    overtimeMinutes?: number;
  },
): Promise<InitWorkSessionResult | null> {
  const { clickNow, nowMs: resolvedNowMs, initialElapsedMs } = resolveSessionStartClock({
    requestedStartTime: shiftPlan?.requestedStartTime,
    nowMs: shiftPlan?.nowMs,
  });
  const today = cairoYmd(clickNow);
  const fullName =
    `${worker.firstName ?? ""} ${worker.lastName ?? ""}`.trim() || worker.email || "Team Member";

  const selectedTasks = (shiftPlan?.selectedTasks ?? []).map((t) => {
    const item: { id: string; title: string; projectName?: string } = {
      id: String(t.id || ""),
      title: String(t.title || "Untitled Task"),
    };
    if (t.projectName) {
      item.projectName = String(t.projectName);
    }
    return item;
  });
  const taskSummaryList = selectedTasks.map((t) =>
    t.projectName ? `[${t.projectName}] ${t.title}` : t.title,
  );
  if (shiftPlan?.note?.trim()) {
    taskSummaryList.push(shiftPlan.note.trim());
  }
  const tasksSummaryText =
    taskSummaryList.length > 0 ? taskSummaryList.join(" ، ") : "مهام التشغيل العامة (General Tasks)";
  const shouldNotify = shiftPlan?.sendNotification !== false && Boolean(shiftPlan);

  const standardHours =
    typeof shiftPlan?.hrSettings?.standardHours === "number" &&
    Number.isFinite(shiftPlan.hrSettings.standardHours) &&
    shiftPlan.hrSettings.standardHours > 0
      ? shiftPlan.hrSettings.standardHours
      : 8;
  const approvedOtHint = Math.max(0, Number(shiftPlan?.overtimeMinutes) || 0);

  const sendShiftStartNotification = (sessionId: string, startRef: Date) => {
    if (!worker.uid || !shouldNotify) return;
    const timeStr = formatCairoTime(startRef);
    import("./adminNotifications")
      .then(({ notifyAdmins }) =>
        notifyAdmins(db, {
          targetRoles: ["super_admin", "ops_admin", "hr_admin"],
          category: "task",
          eventType: "worker_clock_in",
          title: `🟢 بدء الشيفت واختيار المهام: ${fullName}`,
          body: `${fullName} بدأ الشيفت الآن (${timeStr}) وسيعمل على المهام: ${tasksSummaryText}`,
          href: "/admin/work-sessions",
          actorUid: worker.uid,
          actorName: fullName,
          entityId: sessionId,
          dedupeDocId: `shift_clockin_${sessionId}`,
          urgent: true,
        }),
      )
      .catch(() => {});
  };

  // Pre-check any existing regular session for today (including legacy non-deterministic doc IDs)
  const deterministicId = `${worker.uid}_${today}`;
  let targetDocId = deterministicId;
  try {
    const existingRemote = await fetchTodayWorkSession(db, worker.uid, clickNow);
    if (existingRemote) {
      if (!existingRemote.state.isActive) {
        return { status: "already_completed_today", state: existingRemote.state };
      }
      if (existingRemote.state.id !== deterministicId) {
        targetDocId = existingRemote.state.id;
      }
    }
  } catch {
    // Even if query fails, the transaction below reads `deterministicId` authoritatively
    // before deciding whether to create, attach, or block a second shift.
  }

  const deterministicRef = doc(db, "workSessions", deterministicId);
  const targetRef = targetDocId === deterministicId ? deterministicRef : doc(db, "workSessions", targetDocId);

  try {
    const txResult = await runTransaction(db, async (tx): Promise<InitWorkSessionResult> => {
      let docRef = targetRef;
      let snap = await tx.get(targetRef);
      if (!snap.exists() && targetDocId !== deterministicId) {
        docRef = deterministicRef;
        snap = await tx.get(deterministicRef);
      }

      if (snap.exists()) {
        const data = snap.data();
        const existingStart =
          toDateSafe(data.startTime) ??
          toDateSafe(data.loginTime) ??
          toDateSafe(data.createdAt) ??
          clickNow;
        const wasActive = Boolean(data.isActive);
        const effStdHours =
          typeof data.standardHours === "number" && Number.isFinite(data.standardHours) && data.standardHours > 0
            ? data.standardHours
            : standardHours;
        const allowedShiftMs = computeAllowedShiftMs(effStdHours, approvedOtHint);

        // STRICT ONE-SHIFT-PER-DAY GUARD: never reopen an already closed session for today.
        if (!wasActive) {
          const closedWorkMs = extractDocClosedWorkMs(data);
          const closedEnd = toDateSafe(data.logoutTime) ?? toDateSafe(data.endTime) ?? existingStart;
          return {
            status: "already_completed_today",
            state: {
              id: docRef.id,
              date: typeof data.date === "string" && data.date ? data.date : today,
              startTime: existingStart,
              segmentStart: closedEnd,
              priorMs: closedWorkMs,
              isActive: false,
              workerId: worker.uid,
              workerName: fullName,
              presenceStatus: "offline",
              standardHours: effStdHours,
              overtimeMinutes: approvedOtHint,
              allowedShiftMs,
              autoClockedOut: Boolean(data.autoClockedOut),
              autoClockOutReason:
                data.autoClockOutReason === "shift_limit_reached" ||
                data.autoClockOutReason === "past_day_unclosed"
                  ? data.autoClockOutReason
                  : null,
              lastActiveCheckAtMs:
                toFiniteMs(data.lastActiveCheckAtMs) ??
                toFiniteMs(data.lastActiveCheckAt) ??
                existingStart.getTime(),
              checkInNotifiedForAtMs: toFiniteMs(data.checkInNotifiedForAtMs),
              idleNotifiedForAtMs: toFiniteMs(data.idleNotifiedForAtMs),
              shiftWarningNotifiedForMs: toFiniteMs(data.shiftWarningNotifiedForMs),
              shiftCompleteNotifiedForMs: toFiniteMs(data.shiftCompleteNotifiedForMs),
              autoClockOutNotifiedAtMs: toFiniteMs(data.autoClockOutNotifiedAt),
            },
          };
        }

        // Attach to already-active shift (reload / 2nd device): preserve startTime, segmentStartAt,
        // bankedWorkTime, presenceStatus (never un-idle), and NEVER touch rule-protected fields.
        const explicitSeg = toDateSafe(data.segmentStartAt);
        const segmentStart = explicitSeg ?? existingStart;
        const priorMs =
          typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
            ? Math.max(0, data.bankedWorkTime)
            : 0;
        const liveElapsed = Math.min(
          priorMs + Math.max(0, resolvedNowMs - segmentStart.getTime()),
          allowedShiftMs,
        );
        const preservedPresence = data.presenceStatus === "idle" ? "idle" : "active";

        const updatePayload: Record<string, unknown> = {
          workerName: fullName,
          workerEmail: worker.email ?? data.workerEmail ?? "",
          ...(worker.department ? { department: worker.department } : {}),
          ...(worker.role ? { role: worker.role } : {}),
          presenceStatus: preservedPresence,
          totalWorkTime: liveElapsed,
          lastUpdated: serverTimestamp(),
        };

        const resolvedLastCheckInMs =
          toFiniteMs(data.lastActiveCheckAtMs) ??
          toFiniteMs(data.lastActiveCheckAt) ??
          segmentStart.getTime();

        if (!toFiniteMs(data.lastActiveCheckAtMs)) {
          updatePayload.lastActiveCheckAtMs = resolvedLastCheckInMs;
        }

        if (shiftPlan) {
          updatePayload.currentTaskTitle = tasksSummaryText;
          updatePayload.currentTaskNote = shiftPlan.note?.trim() || null;
          updatePayload.shiftTasks = selectedTasks;
        }

        tx.update(docRef, updatePayload);

        return {
          status: "attached",
          state: {
            id: docRef.id,
            date: typeof data.date === "string" && data.date ? data.date : today,
            startTime: existingStart,
            segmentStart,
            priorMs,
            isActive: true,
            workerId: worker.uid,
            workerName: fullName,
            presenceStatus: preservedPresence,
            standardHours: effStdHours,
            overtimeMinutes: approvedOtHint,
            allowedShiftMs,
            autoClockedOut: false,
            autoClockOutReason: null,
            lastActiveCheckAtMs: resolvedLastCheckInMs,
            checkInNotifiedForAtMs: toFiniteMs(data.checkInNotifiedForAtMs),
            idleNotifiedForAtMs: toFiniteMs(data.idleNotifiedForAtMs),
            shiftWarningNotifiedForMs: toFiniteMs(data.shiftWarningNotifiedForMs),
            shiftCompleteNotifiedForMs: toFiniteMs(data.shiftCompleteNotifiedForMs),
            autoClockOutNotifiedAtMs: toFiniteMs(data.autoClockOutNotifiedAt),
          },
        };
      }

      // Brand-new shift for today: ALWAYS create with overtimeMinutes: 0 & isExternalMission: false
      const baseAllowedShiftMs = computeAllowedShiftMs(standardHours, 0);
      const attendance = computeAttendanceStatus(clickNow, shiftPlan?.hrSettings);
      const initialElapsed = initialElapsedMs;

      tx.set(docRef, {
        workerId: worker.uid,
        workerName: fullName,
        workerEmail: worker.email ?? "",
        department: worker.department ?? "",
        role: worker.role ?? "",
        loginTime: clickNow,
        startTime: clickNow,
        segmentStartAt: clickNow,
        bankedWorkTime: 0,
        totalWorkTime: Math.min(initialElapsed, baseAllowedShiftMs),
        isActive: true,
        isExternalMission: false,
        presenceStatus: "active",
        lastActiveCheckAt: serverTimestamp(),
        lastActiveCheckAtMs: clickNow.getTime(),
        isLate: attendance.isLate,
        attendanceStatus: attendance.attendanceStatus,
        standardHours,
        overtimeMinutes: 0,
        allowedShiftMs: baseAllowedShiftMs,
        autoClockedOut: false,
        autoClockOutReason: null,
        currentTaskTitle: tasksSummaryText,
        currentTaskNote: shiftPlan?.note?.trim() || null,
        shiftTasks: selectedTasks,
        date: today,
        createdAt: serverTimestamp(),
        lastUpdated: serverTimestamp(),
      });

      return {
        status: "started",
        state: {
          id: docRef.id,
          date: today,
          startTime: clickNow,
          segmentStart: clickNow,
          priorMs: 0,
          isActive: true,
          workerId: worker.uid,
          workerName: fullName,
          presenceStatus: "active",
          standardHours,
          overtimeMinutes: approvedOtHint,
          allowedShiftMs: computeAllowedShiftMs(standardHours, approvedOtHint),
          autoClockedOut: false,
          autoClockOutReason: null,
          lastActiveCheckAtMs: clickNow.getTime(),
          checkInNotifiedForAtMs: null,
          idleNotifiedForAtMs: null,
          shiftWarningNotifiedForMs: null,
          shiftCompleteNotifiedForMs: null,
          autoClockOutNotifiedAtMs: null,
        },
      };
    });

    if (worker.uid && txResult.status !== "already_completed_today") {
      const workerPayload: Record<string, unknown> = {
        isOnline: true,
        presenceStatus: txResult.state.presenceStatus === "idle" ? "idle" : "active",
        lastActiveAt: serverTimestamp(),
      };
      if (txResult.status === "started") {
        workerPayload.currentLoginTime = serverTimestamp();
        workerPayload.lastActiveCheckAt = serverTimestamp();
      }
      if (shiftPlan) {
        workerPayload.currentTaskTitle = tasksSummaryText;
        workerPayload.currentTaskNote = shiftPlan.note?.trim() || null;
      }
      updateDoc(doc(db, "workers", worker.uid), workerPayload).catch(() => {});

      if (txResult.status === "started") {
        sendShiftStartNotification(txResult.state.id, txResult.state.startTime);
      }
    }

    return txResult;
  } catch (err) {
    console.error("initWorkSession transaction failed:", err);
    return null;
  }
}

/**
 * Syncs live elapsed work time to Firestore, capped at `maxTotalWorkTimeMs`
 * (approved shift duration) so delayed/background tabs never inflate stored hours.
 * Never writes rule-protected fields (`allowedShiftMs`, `overtimeMinutes`, etc.).
 */
export async function syncWorkSession(
  db: Firestore,
  session: WorkSessionState,
  opts?: { nowMs?: number; maxTotalWorkTimeMs?: number },
): Promise<void> {
  if (!session.isActive) return;
  const nowMs = opts?.nowMs ?? Date.now();
  const capMs =
    opts?.maxTotalWorkTimeMs ?? computeAllowedShiftMs(session.standardHours ?? 8, 0);
  const totalWorkTime = workedMs(session, nowMs, capMs);

  const sessionRef = doc(db, "workSessions", session.id);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(sessionRef);
    if (!snap.exists()) return;
    const data = snap.data();
    if (data.isActive !== true || !isRegularClockInDoc(session.id, data)) return;
    tx.update(sessionRef, {
      totalWorkTime,
      bankedWorkTime: session.priorMs,
      segmentStartAt: session.segmentStart,
      lastUpdated: serverTimestamp(),
    });
  });
}

/**
 * Persists Firestore notification deduplication markers on a workSession doc
 * so client tabs, second devices, admin fallback, and server cron never spam duplicate pushes.
 */
export async function markSessionNotificationSent(
  db: Firestore,
  sessionId: string,
  patch: {
    checkInNotifiedForAtMs?: number;
    idleNotifiedForAtMs?: number;
    shiftWarningNotifiedForMs?: number;
    shiftCompleteNotifiedForMs?: number;
    markAutoClockOutNotified?: boolean;
  },
): Promise<void> {
  const update: Record<string, unknown> = {};
  if (typeof patch.checkInNotifiedForAtMs === "number") {
    update.checkInNotifiedForAtMs = patch.checkInNotifiedForAtMs;
    update.checkInNotifiedAt = serverTimestamp();
  }
  if (typeof patch.idleNotifiedForAtMs === "number") {
    update.idleNotifiedForAtMs = patch.idleNotifiedForAtMs;
  }
  if (typeof patch.shiftWarningNotifiedForMs === "number") {
    update.shiftWarningNotifiedForMs = patch.shiftWarningNotifiedForMs;
    update.shiftWarningNotifiedAt = serverTimestamp();
  }
  if (typeof patch.shiftCompleteNotifiedForMs === "number") {
    update.shiftCompleteNotifiedForMs = patch.shiftCompleteNotifiedForMs;
    update.shiftCompleteNotifiedAt = serverTimestamp();
  }
  if (patch.markAutoClockOutNotified) {
    update.autoClockOutNotifiedAt = serverTimestamp();
  }
  if (Object.keys(update).length === 0) return;
  await updateDoc(doc(db, "workSessions", sessionId), update);
}

/**
 * Transactionally closes an active shift (`isActive: true -> false`).
 *
 * Truthfulness guarantees:
 * - Only writes and returns `didTransition: true` if Firestore still has `isActive === true`.
 * - Rejects if the Firestore transaction fails or times out so the UI never claims the
 *   worker is clocked out while Firestore still shows `isActive: true`.
 * - On manual clock-out (`!opts?.autoClockOut`) when `didTransition === true`, emits ONE
 *   deduped `worker_clock_out` notification to admins (`dedupeDocId: shift_clockout_${id}`).
 * - Never writes rule-protected keys (`overtimeMinutes`, `allowedShiftMs`, `workerId`, `date`).
 */
export async function endWorkSession(
  db: Firestore,
  session: WorkSessionState,
  opts?: EndWorkSessionOptions,
): Promise<EndWorkSessionResult> {
  const logoutTime = opts?.cappedLogoutTime ?? new Date(opts?.nowMs ?? Date.now());
  const sessionRef = doc(db, "workSessions", session.id);

  const txOutcome = await Promise.race([
    runTransaction(db, async (tx): Promise<EndWorkSessionResult> => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists()) {
        return {
          didTransition: false,
          state: {
            ...session,
            isActive: false,
            presenceStatus: "offline",
          },
        };
      }

      const data = snap.data();
      if (data.isActive !== true) {
        const closedWorkMs = extractDocClosedWorkMs(data);
        const closedLogout = toDateSafe(data.logoutTime) ?? toDateSafe(data.endTime) ?? logoutTime;
        return {
          didTransition: false,
          state: {
            ...session,
            priorMs: closedWorkMs,
            segmentStart: closedLogout,
            isActive: false,
            presenceStatus: "offline",
            autoClockedOut: Boolean(data.autoClockedOut),
            autoClockOutReason:
              data.autoClockOutReason === "shift_limit_reached" ||
              data.autoClockOutReason === "past_day_unclosed"
                ? data.autoClockOutReason
                : session.autoClockOutReason ?? null,
            autoClockOutNotifiedAtMs: toFiniteMs(data.autoClockOutNotifiedAt),
          },
        };
      }

      const freshStart =
        toDateSafe(data.startTime) ?? toDateSafe(data.loginTime) ?? session.startTime;
      const freshSegStart = toDateSafe(data.segmentStartAt) ?? session.segmentStart;
      const freshPriorMs =
        typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
          ? Math.max(0, data.bankedWorkTime)
          : session.priorMs;
      const rawTotal = freshPriorMs + Math.max(0, logoutTime.getTime() - freshSegStart.getTime());
      const capMs =
        opts?.maxTotalWorkTimeMs ??
        computeAllowedShiftMs(
          typeof data.standardHours === "number" && data.standardHours > 0
            ? data.standardHours
            : session.standardHours ?? 8,
          0,
        );
      const totalWorkTime =
        typeof opts?.cappedTotalWorkTimeMs === "number" && Number.isFinite(opts.cappedTotalWorkTimeMs)
          ? Math.max(0, opts.cappedTotalWorkTimeMs)
          : Math.min(rawTotal, capMs);

      const updatePayload: Record<string, unknown> = {
        logoutTime,
        endTime: logoutTime,
        isActive: false,
        presenceStatus: "offline",
        bankedWorkTime: totalWorkTime,
        totalWorkTime,
        segmentStartAt: null,
        completedAt: serverTimestamp(),
        lastUpdated: serverTimestamp(),
      };

      if (opts?.autoClockOut) {
        updatePayload.autoClockedOut = true;
        updatePayload.autoClockOutReason = opts.reason ?? "shift_limit_reached";
        updatePayload.autoClockedOutAt = serverTimestamp();
        if (opts.markAutoClockOutNotified) {
          updatePayload.autoClockOutNotifiedAt = serverTimestamp();
        }
      }

      tx.update(sessionRef, updatePayload);

      return {
        didTransition: true,
        state: {
          ...session,
          startTime: freshStart,
          priorMs: totalWorkTime,
          segmentStart: logoutTime,
          isActive: false,
          presenceStatus: "offline",
          autoClockedOut: Boolean(opts?.autoClockOut),
          autoClockOutReason: opts?.autoClockOut
            ? (opts.reason ?? "shift_limit_reached")
            : session.autoClockOutReason ?? null,
          autoClockOutNotifiedAtMs: opts?.markAutoClockOutNotified
            ? Date.now()
            : session.autoClockOutNotifiedAtMs,
        },
      };
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Clock-out write timed out")), 15_000),
    ),
  ]);

  if (txOutcome.didTransition && session.workerId) {
    updateDoc(doc(db, "workers", session.workerId), {
      isOnline: false,
      presenceStatus: "offline",
      lastLogout: logoutTime,
    }).catch(() => {});

    // Emit ONE truthful, deduped admin notification on manual clock-out
    if (!opts?.autoClockOut) {
      const wName = session.workerName || "Team Member";
      const totalMins = Math.round(txOutcome.state.priorMs / 60_000);
      const hrs = Math.floor(totalMins / 60);
      const mins = totalMins % 60;
      const outTimeStr = formatCairoTime(logoutTime);
      import("./adminNotifications")
        .then(({ notifyAdmins }) =>
          notifyAdmins(db, {
            targetRoles: ["super_admin", "ops_admin", "hr_admin"],
            category: "hr",
            eventType: "worker_clock_out",
            title: `🔴 تسجيل انصراف: ${wName}`,
            body: `${wName} أنهى الشيفت الساعة ${outTimeStr} — إجمالي ساعات اليوم: ${hrs}h ${mins}m.`,
            href: "/admin/work-sessions",
            actorUid: session.workerId,
            actorName: wName,
            entityId: session.id,
            dedupeDocId: `shift_clockout_${session.id}`,
          }),
        )
        .catch(() => {});
    }
  }

  return txOutcome;
}

export type PresenceCheckInEligibility =
  | { eligible: true; prevAnchorMs: number; dedupeDocId: string }
  | {
      eligible: false;
      reason: "inactive_or_invalid" | "not_due_or_already_confirmed";
      prevAnchorMs?: number;
    };

export type ConfirmPresenceCheckInResult = {
  confirmed: boolean;
  reason?: "inactive_or_invalid" | "not_due_or_already_confirmed";
  latestCheckInMs?: number;
};

/**
 * Pure transactional guard for 2-hour active-presence check-ins.
 * Verifies the session is an active regular shift with a valid clock-in AND that either
 * the worker is `idle` or the 2-hour due window (`>= CHECKIN_TRIGGER_MS` since the
 * authoritative previous check-in anchor) has been reached.
 *
 * Keying `dedupeDocId` on the confirmed cycle anchor (`shift_checkin_${sessionId}_${prevAnchorMs}`)
 * ensures two tabs or double-taps confirming the same cycle can NEVER emit duplicate
 * `worker_presence_checkin` admin notifications or Web Pushes.
 */
export function evaluatePresenceCheckInEligibility(
  sessionId: string,
  snapData: DocumentData | null | undefined,
  confirmedMs: number,
): PresenceCheckInEligibility {
  if (!snapData) {
    return { eligible: false, reason: "inactive_or_invalid" };
  }
  const startDate = toDateSafe(snapData.startTime) ?? toDateSafe(snapData.loginTime);
  if (
    snapData.isActive !== true ||
    !isRegularClockInDoc(sessionId, snapData) ||
    !startDate
  ) {
    return { eligible: false, reason: "inactive_or_invalid" };
  }

  const segStart = toDateSafe(snapData.segmentStartAt) ?? startDate;
  const prevAnchorMs =
    toFiniteMs(snapData.lastActiveCheckAtMs) ??
    toFiniteMs(snapData.lastActiveCheckAt) ??
    segStart.getTime();

  if (snapData.presenceStatus !== "idle" && confirmedMs - prevAnchorMs < CHECKIN_TRIGGER_MS) {
    return {
      eligible: false,
      reason: "not_due_or_already_confirmed",
      prevAnchorMs,
    };
  }

  return {
    eligible: true,
    prevAnchorMs,
    dedupeDocId: `shift_checkin_${sessionId}_${prevAnchorMs}`,
  };
}

/**
 * Worker confirms active presence during 2h check-in prompt.
 * Transactionally verifies:
 * 1. `workSessions/{sessionId}` is an active regular shift with a valid clock-in timestamp.
 * 2. Either `presenceStatus === "idle"` or `confirmedMs - prevAnchorMs >= CHECKIN_TRIGGER_MS`
 *    so early clicks, double-taps, and concurrent multi-tab confirms CANNOT commit twice
 *    or spam duplicate `worker_presence_checkin` admin notifications.
 * 3. Deduplicates admin notification on the confirmed cycle anchor (`shift_checkin_${sessionId}_${prevAnchorMs}`).
 */
export async function confirmPresenceCheckIn(
  db: Firestore,
  sessionId: string,
  workerId: string,
  data: {
    taskId?: string;
    taskTitle?: string;
    note?: string;
    workerName?: string;
    confirmedAtMs?: number;
  },
): Promise<ConfirmPresenceCheckInResult> {
  const confirmedMs = data.confirmedAtMs ?? Date.now();
  const now = new Date(confirmedMs);
  const checkInRecord = {
    timestamp: now.toISOString(),
    taskId: data.taskId || null,
    taskTitle: data.taskTitle || "Active & Available",
    note: data.note || null,
    workerName: data.workerName || "",
  };

  const sessionRef = doc(db, "workSessions", sessionId);
  const txRes = await runTransaction(
    db,
    async (
      tx,
    ): Promise<
      | { confirmed: true; dedupeDocId: string; latestCheckInMs: number }
      | {
          confirmed: false;
          reason: "inactive_or_invalid" | "not_due_or_already_confirmed";
          latestCheckInMs?: number;
        }
    > => {
      const snap = await tx.get(sessionRef);
      const elig = evaluatePresenceCheckInEligibility(
        sessionId,
        snap.exists() ? snap.data() : null,
        confirmedMs,
      );
      if (!elig.eligible) {
        return {
          confirmed: false,
          reason: elig.reason,
          latestCheckInMs: elig.prevAnchorMs,
        };
      }
      tx.update(sessionRef, {
        presenceStatus: "active",
        lastActiveCheckAt: serverTimestamp(),
        lastActiveCheckAtMs: confirmedMs,
        missedCheckInAt: null,
        currentTaskTitle: data.taskTitle || "Active & Available",
        currentTaskNote: data.note || null,
        checkIns: arrayUnion(checkInRecord),
        lastUpdated: serverTimestamp(),
      });
      return {
        confirmed: true,
        dedupeDocId: elig.dedupeDocId,
        latestCheckInMs: confirmedMs,
      };
    },
  );

  if (!txRes.confirmed) {
    return {
      confirmed: false,
      reason: txRes.reason,
      latestCheckInMs: txRes.latestCheckInMs,
    };
  }

  if (workerId) {
    const workerRef = doc(db, "workers", workerId);
    await updateDoc(workerRef, {
      isOnline: true,
      presenceStatus: "active",
      lastActiveAt: serverTimestamp(),
      lastActiveCheckAt: serverTimestamp(),
      missedCheckInAt: null,
      currentTaskTitle: data.taskTitle || "Active & Available",
      currentTaskNote: data.note || null,
    }).catch(() => {});

    const wName = data.workerName || "Team Member";
    import("./adminNotifications")
      .then(({ notifyAdmins }) =>
        notifyAdmins(db, {
          targetRoles: ["super_admin", "ops_admin", "hr_admin"],
          category: "hr",
          eventType: "worker_presence_checkin",
          title: `✅ تأكيد الحضور الدوري (٢ ساعة): ${wName}`,
          body: `${wName} أكد التواجد لساعتين إضافيتين — يعمل على "${data.taskTitle || "Active & Available"}"${data.note ? ` (${data.note})` : ""}.`,
          href: "/admin/work-sessions",
          actorUid: workerId,
          actorName: wName,
          entityId: sessionId,
          taskId: data.taskId,
          dedupeDocId: txRes.dedupeDocId,
        }),
      )
      .catch(() => {});
  }

  return { confirmed: true, latestCheckInMs: txRes.latestCheckInMs };
}

/**
 * Transactionally marks an active shift as idle if the worker failed to respond within
 * the 10-minute countdown window (strictly ONLY when `isActive === true`, not already idle,
 * and not already notified for `lastCheckInMs`).
 * Returns `true` only when this call performed the transition.
 */
export async function markSessionIdle(
  db: Firestore,
  sessionId: string,
  workerId: string,
  workerName?: string,
  lastCheckInMs?: number,
): Promise<boolean> {
  const sessionRef = doc(db, "workSessions", sessionId);
  const didTransition = await runTransaction(db, async (tx) => {
    const snap = await tx.get(sessionRef);
    if (!snap.exists()) return false;
    const data = snap.data();
    if (
      data.isActive !== true ||
      !isRegularClockInDoc(sessionId, data) ||
      !(toDateSafe(data.startTime) ?? toDateSafe(data.loginTime))
    ) {
      return false;
    }
    if (data.presenceStatus === "idle") return false;
    if (
      typeof lastCheckInMs === "number" &&
      toFiniteMs(data.idleNotifiedForAtMs) === lastCheckInMs
    ) {
      return false;
    }
    tx.update(sessionRef, {
      presenceStatus: "idle",
      missedCheckInAt: serverTimestamp(),
      ...(typeof lastCheckInMs === "number" ? { idleNotifiedForAtMs: lastCheckInMs } : {}),
      lastUpdated: serverTimestamp(),
    });
    return true;
  });

  if (!didTransition) return false;

  if (workerId) {
    const workerRef = doc(db, "workers", workerId);
    await updateDoc(workerRef, {
      presenceStatus: "idle",
      missedCheckInAt: serverTimestamp(),
    }).catch(() => {});

    const labelName = workerName || workerId;
    const markerMs = typeof lastCheckInMs === "number" ? lastCheckInMs : Date.now();
    import("./adminNotifications")
      .then(({ notifyAdmins }) =>
        notifyAdmins(db, {
          targetRoles: ["super_admin", "ops_admin", "hr_admin"],
          category: "hr",
          eventType: "missed_checkin",
          title: `⚠️ عدم استجابة للشيك إن الدوري: ${labelName}`,
          body: `لم يقم ${labelName} بتأكيد الحضور خلال مهلة الـ ١٠ دقائق في نهاية الساعتين وتم تسجيله كـ غير مستجيب (Idle).`,
          href: "/admin/work-sessions",
          actorUid: workerId,
          actorName: labelName,
          entityId: sessionId,
          dedupeDocId: `shift_missed_checkin_${sessionId}_${markerMs}`,
          urgent: true,
        }),
      )
      .catch(() => {});
  }

  return true;
}
