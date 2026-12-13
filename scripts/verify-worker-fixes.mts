/**
 * Automated unit & integration test suite for MFT Monkeys Worker Portal:
 *  1. Africa/Cairo timezone math (UTC midnight, DST transitions, day of week)
 *  2. Pure shift lifecycle engine (exact 2h check-in inside shift, NEVER after shift / +6h late,
 *     15m warning, wall-clock shift complete & auto clock-out cap, past-day unclosed, early arrival, OT)
 *  3. Session multi-device consolidation, serverTimestamp local-echo protection & workedMs caps
 *  4. HR-POL-2026 policy engine in Cairo time & permission validation
 *  5. Push notifications end-to-end:
 *     - `public/sw.js` executed in a simulated ServiceWorkerGlobalScope (`push`, `waitUntil`,
 *       `requireInteraction`, 3-tier iOS fallback, dedupe tag, `pushsubscriptionchange`, `notificationclick`)
 *     - `public/manifest.webmanifest`, PNG icons, `src/app/layout.tsx` Apple PWA meta tags, `next.config.ts` SW headers
 *     - `/api/web-push` live GET/POST route tests (VAPID keypair validation, payload capping, 400 validation)
 *     - `/api/expo-push` live POST route tests (native token validation, Android/iOS high-priority fields, DeviceNotRegistered)
 *     - `/api/server-time` live GET route test
 *     - `webPush.ts` native Expo token protection & legacy `webp:` extraction
 *
 * Run:  node scripts/verify-worker-fixes.mts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import module from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

// Resolve `@/*`, `next/server`, and extensionless relative `.ts` imports natively under Node 24
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") {
      return nextResolve("next/server.js", context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(ROOT, "src", specifier.slice(2));
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return { url: pathToFileURL(cand).href, shortCircuit: true };
        }
      }
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(parentDir, specifier);
      if (!fs.existsSync(base) || fs.statSync(base).isDirectory()) {
        for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            return { url: pathToFileURL(cand).href, shortCircuit: true };
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  cairoYmd,
  cairoMinutesOfDay,
  cairoAtYmdMinutes,
  cairoEndOfDayMs,
  cairoDayOfWeek,
  cairoOffsetMsAt,
  cairoDayGap,
} = await import("../src/lib/worker/cairoTime.ts");

const {
  CHECKIN_CYCLE_MS,
  CHECKIN_TRIGGER_MS,
  DEFAULT_AUTO_CLOCK_OUT_GRACE_MS,
  MAX_ABSOLUTE_SHIFT_MS,
  computeAllowedShiftMs,
  computeSessionElapsedMs,
  evaluateShiftLifecycle,
  resolveTodayOvertimeMinutes,
  resolveTodayPendingOvertimeMinutes,
} = await import("../src/lib/worker/shiftLifecycle.ts");

const {
  buildRemoteTodaySession,
  workedMs,
  resolveSessionStartClock,
  evaluatePresenceCheckInEligibility,
} = await import(
  "../src/lib/worker/session.ts"
);

const {
  evaluateClockIn,
  requiredShiftEnd,
  validatePermissionRequest,
  chargeableMinutes,
  minutesOfDay,
  payableOvertimeForDay,
} = await import("../src/lib/worker/hrPolicy2026.ts");

const {
  extractWebPushSubscriptions,
  extractNativeExpoTokens,
  isNativeExpoPushToken,
} = await import("../src/lib/worker/webPush.ts");

const { isAlertForWorker } = await import("../src/lib/worker/alerts.ts");

const {
  classifyAlert,
  resolveAlertAssignerName,
  buildWorkerNotificationFeed,
  filterWorkerNotifications,
  groupNotificationsByCairoDay,
  formatWorkerNotifTime,
} = await import("../src/lib/worker/notificationFeed.ts");

const {
  buildWeeklyHoursSummary,
  formatShortHoursHm,
} = await import("../src/lib/worker/weeklyHours.ts");

const {
  ASSIGNMENT_HISTORY_LIMIT,
  isWorkerAdminOrAccountManager,
  canUserManageTask,
  resolveTaskActorRole,
  formatEmailDisplayName,
  getTaskAssignerLabel,
  haveAssigneesChanged,
  buildTaskCreateAttribution,
  buildTaskReassignAttribution,
  sanitizeHttpUrl,
  sanitizeBriefItems,
  getTaskBriefItems,
  sanitizeSubmissions,
  sanitizeTaskEdits,
  isSherifEdit,
  getUnresolvedSherifEdits,
  getTaskEditsForSubmission,
} = await import("../src/lib/worker/tasks.ts");

const webPushRoute = await import("../src/app/api/web-push/route.ts");
const expoPushRoute = await import("../src/app/api/expo-push/route.ts");
const serverTimeRoute = await import("../src/app/api/server-time/route.ts");
const { NextRequest } = await import("next/server");

let passed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  \u2717 ${name}\n      ${(err as Error).message.split("\n").join("\n      ")}`);
  }
}

/* ─────────────────────────── [1] Cairo Timezone Math ─────────────────────────── */
console.log("\n[1] Africa/Cairo Timezone Math");

await test("22:30 UTC in winter (EET UTC+2) resolves to next day 00:30 Cairo", () => {
  const d = new Date("2026-11-25T22:30:00.000Z");
  assert.equal(cairoYmd(d), "2026-11-26");
  assert.equal(cairoMinutesOfDay(d), 30);
  assert.equal(cairoOffsetMsAt(d.getTime()), 2 * 3600_000);
});

await test("Egypt summer DST (Oct 21, 2026 = EEST UTC+3) resolves 08:00Z to 11:00 Cairo", () => {
  const d = cairoAtYmdMinutes("2026-10-21", 11 * 60);
  assert.equal(d.toISOString(), "2026-10-21T08:00:00.000Z");
  assert.equal(cairoYmd(d), "2026-10-21");
  assert.equal(cairoMinutesOfDay(d), 660);
});

await test("Egypt winter EET (Nov 25, 2026 = UTC+2) resolves 09:00Z to 11:00 Cairo", () => {
  const d = cairoAtYmdMinutes("2026-11-25", 11 * 60);
  assert.equal(d.toISOString(), "2026-11-25T09:00:00.000Z");
  assert.equal(cairoMinutesOfDay(d), 660);
});

await test("cairoEndOfDayMs returns 23:59:59.999 Cairo", () => {
  const endMs = cairoEndOfDayMs("2026-11-25");
  assert.equal(cairoYmd(new Date(endMs)), "2026-11-25");
  assert.equal(cairoMinutesOfDay(new Date(endMs)), 23 * 60 + 59);
  assert.equal(cairoYmd(new Date(endMs + 1)), "2026-11-26");
  assert.equal(cairoMinutesOfDay(new Date(endMs + 1)), 0);
});

await test("cairoDayOfWeek matches Egypt calendar (Friday=5, Saturday=6)", () => {
  assert.equal(cairoDayOfWeek("2026-11-27"), 5); // Friday
  assert.equal(cairoDayOfWeek("2026-11-28"), 6); // Saturday
  assert.equal(cairoDayOfWeek("2026-11-29"), 0); // Sunday
});

/* ─────────────────────── [2] Shift Lifecycle & Auto Clock-Out ─────────────────────── */
console.log("\n[2] Shift Lifecycle, 2-Hour Check-In & Auto Clock-Out");

const DAY = "2026-11-25";
const t = (h: number, m = 0) => cairoAtYmdMinutes(DAY, h * 60 + m).getTime();

await test("Active shift at 11:00 (1h into 10:00 shift) is 'ok' with zero alerts", () => {
  const ev = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(10, 0),
    },
    { nowMs: t(11, 0), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(ev.action, "ok");
  assert.equal(ev.shouldSendCheckInPush, false);
  assert.equal(ev.shouldSendWarningPush, false);
  assert.equal(ev.shouldSendShiftCompletePush, false);
  assert.equal(ev.shouldSendAutoClockOutPush, false);
});

await test("Exact 2-hour check-in fires at 1h 50m (11:50) with 600s left, deduplicates, and marks idle at 12:00", () => {
  const at1150 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(10, 0),
    },
    { nowMs: t(11, 50), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(at1150.action, "checkin_due");
  assert.equal(at1150.checkInSecondsRemaining, 600);
  assert.equal(at1150.shouldSendCheckInPush, true);
  assert.equal(at1150.shouldMarkIdle, false);

  // Deduplicated once checkInNotifiedForAtMs is saved
  const at1151 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(10, 0),
      checkInNotifiedForAtMs: t(10, 0),
    },
    { nowMs: t(11, 51), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(at1151.action, "checkin_due");
  assert.equal(at1151.shouldSendCheckInPush, false);
  assert.equal(at1151.checkInSecondsRemaining, 540);

  // At 12:00 (10m expired): marks idle once
  const at1200 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(10, 0),
      checkInNotifiedForAtMs: t(10, 0),
    },
    { nowMs: t(12, 0), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(at1200.action, "checkin_due");
  assert.equal(at1200.checkInSecondsRemaining, 0);
  assert.equal(at1200.shouldMarkIdle, true);
});

await test("15-min pre-shift-end warning (17:45 & 17:50) SUPPRESSES 2-hour check-in prompt", () => {
  const at1750 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(16, 0), // exactly 1h 50m ago!
    },
    { nowMs: t(17, 50), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(at1750.action, "shift_warning_15m");
  assert.equal(at1750.shouldSendWarningPush, true);
  assert.equal(at1750.shouldSendCheckInPush, false);
  assert.equal(at1750.shouldMarkIdle, false);
});

await test("Shift complete (18:00..18:01:59) uses wall-clock grace countdown and suppresses 2h check-in", () => {
  const at1801 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(16, 0),
    },
    { nowMs: t(18, 1), todayCairoYmd: DAY, standardHours: 8, autoClockOutGraceMs: DEFAULT_AUTO_CLOCK_OUT_GRACE_MS },
  );
  assert.equal(at1801.action, "shift_complete");
  assert.equal(at1801.autoClockOutSecondsRemaining, 60);
  assert.equal(at1801.shouldSendShiftCompletePush, true);
  assert.equal(at1801.shouldSendCheckInPush, false);
  assert.equal(at1801.shouldMarkIdle, false);
});

await test("REGRESSION (+6h after shift end, same day): auto clocks out capped at 8h and NEVER fires 2h check-in", () => {
  // Clocked in 09:00? Try 10:00 shift -> ends 18:00, wake up at 23:55 (+5h 55m after shift end, same day)
  const wakeSameDay = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(16, 0),
    },
    { nowMs: t(23, 55), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(wakeSameDay.action, "auto_clock_out");
  assert.equal(wakeSameDay.autoClockOutReason, "shift_limit_reached");
  assert.equal(wakeSameDay.cappedLogoutMs, t(18, 0));
  assert.equal(wakeSameDay.cappedTotalWorkTimeMs, 8 * 3600_000);
  assert.equal(wakeSameDay.shouldSendAutoClockOutPush, true);
  assert.equal(wakeSameDay.shouldSendCheckInPush, false);
  assert.equal(wakeSameDay.shouldMarkIdle, false);
  assert.equal(wakeSameDay.shouldSendWarningPush, false);
  assert.equal(wakeSameDay.shouldSendShiftCompletePush, false);

  // Already notified -> deduped
  const deduped = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(16, 0),
      autoClockOutNotifiedAtMs: t(18, 2),
    },
    { nowMs: t(23, 55), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(deduped.shouldSendAutoClockOutPush, false);
});

await test("REGRESSION (+6h after shift end, across midnight 00:05 next day): past-day unclosed auto clocks out capped", () => {
  const nextDay0005 = cairoAtYmdMinutes("2026-11-26", 5).getTime();
  const ev = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(16, 0),
    },
    { nowMs: nextDay0005, todayCairoYmd: "2026-11-26", standardHours: 8 },
  );
  assert.equal(ev.action, "auto_clock_out");
  assert.equal(ev.autoClockOutReason, "past_day_unclosed");
  assert.equal(ev.cappedLogoutMs, t(18, 0));
  assert.equal(ev.cappedTotalWorkTimeMs, 8 * 3600_000);
  assert.equal(ev.shouldSendCheckInPush, false);
  assert.equal(ev.shouldMarkIdle, false);
  assert.equal(ev.shouldSendAutoClockOutPush, true);
});

