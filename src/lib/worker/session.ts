import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  arrayUnion,
} from "firebase/firestore";
import type { DocumentData, Firestore, QueryDocumentSnapshot } from "firebase/firestore";
import { localYmd } from "./format";

/**
 * A worker's attendance record for one calendar day.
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
  /** First clock-in of the day (used for lateness + "started at"). */
  startTime: Date;
  /** Start of the currently running segment. */
  segmentStart: Date;
  /** Work time banked from earlier closed segments today (ms). */
  priorMs: number;
  isActive: boolean;
  workerId?: string;
  workerName?: string;
};

export type RemoteTodaySession = {
  state: WorkSessionState;
  taskIds: string[];
  taskNote: string;
  lastCheckInMs: number;
};

function toDateSafe(val: unknown): Date | null {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  if (typeof val === "object" && val !== null && "toDate" in val && typeof (val as { toDate: unknown }).toDate === "function") {
    const d = (val as { toDate: () => Date }).toDate();
    return d instanceof Date && !isNaN(d.getTime()) ? d : null;
  }
  if (typeof val === "string" || typeof val === "number") {
    const d = new Date(val);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function isRegularClockInDoc(id: string, data: DocumentData): boolean {
  return !id.startsWith("mission_") && data?.isExternalMission !== true;
}

/**
 * Reconstructs today's authoritative WorkSessionState from one or more Firestore docs
 * for `(uid, today)`. Preserves the earliest `startTime`/`loginTime` of the day and
 * never resets `segmentStart` when the shift is already active.
 */
function buildRemoteTodaySession(
  uid: string,
  docs: Array<{ id: string; data: DocumentData }>,
): RemoteTodaySession | null {
  const regularDocs = docs.filter((d) => isRegularClockInDoc(d.id, d.data));
  if (regularDocs.length === 0) return null;

  const today = localYmd();
  const deterministicId = `${uid}_${today}`;

  // Always preserve the earliest clock-in timestamp across any docs created today
  let earliestStart: Date | null = null;
  for (const d of regularDocs) {
    const s = toDateSafe(d.data.startTime) ?? toDateSafe(d.data.loginTime) ?? toDateSafe(d.data.createdAt);
    if (s && (!earliestStart || s.getTime() < earliestStart.getTime())) {
      earliestStart = s;
    }
  }
  const startTime = earliestStart ?? new Date();

  // Prefer the currently active doc, then deterministic doc ID, then the doc with most work/latest update
  const primary =
    regularDocs.find((d) => Boolean(d.data.isActive) && d.id === deterministicId) ??
    regularDocs.find((d) => Boolean(d.data.isActive)) ??
    regularDocs.find((d) => d.id === deterministicId) ??
    regularDocs.sort((a, b) => {
      const aUpd = toDateSafe(a.data.lastUpdated)?.getTime() ?? toDateSafe(a.data.loginTime)?.getTime() ?? 0;
      const bUpd = toDateSafe(b.data.lastUpdated)?.getTime() ?? toDateSafe(b.data.loginTime)?.getTime() ?? 0;
      return bUpd - aUpd;
    })[0]!;

  const data = primary.data;
  const isActive = Boolean(data.isActive);
  let priorMs = 0;
  let segmentStart = startTime;

  if (isActive) {
    const explicitSegStart = toDateSafe(data.segmentStartAt);
    if (explicitSegStart) {
      segmentStart = explicitSegStart;
      priorMs = typeof data.bankedWorkTime === "number" ? Math.max(0, data.bankedWorkTime) : 0;
    } else {
      // Legacy active session without explicit `segmentStartAt`
      const logoutDate = toDateSafe(data.logoutTime);
      const lastLoginDate = toDateSafe(data.lastLoginTime);
      if (!logoutDate) {
        // Single continuous shift with no clock-out break today → count every second from `startTime`
        priorMs = 0;
        segmentStart = startTime;
      } else if (lastLoginDate && lastLoginDate.getTime() >= logoutDate.getTime()) {
        // Had an earlier closed break and resumed at `lastLoginDate`
        const lastUpd = toDateSafe(data.lastUpdated) ?? lastLoginDate;
        const alreadyInSeg = Math.max(0, lastUpd.getTime() - lastLoginDate.getTime());
        const storedTotal = typeof data.totalWorkTime === "number" ? data.totalWorkTime : 0;
        priorMs = typeof data.bankedWorkTime === "number" ? Math.max(0, data.bankedWorkTime) : Math.max(0, storedTotal - alreadyInSeg);
        segmentStart = lastLoginDate;
      } else {
        priorMs = 0;
        segmentStart = startTime;
      }
    }
  } else {
    const storedTotal = typeof data.totalWorkTime === "number" ? Math.max(0, data.totalWorkTime) : 0;
    const storedBanked = typeof data.bankedWorkTime === "number" ? Math.max(0, data.bankedWorkTime) : 0;
    priorMs = Math.max(storedTotal, storedBanked);
    segmentStart = toDateSafe(data.logoutTime) ?? startTime;
  }

  const rawShiftTasks = Array.isArray(data.shiftTasks) ? data.shiftTasks : [];
  const taskIds = rawShiftTasks
    .map((t: unknown) => (t && typeof t === "object" && "id" in t ? String((t as { id: unknown }).id || "") : ""))
    .filter(Boolean);
  const taskNote = typeof data.currentTaskNote === "string" ? data.currentTaskNote : "";
  const lastCheckAt =
    toDateSafe(data.lastActiveCheckAt) ?? (isActive ? segmentStart : startTime);

  return {
    state: {
      id: primary.id,
      startTime,
      segmentStart,
      priorMs,
      isActive,
      workerId: uid,
      workerName: typeof data.workerName === "string" ? data.workerName : undefined,
    },
    taskIds,
    taskNote,
    lastCheckInMs: lastCheckAt.getTime(),
  };
}

/** Total worked time today, including the running segment. */
export function workedMs(session: WorkSessionState | null, now = Date.now()): number {
  if (!session) return 0;
  const running = session.isActive ? Math.max(0, now - session.segmentStart.getTime()) : 0;
  return session.priorMs + running;
}

/**
 * Fetches today's shift session directly from Firestore so logging in from a second
 * device, opening a new browser tab, or refreshing immediately restores an active shift
 * without showing the "Start Shift" modal again.
 */
export async function fetchTodayWorkSession(
  db: Firestore,
  uid: string,
  now = new Date(),
): Promise<RemoteTodaySession | null> {
  if (!uid) return null;
  const today = localYmd(now);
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

  return buildRemoteTodaySession(uid, Array.from(byId.values()));
}

/**
 * Subscribes in real time to today's workSession(s) for `uid` so starting or ending
 * a shift on one device immediately syncs across all other open devices/tabs.
 */
export function subscribeTodayWorkSession(
  db: Firestore,
  uid: string,
  onChange: (remote: RemoteTodaySession | null) => void,
): () => void {
  if (!uid) return () => {};
  const today = localYmd();
  const q = query(
    collection(db, "workSessions"),
    where("workerId", "==", uid),
    where("date", "==", today),
  );
  return onSnapshot(
    q,
    (snap) => {
      const docs = snap.docs.map((d) => ({ id: d.id, data: d.data() }));
      onChange(buildRemoteTodaySession(uid, docs));
    },
    () => {
      /* ignore transient snapshot errors */
    },
  );
}

export async function initWorkSession(
  db: Firestore,
  worker: { uid: string; firstName?: string; lastName?: string; email?: string },
  shiftPlan?: {
    selectedTasks?: Array<{ id: string; title: string; projectName?: string }>;
    note?: string;
    sendNotification?: boolean;
    /** Exact timestamp when the worker clicked "Start Shift" (before network IP/settings checks). */
    requestedStartTime?: Date;
  },
): Promise<WorkSessionState | null> {
  const realNow = new Date();
  const clickNow =
    shiftPlan?.requestedStartTime instanceof Date &&
    !isNaN(shiftPlan.requestedStartTime.getTime()) &&
    Math.abs(realNow.getTime() - shiftPlan.requestedStartTime.getTime()) <= 5 * 60_000
      ? shiftPlan.requestedStartTime
      : realNow;
  const today = localYmd(clickNow);
  const fullName = `${worker.firstName ?? ""} ${worker.lastName ?? ""}`.trim() || worker.email || "Team Member";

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
  const taskSummaryList = selectedTasks.map((t) => (t.projectName ? `[${t.projectName}] ${t.title}` : t.title));
  if (shiftPlan?.note?.trim()) {
    taskSummaryList.push(shiftPlan.note.trim());
  }
  const tasksSummaryText =
    taskSummaryList.length > 0 ? taskSummaryList.join(" ، ") : "مهام التشغيل العامة (General Tasks)";
  const shouldNotify = shiftPlan?.sendNotification !== false && Boolean(shiftPlan);

  const sendShiftStartNotification = (isResume: boolean, startRef: Date) => {
    if (!worker.uid || !shouldNotify) return;
    const timeStr = startRef.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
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

  // Deterministic ID prevents duplicate daily documents even on slow/flaky networks
  const deterministicId = `${worker.uid}_${today}`;

  const createNew = async (): Promise<WorkSessionState> => {
    const docRef = doc(db, "workSessions", deterministicId);
    const initialElapsed = Math.max(0, Date.now() - clickNow.getTime());
    const payload = {
      workerId: worker.uid,
      workerName: fullName,
      workerEmail: worker.email ?? "",
      loginTime: clickNow,
      startTime: clickNow,
      segmentStartAt: clickNow,
      bankedWorkTime: 0,
      isActive: true,
      presenceStatus: "active",
      lastActiveCheckAt: serverTimestamp(),
      currentTaskTitle: tasksSummaryText,
      currentTaskNote: shiftPlan?.note?.trim() || null,
      shiftTasks: selectedTasks,
      totalWorkTime: initialElapsed,
      date: today,
      createdAt: serverTimestamp(),
      lastUpdated: serverTimestamp(),
    };

    try {
      await Promise.race([
        setDoc(docRef, payload, { merge: true }),
        new Promise<void>((resolve) => setTimeout(() => resolve(), 7000)),
      ]);
    } catch (err) {
      console.warn("setDoc workSessions warning:", err);
    }

    if (worker.uid) {
      updateDoc(doc(db, "workers", worker.uid), {
        isOnline: true,
        currentLoginTime: serverTimestamp(),
        presenceStatus: "active",
        lastActiveAt: serverTimestamp(),
        lastActiveCheckAt: serverTimestamp(),
        currentTaskTitle: tasksSummaryText,
        currentTaskNote: shiftPlan?.note?.trim() || null,
      }).catch(() => {});

      sendShiftStartNotification(false, clickNow);
    }

    return {
      id: docRef.id,
      startTime: clickNow,
      segmentStart: clickNow,
      priorMs: 0,
      isActive: true,
      workerId: worker.uid,
      workerName: fullName,
    };
  };

  const existingRemote = await fetchTodayWorkSession(db, worker.uid, clickNow).catch(() => null);
  if (existingRemote) {
    const existingState = existingRemote.state;
    const wasActive = existingState.isActive;
    const start = existingState.startTime;
    const priorMs = existingState.priorMs;
    // CRITICAL: If the shift was ALREADY active, keep its running `segmentStart` untouched so ZERO seconds are lost!
    // Only start a new segment from `clickNow` if the worker had actually clocked out (`wasActive === false`).
    const segmentStart = wasActive
      ? existingState.segmentStart
      : new Date(Math.max(start.getTime(), clickNow.getTime()));
    const liveTotalWorkTime = priorMs + Math.max(0, Date.now() - segmentStart.getTime());

    const updatePayload: Record<string, unknown> = {
      isActive: true,
      presenceStatus: "active",
      startTime: start,
      loginTime: start,
      segmentStartAt: segmentStart,
      bankedWorkTime: priorMs,
      totalWorkTime: liveTotalWorkTime,
      lastUpdated: serverTimestamp(),
    };
    if (!wasActive) {
      updatePayload.lastLoginTime = segmentStart;
      updatePayload.lastActiveCheckAt = serverTimestamp();
    }
    if (shiftPlan) {
      updatePayload.currentTaskTitle = tasksSummaryText;
      updatePayload.currentTaskNote = shiftPlan.note?.trim() || null;
      updatePayload.shiftTasks = selectedTasks;
    }

    try {
      await Promise.race([
        updateDoc(doc(db, "workSessions", existingState.id), updatePayload),
        new Promise<void>((resolve) => setTimeout(() => resolve(), 7000)),
      ]);
    } catch (err) {
      console.warn("initWorkSession update existing warning:", err);
    }

    if (worker.uid) {
      const workerPayload: Record<string, unknown> = {
        isOnline: true,
        presenceStatus: "active",
        lastActiveAt: serverTimestamp(),
      };
      if (!wasActive) {
        workerPayload.currentLoginTime = serverTimestamp();
        workerPayload.lastActiveCheckAt = serverTimestamp();
      }
      if (shiftPlan) {
        workerPayload.currentTaskTitle = tasksSummaryText;
        workerPayload.currentTaskNote = shiftPlan.note?.trim() || null;
      }
      updateDoc(doc(db, "workers", worker.uid), workerPayload).catch(() => {});

      // Only notify admins when actually resuming from a break (not when seamlessly opening on a 2nd device)
      if (!wasActive) {
        sendShiftStartNotification(true, segmentStart);
      }
    }

    return {
      id: existingState.id,
      startTime: start,
      segmentStart,
      priorMs,
      isActive: true,
      workerId: worker.uid,
      workerName: fullName,
    };
  }

  try {
    return await createNew();
  } catch (innerErr) {
    console.error("initWorkSession fatal:", innerErr);
    return null;
  }
}

export async function syncWorkSession(db: Firestore, session: WorkSessionState): Promise<void> {
  if (!session.isActive) return;
  await updateDoc(doc(db, "workSessions", session.id), {
    totalWorkTime: workedMs(session),
    bankedWorkTime: session.priorMs,
    segmentStartAt: session.segmentStart,
    lastUpdated: serverTimestamp(),
  });
}

/** Closes the running segment. Returns the banked session (isActive=false). */
export async function endWorkSession(db: Firestore, session: WorkSessionState): Promise<WorkSessionState> {
  const logoutTime = new Date();
  const totalWorkTime = workedMs(session, logoutTime.getTime());
  await Promise.race([
    updateDoc(doc(db, "workSessions", session.id), {
      logoutTime,
      endTime: logoutTime,
      isActive: false,
      presenceStatus: "offline",
      bankedWorkTime: totalWorkTime,
      totalWorkTime,
      segmentStartAt: null,
      completedAt: serverTimestamp(),
      lastUpdated: serverTimestamp(),
    }),
    new Promise<void>((resolve) => setTimeout(() => resolve(), 7000)),
  ]);
  if (session.workerId) {
    updateDoc(doc(db, "workers", session.workerId), {
      isOnline: false,
      presenceStatus: "offline",
      lastLogout: serverTimestamp(),
    }).catch(() => {});
  }
  return { ...session, priorMs: totalWorkTime, segmentStart: logoutTime, isActive: false };
}

/**
 * Worker confirms active presence during 2h check-in prompt.
 * Records check-in entry, current task, note, and sets presenceStatus to active.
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
  },
): Promise<void> {
  const now = new Date();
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
 * Marks session as idle if worker failed to respond within countdown window.
 */
export async function markSessionIdle(
  db: Firestore,
  sessionId: string,
  workerId: string,
  workerName?: string,
): Promise<void> {
  const sessionRef = doc(db, "workSessions", sessionId);
  await updateDoc(sessionRef, {
    presenceStatus: "idle",
    missedCheckInAt: serverTimestamp(),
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
