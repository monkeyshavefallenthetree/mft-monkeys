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
import { cairoMinutesOfDay, cairoYmd, formatCairoTime } from "./cairoTime";
import {
  computeAllowedShiftMs,
  evaluateShiftLifecycle,
  type AutoClockOutReason,
} from "./shiftLifecycle";
import type { HrSettings } from "./hrShared";

/**
 * A worker's attendance record for one Cairo calendar day.
 *
 * A day can contain several work *segments* (clock in → clock out → clock in
 * again after a break). `priorMs` (`bankedWorkTime` in Firestore) is the time
 * already banked from earlier closed segments and `segmentStart` (`segmentStartAt`
 * in Firestore) is when the currently running segment began, so
 * `totalWorkTime = priorMs + (now - segmentStart)` never loses elapsed time
 * when a phone screen locks, a tab closes, or the worker logs in from a second device.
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
  /** Notification deduplication markers synced from Firestore. */
  checkInNotifiedForAtMs?: number | null;
  idleNotifiedForAtMs?: number | null;
  shiftWarningNotifiedForMs?: number | null;
  shiftCompleteNotifiedForMs?: number | null;
  autoClockOutNotifiedAtMs?: number | null;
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
  markAutoClockOutNotified?: boolean;
};

export type ReconciledPastSession = {
  id: string;
  date: string;
  cappedLogoutMs: number;
  cappedTotalWorkTimeMs: number;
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
    return Math.min(raw, Math.max(safePrior, capMs));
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
 * logout time and `totalWorkTime` to the shift limit / end of that Cairo day.
 */
export async function reconcileStalePastSessions(
  db: Firestore,
  uid: string,
  hrSettings?: Partial<HrSettings> | null,
  nowMs: number = Date.now(),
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
      const data = d.data();
      if (!isRegularClockInDoc(d.id, data)) continue;
      const docDate =
        typeof data.date === "string" && data.date
          ? data.date
          : cairoYmd(toDateSafe(data.startTime) ?? toDateSafe(data.loginTime) ?? new Date(nowMs));
      if (docDate >= todayCairo) continue;

      const startDate = toDateSafe(data.startTime) ?? toDateSafe(data.loginTime) ?? new Date(nowMs);
      const segStart = toDateSafe(data.segmentStartAt) ?? startDate;
      const priorMs =
        typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
          ? Math.max(0, data.bankedWorkTime)
          : 0;
      const stdHours =
        typeof data.standardHours === "number" && data.standardHours > 0
          ? data.standardHours
          : hrSettings?.standardHours || 8;
      const otMins =
        typeof data.overtimeMinutes === "number" && data.overtimeMinutes > 0
          ? data.overtimeMinutes
          : 0;

      const ev = evaluateShiftLifecycle(
        {
          date: docDate,
          isActive: true,
          startTimeMs: startDate.getTime(),
          segmentStartMs: segStart.getTime(),
          priorMs,
          presenceStatus: typeof data.presenceStatus === "string" ? data.presenceStatus : null,
          lastActiveCheckAtMs: toFiniteMs(data.lastActiveCheckAtMs) ?? toFiniteMs(data.lastActiveCheckAt),
          standardHours: stdHours,
          overtimeMinutes: otMins,
          allowedShiftMs: typeof data.allowedShiftMs === "number" ? data.allowedShiftMs : null,
          autoClockOutNotifiedAtMs: toFiniteMs(data.autoClockOutNotifiedAt),
        },
        {
          nowMs,
          todayCairoYmd: todayCairo,
          standardHours: stdHours,
          overtimeMinutes: otMins,
          policy2026Enabled: hrSettings?.policy2026Enabled,
          shiftStartTime: hrSettings?.shiftStartTime,
          lateCutoffTime: undefined,
        },
      );

      if (ev.action !== "auto_clock_out") continue;
      const logoutDate = new Date(ev.cappedLogoutMs);

      await updateDoc(doc(db, "workSessions", d.id), {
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
        ...(ev.shouldSendAutoClockOutPush ? { autoClockOutNotifiedAt: serverTimestamp() } : {}),
      });

      reconciled.push({
        id: d.id,
        date: docDate,
        cappedLogoutMs: ev.cappedLogoutMs,
        cappedTotalWorkTimeMs: ev.cappedTotalWorkTimeMs,
        shouldSendAutoClockOutPush: ev.shouldSendAutoClockOutPush,
      });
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
 * Transaction-safe clock-in / shift resume for today's Cairo date.
 * Uses `runTransaction` on `workSessions/{uid}_{cairoToday}` so slow or flaky
 * reads can NEVER overwrite an existing `startTime` or wipe `bankedWorkTime` to 0.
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
    overtimeMinutes?: number;
  },
): Promise<WorkSessionState | null> {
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
  const initialOtMins = Math.max(0, Number(shiftPlan?.overtimeMinutes) || 0);

  const sendShiftStartNotification = (isResume: boolean, startRef: Date) => {
    if (!worker.uid || !shouldNotify) return;
    const timeStr = formatCairoTime(startRef);
    import("./adminNotifications")
      .then(({ notifyAdmins }) =>
        notifyAdmins(db, {
          targetRoles: ["super_admin", "account_manager", "ops_admin", "hr_admin"],
          category: "task",
          eventType: isResume ? "worker_shift_resumed" : "worker_clock_in",
          title: isResume
            ? `▶️ استئناف الشيفت وتحديد المهام: ${fullName}`
            : `🟢 بدء الشيفت واختيار المهام: ${fullName}`,
          body: `${fullName} ${isResume ? "استأنف الشيفت" : "بدأ الشيفت الآن"} (${timeStr}) وسيعمل على المهام: ${tasksSummaryText}`,
          href: "/admin/work-sessions",
          actorUid: worker.uid,
          actorName: fullName,
          urgent: true,
        }),
      )
      .catch(() => {});
  };

  // Check if a legacy non-deterministic doc for today already exists and is active
  const deterministicId = `${worker.uid}_${today}`;
  let targetDocId = deterministicId;
  try {
    const existingRemote = await fetchTodayWorkSession(db, worker.uid, clickNow);
    if (existingRemote && existingRemote.state.id !== deterministicId) {
      targetDocId = existingRemote.state.id;
    }
  } catch {
    // Even if query fails, the transaction below reads `deterministicId` authoritatively
    // before deciding whether to create or resume, so existing data is NEVER wiped.
  }

  const docRef = doc(db, "workSessions", targetDocId);

  try {
    const txResult = await runTransaction(db, async (tx) => {
      const snap = await tx.get(docRef);

      if (snap.exists()) {
        const data = snap.data();
        const existingStart =
          toDateSafe(data.startTime) ??
          toDateSafe(data.loginTime) ??
          toDateSafe(data.createdAt) ??
          clickNow;
        const wasActive = Boolean(data.isActive);
        const existingOt = Math.max(
          initialOtMins,
          typeof data.overtimeMinutes === "number" && Number.isFinite(data.overtimeMinutes)
            ? data.overtimeMinutes
            : 0,
        );
        const effStdHours =
          typeof data.standardHours === "number" && Number.isFinite(data.standardHours) && data.standardHours > 0
            ? data.standardHours
            : standardHours;
        const allowedShiftMs = computeAllowedShiftMs(effStdHours, existingOt);

        let priorMs = 0;
        let segmentStart = existingStart;
        if (wasActive) {
          const explicitSeg = toDateSafe(data.segmentStartAt);
          if (explicitSeg) {
            segmentStart = explicitSeg;
            priorMs =
              typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
                ? Math.max(0, data.bankedWorkTime)
                : 0;
          } else {
            priorMs =
              typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
                ? Math.max(0, data.bankedWorkTime)
                : 0;
            segmentStart = existingStart;
          }
        } else {
          priorMs = extractDocClosedWorkMs(data);
          segmentStart = new Date(Math.max(existingStart.getTime(), clickNow.getTime()));
        }

        const liveElapsed = Math.min(
          priorMs + Math.max(0, resolvedNowMs - segmentStart.getTime()),
          Math.max(priorMs, allowedShiftMs),
        );
        const attendance =
          typeof data.isLate === "boolean" && typeof data.attendanceStatus === "string"
            ? { isLate: data.isLate, attendanceStatus: data.attendanceStatus }
            : computeAttendanceStatus(existingStart, shiftPlan?.hrSettings);

        const updatePayload: Record<string, unknown> = {
          workerId: worker.uid,
          workerName: fullName,
          workerEmail: worker.email ?? data.workerEmail ?? "",
          ...(worker.department ? { department: worker.department } : {}),
          ...(worker.role ? { role: worker.role } : {}),
          date: today,
          isActive: true,
          presenceStatus: "active",
          startTime: existingStart,
          loginTime: existingStart,
          segmentStartAt: segmentStart,
          bankedWorkTime: priorMs,
          totalWorkTime: liveElapsed,
          isLate: attendance.isLate,
          attendanceStatus: attendance.attendanceStatus,
          standardHours: effStdHours,
          overtimeMinutes: existingOt,
          allowedShiftMs,
          autoClockedOut: false,
          autoClockOutReason: null,
          lastUpdated: serverTimestamp(),
        };

        if (!wasActive) {
          updatePayload.lastLoginTime = segmentStart;
          updatePayload.lastActiveCheckAt = serverTimestamp();
          updatePayload.lastActiveCheckAtMs = segmentStart.getTime();
        } else if (!toFiniteMs(data.lastActiveCheckAtMs)) {
          const fallbackCheckMs = toDateSafe(data.lastActiveCheckAt)?.getTime() ?? segmentStart.getTime();
          updatePayload.lastActiveCheckAtMs = fallbackCheckMs;
        }

        if (shiftPlan) {
          updatePayload.currentTaskTitle = tasksSummaryText;
          updatePayload.currentTaskNote = shiftPlan.note?.trim() || null;
          updatePayload.shiftTasks = selectedTasks;
        }

        tx.update(docRef, updatePayload);

        return {
          wasCreated: false,
          wasActive,
          state: {
            id: docRef.id,
            date: today,
            startTime: existingStart,
            segmentStart,
            priorMs,
            isActive: true,
            workerId: worker.uid,
            workerName: fullName,
            presenceStatus: "active",
            standardHours: effStdHours,
            overtimeMinutes: existingOt,
            allowedShiftMs,
            autoClockedOut: false,
            autoClockOutReason: null,
            checkInNotifiedForAtMs: toFiniteMs(data.checkInNotifiedForAtMs),
            idleNotifiedForAtMs: toFiniteMs(data.idleNotifiedForAtMs),
            shiftWarningNotifiedForMs: toFiniteMs(data.shiftWarningNotifiedForMs),
            shiftCompleteNotifiedForMs: toFiniteMs(data.shiftCompleteNotifiedForMs),
            autoClockOutNotifiedAtMs: toFiniteMs(data.autoClockOutNotifiedAt),
          } satisfies WorkSessionState,
        };
      }

      // Brand-new shift for today
      const allowedShiftMs = computeAllowedShiftMs(standardHours, initialOtMins);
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
        totalWorkTime: Math.min(initialElapsed, allowedShiftMs),
        isActive: true,
        presenceStatus: "active",
        lastActiveCheckAt: serverTimestamp(),
        lastActiveCheckAtMs: clickNow.getTime(),
        isLate: attendance.isLate,
        attendanceStatus: attendance.attendanceStatus,
        standardHours,
        overtimeMinutes: initialOtMins,
        allowedShiftMs,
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
        wasCreated: true,
        wasActive: false,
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
          overtimeMinutes: initialOtMins,
          allowedShiftMs,
          autoClockedOut: false,
          autoClockOutReason: null,
          checkInNotifiedForAtMs: null,
          idleNotifiedForAtMs: null,
          shiftWarningNotifiedForMs: null,
          shiftCompleteNotifiedForMs: null,
          autoClockOutNotifiedAtMs: null,
        } satisfies WorkSessionState,
      };
    });

    if (worker.uid) {
      const workerPayload: Record<string, unknown> = {
        isOnline: true,
        presenceStatus: "active",
        lastActiveAt: serverTimestamp(),
      };
      if (!txResult.wasActive) {
        workerPayload.currentLoginTime = serverTimestamp();
        workerPayload.lastActiveCheckAt = serverTimestamp();
      }
      if (shiftPlan) {
        workerPayload.currentTaskTitle = tasksSummaryText;
        workerPayload.currentTaskNote = shiftPlan.note?.trim() || null;
      }
      updateDoc(doc(db, "workers", worker.uid), workerPayload).catch(() => {});

      if (txResult.wasCreated) {
        sendShiftStartNotification(false, txResult.state.startTime);
      } else if (!txResult.wasActive) {
        sendShiftStartNotification(true, txResult.state.segmentStart);
      }
    }

    return txResult.state;
  } catch (err) {
    console.error("initWorkSession transaction failed:", err);
    return null;
  }
}