await test("Early-arrival protection (09:00 clock-in for 10:00 shift): does not auto clock out at 17:05, clocks out at 18:02 capped to 18:00 / 8h", () => {
  const at1705 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(9, 0),
      segmentStartMs: t(9, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(16, 0),
    },
    { nowMs: t(17, 5), todayCairoYmd: DAY, standardHours: 8, policy2026Enabled: true, shiftStartTime: "10:00" },
  );
  assert.notEqual(at1705.action, "auto_clock_out");
  assert.equal(at1705.shiftLimitAtMs, t(18, 0));

  const at1802 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(9, 0),
      segmentStartMs: t(9, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(16, 0),
    },
    { nowMs: t(18, 2), todayCairoYmd: DAY, standardHours: 8, policy2026Enabled: true, shiftStartTime: "10:00" },
  );
  assert.equal(at1802.action, "auto_clock_out");
  assert.equal(at1802.cappedLogoutMs, t(18, 0));
  assert.equal(at1802.cappedTotalWorkTimeMs, 8 * 3600_000);
});

await test("Dynamic standardHours (6h) and Overtime (+60m) adjust shift limit & re-arm warnings cleanly", () => {
  assert.equal(computeAllowedShiftMs(6, 0), 6 * 3600_000);
  assert.equal(computeAllowedShiftMs(8, 60), 9 * 3600_000);

  // Worker had 15m warning at 8h (28_800_000), then added +60m OT -> new allowedMs = 32_400_000
  const at1845 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(17, 30),
      shiftWarningNotifiedForMs: 8 * 3600_000,
    },
    { nowMs: t(18, 45), todayCairoYmd: DAY, standardHours: 8, overtimeMinutes: 60 },
  );
  assert.equal(at1845.action, "shift_warning_15m");
  assert.equal(at1845.shouldSendWarningPush, true);
  assert.equal(at1845.shiftLimitAtMs, t(19, 0));
});

await test("computeSessionElapsedMs caps runaway active segments properly", () => {
  const cap = 8 * 3600_000;
  assert.equal(computeSessionElapsedMs(0, t(10, 0), true, t(22, 0), cap), cap);
  assert.equal(computeSessionElapsedMs(3 * 3600_000, t(14, 0), true, t(16, 0), cap), 5 * 3600_000);
  assert.equal(computeSessionElapsedMs(3 * 3600_000, t(14, 0), false, t(22, 0), cap), 3 * 3600_000);
});

await test("resolveTodayOvertimeMinutes honors ONLY admin-approved OT (pending=0, rejected=0, never falls back to session)", () => {
  // Reload at 18:10 after HR approved 60m OT, while pending 90m and rejected 120m also exist
  const mixedExceptions = [
    { type: "overtime", exceptionDate: DAY, status: "approved", lateMinutes: 60 },
    { type: "overtime", exceptionDate: DAY, status: "pending", lateMinutes: 90 },
    { type: "overtime", exceptionDate: DAY, status: "rejected", lateMinutes: 120 },
    { type: "overtime", exceptionDate: "2026-11-24", status: "approved", lateMinutes: 45 },
  ];
  const otApproved = resolveTodayOvertimeMinutes(DAY, mixedExceptions);
  assert.equal(otApproved, 60);
  assert.equal(resolveTodayPendingOvertimeMinutes(DAY, mixedExceptions), 90);

  // Pending-only OT MUST resolve to 0 (no extension until admin approves!)
  const otPendingOnly = resolveTodayOvertimeMinutes(DAY, [
    { type: "overtime", exceptionDate: DAY, status: "pending", lateMinutes: 120 },
  ]);
  assert.equal(otPendingOnly, 0);

  const evAt1810 = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(17, 0),
      overtimeMinutes: 0, // stale on session doc
    },
    { nowMs: t(18, 10), todayCairoYmd: DAY, standardHours: 8, overtimeMinutes: otApproved },
  );
  assert.equal(evAt1810.action, "ok");
  assert.equal(evAt1810.shiftLimitAtMs, t(19, 0));

  // Unverified session.overtimeMinutes MUST be ignored when opts.overtimeMinutes is omitted
  const evUnverifiedSessionOt = evaluateShiftLifecycle(
    {
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(17, 0),
      overtimeMinutes: 120,
    },
    { nowMs: t(18, 10), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(evUnverifiedSessionOt.action, "auto_clock_out");
  assert.equal(evUnverifiedSessionOt.overtimeMinutes, 0);
  assert.equal(evUnverifiedSessionOt.cappedTotalWorkTimeMs, 8 * 3600_000);

  // If all today OT requests were rejected or revoked (empty), resolved OT is 0
  assert.equal(
    resolveTodayOvertimeMinutes(DAY, [
      { type: "overtime", exceptionDate: DAY, status: "rejected", lateMinutes: 60 },
    ]),
    0,
  );
  assert.equal(resolveTodayOvertimeMinutes(DAY, []), 0);
});

/* ─────────────────── [3] Session Consolidation & Local-Echo Protection ─────────────────── */
console.log("\n[3] Session Multi-Device Reconstruction & Local-Echo Safety");

await test("resolveSessionStartClock trusts server-aligned requestedStartTime under +10m and +45m device clock skew with 0 inflated elapsed ms", () => {
  const serverNow = t(10, 0);
  // Device clock is +10m ahead of server
  const skewedPlus10 = resolveSessionStartClock({
    requestedStartTime: new Date(serverNow),
    nowMs: serverNow,
    fallbackNowMs: serverNow + 10 * 60_000,
  });
  assert.equal(skewedPlus10.clickNow.getTime(), serverNow);
  assert.equal(skewedPlus10.initialElapsedMs, 0);

  // Device clock is +45m ahead of server, and IP verification took 3s of server time
  const skewedPlus45 = resolveSessionStartClock({
    requestedStartTime: new Date(serverNow),
    nowMs: serverNow + 3_000,
    fallbackNowMs: serverNow + 45 * 60_000,
  });
  assert.equal(skewedPlus45.clickNow.getTime(), serverNow);
  assert.equal(skewedPlus45.initialElapsedMs, 3_000);
});

await test("buildRemoteTodaySession preserves lastActiveCheckAtMs when serverTimestamp() local echo is null", () => {
  const remote = buildRemoteTodaySession(
    "worker-1",
    [
      {
        id: `worker-1_${DAY}`,
        data: {
          workerId: "worker-1",
          date: DAY,
          isActive: true,
          startTime: new Date(t(10, 0)),
          segmentStartAt: new Date(t(10, 0)),
          bankedWorkTime: 0,
          lastActiveCheckAt: null, // local echo of serverTimestamp()!
          lastActiveCheckAtMs: t(12, 0),
          overtimeMinutes: 60,
        },
      },
    ],
    DAY,
  );
  assert.ok(remote);
  assert.equal(remote.lastCheckInMs, t(12, 0));
  assert.equal(remote.state.lastActiveCheckAtMs, t(12, 0));
  assert.equal(remote.state.overtimeMinutes, 60);
});

await test("buildRemoteTodaySession consolidates secondary closed legacy doc from same Cairo day", () => {
  const remote = buildRemoteTodaySession(
    "worker-1",
    [
      {
        id: "legacy_morning_doc",
        data: {
          workerId: "worker-1",
          date: DAY,
          isActive: false,
          startTime: new Date(t(10, 0)),
          logoutTime: new Date(t(12, 0)),
          totalWorkTime: 2 * 3600_000,
        },
      },
      {
        id: `worker-1_${DAY}`,
        data: {
          workerId: "worker-1",
          date: DAY,
          isActive: true,
          startTime: new Date(t(13, 0)),
          segmentStartAt: new Date(t(13, 0)),
          bankedWorkTime: 0,
          lastActiveCheckAtMs: t(13, 0),
        },
      },
    ],
    DAY,
  );
  assert.ok(remote);
  assert.equal(remote.state.startTime.getTime(), t(10, 0));
  assert.equal(remote.state.priorMs, 2 * 3600_000);
  assert.equal(workedMs(remote.state, t(15, 0)), 4 * 3600_000);
});

/* ─────────────────────────── [4] HR-POL-2026 Cairo Policy ─────────────────────────── */
console.log("\n[4] HR-POL-2026 Policy Consistency in Cairo Time");

await test("11:00:59 Cairo is on-time, 11:01:00 Cairo is late (30m floor), requiredShiftEnd is exact Cairo time", () => {
  const onTime = new Date(cairoAtYmdMinutes("2026-10-21", 11 * 60).getTime() + 59_000);
  assert.equal(evaluateClockIn(onTime).status, "on-time");

  const late1m = cairoAtYmdMinutes("2026-10-21", 11 * 60 + 1);
  const r = evaluateClockIn(late1m);
  assert.equal(r.status, "late-covered");
  assert.equal(r.lateMinutes, 1);
  assert.equal(r.chargedMinutes, 30);
  assert.equal(chargeableMinutes(1), 30);

  const reqEnd = requiredShiftEnd(cairoAtYmdMinutes("2026-10-21", 9 * 60));
  assert.equal(minutesOfDay(reqEnd), 18 * 60);
});

await test("validatePermissionRequest returns reasonAr: null on ok: true (matches mft-admin)", () => {
  const ok = validatePermissionRequest(30, { count: 0, minutes: 0 });
  assert.equal(ok.ok, true);
  assert.equal(ok.reasonAr, null);
});

/* ─────────────── [5] Push Notifications (SW, Manifest, Layout, APIs, Expo) ─────────────── */
console.log("\n[5] Push Notifications (Android & iOS Closed-App Delivery)");

await test("public/sw.js handles push, defaults requireInteraction=true, preserves dedupe tag, 3-tier iOS fallback, pushsubscriptionchange & notificationclick", async () => {
  const swCode = fs.readFileSync(path.join(ROOT, "public", "sw.js"), "utf8");
  const listeners = new Map<string, (ev: any) => void>();
  const shownNotifications: Array<{ title: string; options: any }> = [];
  let failShowCount = 0;
  let badgeCountSet = 0;
  let badgeCleared = false;
  let openedUrl: string | null = null;
  let navigatedUrl: string | null = null;
  let focusedClient = false;
  const postedMessages: any[] = [];

  const mockDashboardClient = {
    url: "https://worker.mft.com/dashboard",
    focus: async () => {
      focusedClient = true;
    },
    navigate: async (u: string) => {
      navigatedUrl = u;
    },
    postMessage: (m: any) => {
      postedMessages.push(m);
    },
  };
  let activeClients: any[] = [mockDashboardClient];

  const sandbox: any = {
    console,
    Date,
    URL,
    Uint8Array,
    atob: (s: string) => Buffer.from(s, "base64").toString("binary"),
    fetch: async () => ({
      ok: true,
      json: async () => ({ publicKey: "BC4qV_AA_NGWwJUuOf3I5pKrblvWSHOhhSdY-F0ENgdfzZ3tqFEGPG6HcIj0tv-i8yGkeJA5puekWty8rLH5KQM" }),
    }),
    self: {
      location: { origin: "https://worker.mft.com" },
      skipWaiting: async () => {},
      navigator: {
        setAppBadge: async (n: number) => {
          badgeCountSet = n;
        },
        clearAppBadge: async () => {
          badgeCleared = true;
        },
      },
      registration: {
        showNotification: async (title: string, options: any) => {
          if (failShowCount > 0) {
            failShowCount--;
            throw new Error("Simulated strict iOS WebKit option error");
          }
          shownNotifications.push({ title, options });
        },
        pushManager: {
          subscribe: async () => ({
            toJSON: () => ({
              endpoint: "https://fcm.googleapis.com/rotated-endpoint",
              keys: { p256dh: "p256", auth: "auth" },
            }),
          }),
        },
      },
      clients: {
        claim: async () => {},
        matchAll: async () => activeClients,
        openWindow: async (u: string) => {
          openedUrl = u;
        },
      },
      addEventListener: (type: string, fn: (ev: any) => void) => {
        listeners.set(type, fn);
      },
    },
  };

  vm.runInNewContext(swCode, sandbox, { filename: "public/sw.js" });

  assert.ok(listeners.has("push"), "SW must register push listener");
  assert.ok(listeners.has("pushsubscriptionchange"), "SW must register pushsubscriptionchange listener");
  assert.ok(listeners.has("notificationclick"), "SW must register notificationclick listener");

  // 1) Normal push (urgent omitted) -> requireInteraction MUST default to true + dedupe tag preserved
  const waitPromises1: Promise<any>[] = [];
  listeners.get("push")!({
    data: {
      json: () => ({
        title: "Auto Clocked Out",
        body: "Shift ended",
        tag: "mft-auto-clockout-s1",
        dedupe: true,
        tab: "time",
        url: "/dashboard?tab=time",
      }),
    },
    waitUntil: (p: Promise<any>) => waitPromises1.push(p),
  });
  await Promise.all(waitPromises1);
  assert.equal(shownNotifications.length, 1);
  assert.equal(shownNotifications[0]!.options.requireInteraction, true);
  assert.equal(shownNotifications[0]!.options.renotify, true);
  assert.equal(shownNotifications[0]!.options.silent, false);
  assert.equal(shownNotifications[0]!.options.tag, "mft-auto-clockout-s1");
  assert.equal(shownNotifications[0]!.options.icon, "/icons/icon-192.png");
  assert.equal(badgeCountSet, 1);

  // 2) 3-tier iOS fallback when Tier 1 & Tier 2 throw -> waitUntil still resolves cleanly
  failShowCount = 2;
  const waitPromises2: Promise<any>[] = [];
  listeners.get("push")!({
    data: { json: () => ({ title: "iOS Strict Test", body: "Must not reject" }) },
    waitUntil: (p: Promise<any>) => waitPromises2.push(p),
  });
  await Promise.all(waitPromises2);
  assert.equal(shownNotifications.length, 2);
  assert.equal(shownNotifications[1]!.title, "iOS Strict Test");

  // 3) pushsubscriptionchange re-subscribes and notifies window clients
  const waitPromises3: Promise<any>[] = [];
  listeners.get("pushsubscriptionchange")!({
    oldSubscription: null,
    waitUntil: (p: Promise<any>) => waitPromises3.push(p),
  });
  await Promise.all(waitPromises3);
  assert.ok(
    postedMessages.some(
      (m) => m.type === "MFT_PUSH_SUBSCRIPTION_CHANGED" && m.subscription?.endpoint === "https://fcm.googleapis.com/rotated-endpoint",
    ),
  );

  // 4) notificationclick with open dashboard client focuses & posts message
  const waitPromises4: Promise<any>[] = [];
  listeners.get("notificationclick")!({
    notification: {
      close: () => {},
      data: { url: "/dashboard?tab=time", tab: "time", taskId: null },
    },
    waitUntil: (p: Promise<any>) => waitPromises4.push(p),
  });
  await Promise.all(waitPromises4);
  assert.equal(focusedClient, true);
  assert.equal(badgeCleared, true);
  assert.ok(postedMessages.some((m) => m.type === "MFT_NOTIFICATION_CLICK" && m.tab === "time"));

  // 5) notificationclick when app is COMPLETELY CLOSED opens absolute URL
  activeClients = [];
  const waitPromises5: Promise<any>[] = [];
  listeners.get("notificationclick")!({
    notification: {
      close: () => {},
      data: { url: "/dashboard?tab=time", tab: "time" },
    },
    waitUntil: (p: Promise<any>) => waitPromises5.push(p),
  });
  await Promise.all(waitPromises5);
  assert.equal(openedUrl, "https://worker.mft.com/dashboard?tab=time");
  assert.equal(navigatedUrl, null);
});

await test("manifest.webmanifest, PNG icons, layout.tsx Apple PWA meta tags & next.config.ts headers are valid", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "public", "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.id, "/");
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.icons.every((i: any) => i.purpose !== "any maskable"), "Icons must split 'any' and 'maskable'");
  assert.ok(manifest.icons.some((i: any) => i.src === "/icons/icon-192.png" && i.purpose === "any"));
  assert.ok(manifest.icons.some((i: any) => i.src === "/icons/icon-512.png" && i.purpose === "maskable"));

  // Verify PNG magic bytes (89 50 4E 47) on all 3 icons
  for (const iconName of ["icon-192.png", "icon-512.png", "apple-touch-icon.png"]) {
    const buf = fs.readFileSync(path.join(ROOT, "public", "icons", iconName));
    assert.deepEqual(Array.from(buf.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47], `${iconName} must be a valid PNG`);
  }

  const layoutSrc = fs.readFileSync(path.join(ROOT, "src", "app", "layout.tsx"), "utf8");
  assert.ok(
    layoutSrc.includes('name="apple-mobile-web-app-capable" content="yes"'),
    "layout.tsx must explicitly include apple-mobile-web-app-capable meta tag for Next.js 16 + iOS PWA",
  );

  const nextCfgSrc = fs.readFileSync(path.join(ROOT, "next.config.ts"), "utf8");
  assert.ok(nextCfgSrc.includes("/sw.js") && nextCfgSrc.includes("no-cache"), "next.config.ts must prevent SW caching");
});

await test("webPush.ts preserves native Expo tokens and reads legacy webp: without cross-contamination", () => {
  assert.equal(isNativeExpoPushToken("ExponentPushToken[abc123]"), true);
  assert.equal(isNativeExpoPushToken("ExpoPushToken[xyz789]"), true);
  assert.equal(isNativeExpoPushToken("webp:[{}]"), false);

  const docData = {
    expoPushToken: "ExponentPushToken[native-android-1]",
    webPushSubscriptions: [
      { endpoint: "https://web.push.apple.com/sub1", keys: { p256dh: "k1", auth: "a1" } },
    ],
  };
  assert.deepEqual(extractNativeExpoTokens(docData), ["ExponentPushToken[native-android-1]"]);
  assert.equal(extractWebPushSubscriptions(docData).length, 1);

  const legacyData = {
    expoPushToken: `webp:${JSON.stringify([{ endpoint: "https://fcm.googleapis.com/old", keys: { p256dh: "k2", auth: "a2" } }])}`,
  };
  assert.deepEqual(extractNativeExpoTokens(legacyData), []);
  assert.equal(extractWebPushSubscriptions(legacyData).length, 1);
});