/**
 * Syncs live elapsed work time to Firestore, always capped at `maxTotalWorkTimeMs`
 * (or `session.allowedShiftMs`) so delayed/background tabs never inflate stored hours.
 */
export async function syncWorkSession(
  db: Firestore,
  session: WorkSessionState,
  opts?: { nowMs?: number; maxTotalWorkTimeMs?: number },
): Promise<void> {
  if (!session.isActive) return;
  const nowMs = opts?.nowMs ?? Date.now();
  const capMs = opts?.maxTotalWorkTimeMs ?? session.allowedShiftMs;
  const totalWorkTime = workedMs(session, nowMs, capMs);

  const patch: Record<string, unknown> = {
    totalWorkTime,
    bankedWorkTime: session.priorMs,
    segmentStartAt: session.segmentStart,
    lastUpdated: serverTimestamp(),
  };
  if (typeof capMs === "number" && Number.isFinite(capMs) && capMs > 0) {
    patch.allowedShiftMs = capMs;
  }
  await updateDoc(doc(db, "workSessions", session.id), patch);
}

/**
 * Persists updated overtime minutes & allowedShiftMs on today's workSession doc
 * so all devices and the server reconciliation cron agree on the extended shift end.
 */
export async function updateSessionOvertime(
  db: Firestore,
  sessionId: string,
  overtimeMinutes: number,
  standardHours = 8,
): Promise<void> {
  const safeOt = Math.max(0, Math.round(overtimeMinutes));
  const allowedShiftMs = computeAllowedShiftMs(standardHours, safeOt);
  await updateDoc(doc(db, "workSessions", sessionId), {
    standardHours,
    overtimeMinutes: safeOt,
    allowedShiftMs,
    lastUpdated: serverTimestamp(),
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
 * Closes the running segment reliably. Rejects if Firestore write fails or times out
 * so the UI never claims the worker is clocked out while Firestore still shows `isActive: true`.
 */
export async function endWorkSession(
  db: Firestore,
  session: WorkSessionState,
  opts?: EndWorkSessionOptions,
): Promise<WorkSessionState> {
  const logoutTime = opts?.cappedLogoutTime ?? new Date(opts?.nowMs ?? Date.now());
  const rawTotal = workedMs(session, logoutTime.getTime());
  const totalWorkTime =
    typeof opts?.cappedTotalWorkTimeMs === "number" && Number.isFinite(opts.cappedTotalWorkTimeMs)
      ? Math.max(0, opts.cappedTotalWorkTimeMs)
      : session.allowedShiftMs
        ? Math.min(rawTotal, Math.max(session.priorMs, session.allowedShiftMs))
        : rawTotal;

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

  await Promise.race([
    updateDoc(doc(db, "workSessions", session.id), updatePayload),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Clock-out write timed out")), 15_000),
    ),
  ]);

  if (session.workerId) {
    updateDoc(doc(db, "workers", session.workerId), {
      isOnline: false,
      presenceStatus: "offline",
      lastLogout: logoutTime,
    }).catch(() => {});
  }

  return {
    ...session,
    priorMs: totalWorkTime,
    segmentStart: logoutTime,
    isActive: false,
    presenceStatus: "offline",
    autoClockedOut: Boolean(opts?.autoClockOut),
    autoClockOutReason: opts?.autoClockOut ? (opts.reason ?? "shift_limit_reached") : session.autoClockOutReason ?? null,
    autoClockOutNotifiedAtMs: opts?.markAutoClockOutNotified
      ? Date.now()
      : session.autoClockOutNotifiedAtMs,
  };
}

/**
 * Worker confirms active presence during 2h check-in prompt.
 * Writes BOTH `lastActiveCheckAt: serverTimestamp()` AND numeric `lastActiveCheckAtMs`
 * so Firestore local-echo snapshots never lose the check-in timestamp.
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
): Promise<void> {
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
  await updateDoc(sessionRef, {
    presenceStatus: "active",
    lastActiveCheckAt: serverTimestamp(),
    lastActiveCheckAtMs: confirmedMs,
    missedCheckInAt: null,
    currentTaskTitle: data.taskTitle || "Active & Available",
    currentTaskNote: data.note || null,
    checkIns: arrayUnion(checkInRecord),
    lastUpdated: serverTimestamp(),
  });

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
          targetRoles: ["super_admin", "account_manager", "ops_admin", "hr_admin"],
          category: "hr",
          eventType: "worker_presence_checkin",
          title: `✅ تأكيد الحضور الدوري (٢ ساعة): ${wName}`,
          body: `${wName} أكد التواجد لساعتين إضافيتين — يعمل على "${data.taskTitle || "Active & Available"}"${data.note ? ` (${data.note})` : ""}.`,
          href: "/admin/work-sessions",
          actorUid: workerId,
          actorName: wName,
          taskId: data.taskId,
        }),
      )
      .catch(() => {});
  }
}

/**
 * Marks session as idle if worker failed to respond within the 10-minute countdown window
 * (strictly ONLY during an active shift before shift end).
 */
export async function markSessionIdle(
  db: Firestore,
  sessionId: string,
  workerId: string,
  workerName?: string,
  lastCheckInMs?: number,
): Promise<void> {
  const sessionRef = doc(db, "workSessions", sessionId);
  await updateDoc(sessionRef, {
    presenceStatus: "idle",
    missedCheckInAt: serverTimestamp(),
    ...(typeof lastCheckInMs === "number" ? { idleNotifiedForAtMs: lastCheckInMs } : {}),
    lastUpdated: serverTimestamp(),
  });

  if (workerId) {
    const workerRef = doc(db, "workers", workerId);
    await updateDoc(workerRef, {
      presenceStatus: "idle",
      missedCheckInAt: serverTimestamp(),
    }).catch(() => {});

    const labelName = workerName || workerId;
    import("./adminNotifications")
      .then(({ notifyAdmins }) =>
        notifyAdmins(db, {
          targetRoles: ["super_admin", "account_manager", "ops_admin", "hr_admin"],
          category: "hr",
          eventType: "missed_checkin",
          title: `⚠️ عدم استجابة للشيك إن الدوري: ${labelName}`,
          body: `لم يقم ${labelName} بتأكيد الحضور خلال مهلة الـ ١٠ دقائق في نهاية الساعتين وتم تسجيله كـ غير مستجيب (Idle).`,
          href: "/admin/work-sessions",
          actorUid: workerId,
          actorName: labelName,
          urgent: true,
        }),
      )
      .catch(() => {});
  }
}