await test("/api/web-push enforces approved-worker auth, fails closed without VAPID_PRIVATE_KEY, blocks SSRF endpoints & validates input", async () => {
  const cryptoMod = await import("node:crypto");
  const origFetch = globalThis.fetch;
  const origPub = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const origPriv = process.env.VAPID_PRIVATE_KEY;

  try {
    // 1) Missing VAPID_PRIVATE_KEY must report vapidValid=false (no hardcoded private key!)
    delete process.env.VAPID_PRIVATE_KEY;
    const uncfgGet = await webPushRoute.GET();
    assert.equal(uncfgGet.status, 200);
    const uncfgJson = (await uncfgGet.json()) as { publicKey: string; vapidValid: boolean };
    assert.equal(uncfgJson.vapidValid, false);

    // 2) Unauthenticated POST must return 401
    const unauthReq = new NextRequest("http://localhost:3002/api/web-push", {
      method: "POST",
      body: JSON.stringify({ subscriptions: [], payload: { title: "Hi", body: "No auth" } }),
      headers: { "Content-Type": "application/json" },
    });
    const unauthRes = await webPushRoute.POST(unauthReq);
    assert.equal(unauthRes.status, 401);

    // 3) Configure ephemeral test P-256 VAPID keypair + mock approved worker token
    const ecdh = cryptoMod.createECDH("prime256v1");
    ecdh.generateKeys();
    const toB64Url = (buf: Buffer) =>
      buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = toB64Url(ecdh.getPublicKey());
    process.env.VAPID_PRIVATE_KEY = toB64Url(ecdh.getPrivateKey());

    const getRes = await webPushRoute.GET();
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { publicKey: string; vapidValid: boolean };
    assert.equal(getJson.vapidValid, true);
    assert.ok(getJson.publicKey.length > 40);

    globalThis.fetch = (async (url: unknown) => {
      const s = String(url);
      if (s.includes("accounts:lookup")) {
        return new Response(JSON.stringify({ users: [{ localId: "worker_1", email: "worker@mft.com" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (s.includes("/documents/workers/worker_1")) {
        return new Response(
          JSON.stringify({ name: "projects/p/databases/(default)/documents/workers/worker_1", fields: { status: { stringValue: "approved" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer valid-approved-worker-token-1234567890",
    };

    const badReq = new NextRequest("http://localhost:3002/api/web-push", {
      method: "POST",
      body: JSON.stringify({ subscriptions: [], payload: {} }),
      headers: authHeaders,
    });
    const badRes = await webPushRoute.POST(badReq);
    assert.equal(badRes.status, 400);

    // 4) SSRF endpoint targeting internal metadata / localhost must be rejected with 400
    const ssrfReq = new NextRequest("http://localhost:3002/api/web-push", {
      method: "POST",
      body: JSON.stringify({
        subscriptions: [{ endpoint: "http://169.254.169.254/latest/meta-data/", keys: { p256dh: "k", auth: "a" } }],
        payload: { title: "SSRF", body: "Blocked" },
      }),
      headers: authHeaders,
    });
    const ssrfRes = await webPushRoute.POST(ssrfReq);
    assert.equal(ssrfRes.status, 400);

    const emptyReq = new NextRequest("http://localhost:3002/api/web-push", {
      method: "POST",
      body: JSON.stringify({ subscriptions: [], payload: { title: "Test", body: "Hello" } }),
      headers: authHeaders,
    });
    const emptyRes = await webPushRoute.POST(emptyReq);
    assert.equal(emptyRes.status, 200);
    const emptyJson = (await emptyRes.json()) as { sent: number; failed: number; goneEndpoints: string[] };
    assert.equal(emptyJson.sent, 0);
    assert.deepEqual(emptyJson.goneEndpoints, []);
  } finally {
    globalThis.fetch = origFetch;
    if (origPub === undefined) delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    else process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = origPub;
    if (origPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = origPriv;
  }
});

await test("/api/expo-push POST enforces auth, normalizes Android/iOS closed-app fields, filters invalid tokens & returns DeviceNotRegistered", async () => {
  const origFetch = globalThis.fetch;
  let capturedBody: any = null;

  try {
    // 1) Unauthenticated request must return 401
    const unauthReq = new NextRequest("http://localhost:3002/api/expo-push", {
      method: "POST",
      body: JSON.stringify({ messages: [{ to: "ExponentPushToken[good-ios]", title: "Hi", body: "No auth" }] }),
      headers: { "Content-Type": "application/json" },
    });
    const unauthRes = await expoPushRoute.POST(unauthReq);
    assert.equal(unauthRes.status, 401);

    globalThis.fetch = (async (url: any, init: any) => {
      const s = String(url);
      if (s.includes("accounts:lookup")) {
        return new Response(JSON.stringify({ users: [{ localId: "worker_1", email: "worker@mft.com" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (s.includes("/documents/workers/worker_1")) {
        return new Response(
          JSON.stringify({ name: "projects/p/databases/(default)/documents/workers/worker_1", fields: { status: { stringValue: "approved" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      capturedBody = JSON.parse(String(init?.body || "[]"));
      return new Response(
        JSON.stringify({
          data: [
            { status: "ok", id: "ticket-1" },
            { status: "error", message: "Not registered", details: { error: "DeviceNotRegistered" } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const req = new NextRequest("http://localhost:3002/api/expo-push", {
      method: "POST",
      body: JSON.stringify({
        messages: [
          { to: "webp:[{}]", title: "Skip me", body: "Not native" },
          { to: "ExponentPushToken[good-ios]", title: "Shift Alert", body: "Clock out", urgent: true, data: { tab: "time" } },
          { to: "ExpoPushToken[stale-android]", title: "Shift Alert", body: "Clock out", urgent: false },
        ],
      }),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer valid-approved-worker-token-1234567890",
      },
    });
    const res = await expoPushRoute.POST(req);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; sent: number; failed: number; invalidTokens: string[] };
    assert.equal(json.ok, true);
    assert.equal(json.sent, 1);
    assert.equal(json.failed, 1);
    assert.deepEqual(json.invalidTokens, ["ExpoPushToken[stale-android]"]);
    assert.equal(capturedBody.length, 2);
    assert.equal(capturedBody[0].priority, "high");
    assert.equal(capturedBody[0].ttl, 86400);
    assert.equal(capturedBody[0].mutableContent, true);
    assert.equal(capturedBody[0]._displayInForeground, true);
    assert.equal(capturedBody[0].interruptionLevel, "time-sensitive");
    assert.equal(capturedBody[0].channelId, "urgent");
    assert.equal(capturedBody[1].interruptionLevel, "active");
    assert.equal(capturedBody[1].channelId, "default");
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test("/api/server-time GET returns authoritative nowMs, cairoYmd & no-store headers", async () => {
  const res = await serverTimeRoute.GET();
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") || "", /no-store/);
  const json = (await res.json()) as { nowMs: number; cairoYmd: string };
  assert.ok(Math.abs(json.nowMs - Date.now()) < 5000);
  assert.match(json.cairoYmd, /^\d{4}-\d{2}-\d{2}$/);
});

/* ─────── [6] Round-2 Regressions (1 Shift/Day, Approved-Only OT, Truthful Alerts & Parity) ─────── */
console.log("\n[6] Round-2 Regressions (1 Shift/Day, Approved-Only OT, Truthful Alerts & Parity)");

await test("evaluateShiftLifecycle rejects ghost/missing-startTime and external mission sessions with zero push flags", () => {
  const ghost = evaluateShiftLifecycle(
    {
      id: "worker1_2026-11-25",
      date: DAY,
      isActive: true,
      startTimeMs: null,
      segmentStartMs: null,
      priorMs: 0,
    },
    { nowMs: t(14, 0), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(ghost.action, "inactive");
  assert.equal(ghost.shouldSendAutoClockOutPush, false);
  assert.equal(ghost.shouldSendCheckInPush, false);
  assert.equal(ghost.shouldMarkIdle, false);

  const missionFlag = evaluateShiftLifecycle(
    {
      id: "worker1_2026-11-25",
      isExternalMission: true,
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
    },
    { nowMs: t(20, 0), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(missionFlag.action, "inactive");
  assert.equal(missionFlag.shouldSendAutoClockOutPush, false);

  const missionId = evaluateShiftLifecycle(
    {
      id: "mission_exc123",
      date: DAY,
      isActive: true,
      startTimeMs: t(10, 0),
      segmentStartMs: t(10, 0),
      priorMs: 0,
    },
    { nowMs: t(20, 0), todayCairoYmd: DAY, standardHours: 8 },
  );
  assert.equal(missionId.action, "inactive");
  assert.equal(missionId.shouldSendAutoClockOutPush, false);
});

await test("MAX_ABSOLUTE_SHIFT_MS (16h) and closed-session workedMs cap prevent unapproved OT inflation", () => {
  assert.equal(MAX_ABSOLUTE_SHIFT_MS, 16 * 3600_000);
  assert.equal(computeAllowedShiftMs(8, 12 * 60), MAX_ABSOLUTE_SHIFT_MS);
  assert.equal(computeAllowedShiftMs(24, 0), MAX_ABSOLUTE_SHIFT_MS);

  // Closed session with unapproved 10h stored MUST cap to 8h when approved cap is 8h
  const unapprovedClosed = {
    id: `w1_${DAY}`,
    date: DAY,
    startTime: new Date(t(10, 0)),
    segmentStart: new Date(t(20, 0)),
    priorMs: 10 * 3600_000,
    isActive: false,
  };
  assert.equal(workedMs(unapprovedClosed, t(21, 0), computeAllowedShiftMs(8, 0)), 8 * 3600_000);
  assert.equal(workedMs(unapprovedClosed, t(21, 0), computeAllowedShiftMs(8, 60)), 9 * 3600_000);
  assert.equal(computeSessionElapsedMs(10 * 3600_000, t(20, 0), false, t(21, 0), 8 * 3600_000), 8 * 3600_000);
});

await test("Early-arrival UI remaining time uses shiftLimitAtMs (09:00 clock-in for 10:00 shift has 1h left at 17:00)", () => {
  const at1700 = evaluateShiftLifecycle(
    {
      id: `w1_${DAY}`,
      date: DAY,
      isActive: true,
      startTimeMs: t(9, 0),
      segmentStartMs: t(9, 0),
      priorMs: 0,
      lastActiveCheckAtMs: t(15, 30),
    },
    { nowMs: t(17, 0), todayCairoYmd: DAY, standardHours: 8, policy2026Enabled: true, shiftStartTime: "10:00" },
  );
  assert.equal(at1700.action, "ok");
  assert.equal(at1700.shiftLimitAtMs, t(18, 0));
  assert.equal(at1700.shiftLimitAtMs - t(17, 0), 3600_000);
});

await test("cairoDayGap computes exact DST-safe calendar day gaps", () => {
  assert.equal(cairoDayGap("2026-11-24", "2026-11-25"), 1);
  assert.equal(cairoDayGap("2026-11-23", "2026-11-25"), 2);
  assert.equal(cairoDayGap("2026-11-20", "2026-11-25"), 5);
  // Across Egypt autumn DST fall-back (last Thursday of October 2026)
  assert.equal(cairoDayGap("2026-10-29", "2026-10-30"), 1);
  assert.equal(cairoDayGap("2026-10-29", "2026-11-01"), 3);
});

await test("hrPolicy2026 payableOvertimeForDay clamps regular-day OT by workedMinutes AND stays byte-identical with mft-admin", () => {
  // Multi-segment day: clocked in 10:00, took 3h break, clocked out 20:00 (only 7h worked -> 0 OT despite wall-clock 20:00!)
  const resBreak = payableOvertimeForDay({
    firstClockIn: cairoAtYmdMinutes(DAY, 10 * 60),
    lastClockOut: cairoAtYmdMinutes(DAY, 20 * 60),
    workedMinutes: 7 * 60,
    approvedMinutes: 120,
    isOffDay: false,
    hourlyRate: 100,
  });
  assert.equal(resBreak.actualMinutes, 0);
  assert.equal(resBreak.totalMinutes, 0);
  assert.equal(resBreak.total, 0);

  // Genuine 9.5h worked (10:00-19:30) with 120m approved -> pays 90m (actual worked OT)
  const resReal = payableOvertimeForDay({
    firstClockIn: cairoAtYmdMinutes(DAY, 10 * 60),
    lastClockOut: cairoAtYmdMinutes(DAY, 19 * 60 + 30),
    workedMinutes: 9 * 60 + 30,
    approvedMinutes: 120,
    isOffDay: false,
    hourlyRate: 100,
  });
  assert.equal(resReal.actualMinutes, 90);
  assert.equal(resReal.totalMinutes, 90);
  assert.ok(resReal.total > 0);

  // Byte-identity check against sibling mft-admin repo when present
  const workerPolicyPath = path.join(ROOT, "src", "lib", "worker", "hrPolicy2026.ts");
  const adminPolicyPath = path.resolve(ROOT, "..", "mft-admin", "src", "lib", "admin", "hrPolicy2026.ts");
  if (fs.existsSync(adminPolicyPath)) {
    const workerBytes = fs.readFileSync(workerPolicyPath);
    const adminBytes = fs.readFileSync(adminPolicyPath);
    assert.ok(workerBytes.equals(adminBytes), "hrPolicy2026.ts must be byte-identical across mft-monkeys-main and mft-admin");
  }
});

await test("W1/W2: confirmPresenceCheckIn eligibility enforces due-window, idle override, multi-tab dedupe & cycle-anchor dedupeDocId", () => {
  const sid = `worker1_${DAY}`;
  const t0 = t(10, 0);
  const tEarly = t(11, 0); // only 60m elapsed (< 1h 50m CHECKIN_TRIGGER_MS)
  const t1 = t(11, 50); // exact 1h 50m due window
  const t2 = t1 + 200; // second tab / double-tap 200ms later

  const baseDoc = {
    isActive: true,
    isExternalMission: false,
    startTime: new Date(t0),
    segmentStartAt: new Date(t0),
    lastActiveCheckAtMs: t0,
    presenceStatus: "active",
  };

  // 1) Too early (active, 60m elapsed) -> rejected cleanly with prevAnchorMs
  const early = evaluatePresenceCheckInEligibility(sid, baseDoc, tEarly);
  assert.equal(early.eligible, false);
  if (!early.eligible) {
    assert.equal(early.reason, "not_due_or_already_confirmed");
    assert.equal(early.prevAnchorMs, t0);
  }

  // 2) Tab 1 at 1h50m (t1) -> eligible with deterministic cycle-anchor dedupeDocId
  const tab1 = evaluatePresenceCheckInEligibility(sid, baseDoc, t1);
  assert.equal(tab1.eligible, true);
  if (tab1.eligible) {
    assert.equal(tab1.prevAnchorMs, t0);
    assert.equal(tab1.dedupeDocId, `shift_checkin_${sid}_${t0}`);
  }

  // 3) Tab 2 retries 200ms later after Tab 1 committed lastActiveCheckAtMs=t1 -> REJECTED!
  const postTab1Doc = { ...baseDoc, lastActiveCheckAtMs: t1, presenceStatus: "active" };
  const tab2 = evaluatePresenceCheckInEligibility(sid, postTab1Doc, t2);
  assert.equal(tab2.eligible, false);
  if (!tab2.eligible) {
    assert.equal(tab2.reason, "not_due_or_already_confirmed");
    assert.equal(tab2.prevAnchorMs, t1);
  }

  // 4) Idle worker can ALWAYS confirm immediately, keyed on prevAnchorMs; subsequent tab 200ms later is rejected
  const idleDoc = { ...baseDoc, presenceStatus: "idle" };
  const idleConfirm = evaluatePresenceCheckInEligibility(sid, idleDoc, tEarly);
  assert.equal(idleConfirm.eligible, true);
  if (idleConfirm.eligible) {
    assert.equal(idleConfirm.dedupeDocId, `shift_checkin_${sid}_${t0}`);
  }
  const idleTab2 = evaluatePresenceCheckInEligibility(
    sid,
    { ...idleDoc, presenceStatus: "active", lastActiveCheckAtMs: tEarly },
    tEarly + 200,
  );
  assert.equal(idleTab2.eligible, false);

  // 5) Closed, missing-startTime ghost, or mission sessions -> rejected as inactive_or_invalid
  const closed = evaluatePresenceCheckInEligibility(sid, { ...baseDoc, isActive: false }, t1);
  assert.equal(closed.eligible, false);
  if (!closed.eligible) assert.equal(closed.reason, "inactive_or_invalid");

  const ghost = evaluatePresenceCheckInEligibility(
    sid,
    { isActive: true, presenceStatus: "idle" },
    t1,
  );
  assert.equal(ghost.eligible, false);
  if (!ghost.eligible) assert.equal(ghost.reason, "inactive_or_invalid");

  const mission = evaluatePresenceCheckInEligibility(`mission_${DAY}`, baseDoc, t1);
  assert.equal(mission.eligible, false);
  if (!mission.eligible) assert.equal(mission.reason, "inactive_or_invalid");

  // 6) W2 static check: attached shift preserves lastActiveCheckAtMs & DashboardApp uses it
  const dashSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "DashboardApp.tsx"), "utf8");
  assert.ok(
    dashSrc.includes("ws.lastActiveCheckAtMs || ws.segmentStart.getTime()"),
    "DashboardApp must preserve ws.lastActiveCheckAtMs when attaching to an active shift",
  );
});

await test("Static Round-2 security & contract invariants hold across worker source files", () => {
  const dashSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "DashboardApp.tsx"), "utf8");
  assert.ok(dashSrc.includes('data.status !== "approved"'), "DashboardApp must block ALL non-approved workers");
  assert.ok(!dashSrc.includes("updateSessionOvertime"), "DashboardApp must never write client overtimeMinutes/allowedShiftMs");
  assert.ok(!dashSrc.includes("reverseEarlyLeaveOnReturn"), "DashboardApp must not support same-day re-clock-in");
  assert.ok(!dashSrc.includes("localYmd"), "DashboardApp must use Cairo time (cairoYmd/todayCairoYmd), never localYmd");
  assert.ok(dashSrc.includes("canConfirmNow"), "DashboardApp must gate manual 2h check-in button to due window or idle");
  assert.ok(dashSrc.includes("shift_autoclose_"), "DashboardApp must use deterministic shift_autoclose_ dedupeDocId");

  const regSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "RegisterForm.tsx"), "utf8");
  assert.ok(regSrc.includes("signOut(fb.auth)"), "RegisterForm must sign out pending users");
  assert.ok(!regSrc.includes('router.push("/dashboard")'), "RegisterForm must NOT redirect pending users to /dashboard");

  const modalSrc = fs.readFileSync(
    path.join(ROOT, "src", "components", "worker", "OutsideLocationMissionModal.tsx"),
    "utf8",
  );
  assert.ok(!modalSrc.includes("autoTriggeredRef"), "OutsideLocationMissionModal must NOT silently auto-clock-in on open");
  assert.ok(!modalSrc.includes("localYmd"), "OutsideLocationMissionModal must use cairoYmd");

  const smartSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "SmartClockOutModal.tsx"), "utf8");
  assert.ok(!smartSrc.includes('"break"'), "SmartClockOutModal must not offer same-day break/re-clock-in choice");

  const sessSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "worker", "session.ts"), "utf8");
  assert.ok(sessSrc.includes('"already_completed_today"'), "session.ts must enforce 1 shift per Cairo day");
  assert.ok(sessSrc.includes("shift_clockin_"), "session.ts must use deterministic shift_clockin_ dedupeDocId");
  assert.ok(sessSrc.includes("shift_clockout_"), "session.ts must use deterministic shift_clockout_ dedupeDocId");
  assert.ok(sessSrc.includes("shift_checkin_"), "session.ts must use deterministic shift_checkin_ dedupeDocId");
  assert.ok(sessSrc.includes("shift_missed_checkin_"), "session.ts must use deterministic shift_missed_checkin_ dedupeDocId");
  assert.ok(!sessSrc.includes("export async function updateSessionOvertime"), "session.ts must not expose client updateSessionOvertime");

  const notifSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "worker", "adminNotifications.ts"), "utf8");
  assert.ok(notifSrc.includes("runTransaction"), "adminNotifications.ts must use runTransaction for dedupeDocId");
  assert.ok(notifSrc.includes("mft-ev-"), "adminNotifications.ts must pass deterministic mft-ev- tag to Web Push");
});

/* ─────────────────── [7] Header Notification Center UX & Strict Isolation ─────────────────── */
console.log("\n[7] Header Notification Center UX, Cairo Grouping & Strict Worker Isolation");

await test("isAlertForWorker strictly blocks adminNotif and admin_push_sub even if workerId or recipient='all' is set", () => {
  assert.equal(isAlertForWorker({ adminNotif: true, workerId: "w1", recipient: "all" }, "w1"), false);
  assert.equal(isAlertForWorker({ type: "admin_push_sub", workerId: "w1", recipients: ["w1"] }, "w1"), false);
  assert.equal(isAlertForWorker({ workerId: "w2", title: "Other worker" }, "w1"), false);
  assert.equal(isAlertForWorker({ recipients: ["w2"] }, "w1"), false);
  assert.equal(isAlertForWorker({ workerId: "w1", title: "Direct notice" }, "w1"), true);
  assert.equal(isAlertForWorker({ recipient: "all", title: "Company broadcast" }, "w1"), true);
  assert.equal(isAlertForWorker({ recipients: ["w1", "w3"] }, "w1"), true);
  assert.equal(isAlertForWorker({ recipients: ["all"] }, "w1"), true);
});

await test("buildWorkerNotificationFeed strips admin/foreign items, groups by Cairo Today/Yesterday/Earlier across UTC midnight, and filters accurately", () => {
  // Choose 2026-10-21 00:30 Cairo (which is 2026-10-20 21:30 UTC under UTC+3 DST!)
  // This explicitly tests TZ=UTC vs Africa/Cairo midnight boundary accuracy.
  const nowMs = cairoAtYmdMinutes("2026-10-21", 30).getTime();
  const todayYmd = "2026-10-21";
  const todayItemMs = cairoAtYmdMinutes("2026-10-21", 10).getTime(); // 20m ago (Today in Cairo, Yesterday in UTC!)
  const yesterdayItemMs = cairoAtYmdMinutes("2026-10-20", 23 * 60 + 45).getTime(); // Yesterday in Cairo
  const earlierItemMs = cairoAtYmdMinutes("2026-10-18", 12 * 60).getTime(); // 3 days ago in Cairo

  const feed = buildWorkerNotificationFeed({
    uid: "worker-A",
    nowMs,
    alerts: [
      { id: "admin-leak", adminNotif: true, title: "Admin only", message: "Secret", isRead: false, sentAt: { toDate: () => new Date(todayItemMs) } as any },
      { id: "admin-sub", type: "admin_push_sub", title: "Push sub", message: "Secret", isRead: false, sentAt: { toDate: () => new Date(todayItemMs) } as any },
      { id: "hr-1", title: "Policy Update", message: "New schedule", priority: "high", isRead: false, sentAt: { toDate: () => new Date(todayItemMs) } as any },
      { id: "task-1", title: "Task assigned", message: "Edit video", type: "task_assigned", taskId: "t-99", isRead: true, sentAt: { toDate: () => new Date(earlierItemMs) } as any },
    ],
    chatNotifications: [
      { id: "c-foreign", recipientUid: "worker-B", senderName: "Other", senderRole: "admin", taskId: "t-2", taskTitle: "Secret", messagePreview: "Nope", isRead: false, createdAt: { toDate: () => new Date(todayItemMs) } as any },
      { id: "c-own", recipientUid: "worker-A", senderName: "Manager", senderRole: "admin", taskId: "t-1", taskTitle: "Reel #4", messagePreview: "Looks great", isRead: false, createdAt: { toDate: () => new Date(yesterdayItemMs) } as any },
    ],
    exceptions: [
      { id: "ex-foreign", workerId: "worker-B", type: "overtime", status: "approved", exceptionDate: "2026-10-20", lateMinutes: 60, reviewedAt: { toDate: () => new Date(todayItemMs) } as any } as any,
      { id: "ex-pending", workerId: "worker-A", type: "overtime", status: "pending", exceptionDate: "2026-10-21", lateMinutes: 60, createdAt: { toDate: () => new Date(todayItemMs) } as any } as any,
      { id: "ex-approved", workerId: "worker-A", type: "overtime", status: "approved", exceptionDate: "2026-10-20", lateMinutes: 90, reviewedAt: { toDate: () => new Date(yesterdayItemMs - 60_000) } as any } as any,
    ],
    ackedExceptionKeys: new Set(),
  });

  // Admin & foreign records MUST be completely stripped
  const ids = feed.map((i) => i.id);
  assert.ok(!ids.some((id) => id.includes("admin-leak") || id.includes("admin-sub") || id.includes("c-foreign") || id.includes("ex-foreign") || id.includes("ex-pending")));
  assert.equal(feed.length, 4);

  // Category & unread filters
  assert.equal(filterWorkerNotifications(feed, "all").length, 4);
  assert.equal(filterWorkerNotifications(feed, "unread").length, 3); // hr-1, c-own, ex-approved
  assert.equal(filterWorkerNotifications(feed, "chat_tasks").length, 2); // c-own, task-1
  assert.equal(filterWorkerNotifications(feed, "hr_shifts").length, 2); // hr-1, ex-approved

  // Acknowledged exception becomes read
  const feedAcked = buildWorkerNotificationFeed({
    uid: "worker-A",
    nowMs,
    alerts: [],
    chatNotifications: [],
    exceptions: [
      { id: "ex-approved", workerId: "worker-A", type: "overtime", status: "approved", exceptionDate: "2026-10-20", lateMinutes: 90, reviewedAt: { toDate: () => new Date(yesterdayItemMs) } as any } as any,
    ],
    ackedExceptionKeys: new Set(["ex-approved:approved"]),
  });
  assert.equal(feedAcked.length, 1);
  assert.equal(feedAcked[0]!.isRead, true);

  // Cairo grouping (Today / Yesterday / Earlier)
  const groups = groupNotificationsByCairoDay(feed, todayYmd);
  assert.deepEqual(groups.map((g) => g.key), ["today", "yesterday", "earlier"]);
  assert.deepEqual(groups[0]!.items.map((i) => i.sourceId), ["hr-1"]);
  assert.deepEqual(groups[1]!.items.map((i) => i.sourceId), ["c-own", "ex-approved"]);
  assert.deepEqual(groups[2]!.items.map((i) => i.sourceId), ["task-1"]);

  // Relative & Cairo tooltip formatting
  const tsToday = formatWorkerNotifTime(groups[0]!.items[0]!, nowMs, todayYmd);
  assert.equal(tsToday.short, "20m");
  assert.ok(tsToday.tooltip.includes("2026-10-21") && tsToday.tooltip.includes("(Cairo)"));

  const tsYesterdayRecent = formatWorkerNotifTime(groups[1]!.items[0]!, nowMs, todayYmd);
  assert.equal(tsYesterdayRecent.short, "45m");
  assert.ok(tsYesterdayRecent.tooltip.includes("2026-10-20"));

  const tsYesterdayOlder = formatWorkerNotifTime(
    {
      timestampMs: cairoAtYmdMinutes("2026-10-20", 18 * 60).getTime(),
      cairoDate: "2026-10-20",
      cairoTimeLabel: "06:00 PM",
    },
    nowMs,
    todayYmd,
  );
  assert.equal(tsYesterdayOlder.short, "Yesterday · 06:00 PM");

  const tsEarlier = formatWorkerNotifTime(groups[2]!.items[0]!, nowMs, todayYmd);
  assert.ok(tsEarlier.short.startsWith("10-18 · "));
});

await test("WorkerNotificationCenter UX & accessibility invariants hold", () => {
  const dashSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "DashboardApp.tsx"), "utf8");
  assert.ok(dashSrc.includes("<WorkerNotificationCenter"), "DashboardApp header must mount WorkerNotificationCenter");
  assert.ok(dashSrc.includes("onMarkChatRead={onMarkChatRead}"), "DashboardApp must wire chat read handler to WorkerNotificationCenter");

  const ncSrc = fs.readFileSync(
    path.join(ROOT, "src", "components", "worker", "WorkerNotificationCenter.tsx"),
    "utf8",
  );
  assert.ok(ncSrc.includes('id="worker-notifications-bell"'), "Bell trigger must expose worker-notifications-bell id");
  assert.ok(ncSrc.includes('role="tablist"'), "Filter tabs must use role=tablist");
  assert.ok(ncSrc.includes("aria-selected={selected}"), "Filter tabs must expose aria-selected");
  assert.ok(ncSrc.includes('aria-controls="worker-notif-tabpanel"'), "Filter tabs must link to worker-notif-tabpanel via aria-controls");
  assert.ok(ncSrc.includes('role="tabpanel"'), "Feed scroll container must expose role=tabpanel");
  assert.ok(ncSrc.includes("mft-tab-btn"), "Filter tabs must use shared .mft-tab-btn underline utility");
  assert.ok(ncSrc.includes("scrollIntoView({ block: \"nearest\", inline: \"nearest\" })"), "Filter tabs must auto-scroll selected tab into view");
  assert.ok(ncSrc.includes("useReducedMotion"), "Notification Center must respect useReducedMotion()");
  assert.ok(ncSrc.includes("createPortal"), "Notification Center must portal dialog/backdrop to escape header backdrop-blur containing block");

  const tasksSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TasksPanel.tsx"), "utf8");
  assert.ok(tasksSrc.includes('focusTaskId?.startsWith("project:")'), "TasksPanel must resolve project: deep-links into ProjectGroupChatModal");
  assert.ok(tasksSrc.includes("project={modalProjectChat}"), "TasksPanel must pass resolved modalProjectChat into ProjectGroupChatModal");

  const cssSrc = fs.readFileSync(path.join(ROOT, "src", "app", "globals.css"), "utf8");
  assert.ok(cssSrc.includes(".mft-tab-btn"), "globals.css must define .mft-tab-btn");
  assert.ok(cssSrc.includes(".mft-no-scrollbar"), "globals.css must define .mft-no-scrollbar");
});

await test("classifyAlert & resolveAlertAssignerName route task alerts (new & legacy) into chat_tasks with AM attribution while keeping shift alerts in hr_shifts", () => {
  // 1) New admin task_assigned alert -> chat_tasks / task / tasks tab + taskId
  const newTask = classifyAlert({
    id: "a1",
    type: "task_assigned",
    taskId: "task-123",
    assignedByName: "Doaa",
    assignedByRole: "ops_admin",
    title: "New Task · Assigned by Doaa",
    message: 'Doaa assigned you "Banner"',
  });
  assert.deepEqual(newTask, {
    category: "chat_tasks",
    kind: "task",
    destinationTab: "tasks",
    taskId: "task-123",
  });

  // 2) Worker-created alert (type: "schedule" for Firestore rules compat) WITH taskId & assignedByName -> chat_tasks
  const workerScheduleWithTask = classifyAlert({
    id: "a2",
    type: "schedule",
    taskId: "task-456",
    assignedByName: "Gloria",
    title: "New Task · Assigned by Gloria",
  });
  assert.equal(workerScheduleWithTask.category, "chat_tasks");
  assert.equal(workerScheduleWithTask.kind, "task");
  assert.equal(workerScheduleWithTask.destinationTab, "tasks");
  assert.equal(workerScheduleWithTask.taskId, "task-456");

  // 3) Legacy schedule alert with ONLY assignedByName (no taskId) -> chat_tasks
  const onlyAssigner = classifyAlert({
    id: "a3",
    type: "schedule",
    assignedByName: "Super Admin",
    title: "Follow up",
  });
  assert.equal(onlyAssigner.category, "chat_tasks");
  assert.equal(onlyAssigner.kind, "task");
  assert.equal(onlyAssigner.destinationTab, "tasks");

  // 4) Legacy schedule alert with task title ("New Task Assigned", "Task Approved", "Task Reassigned / Updated") -> chat_tasks
  for (const title of [
    "New Task Assigned",
    "Task Updated",
    "Task Reassigned / Updated",
    "Task Approved",
    "Task Rejected",
    "Task Review Requested",
  ]) {
    const legacy = classifyAlert({ id: `leg-${title}`, type: "schedule", title, sentBy: "Doaa" });
    assert.equal(legacy.category, "chat_tasks", `Legacy title "${title}" must route to chat_tasks`);
    assert.equal(legacy.kind, "task");
    assert.equal(legacy.destinationTab, "tasks");
  }

  // 5) Real shift/schedule alert MUST stay in hr_shifts -> destinationTab "time"
  const realShift = classifyAlert({
    id: "s1",
    type: "schedule",
    title: "Shift Reminder",
    message: "Your shift starts at 10:00 Cairo",
    sentBy: "HR Administration",
  });
  assert.deepEqual(realShift, {
    category: "hr_shifts",
    kind: "shift_schedule",
    destinationTab: "time",
  });

  // 6) resolveAlertAssignerName extracts Doaa, Gloria, Sherif (canonical Super Admin), normalizes emails, and ignores generic placeholders
  assert.equal(resolveAlertAssignerName({ id: "x1", assignedByName: "Doaa" }, true), "Doaa");
  assert.equal(resolveAlertAssignerName({ id: "x2", assignedByName: "Gloria" }, true), "Gloria");
  assert.equal(resolveAlertAssignerName({ id: "x3", assignedByName: "Super Admin" }, true), "Sherif");
  assert.equal(resolveAlertAssignerName({ id: "x3b", assignedByEmail: "admin@mft.com" }, true), "Sherif");
  assert.equal(resolveAlertAssignerName({ id: "x4", assignedByEmail: "doaa@mft.com" }, true), "Doaa");
  assert.equal(resolveAlertAssignerName({ id: "x5", sentBy: "gloria@mft.com" }, true), "Gloria");
  assert.equal(resolveAlertAssignerName({ id: "x6", sentBy: "Doaa" }, true), "Doaa");
  assert.equal(resolveAlertAssignerName({ id: "x7", sentBy: "System" }, true), null);
  assert.equal(resolveAlertAssignerName({ id: "x8", sentBy: "Admin" }, true), null);
  assert.equal(resolveAlertAssignerName({ id: "x9", sentBy: "HR Administration" }, true), null);
  assert.equal(resolveAlertAssignerName({ id: "x10", sentBy: "Doaa" }, false), null, "Non-task alerts must not treat generic sentBy as task assigner");

  // 7) buildWorkerNotificationFeed surfaces assignedByName & assignedByRole on WorkerNotificationItem
  const nowMs = cairoAtYmdMinutes("2026-11-25", 12 * 60).getTime();
  const feed = buildWorkerNotificationFeed({
    uid: "worker-1",
    nowMs,
    alerts: [
      {
        id: "am-doaa",
        type: "task_assigned",
        taskId: "t-1",
        assignedByName: "Doaa",
        assignedByRole: "ops_admin",
        title: "New Task · Assigned by Doaa",
        message: 'Doaa assigned you "Landing Hero"',
        sentBy: "Doaa",
        isRead: false,
        sentAt: { toDate: () => new Date(nowMs - 60_000) } as any,
      },
      {
        id: "am-legacy",
        type: "schedule",
        title: "New Task Assigned",
        message: "Gloria assigned you to task: Logo",
        sentBy: "Gloria",
        isRead: false,
        sentAt: { toDate: () => new Date(nowMs - 120_000) } as any,
      },
      {
        id: "shift-real",
        type: "schedule",
        title: "Friday Schedule Notice",
        message: "Office opens at 10:00",
        sentBy: "HR Administration",
        isRead: false,
        sentAt: { toDate: () => new Date(nowMs - 180_000) } as any,
      },
    ],
    chatNotifications: [],
  });
  const doaaItem = feed.find((i) => i.sourceId === "am-doaa");
  const legacyItem = feed.find((i) => i.sourceId === "am-legacy");
  const shiftItem = feed.find((i) => i.sourceId === "shift-real");
  assert.equal(doaaItem?.category, "chat_tasks");
  assert.equal(doaaItem?.kind, "task");
  assert.equal(doaaItem?.destinationTab, "tasks");
  assert.equal(doaaItem?.assignedByName, "Doaa");
  assert.equal(doaaItem?.assignedByRole, "ops_admin");

  assert.equal(legacyItem?.category, "chat_tasks");
  assert.equal(legacyItem?.kind, "task");
  assert.equal(legacyItem?.assignedByName, "Gloria");

  assert.equal(shiftItem?.category, "hr_shifts");
  assert.equal(shiftItem?.kind, "shift_schedule");
  assert.equal(shiftItem?.destinationTab, "time");
  assert.equal(shiftItem?.assignedByName, null);
});

await test("Worker task alerts, live toasts, NotificationCenter pills & worker->admin notifications carry assigner attribution", () => {
  const ncSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "WorkerNotificationCenter.tsx"), "utf8");
  assert.ok(ncSrc.includes("Assigned by {assignerLabel}"), "WorkerNotificationCenter must render prominent Assigned by <AM> pill");
  assert.ok(ncSrc.includes("bg-sky-50") && ncSrc.includes("text-sky-700"), "Assigned by pill must use crisp sky accent styling");

  const dashSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "DashboardApp.tsx"), "utf8");
  assert.ok(dashSrc.includes("resolveAlertAssignerName"), "DashboardApp live toast & alerts must resolve assigner name");
  assert.ok(dashSrc.includes("· Assigned by ${assigner}"), "DashboardApp live toast & background desktop alert must append · Assigned by <AM>");

  const tasksLibSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "worker", "tasks.ts"), "utf8");
  assert.ok(tasksLibSrc.includes('type: "schedule"'), "Worker-written alerts must preserve type: 'schedule' for Firestore rules compatibility");
  assert.ok(tasksLibSrc.includes("assignedByName: actorLabel") && tasksLibSrc.includes("assignedByName: senderLabel"), "Worker createTask & updateTask alerts must persist assignedByName");
  assert.ok(tasksLibSrc.includes("taskId: docRef.id") && tasksLibSrc.includes("taskId,"), "Worker createTask & updateTask alerts must include taskId");

  const adminNotifSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "worker", "adminNotifications.ts"), "utf8");
  assert.ok(adminNotifSrc.includes("assignedByName?: string | null") && adminNotifSrc.includes("assignedByName: input.assignedByName ?? null"), "adminNotifications.ts must accept and write assignedByName");

  const tasksPanelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TasksPanel.tsx"), "utf8");
  const assignerNotifyMatches = tasksPanelSrc.match(/Assigned by \$\{/g) ?? [];
  assert.ok(assignerNotifyMatches.length >= 5, `TasksPanel notifyAdmins calls must include · Assigned by <AM> (found ${assignerNotifyMatches.length})`);
  assert.ok(tasksPanelSrc.includes("assignedByName: assigner"), "TasksPanel must pass assignedByName on worker->admin task notifications");

  const drawerSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TaskDetailDrawer.tsx"), "utf8");
  assert.ok(drawerSrc.includes("assignedByName: assigner"), "TaskDetailDrawer must pass assignedByName on subtask admin notifications");
});

/* ─────────────────── [8] Round-5 Worker Studio UX & 7-Day Cairo Weekly Hours ─────────────────── */
console.log("\n[8] Round-5 Worker Studio UX, 7-Day Cairo Hours & Command Palette");

await test("buildWeeklyHoursSummary enforces Cairo 7-day window, excludes missions/foreign UIDs, caps by approved-only OT, and computes punctuality", () => {
  // 2026-10-21 14:00 Cairo (EEST UTC+3)
  const today = "2026-10-21";
  const nowMs = cairoAtYmdMinutes(today, 14 * 60).getTime();
  const baseSettings = {
    shiftStartTime: "10:00",
    gracePeriodMinutes: 60,
    lateCutoffTime: "11:00",
    standardHours: 8,
    weekendDays: [5, 6],
    monthStartDay: 1,
    policy2026Enabled: true,
  } as any;

  const summary = buildWeeklyHoursSummary({
    uid: "worker-1",
    todayCairoYmd: today,
    nowMs,
    hrSettings: baseSettings,
    sessions: [
      // Foreign worker doc MUST be excluded
      {
        id: "worker-2_2026-10-20",
        workerId: "worker-2",
        date: "2026-10-20",
        isActive: false,
        startTime: cairoAtYmdMinutes("2026-10-20", 10 * 60),
        totalWorkTime: 8 * 3_600_000,
      },
      // External mission doc MUST be excluded
      {
        id: "mission_worker-1_2026-10-20",
        workerId: "worker-1",
        date: "2026-10-20",
        isExternalMission: true,
        isActive: false,
        startTime: cairoAtYmdMinutes("2026-10-20", 9 * 60),
        totalWorkTime: 4 * 3_600_000,
      },
      // 2026-10-19 (Mon): on-time (10:15), raw 11h logged, +60m approved OT -> strictly capped to 9h
      {
        id: "worker-1_2026-10-19",
        workerId: "worker-1",
        date: "2026-10-19",
        isActive: false,
        startTime: cairoAtYmdMinutes("2026-10-19", 10 * 60 + 15),
        totalWorkTime: 11 * 3_600_000,
      },
      // 2026-10-20 (Tue): late (11:30), raw 10h logged, only PENDING OT -> strictly capped to 8h
      {
        id: "worker-1_2026-10-20",
        workerId: "worker-1",
        date: "2026-10-20",
        isActive: false,
        startTime: cairoAtYmdMinutes("2026-10-20", 11 * 60 + 30),
        totalWorkTime: 10 * 3_600_000,
      },
      // 2026-10-21 (Wed, Today): active 4h logged (10:00 -> 14:00)
      {
        id: "worker-1_2026-10-21",
        workerId: "worker-1",
        date: "2026-10-21",
        isActive: true,
        startTime: cairoAtYmdMinutes("2026-10-21", 10 * 60),
        segmentStartAt: cairoAtYmdMinutes("2026-10-21", 10 * 60),
        bankedWorkTime: 0,
      },
    ],
    exceptions: [
      { id: "ot-1", type: "overtime", status: "approved", exceptionDate: "2026-10-19", lateMinutes: 60 } as any,
      { id: "ot-2", type: "overtime", status: "pending", exceptionDate: "2026-10-20", lateMinutes: 120 } as any,
    ],
  });

  assert.equal(summary.days.length, 7);
  assert.equal(summary.days[0]!.dateYmd, "2026-10-15");
  assert.equal(summary.days[6]!.dateYmd, "2026-10-21");

  const mon = summary.days.find((d) => d.dateYmd === "2026-10-19")!;
  assert.equal(mon.workedHours, 9); // 8h + 60m approved OT
  assert.equal(mon.approvedOtMinutes, 60);
  assert.equal(mon.isLate, false);

  const tue = summary.days.find((d) => d.dateYmd === "2026-10-20")!;
  assert.equal(tue.workedHours, 8); // Pending OT ignored, foreign/mission excluded!
  assert.equal(tue.approvedOtMinutes, 0);
  assert.equal(tue.isLate, true);

  const wed = summary.days.find((d) => d.dateYmd === "2026-10-21")!;
  assert.equal(wed.workedHours, 4);
  assert.equal(wed.isActiveNow, true);
  assert.equal(wed.isLate, false);

  assert.equal(summary.daysWorked, 3);
  assert.equal(summary.totalHours, 21); // 9 + 8 + 4
  assert.equal(summary.onTimeDays, 2);
  assert.equal(summary.lateDays, 1);
  assert.equal(summary.punctualityPct, 67);
  assert.equal(formatShortHoursHm(9 * 3_600_000 + 30 * 60_000), "9h 30m");
});

await test("Round-5 Studio typography, native <dialog> Command Palette, TodayHero & WeeklyHours invariants hold", () => {
  const layoutSrc = fs.readFileSync(path.join(ROOT, "src", "app", "layout.tsx"), "utf8");
  assert.ok(layoutSrc.includes("https://fonts.googleapis.com"), "layout.tsx must preconnect Google Fonts");
  assert.ok(!layoutSrc.includes("next/font/google"), "layout.tsx must avoid build-time next/font/google fetch crashes on Hostinger");
  assert.ok(layoutSrc.includes('name="color-scheme" content="light dark"'), "layout.tsx must declare color-scheme meta");

  const cssSrc = fs.readFileSync(path.join(ROOT, "src", "app", "globals.css"), "utf8");
  assert.ok(cssSrc.includes("Plus+Jakarta+Sans"), "globals.css must load Plus Jakarta Sans");
  assert.ok(cssSrc.includes("IBM+Plex+Sans+Arabic"), "globals.css must load IBM Plex Sans Arabic");
  assert.ok(cssSrc.includes("JetBrains+Mono"), "globals.css must load JetBrains Mono");
  assert.ok(cssSrc.includes("Oswald"), "globals.css must load Oswald");
  assert.ok(cssSrc.includes("color-scheme: light dark"), "globals.css must set color-scheme: light dark");
  assert.ok(cssSrc.includes("light-dark("), "globals.css must set accent-color with light-dark()");
  assert.ok(cssSrc.includes("dialog:modal"), "globals.css must style dialog:modal overscroll-behavior: contain");
  assert.ok(cssSrc.includes("dialog::backdrop"), "globals.css must style dialog::backdrop");

  const cmdSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "WorkerCommandPalette.tsx"), "utf8");
  assert.ok(cmdSrc.includes("<dialog"), "WorkerCommandPalette must use native <dialog>");
  assert.ok(cmdSrc.includes("showModal()"), "WorkerCommandPalette must open via showModal()");
  assert.ok(cmdSrc.includes("getBoundingClientRect()"), "WorkerCommandPalette must implement bounding-box backdrop dismiss");
  assert.ok(cmdSrc.includes("e.nativeEvent.isComposing"), "WorkerCommandPalette must ignore Enter/arrows during IME composition");
  assert.ok(cmdSrc.includes("e.target === inputRef.current"), "WorkerCommandPalette must only intercept Enter from search input");

  const heroSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "WorkerTodayHero.tsx"), "utf8");
  assert.ok(heroSrc.includes("canConfirmCheckInNow"), "WorkerTodayHero must strictly gate check-in button via canConfirmCheckInNow");
  assert.ok(heroSrc.includes("pendingOvertimeMinutes"), "WorkerTodayHero must distinguish pending OT from approved OT");

  const weeklySrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "WorkerWeeklyHoursCard.tsx"), "utf8");
  assert.ok(weeklySrc.includes('role="button"') && weeklySrc.includes("tabIndex={0}"), "WorkerWeeklyHoursCard bars must be keyboard-accessible");

  const expSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "ExpensesPanel.tsx"), "utf8");
  assert.ok(expSrc.includes('id="worker-expense-tabpanel"') && expSrc.includes('role="tabpanel"'), "ExpensesPanel must wire ARIA tabpanel");

  const dashSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "DashboardApp.tsx"), "utf8");
  assert.ok(dashSrc.includes("<WorkerTodayHero"), "DashboardApp must mount WorkerTodayHero");
  assert.ok(dashSrc.includes("<WorkerCommandPalette"), "DashboardApp must mount WorkerCommandPalette");
  assert.ok(dashSrc.includes("<WorkerWeeklyHoursCard"), "DashboardApp must mount WorkerWeeklyHoursCard");
  assert.ok(dashSrc.includes('role="tablist"'), "DashboardApp desktop navigation must use role=tablist");
  assert.ok(dashSrc.includes('role="tabpanel"') && dashSrc.includes("worker-tabpanel-"), "DashboardApp must link desktop tabs to role=tabpanel");
  assert.ok(dashSrc.includes("taskDateToCairoYmd(data.dueDate)"), "DashboardApp must use crash-proof taskDateToCairoYmd for dueDate");
});

await test("Account Manager allowlist removes mayamahmoud@mft.com and authorizes doaa@mft.com & gloria@mft.com", () => {
  const unassignedTask = { id: "t-1", title: "Task", assignedTo: ["other-uid"] } as any;

  assert.equal(isWorkerAdminOrAccountManager({ email: "mayamahmoud@mft.com" }), false);
  assert.equal(isWorkerAdminOrAccountManager({ email: "MAYAMAHMOUD@MFT.COM" }), false);
  assert.equal(canUserManageTask(unassignedTask, "maya-uid", { email: "mayamahmoud@mft.com" }), false);

  assert.equal(isWorkerAdminOrAccountManager({ email: "doaa@mft.com" }), true);
  assert.equal(isWorkerAdminOrAccountManager({ email: "DOAA@MFT.COM" }), true);
  assert.equal(canUserManageTask(unassignedTask, "doaa-uid", { email: "doaa@mft.com" }), true);

  assert.equal(isWorkerAdminOrAccountManager({ email: "gloria@mft.com" }), true);
  assert.equal(isWorkerAdminOrAccountManager({ email: "Gloria@mft.com" }), true);
  assert.equal(canUserManageTask(unassignedTask, "gloria-uid", { email: "gloria@mft.com" }), true);

  assert.equal(isWorkerAdminOrAccountManager({ email: "admin@mft.com" }), true);
  assert.equal(isWorkerAdminOrAccountManager({ email: "hr@mft.com" }), true);
  assert.equal(isWorkerAdminOrAccountManager({ email: "worker@mft.com", role: "designer" }), false);
  assert.equal(canUserManageTask(unassignedTask, "worker-uid", { email: "worker@mft.com", role: "designer" }), false);
});

/* ─────────────────── [9] Task Assigner Attribution & Workspace Alignment ─────────────────── */
console.log("\n[9] Task Assigner Attribution, Role Detection & History Cap");

await test("resolveTaskActorRole & getTaskAssignerLabel match mft-admin contract and handle legacy fallback", () => {
  assert.equal(resolveTaskActorRole({ email: "DOAA@MFT.COM" }), "ops_admin");
  assert.equal(resolveTaskActorRole({ email: "gloria@mft.com" }), "ops_admin");
  assert.equal(resolveTaskActorRole({ email: "admin@mft.com" }), "super_admin");
  assert.equal(resolveTaskActorRole({ email: "hr@mft.com" }), "hr_admin");
  assert.equal(resolveTaskActorRole({ email: "dev@mft.com", role: "developer" }), "worker");
  assert.equal(resolveTaskActorRole({ email: "someone@mft.com", role: "account-manager" }), "ops_admin");

  assert.equal(formatEmailDisplayName("doaa@mft.com"), "Doaa");
  assert.equal(formatEmailDisplayName("gloria@mft.com"), "Gloria");
  assert.equal(formatEmailDisplayName("admin@mft.com"), "Sherif");
  assert.equal(formatEmailDisplayName("ahmed.hassan@mft.com"), "Ahmed Hassan");

  // Priority: assignedByName -> formatted assignedByEmail -> createdByName -> formatted createdByEmail -> null
  assert.equal(
    getTaskAssignerLabel({ assignedByName: "Doaa", assignedByEmail: "gloria@mft.com", createdByName: "Other" }),
    "Doaa",
  );
  assert.equal(
    getTaskAssignerLabel({ assignedByEmail: "gloria@mft.com", createdByName: "Other" }),
    "Gloria",
  );
  assert.equal(
    getTaskAssignerLabel({ assignedByEmail: "ADMIN@MFT.COM" }),
    "Sherif",
  );
  assert.equal(
    getTaskAssignerLabel({ assignedByName: "Super Admin" }),
    "Sherif",
  );
  assert.equal(
    getTaskAssignerLabel({ createdByName: "Sara" }),
    "Sara",
  );
  assert.equal(
    getTaskAssignerLabel({ createdByEmail: "doaa@mft.com" }),
    "Doaa",
  );
  assert.equal(getTaskAssignerLabel({}), null);
  assert.equal(getTaskAssignerLabel(null), null);
});

await test("buildTaskCreateAttribution & buildTaskReassignAttribution stamp lowercase email, ISO history, preserve immutable createdBy*, and cap history to 10", () => {
  const created = buildTaskCreateAttribution({
    actor: { uid: "u-doaa", email: "  DOAA@MFT.COM ", name: "Doaa", role: "ops_admin" },
    assignedWorkerIds: ["w1", "w2", "w1"],
    assignedWorkerName: "Ali, Sara",
    nowIso: "2026-11-29T10:00:00.000Z",
  });

  assert.equal(created.createdBy, "u-doaa");
  assert.equal(created.createdByEmail, "doaa@mft.com");
  assert.equal(created.createdByName, "Doaa");
  assert.equal(created.createdByRole, "ops_admin");
  assert.equal(created.assignedBy, "u-doaa");
  assert.equal(created.assignedByEmail, "doaa@mft.com");
  assert.equal(created.assignedByName, "Doaa");
  assert.equal(created.assignedByRole, "ops_admin");
  assert.equal(created.assignmentHistory.length, 1);
  assert.deepEqual(created.assignmentHistory[0]!.assignedWorkerIds, ["w1", "w2"]);
  assert.equal(typeof created.assignmentHistory[0]!.assignedAt, "string");
  assert.equal(created.assignmentHistory[0]!.assignedAt, "2026-11-29T10:00:00.000Z");

  // Unchanged assignees (reordered) -> returns null so we don't clobber assignedBy*
  assert.equal(haveAssigneesChanged(["w1", "w2"], ["w2", "w1"]), false);
  const unchanged = buildTaskReassignAttribution({
    actor: { uid: "u-gloria", email: "gloria@mft.com", name: "Gloria" },
    prevAssigneeIds: ["w1", "w2"],
    nextAssigneeIds: ["w2", "w1"],
    nextAssignedWorkerName: "Sara, Ali",
    prevHistory: created.assignmentHistory,
  });
  assert.equal(unchanged, null);

  // Reassigning updates assignedBy*, never returns createdBy*, and caps history to ASSIGNMENT_HISTORY_LIMIT (10)
  const tenPrior = Array.from({ length: 10 }, (_, i) => ({
    assignedBy: `u-${i}`,
    assignedByEmail: `u${i}@mft.com`,
    assignedByName: `User ${i}`,
    assignedByRole: "worker",
    assignedWorkerIds: [`w-${i}`],
    assignedWorkerName: `Worker ${i}`,
    assignedAt: `2026-11-20T0${i}:00:00.000Z`,
  }));
  const reassigned = buildTaskReassignAttribution({
    actor: { uid: "u-gloria", email: "Gloria@mft.com", name: "Gloria" },
    prevAssigneeIds: ["w-9"],
    nextAssigneeIds: ["w-10"],
    nextAssignedWorkerName: "Nour",
    prevHistory: tenPrior,
    nowIso: "2026-11-29T11:00:00.000Z",
  });
  assert.ok(reassigned);
  assert.equal(reassigned.assignedBy, "u-gloria");
  assert.equal(reassigned.assignedByEmail, "gloria@mft.com");
  assert.equal(reassigned.assignedByName, "Gloria");
  assert.equal(reassigned.assignedByRole, "ops_admin");
  assert.equal("createdBy" in reassigned, false);
  assert.equal("createdByEmail" in reassigned, false);
  assert.equal(reassigned.assignmentHistory.length, ASSIGNMENT_HISTORY_LIMIT);
  assert.equal(reassigned.assignmentHistory[0]!.assignedBy, "u-1"); // oldest entry u-0 dropped
  assert.equal(reassigned.assignmentHistory[9]!.assignedBy, "u-gloria");
  assert.equal(reassigned.assignmentHistory[9]!.assignedAt, "2026-11-29T11:00:00.000Z");

  // Static wiring checks across Worker UI components
  const panelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TasksPanel.tsx"), "utf8");
  assert.ok(panelSrc.includes("createdByEmail: workerEmail"), "TasksPanel must pass createdByEmail into createTask");
  assert.ok(panelSrc.includes("Assigned by "), "TasksPanel must display Assigned by attribution");
  assert.ok(panelSrc.includes("workerEmail={workerEmail}"), "TasksPanel must pass workerEmail to TaskDetailDrawer");

  const drawerSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TaskDetailDrawer.tsx"), "utf8");
  assert.ok(drawerSrc.includes("getTaskAssignerLabel(task)"), "TaskDetailDrawer must render getTaskAssignerLabel");
  assert.ok(drawerSrc.includes("Account: {task.accountName}"), "TaskDetailDrawer must render Account badge when present");
  assert.ok(drawerSrc.includes("email: workerEmail"), "TaskDetailDrawer must pass actor email to updateTask on assignee change");
});

/* ─────────────────── [10] 5-Stage Sherif Task Workflow, Brief & Strategy, Submissions & Checkpoint Notifications ─────────────────── */
console.log("\n[10] 5-Stage Sherif Task Workflow, XSS-Safe Links, Edits by Sherif & Checkpoint Notifications");

await test("sanitizeHttpUrl strictly allows http/https/bare domains and blocks javascript/data/vbscript/file XSS schemes", () => {
  assert.equal(sanitizeHttpUrl("https://figma.com/file/abc"), "https://figma.com/file/abc");
  assert.equal(sanitizeHttpUrl("http://example.com/brief"), "http://example.com/brief");
  assert.equal(sanitizeHttpUrl("drive.google.com/file/d/123"), "https://drive.google.com/file/d/123");

  assert.equal(sanitizeHttpUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeHttpUrl("  JaVaScRiPt:alert(document.cookie)"), null);
  assert.equal(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(sanitizeHttpUrl("vbscript:msgbox(1)"), null);
  assert.equal(sanitizeHttpUrl("file:///etc/passwd"), null);
  assert.equal(sanitizeHttpUrl("blob:https://example.com/1"), null);
  assert.equal(sanitizeHttpUrl(""), null);
});

await test("getTaskBriefItems prefers briefItems with legacy subtasks fallback, and submissions/edits match files & Sherif role accurately", () => {
  const fromBrief = getTaskBriefItems({
    briefItems: [
      { id: "b1", title: "Campaign Brief", link: "https://docs.google.com/1", description: "Q4 brief" },
      { id: "b2", title: "Bad Link Brief", link: "javascript:alert(1)" },
    ],
    subtasks: [{ id: "old1", title: "Legacy Subtask", completed: false }],
  });
  assert.equal(fromBrief.length, 2);
  assert.equal(fromBrief[0]!.link, "https://docs.google.com/1");
  assert.equal(fromBrief[1]!.link, undefined, "XSS link inside briefItems must be stripped");

  const legacyFallback = getTaskBriefItems({
    subtasks: [{ id: "old1", title: "Legacy Strategy", link: "figma.com/file/xyz", completed: true }],
  });
  assert.equal(legacyFallback.length, 1);
  assert.equal(legacyFallback[0]!.title, "Legacy Strategy");
  assert.equal(legacyFallback[0]!.link, "https://figma.com/file/xyz");

  const cleanBrief = sanitizeBriefItems([{ title: "Valid", link: "https://mft.com/brief" }, { title: "   " }]);
  assert.equal(cleanBrief.length, 1);

  const subs = sanitizeSubmissions([
    {
      id: "sub-1",
      title: "Reel V1 Final.mp4",
      link: "https://drive.google.com/file/v1",
      submittedByName: "Omar",
      submittedAt: "2026-12-01T10:00:00.000Z",
    },
    {
      id: "sub-2",
      title: "Unsafe Link File",
      link: "javascript:void(0)",
      submittedAt: "2026-12-01T10:05:00.000Z",
    },
  ]);
  assert.equal(subs.length, 2);
  assert.equal(subs[0]!.submittedAt, "2026-12-01T10:00:00.000Z");
  assert.equal(subs[1]!.link, undefined);

  const edits = sanitizeTaskEdits([
    {
      id: "ed-1",
      submissionId: "sub-1",
      fileName: "Reel V1 Final.mp4",
      fileLink: "https://drive.google.com/file/v1",
      notes: "Trim first 2 seconds and brighten CTA",
      byName: "Super Admin",
      byEmail: "admin@mft.com",
      byRole: "super_admin",
      createdAt: "2026-12-01T11:00:00.000Z",
      resolved: false,
    },
    {
      id: "ed-2",
      fileName: "reel v1 final.mp4",
      notes: "Doaa copy tweak",
      byName: "Doaa",
      byEmail: "doaa@mft.com",
      byRole: "ops_admin",
      createdAt: "2026-12-01T11:10:00.000Z",
      resolved: false,
    },
    {
      id: "ed-3",
      submissionId: "sub-1",
      fileName: "Reel V1 Final.mp4",
      notes: "Already fixed Sherif note",
      byName: "Sherif",
      byRole: "super_admin",
      createdAt: "2026-12-01T11:20:00.000Z",
      resolved: true,
    },
  ]);
  assert.equal(edits.length, 3);
  assert.equal(edits[0]!.byName, "Sherif", "Super Admin edit author must normalize to Sherif");
  assert.equal(isSherifEdit(edits[0]!), true);
  assert.equal(isSherifEdit(edits[1]!), false);

  const mockTask = { id: "t-sherif", edits, submissions: subs, returnedBySherif: true };
  const unresolvedSherif = getUnresolvedSherifEdits(mockTask);
  assert.equal(unresolvedSherif.length, 1);
  assert.equal(unresolvedSherif[0]!.id, "ed-1");

  const fileMatches = getTaskEditsForSubmission(mockTask, subs[0]!);
  assert.equal(fileMatches.length, 3, "Must match edits linked by submissionId AND case-insensitive fileName");
});

await test("Visual Checkpoint Notifications, ?task= deep-link hydration & 5-stage Sherif security invariants hold", () => {
  const nowMs = cairoAtYmdMinutes("2026-12-01", 14 * 60).getTime();
  const feed = buildWorkerNotificationFeed({
    uid: "worker-1",
    nowMs,
    alerts: [
      {
        id: "chk-sherif-edits",
        type: "task_edits_by_sherif",
        taskId: "t-55",
        taskStage: "edit",
        assignedByName: "Doaa",
        workerNames: ["Omar", "Sara"],
        editsCount: 2,
        editsPreview: "Reel V1: brighten CTA",
        returnedBySherif: true,
        title: "Edits by Sherif: Ramadan Campaign",
        message: "Sherif requested 2 file edits",
        sentBy: "Sherif",
        isRead: false,
        sentAt: { toDate: () => new Date(nowMs - 60_000) } as any,
      },
    ],
    chatNotifications: [],
  });
  const item = feed.find((i) => i.sourceId === "chk-sherif-edits");
  assert.ok(item);
  assert.equal(item.category, "chat_tasks");
  assert.equal(item.taskStage, "edit");
  assert.equal(item.returnedBySherif, true);
  assert.equal(item.editsCount, 2);
  assert.deepEqual(item.workerNames, ["Omar", "Sara"]);
  assert.equal(item.assignedByName, "Doaa");

  const tasksLibSrc = fs.readFileSync(path.join(ROOT, "src", "lib", "worker", "tasks.ts"), "utf8");
  assert.ok(tasksLibSrc.includes("delete payload.returnedBySherif") && tasksLibSrc.includes("delete payload.lastSherifReminderAt") && tasksLibSrc.includes("delete payload.sentToSherifReviewAt"), "tasks.ts must strip Sherif-only fields in updateTask");
  assert.ok(tasksLibSrc.includes('payload.status.toLowerCase() === "completed"'), "tasks.ts updateTask must prevent workers from writing status: completed");

  const panelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TasksPanel.tsx"), "utf8");
  assert.ok(panelSrc.includes('status: "edit"') && panelSrc.includes("submittedForEditAt: serverTimestamp()"), "TasksPanel must submit work to AM Edit stage with submittedForEditAt + finishedAt");
  assert.ok(panelSrc.includes("Edits by Sherif") && panelSrc.includes("Brief &amp; Strategy"), "TasksPanel must surface Edits by Sherif and Brief & Strategy");
  assert.ok(!panelSrc.includes('<option value="completed">Completed</option>'), "TasksPanel Edit modal must NEVER let workers pick editable Completed option");

  const drawerSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TaskDetailDrawer.tsx"), "utf8");
  assert.ok(drawerSrc.includes("Edits by Sherif") && drawerSrc.includes("Mark Edit Done"), "TaskDetailDrawer must render Edits by Sherif banner with Mark Edit Done checkbox");
  assert.ok(drawerSrc.includes("Task Submissions") && drawerSrc.includes("Brief &amp; Strategy"), "TaskDetailDrawer must render Task Submissions & Brief & Strategy sections");
  assert.ok(drawerSrc.includes("Under Review by Sherif") && drawerSrc.includes("Approved &amp; Completed by Sherif"), "TaskDetailDrawer must render Sherif review & completion states");

  const boardSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TaskBoardView.tsx"), "utf8");
  assert.ok(boardSrc.includes("AM Edit") && boardSrc.includes("Review by Sherif") && boardSrc.includes("workerDropAllowed: false"), "TaskBoardView must render 5 columns and disallow worker drop into Sherif/Completed");

  const ncSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "WorkerNotificationCenter.tsx"), "utf8");
  assert.ok(ncSrc.includes("Visual 5-Stage Checkpoint Stepper") && ncSrc.includes("item.taskStage") && ncSrc.includes("Edits by Sherif"), "WorkerNotificationCenter must render Visual 5-Stage Checkpoint Stepper Card");

  const dashSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "DashboardApp.tsx"), "utf8");
  assert.ok(dashSrc.includes('searchParams.get("task")'), "DashboardApp must hydrate initial ?task= query param on page load");
});

/* ─────────────────────────── Summary ─────────────────────────── */
console.log(`\nWorker verification: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error("Failed:\n - " + failures.join("\n - "));
  process.exit(1);
}
