"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onAuthStateChanged, signOut } from "firebase/auth";
import { doc, getDoc, updateDoc, onSnapshot, query, collection, where, serverTimestamp } from "firebase/firestore";
import type { Timestamp } from "firebase/firestore";
import {
  playTerminalBeep,
  isSoundEnabled,
  setSoundEnabled,
  stopContinuousCheckInAlarm,
} from "@/lib/sound";
import { getFirebase, isFirebaseConfigured } from "@/lib/firebase";
import { markAlertRead, markAlertsRead, subscribeAlertsForWorker, type AlertRow } from "@/lib/worker/alerts";
import {
  markChatNotificationRead,
  markChatNotificationsRead,
  subscribeChatNotifications,
  type ChatNotification,
} from "@/lib/worker/chatNotifications";
import {
  loadWorkerExceptions,
  subscribeWorkerExceptions,
  submitException,
  type ExceptionRow,
} from "@/lib/worker/exceptions";
import {
  alertRelativeTime,
  formatRole,
  formatSessionDuration,
  formatWorkType,
  greetingFor,
  toDate,
} from "@/lib/worker/format";
import {
  DEFAULT_HR_SETTINGS,
  consumeOfficePinVerification,
  detectConnectionInfo,
  evaluateWorkerLateness,
  fetchAllClientPublicIps,
  fetchClientPublicIp,
  fetchLatestHrSettings,
  formatTimeAmPm,
  getPayrollCycleRange,
  hasVerifiedOfficePinToday,
  isDateHoliday,
  isTrustedOfficePc,
  matchOfficeNetworkIp,
  subscribeHolidays,
  subscribeHrSettings,
  subscribeWorkerPayrollAdjustments,
  type GeofenceCheckResult,
  type HolidayItem,
  type HrSettings,
  type PayrollAdjustment,
} from "@/lib/worker/hrShared";
import {
  initWorkSession,
  fetchTodayWorkSession,
  subscribeTodayWorkSession,
  syncWorkSession,
  endWorkSession,
  workedMs,
  confirmPresenceCheckIn,
  markSessionIdle,
  reconcileStalePastSessions,
  markSessionNotificationSent,
  type WorkSessionState,
} from "@/lib/worker/session";
import { CAIRO_TZ, cairoDayGap, cairoDayOfWeek, cairoYmd, formatCairoTime } from "@/lib/worker/cairoTime";
import {
  CHECKIN_CYCLE_MS,
  CHECKIN_EARLY_WINDOW_SECONDS,
  CHECKIN_TRIGGER_MS,
  DEFAULT_AUTO_CLOCK_OUT_GRACE_MS,
  computeAllowedShiftMs,
  evaluateShiftLifecycle,
  resolveTodayOvertimeMinutes,
  resolveTodayPendingOvertimeMinutes,
  type AutoClockOutReason,
} from "@/lib/worker/shiftLifecycle";
import { getTaskAssigneeIds, isWorkerAdminOrAccountManager, type TaskRow } from "@/lib/worker/tasks";
import { taskDateToCairoYmd } from "@/lib/worker/taskFilters";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import TasksPanel from "./TasksPanel";
import ActiveCheckInModal from "./ActiveCheckInModal";
import { DashboardSkeleton } from "./Skeleton";
import FirebaseSetupWarning from "./FirebaseSetupWarning";
import { toast, confirmDialog } from "@/lib/worker/feedback";
import { useTheme, type Theme } from "@/lib/worker/theme";
import {
  addWorkingLeaveDaysYmd,
  chargeableMinutes,
  computeLeaveAccrual,
  countWorkingLeaveDaysInRange,
  effectiveLeaveDaysForRequest,
  evaluateClockIn,
  formatHm,
  isPolicy2026Active,
  LEAVE_PHASE_AR,
  leavePhaseLabelAr,
  minutesOfDay,
  policyConfigFromSettings,
  priorUsedRecordedOn,
  remainingQuota,
  requiredShiftEnd,
  toArabicDigits,
  usageFromLedger,
  validateLeaveRequest,
  validatePermissionRequest,
  type ClockInEvaluation,
  type CycleUsage,
  type EarlyLeaveEvaluation,
  type LeaveLawType,
  type Policy2026Config,
} from "@/lib/worker/hrPolicy2026";
import {
  chargeEarlyLeave,
  chargeLatePermission,
  subscribeCycleLedger,
  type WorkerLedgerDoc,
} from "@/lib/worker/permissions";
import SmartClockOutModal, { type SmartClockOutChoice } from "./SmartClockOutModal";
import SmartLateClockInModal, { type SmartLateClockInChoice } from "./SmartLateClockInModal";
import OutsideLocationMissionModal from "./OutsideLocationMissionModal";
import PermissionLeaveCard from "./PermissionLeaveCard";
import ExpensesPanel from "./ExpensesPanel";
import ClientVaultPanel from "./ClientVaultPanel";
import PwaPushBanner from "./PwaPushBanner";
import WorkerAiAssistant, { clearWorkerAiHistory } from "./WorkerAiAssistant";
import WorkerNotificationCenter from "./WorkerNotificationCenter";
import WorkerTodayHero from "./WorkerTodayHero";
import WorkerCommandPalette, { type CommandPaletteProject } from "./WorkerCommandPalette";
import WorkerWeeklyHoursCard from "./WorkerWeeklyHoursCard";
import { notifyAdmins } from "@/lib/worker/adminNotifications";
import { classifyAlert, resolveAlertAssignerName } from "@/lib/worker/notificationFeed";
import { sendWebPushToWorkers, showBackgroundNotification } from "@/lib/worker/webPush";

const MARKETING =
  process.env.NEXT_PUBLIC_MARKETING_SITE_URL?.replace(/\/$/, "") ?? "";

type Tab = "tasks" | "vault" | "time" | "alerts" | "exceptions" | "expenses" | "profile";

type WorkerDoc = {
  email?: string;
  firstName?: string;
  lastName?: string;
  status?: string;
  role?: string;
  phone?: string;
  experience?: string;
  department?: string;
  employmentType?: string;
  expectedSalary?: number;
  government?: string;
  city?: string;
  skills?: string[];
  portfolioLink?: string;
  netspend?: string;
  createdAt?: Timestamp;
  lastLogin?: Timestamp;
  isOnline?: boolean;
  /** HR-POL-2026 leave profile (set by admin). */
  hireDate?: string;
  attendanceStartDate?: string;
  leaveLawType?: LeaveLawType;
  priorUsedLeaveDays?: number;
  carriedOverLeaveDays?: number;
};

const ICON = {
  tasks: "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4",
  vault: "M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z",
  time: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
  alerts: "M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9",
  exceptions: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z",
  profile: "M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z",
  play: "M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664zM21 12a9 9 0 11-18 0 9 9 0 0118 0z",
  stop: "M21 12a9 9 0 11-18 0 9 9 0 0118 0zM9 10a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4z",
  eye: "M15 12a3 3 0 11-6 0 3 3 0 016 0zM2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z",
  bolt: "M13 10V3L4 14h7v7l9-11h-7z",
  check: "M5 13l4 4L19 7",
  chart: "M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z",
  sound: "M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z",
  logout: "M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1",
  wifiOff: "M18.364 5.636a9 9 0 010 12.728m-3.536-3.536a4 4 0 010-5.656M5.636 5.636l12.728 12.728M8.464 8.464a5 5 0 000 7.072",
  sun: "M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z",
  moon: "M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z",
  monitor: "M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z",
  calendar: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z",
  cash: "M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z",
  sparkles: "M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z",
  shield: "M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z",
};

function Icon({ d, className = "h-4 w-4" }: { d: string; className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

const TABS: { id: Tab; label: string; short: string; icon: string }[] = [
  { id: "tasks", label: "Tasks", short: "Tasks", icon: ICON.tasks },
  { id: "vault", label: "Client Vault", short: "Vault", icon: ICON.vault },
  { id: "time", label: "Work Session", short: "Shift", icon: ICON.time },
  { id: "alerts", label: "HR Alerts", short: "Alerts", icon: ICON.alerts },
  { id: "exceptions", label: "Requests", short: "Requests", icon: ICON.exceptions },
  { id: "expenses", label: "Expenses", short: "Expenses", icon: ICON.cash },
  { id: "profile", label: "Profile", short: "Profile", icon: ICON.profile },
];
const TAB_IDS = TABS.map((t) => t.id);

/** "6h 12m" style duration. */
function formatHM(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

function exceptionLabel(ex: ExceptionRow, weekendDays: number[] = [5, 6], holidays: HolidayItem[] = []): string {
  const mins = Number(ex.lateMinutes) || 0;
  const days = effectiveLeaveDaysForRequest(
    {
      exceptionDate: ex.exceptionDate ? String(ex.exceptionDate) : undefined,
      endDate: ex.endDate ? String(ex.endDate) : null,
      leaveDays: ex.leaveDays != null ? Number(ex.leaveDays) : null,
    },
    weekendDays,
    holidays,
  );
  switch (ex.type) {
    case "external_mission":
      return `🚗 مأمورية خارجية (External Mission · ${ex.missionHours ?? Math.round((mins || 60) / 60)}h)`;
    case "late":
      return `Late Excuse (استثناء تأخير) · ${mins}m`;
    case "advance_late":
      return `Late Permission (إذن تأخير شهري) · ${mins}m`;
    case "early_permission":
      return `Early Leave Permission (إذن انصراف مبكر) · ${mins}m`;
    case "overtime":
      return `Overtime · +${mins}m`;
    case "absent":
      return "Absence (غياب)";
    case "annual_leave":
      return `Annual Leave (إجازة سنوية · ${days}d)`;
    case "unpaid_leave":
      return `Unpaid Leave (إجازة بدون مرتب · ${days}d)`;
    case "sick_leave":
      return `Sick Leave (إجازة مرضية · ${days}d)`;
    case "emergency_leave":
      return `Emergency Leave (إجازة عارضة · ${days}d)`;
    case "advance_request":
      return `Salary Advance ($${ex.requestedAmount ?? "—"})`;
    default:
      return String(ex.type || "Request");
  }
}

function calcInclusiveDays(startYmd: string, endYmd: string): number {
  if (!startYmd || !endYmd) return 1;
  const s = new Date(startYmd + "T12:00:00");
  const e = new Date(endYmd + "T12:00:00");
  if (isNaN(s.getTime()) || isNaN(e.getTime()) || e < s) return 1;
  return Math.max(1, Math.round((e.getTime() - s.getTime()) / 86_400_000) + 1);
}

function addDaysYmd(startYmd: string, daysToAdd: number): string {
  const d = new Date(startYmd + "T12:00:00Z");
  if (isNaN(d.getTime())) return startYmd;
  d.setUTCDate(d.getUTCDate() + Math.max(0, daysToAdd));
  return cairoYmd(d);
}

function formatSubmittedDateTime(ts: unknown): string {
  const d = toDate(ts as Timestamp | undefined);
  if (!d) return "—";
  const ymdStr = cairoYmd(d);
  const timeStr = formatCairoTime(d);
  return `${ymdStr} (${timeStr})`;
}

function alertBadgeClass(type: string | undefined): { cls: string; label: string } {
  switch ((type || "").toLowerCase()) {
    case "urgent":
      return { cls: "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/60 dark:text-red-400 dark:border-red-900", label: "Urgent" };
    case "warning":
      return { cls: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-400 dark:border-amber-900", label: "Warning" };
    case "penalty":
      return { cls: "bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/60 dark:text-violet-400 dark:border-violet-900", label: "Penalty" };
    case "schedule":
      return { cls: "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-400 dark:border-blue-900", label: "Schedule" };
    case "task":
    case "task_assigned":
    case "task_updated":
    case "task_approved":
    case "task_rejected":
      return { cls: "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800", label: "Task" };
    default:
      return { cls: "bg-zinc-100 text-zinc-700 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700", label: type ? type.toUpperCase() : "Info" };
  }
}

export default function DashboardApp() {
  const router = useRouter();
  const { theme, isDark, setTheme, toggleTheme } = useTheme();
  const reducedMotion = useReducedMotion();
  const [authLoading, setAuthLoading] = useState(true);
  const [uid, setUid] = useState<string | null>(null);
  const [profile, setProfile] = useState<(WorkerDoc & { uid: string }) | null>(null);
  const [tab, setTabState] = useState<Tab>("tasks");
  const [session, setSession] = useState<WorkSessionState | null>(null);
  const [, bumpSessionRender] = useState(0);
  const [shiftMode, setShiftMode] = useState<"clocked-in" | "view-only" | null>(() => {
    if (typeof window !== "undefined") {
      return (sessionStorage.getItem("workerShiftMode") as "clocked-in" | "view-only" | null) ?? null;
    }
    return null;
  });
  const [showShiftChoiceModal, setShowShiftChoiceModal] = useState(false);
  const [shiftBusy, setShiftBusy] = useState(false);
  const [overtimeMinutes, setOvertimeMinutes] = useState(0);
  const overtimeMinutesRef = useRef(0);
  overtimeMinutesRef.current = overtimeMinutes;
  const [todayCairoYmd, setTodayCairoYmd] = useState<string>(() => cairoYmd());
  const serverClockOffsetRef = useRef<number>(0);
  const getServerNowMs = useCallback(() => Date.now() + serverClockOffsetRef.current, []);
  const [shiftCompletedModalOpen, setShiftCompletedModalOpen] = useState(false);
  const shiftCompletedModalOpenRef = useRef(false);
  shiftCompletedModalOpenRef.current = shiftCompletedModalOpen;
  const [autoLogoutSeconds, setAutoLogoutSeconds] = useState(120);
  const [showOvertimeForm, setShowOvertimeForm] = useState(false);
  const showOvertimeFormRef = useRef(false);
  showOvertimeFormRef.current = showOvertimeForm;
  const [overtimeRequestedMins, setOvertimeRequestedMins] = useState(60);
  const [overtimeReason, setOvertimeReason] = useState("");
  const [overtimeSubmitting, setOvertimeSubmitting] = useState(false);
  const [isProactiveOvertimeOpen, setIsProactiveOvertimeOpen] = useState(false);
  const [aiAssistantOpen, setAiAssistantOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [notifSettingsSignal, setNotifSettingsSignal] = useState(0);
  const [alertsStripDismissed, setAlertsStripDismissed] = useState(false);
  const [requestsQuotasExpanded, setRequestsQuotasExpanded] = useState(false);
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  const [vaultFocusProjectId, setVaultFocusProjectId] = useState<string | null>(null);
  const [tasksExternalFilter, setTasksExternalFilter] = useState<{
    seq: number;
    projectId?: string | null;
    status?: "all" | "assigned" | "in-progress" | "edit" | "pending-approval" | "completed" | null;
    priority?: "all" | "urgent" | "high" | "medium" | "low" | null;
    due?: "all" | "overdue" | "today" | "week" | "none" | null;
    scope?: "all" | "assigned-me" | "created-me" | null;
    groupByProject?: boolean | null;
    resetOthers?: boolean;
  } | null>(null);
  const desktopTabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({
    tasks: null,
    vault: null,
    time: null,
    alerts: null,
    exceptions: null,
    expenses: null,
    profile: null,
  });
  const autoClockOutInFlightRef = useRef(false);
  const notifInFlightRef = useRef<Set<string>>(new Set());
  const [alerts, setAlerts] = useState<AlertRow[]>([]);
  const [exceptions, setExceptions] = useState<ExceptionRow[]>([]);
  const [exceptionsLoading, setExceptionsLoading] = useState(true);
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [markingAll, setMarkingAll] = useState(false);
  const [chatNotifications, setChatNotifications] = useState<ChatNotification[]>([]);
  const chatNotifCountRef = useRef(-1);
  const seenChatNotifIds = useRef<Set<string> | null>(null);
  const [salaryEdit, setSalaryEdit] = useState(false);
  const [salaryVal, setSalaryVal] = useState("");
  const [exceptionType, setExceptionType] = useState("late");
  const [advanceAmount, setAdvanceAmount] = useState<number>(500);
  const [hrSettings, setHrSettings] = useState<HrSettings>(DEFAULT_HR_SETTINGS);
  const hrSettingsRef = useRef<HrSettings>(DEFAULT_HR_SETTINGS);
  hrSettingsRef.current = hrSettings;
  const hrSettingsLoadedRef = useRef(false);
  const [holidays, setHolidays] = useState<HolidayItem[]>([]);
  const [adjustments, setAdjustments] = useState<PayrollAdjustment[]>([]);
  const [exceptionSubmitting, setExceptionSubmitting] = useState(false);
  const [taskStats, setTaskStats] = useState({
    total: 0,
    completed: 0,
    pending: 0,
    review: 0,
    rate: 0,
    dueToday: 0,
    overdue: 0,
    activeProjects: 0,
  });
  const [myActiveTasks, setMyActiveTasks] = useState<TaskRow[]>([]);
  const [myAllTasks, setMyAllTasks] = useState<TaskRow[]>([]);
  const [myProjects, setMyProjects] = useState<CommandPaletteProject[]>([]);
  const [selectedShiftTaskIds, setSelectedShiftTaskIds] = useState<string[]>([]);
  const [shiftTaskNote, setShiftTaskNote] = useState("");
  const [checkInModalOpen, setCheckInModalOpen] = useState(false);
  const checkInModalAutoOpenedRef = useRef(false);
  const [checkInSecondsRemaining, setCheckInSecondsRemaining] = useState(CHECKIN_EARLY_WINDOW_SECONDS);
  const [isWorkerIdle, setIsWorkerIdle] = useState(false);
  /** Authoritative check-in cycle start (ms) from Firestore — initialized to 0, NEVER mount-time Date.now(). */
  const lastCheckInTimeRef = useRef<number>(0);
  const [online, setOnline] = useState(true);
  const [lastSyncAt, setLastSyncAt] = useState<Date | null>(null);
  const [soundOn, setSoundOn] = useState(true);
  const lastSyncRef = useRef(0);
  const sessionRef = useRef<WorkSessionState | null>(null);
  sessionRef.current = session;
  const profileRef = useRef<(WorkerDoc & { uid: string }) | null>(null);
  profileRef.current = profile;
  const loggingOutRef = useRef(false);

  // HR-POL-2026: permission ledger, smart clock-out, smart late clock-in, and leave balance
  const [ledger, setLedger] = useState<WorkerLedgerDoc[]>([]);
  const [ledgerLoaded, setLedgerLoaded] = useState(false);
  const [smartOut, setSmartOut] = useState<{ mode: "clockout" | "logout"; requiredEnd: Date } | null>(null);
  const [smartLateIn, setSmartLateIn] = useState<{ clockIn: Date; overwrite?: boolean } | null>(null);
  const [smartBusy, setSmartBusy] = useState(false);
  const [outsideLocationModalOpen, setOutsideLocationModalOpen] = useState(false);
  const [lastGeofenceResult, setLastGeofenceResult] = useState<GeofenceCheckResult | null>(null);
  const [lastGpsError, setLastGpsError] = useState<string | null>(null);
  const [lastWorkerCoords, setLastWorkerCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [leaveDays, setLeaveDays] = useState(1);
  const [leaveStartDate, setLeaveStartDate] = useState(() => cairoYmd());
  const [leaveEndDate, setLeaveEndDate] = useState(() => cairoYmd());
  const [permTargetDate, setPermTargetDate] = useState(() => cairoYmd());
  const [lateMinsInput, setLateMinsInput] = useState(30);
  const policyCfg = useMemo(() => policyConfigFromSettings(hrSettings), [hrSettings]);
  const policyActive = isPolicy2026Active(hrSettings, todayCairoYmd);
  const effectiveLedger = useMemo(() => {
    const range = getPayrollCycleRange(new Date(getServerNowMs()), hrSettings.monthStartDay);
    const curYm = todayCairoYmd.slice(0, 7);
    const out: WorkerLedgerDoc[] = ledger.map((e) => ({ ...e }));

    for (const x of exceptions) {
      const t = String(x.type || "");
      if (t !== "advance_late" && t !== "early_permission" && !(t === "late" && x.status === "approved")) {
        continue;
      }
      const status = String(x.status || "pending");
      if (status === "rejected") continue;

      const d = String(x.exceptionDate || todayCairoYmd);
      const inCycle = (d >= range.startYmd && d <= range.endYmd) || d.slice(0, 7) === curYm;
      if (!inCycle) continue;

      const kind: "late" | "early_leave" = t === "early_permission" ? "early_leave" : "late";
      const actualMins = Math.max(1, Number(x.lateMinutes) || 30);
      const chargedMins = t === "late" ? 0 : chargeableMinutes(actualMins, policyCfg);
      const reqState: "pending" | "approved" = status === "approved" ? "approved" : "pending";

      const existingIdx = out.findIndex(
        (row) =>
          row.date === d &&
          row.kind === kind &&
          row.status === "applied" &&
          !row.id.startsWith("req_") &&
          (!row.covered || status === "approved"),
      );
      if (existingIdx >= 0) {
        out[existingIdx] = {
          ...out[existingIdx]!,
          actualMinutes: actualMins,
          chargedMinutes: chargedMins,
          covered: true,
          requestStatus: reqState,
        };
      } else {
        out.push({
          id: `req_${x.id}`,
          workerId: String(x.workerId || uid || ""),
          date: d,
          kind,
          actualMinutes: actualMins,
          chargedMinutes: chargedMins,
          covered: true,
          status: "applied",
          source: status === "approved" ? "admin" : "worker",
          requestStatus: reqState,
        });
      }
    }

    out.sort((a, b) => b.date.localeCompare(a.date));
    return out;
  }, [ledger, exceptions, uid, hrSettings.monthStartDay, policyCfg, todayCairoYmd, getServerNowMs]);
  const effectiveLedgerRef = useRef<WorkerLedgerDoc[]>(effectiveLedger);
  effectiveLedgerRef.current = effectiveLedger;
  const exceptionsRef = useRef<ExceptionRow[]>(exceptions);
  exceptionsRef.current = exceptions;
  const policyUsage = useMemo(() => usageFromLedger(effectiveLedger), [effectiveLedger]);
  const getDailyPermissionCtx = useCallback(
    (dateYmd: string, reqType: string) => {
      const targetDate = dateYmd || todayCairoYmd;
      const entriesOnDate = effectiveLedger.filter(
        (e) => e.date === targetDate && e.status === "applied" && e.covered && (e.chargedMinutes || 0) > 0,
      );
      const dailyUsedMinutes = entriesOnDate.reduce((sum, e) => sum + (e.chargedMinutes || 0), 0);
      const targetKind = reqType === "early_permission" ? "early_leave" : "late";
      const sameKindAlreadyBooked = entriesOnDate.some((e) => e.kind === targetKind);
      return {
        dailyUsedMinutes,
        dailyUsedCount: entriesOnDate.length,
        sameKindAlreadyBooked,
      };
    },
    [effectiveLedger, todayCairoYmd],
  );
  const policyOffDay =
    (hrSettings.weekendDays || [5, 6]).includes(cairoDayOfWeek(todayCairoYmd)) ||
    !!isDateHoliday(todayCairoYmd, holidays);
  const policyRef = useRef<{ active: boolean; offDay: boolean; cfg: Policy2026Config; usage: CycleUsage }>({
    active: true,
    offDay: false,
    cfg: policyCfg,
    usage: policyUsage,
  });
  policyRef.current = { active: policyActive, offDay: policyOffDay, cfg: policyCfg, usage: policyUsage };

  /**
   * Required shift end if leaving now would be an early leave OR if the worker
   * clocked in late today AND has not yet recorded their lateness choice (permission,
   * salary deduction, or excuse), so SmartClockOutModal never traps workers who already
   * fulfilled their shift hours and recorded their morning lateness decision.
   */
  const policyEarlyGate = useCallback((): Date | null => {
    const p = policyRef.current;
    const ws = sessionRef.current;
    if (!ws?.isActive || p.offDay) return null;
    const nowMs = getServerNowMs();
    const stdMs = (p.cfg.standardHours || 8) * 3_600_000;
    const worked = workedMs(ws, nowMs);
    const officialEnd = requiredShiftEnd(ws.startTime, p.cfg);
    const lateEv = evaluateClockIn(ws.startTime, p.usage, p.cfg);
    const isLate = lateEv.status !== "on-time";

    const breakMs = Math.max(0, (nowMs - ws.startTime.getTime()) - worked);
    const effectiveEnd = isLate
      ? new Date(officialEnd.getTime() + breakMs)
      : new Date(Math.max(officialEnd.getTime(), nowMs + Math.max(0, stdMs - worked)));

    const isEarly = nowMs < effectiveEnd.getTime() - 60_000 || (!isLate && worked < stdMs - 60_000);
    if (isEarly) return effectiveEnd;
    if (!isLate) return null;

    const sessionDateYmd = cairoYmd(ws.startTime);
    const hasRecordedLateDecision =
      effectiveLedgerRef.current.some(
        (e) => e.date === sessionDateYmd && e.kind === "late" && e.status === "applied",
      ) ||
      exceptionsRef.current.some(
        (x) =>
          (x.type === "advance_late" || x.type === "late") &&
          String(x.exceptionDate || "") === sessionDateYmd &&
          x.status !== "rejected",
      );
    return hasRecordedLateDecision ? null : effectiveEnd;
  }, [getServerNowMs]);

  /** Syncs authoritative server time so device clock skew cannot break timers or midnight rollover. */
  const syncServerClock = useCallback(async (): Promise<number> => {
    try {
      const t0 = Date.now();
      const res = await fetch("/api/server-time", { cache: "no-store" });
      const t1 = Date.now();
      if (res.ok) {
        const data = (await res.json()) as { nowMs?: number; cairoYmd?: string };
        if (typeof data.nowMs === "number" && Number.isFinite(data.nowMs)) {
          serverClockOffsetRef.current = data.nowMs - Math.round((t0 + t1) / 2);
          const nextYmd = data.cairoYmd || cairoYmd(new Date(data.nowMs));
          setTodayCairoYmd((prev) => (prev === nextYmd ? prev : nextYmd));
          return data.nowMs;
        }
      }
    } catch {
      /* keep current offset on offline */
    }
    return getServerNowMs();
  }, [getServerNowMs]);

  /** Tab is mirrored to `?tab=` so refreshes and shared links keep context. */
  const setTab = useCallback((next: Tab) => {
    setTabState(next);
    const url = new URL(window.location.href);
    if (next === "tasks") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    window.scrollTo({ top: 0, behavior: reducedMotion ? "auto" : "smooth" });
  }, [reducedMotion]);

  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search);
    const fromUrl = searchParams.get("tab") as Tab | null;
    const taskParam = searchParams.get("task");
    const projectChatParam = searchParams.get("projectChat");
    if (taskParam && taskParam.trim()) {
      setFocusTaskId(taskParam.trim());
      setTabState("tasks");
    } else if (projectChatParam && projectChatParam.trim()) {
      setFocusTaskId(`project:${projectChatParam.trim()}`);
      setTabState("tasks");
    } else if (fromUrl && TAB_IDS.includes(fromUrl)) {
      setTabState(fromUrl);
      const projParam = searchParams.get("project");
      if (fromUrl === "vault" && projParam && projParam.trim()) {
        setVaultFocusProjectId(projParam.trim());
      }
    }
    setSoundOn(isSoundEnabled());
    setOnline(navigator.onLine);
    void syncServerClock();
    const on = () => {
      setOnline(true);
      void syncServerClock();
      toast.success("Back online", { description: "Your changes will sync automatically." });
    };
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, [syncServerClock]);

  // Collect Firestore listener unsubscribers
  const firestoreUnsubs = useRef<Array<() => void>>([]);
  const registerUnsub = useCallback((unsub: () => void) => {
    firestoreUnsubs.current.push(unsub);
    return unsub;
  }, []);
  const teardownListeners = useCallback(() => {
    firestoreUnsubs.current.forEach((fn) => { try { fn(); } catch {} });
    firestoreUnsubs.current = [];
  }, []);

  /**
   * Sends ONE deduplicated push to the worker (Web Push + native Expo Push).
   * Falls back to a local Service Worker notification ONLY if no push endpoint was reached,
   * eliminating duplicate OS notifications when the app is open.
   */
  const dispatchSelfNotification = useCallback(
    async (payload: {
      recipientUid: string;
      title: string;
      body: string;
      tab?: string;
      tag: string;
      urgent?: boolean;
      topic?: string;
    }) => {
      const fb = getFirebase();
      let sent = 0;
      if (fb) {
        try {
          const res = await sendWebPushToWorkers(fb.db, {
            recipientUids: [payload.recipientUid],
            title: payload.title,
            body: payload.body,
            tab: payload.tab,
            tag: payload.tag,
            dedupe: true,
            urgent: payload.urgent !== false,
            requireInteraction: true,
            topic: payload.topic,
          });
          sent = res.sent;
        } catch {
          sent = 0;
        }
      }
      if (sent === 0) {
        await showBackgroundNotification({
          title: payload.title,
          body: payload.body,
          tab: payload.tab,
          tag: payload.tag,
          dedupe: true,
          urgent: payload.urgent !== false,
          requireInteraction: true,
        });
      }
    },
    [],
  );

  /**
   * Executes capped, deduplicated auto clock-out when a shift reaches its limit + grace
   * or is found unclosed from a previous Cairo day. Strictly closes check-in modals/alarms
   * so stale 2-hour check-in alerts NEVER fire after a shift has ended.
   */
  const executeAutoClockOut = useCallback(
    async (
      ws: WorkSessionState,
      params: {
        userId: string;
        workerName: string;
        reason: AutoClockOutReason;
        cappedLogoutMs: number;
        cappedTotalWorkTimeMs: number;
        shouldSendPush: boolean;
      },
    ): Promise<WorkSessionState | null> => {
      if (autoClockOutInFlightRef.current) return null;
      const fb = getFirebase();
      if (!fb) return null;

      autoClockOutInFlightRef.current = true;
      stopContinuousCheckInAlarm();
      checkInModalAutoOpenedRef.current = false;
      setCheckInModalOpen(false);
      setIsWorkerIdle(false);
      setShiftCompletedModalOpen(false);
      setShowOvertimeForm(false);

      try {
        const cappedLogoutDate = new Date(params.cappedLogoutMs);
        const todayNowYmd = cairoYmd(new Date(getServerNowMs()));
        const isPastDay = params.reason === "past_day_unclosed" || ws.date < todayNowYmd;
        const pastDayGap = isPastDay ? cairoDayGap(ws.date, todayNowYmd) : 0;
        const isStalePast = isPastDay && pastDayGap > 2;
        const shouldNotify = params.shouldSendPush && !isStalePast;

        const { state: banked, didTransition } = await endWorkSession(fb.db, ws, {
          autoClockOut: true,
          reason: params.reason,
          cappedLogoutTime: cappedLogoutDate,
          cappedTotalWorkTimeMs: params.cappedTotalWorkTimeMs,
          markAutoClockOutNotified: shouldNotify || isStalePast,
        });

        consumeOfficePinVerification(params.userId, todayNowYmd);
        try {
          sessionStorage.setItem("workerShiftMode", "view-only");
          sessionStorage.removeItem("mft_office_verified_date");
          sessionStorage.removeItem("workerLoginTime");
          sessionStorage.removeItem("workerLastCheckInTime");
          sessionStorage.removeItem("workerOvertimeMinutes");
        } catch {
          /* ignore */
        }

        setSession(banked);
        setShiftMode("view-only");
        setShowShiftChoiceModal(false);
        if (banked.date !== todayNowYmd) {
          setOvertimeMinutes(0);
          overtimeMinutesRef.current = 0;
        }

        const endTimeStr = formatCairoTime(cappedLogoutDate);
        const loggedStr = formatHM(params.cappedTotalWorkTimeMs);
        if (!isStalePast) {
          toast.info("تم تسجيل الانصراف تلقائيًا · Auto Clocked Out", {
            description: `تم إنهاء الشيفت تلقائيًا عند ${endTimeStr} (${loggedStr} مسجلة).`,
            duration: 8000,
          });
        }

        if (didTransition && shouldNotify) {
          void dispatchSelfNotification({
            recipientUid: params.userId,
            title: "Auto Clocked Out ✅ · تم تسجيل الانصراف تلقائيًا",
            body: isPastDay
              ? `تم إغلاق الشيفت المفتوح ليوم ${ws.date} تلقائيًا عند ${endTimeStr} (${loggedStr}).`
              : `انتهى الشيفت وتم تسجيل انصرافك تلقائيًا عند ${endTimeStr} (${loggedStr}).`,
            tab: "time",
            tag: `mft-auto-clockout-${ws.id}`,
            topic: `auto_out_${ws.date.replace(/-/g, "")}`,
            urgent: true,
          });
          void notifyAdmins(fb.db, {
            targetRoles: ["super_admin", "ops_admin", "hr_admin"],
            category: "hr",
            eventType: "worker_auto_clock_out",
            title: isPastDay
              ? `⏱️ Past Shift Auto-Closed (${ws.date}): ${params.workerName}`
              : `⏹️ Auto Clock-Out: ${params.workerName}`,
            body: isPastDay
              ? `${params.workerName}'s unclosed shift from ${ws.date} was automatically clocked out at ${endTimeStr} (${loggedStr} logged, reason: past_day_unclosed).`
              : `${params.workerName} was automatically clocked out at ${endTimeStr} (${loggedStr} logged, reason: ${params.reason}).`,
            href: "/admin/work-sessions",
            actorUid: params.userId,
            actorName: params.workerName,
            entityId: ws.id,
            dedupeDocId: `shift_autoclose_${ws.id}`,
          }).catch(() => {});
        }
        return banked;
      } catch (err) {
        console.error("[DashboardApp] executeAutoClockOut failed:", err);
        return null;
      } finally {
        autoClockOutInFlightRef.current = false;
      }
    },
    [dispatchSelfNotification, getServerNowMs],
  );

  const loadDashboardData = useCallback(
    async (userId: string) => {
      if (loggingOutRef.current) return;
      const fb = getFirebase();
      if (!fb) return;

      const [snap, syncedNowMs, latestHr] = await Promise.all([
        getDoc(doc(fb.db, "workers", userId)),
        syncServerClock(),
        fetchLatestHrSettings(fb.db, hrSettingsRef.current).catch(() => hrSettingsRef.current),
      ]);

      if (!snap.exists()) {
        toast.error("Worker profile not found.");
        await signOut(fb.auth);
        router.replace("/");
        return;
      }
      const data = snap.data() as WorkerDoc;
      if (data.status !== "approved") {
        await signOut(fb.auth);
        router.replace("/");
        if (data.status === "rejected") {
          toast.error("Your account has been rejected.");
        } else {
          toast.warning("Your account is awaiting HR approval before you can sign in.");
        }
        return;
      }

      hrSettingsRef.current = latestHr;
      hrSettingsLoadedRef.current = true;
      setHrSettings(latestHr);
      setProfile({ uid: userId, ...data });
      setSalaryVal(String(data.expectedSalary ?? ""));

      const wName = `${data.firstName ?? ""} ${data.lastName ?? ""}`.trim() || (data.email ?? userId);
      const todayStr = cairoYmd(new Date(syncedNowMs));
      setTodayCairoYmd(todayStr);

      // Load approved exceptions first so past-day reconciliation and today's shift both
      // strictly respect ADMIN-APPROVED overtime only (never unapproved/pending OT).
      const initialExceptions = await loadWorkerExceptions(fb.db, userId).catch(
        () => [] as ExceptionRow[],
      );

      // 1. Immediately auto-close any unclosed past-day sessions (`date < todayCairoYmd`)
      //    and notify the worker & HR ONLY when this transaction actually closed a recent (1-2d) shift.
      const reconciledPast = await reconcileStalePastSessions(
        fb.db,
        userId,
        latestHr,
        syncedNowMs,
        initialExceptions,
      ).catch(() => []);
      for (const past of reconciledPast) {
        if (!past.didTransition || !past.shouldSendAutoClockOutPush) continue;
        const endTimeStr = formatCairoTime(new Date(past.cappedLogoutMs));
        const loggedStr = formatHM(past.cappedTotalWorkTimeMs);
        toast.info(`تم تسجيل انصراف تلقائي ليوم ${past.date} · Past Shift Auto-Closed`, {
          description: `تم إغلاق الشيفت المفتوح من يوم ${past.date} تلقائيًا عند ${endTimeStr} (${loggedStr} مسجلة).`,
          duration: 9000,
        });
        void dispatchSelfNotification({
          recipientUid: userId,
          title: "Auto Clocked Out ✅ · تم تسجيل الانصراف تلقائيًا",
          body: `تم إغلاق الشيفت المفتوح ليوم ${past.date} تلقائيًا عند ${endTimeStr} (${loggedStr}).`,
          tab: "time",
          tag: `mft-auto-clockout-${past.id}`,
          topic: `auto_out_${past.date.replace(/-/g, "")}`,
          urgent: true,
        });
        void notifyAdmins(fb.db, {
          targetRoles: ["super_admin", "ops_admin", "hr_admin"],
          category: "hr",
          eventType: "worker_auto_clock_out",
          title: `⏱️ Past Shift Auto-Closed (${past.date}): ${wName}`,
          body: `${wName}'s unclosed shift from ${past.date} was automatically clocked out at ${endTimeStr} (${loggedStr} logged, reason: past_day_unclosed).`,
          href: "/admin/work-sessions",
          actorUid: userId,
          actorName: wName,
          entityId: past.id,
          dedupeDocId: `shift_autoclose_${past.id}`,
        }).catch(() => {});
      }

      const storedMode = sessionStorage.getItem("workerShiftMode") as "clocked-in" | "view-only" | null;
      // 2. Fetch today's authoritative session
      const todayRemote = await fetchTodayWorkSession(fb.db, userId, new Date(syncedNowMs)).catch(
        () => null,
      );

      if (todayRemote?.state.isActive) {
        const ws = todayRemote.state;
        const authoritativeOt = resolveTodayOvertimeMinutes(todayStr, initialExceptions);
        setOvertimeMinutes(authoritativeOt);
        overtimeMinutesRef.current = authoritativeOt;

        const policyConfig = policyConfigFromSettings(latestHr);
        const graceMs =
          typeof latestHr.autoClockOutGraceMinutes === "number" &&
          Number.isFinite(latestHr.autoClockOutGraceMinutes) &&
          latestHr.autoClockOutGraceMinutes >= 0
            ? latestHr.autoClockOutGraceMinutes * 60_000
            : DEFAULT_AUTO_CLOCK_OUT_GRACE_MS;

        // 3. Evaluate lifecycle BEFORE calling syncWorkSession so an overdue shift is NEVER
        //    written with inflated hours and NEVER fires a stale 2h check-in alert!
        const ev = evaluateShiftLifecycle(
          {
            id: ws.id,
            date: ws.date,
            isActive: ws.isActive,
            startTimeMs: ws.startTime.getTime(),
            segmentStartMs: ws.segmentStart.getTime(),
            priorMs: ws.priorMs,
            presenceStatus: ws.presenceStatus,
            lastActiveCheckAtMs: todayRemote.lastCheckInMs,
            standardHours: ws.standardHours ?? latestHr.standardHours ?? 8,
            checkInNotifiedForAtMs: ws.checkInNotifiedForAtMs,
            idleNotifiedForAtMs: ws.idleNotifiedForAtMs,
            shiftWarningNotifiedForMs: ws.shiftWarningNotifiedForMs,
            shiftCompleteNotifiedForMs: ws.shiftCompleteNotifiedForMs,
            autoClockOutNotifiedAtMs: ws.autoClockOutNotifiedAtMs,
          },
          {
            nowMs: syncedNowMs,
            todayCairoYmd: todayStr,
            standardHours: latestHr.standardHours || 8,
            overtimeMinutes: authoritativeOt,
            autoClockOutGraceMs: graceMs,
            policy2026Enabled: latestHr.policy2026Enabled,
            shiftStartTime: latestHr.shiftStartTime,
            lateCutoffTime: policyConfig.lateCutoffTime,
          },
        );

        if (ev.action === "auto_clock_out") {
          await executeAutoClockOut(ws, {
            userId,
            workerName: wName,
            reason: ev.autoClockOutReason ?? "shift_limit_reached",
            cappedLogoutMs: ev.cappedLogoutMs,
            cappedTotalWorkTimeMs: ev.cappedTotalWorkTimeMs,
            shouldSendPush: ev.shouldSendAutoClockOutPush,
          });
          return;
        }

        setSession(ws);
        setShiftMode("clocked-in");
        setShowShiftChoiceModal(false);
        setOutsideLocationModalOpen(false);
        if (todayRemote.taskIds.length > 0) {
          setSelectedShiftTaskIds(todayRemote.taskIds);
        }
        if (todayRemote.taskNote) {
          setShiftTaskNote(todayRemote.taskNote);
        }

        lastCheckInTimeRef.current = todayRemote.lastCheckInMs;
        try {
          sessionStorage.setItem("workerShiftMode", "clocked-in");
          sessionStorage.setItem("mft_office_verified_date", todayStr);
          sessionStorage.setItem("workerLoginTime", ws.startTime.toISOString());
          sessionStorage.setItem("workerLastCheckInTime", String(todayRemote.lastCheckInMs));
          sessionStorage.setItem("workerOvertimeMinutes", String(authoritativeOt));
        } catch {
          /* ignore sessionStorage errors */
        }

        if (ev.action === "shift_complete") {
          setShiftCompletedModalOpen(true);
          setAutoLogoutSeconds(ev.autoClockOutSecondsRemaining);
          setIsWorkerIdle(false);
        } else if (ev.action === "checkin_due") {
          checkInModalAutoOpenedRef.current = true;
          setCheckInModalOpen(true);
          setCheckInSecondsRemaining(ev.checkInSecondsRemaining);
          setIsWorkerIdle(ws.presenceStatus === "idle" || ev.checkInSecondsRemaining <= 0);
        } else {
          setIsWorkerIdle(ws.presenceStatus === "idle");
        }

        lastSyncRef.current = syncedNowMs;
        syncWorkSession(fb.db, ws, { nowMs: syncedNowMs, maxTotalWorkTimeMs: ev.allowedMs })
          .then(() => setLastSyncAt(new Date()))
          .catch(() => {});
        if (!data.isOnline) {
          updateDoc(doc(fb.db, "workers", userId), {
            isOnline: true,
            presenceStatus: ws.presenceStatus === "idle" ? "idle" : "active",
            lastActiveAt: serverTimestamp(),
          }).catch(() => {});
        }
      } else {
        const completedToday = Boolean(todayRemote && !todayRemote.state.isActive);
        const authoritativeOt = completedToday
          ? resolveTodayOvertimeMinutes(todayStr, initialExceptions)
          : 0;
        setOvertimeMinutes(authoritativeOt);
        overtimeMinutesRef.current = authoritativeOt;
        if (storedMode === "clocked-in" || completedToday) {
          try {
            sessionStorage.setItem("workerShiftMode", "view-only");
            sessionStorage.removeItem("mft_office_verified_date");
            sessionStorage.removeItem("workerOvertimeMinutes");
          } catch {
            /* ignore */
          }
        }
        if (data.isOnline) {
          updateDoc(doc(fb.db, "workers", userId), {
            isOnline: false,
            presenceStatus: "offline",
          }).catch(() => {});
        }
        // Keep today's completed session visible; strictly NEVER invite a 2nd clock-in today
        setSession(todayRemote?.state ?? null);
        setShiftMode(completedToday || storedMode === "view-only" ? "view-only" : null);
        setShowShiftChoiceModal(!completedToday && storedMode !== "view-only");
      }
    },
    [router, syncServerClock, executeAutoClockOut, dispatchSelfNotification],
  );

  useEffect(() => {
    if (!isFirebaseConfigured()) {
      setAuthLoading(false);
      return;
    }
    const fb = getFirebase();
    if (!fb) return;

    const unsub = onAuthStateChanged(fb.auth, async (user) => {
      if (loggingOutRef.current) return;
      if (!user) {
        setUid(null);
        setProfile(null);
        setAuthLoading(false);
        router.replace("/");
        return;
      }
      setUid(user.uid);
      await loadDashboardData(user.uid);
      setAuthLoading(false);
    });
    return () => unsub();
  }, [router, loadDashboardData]);

  const toggleShiftTaskSelection = useCallback((taskId: string) => {
    setSelectedShiftTaskIds((prev) =>
      prev.includes(taskId) ? prev.filter((id) => id !== taskId) : [...prev, taskId],
    );
  }, []);

  const startActiveShift = useCallback(
    async (opts?: { pinJustVerified?: boolean; pcJustAuthorized?: boolean; wifiJustVerified?: boolean }) => {
      const fb = getFirebase();
      if (!fb || !uid || !profile || shiftBusy) return;

      // Capture exact server-aligned moment the worker clicked "Start Shift" so network IP/settings checks never delay startTime
      const shiftClickTime = new Date(getServerNowMs());

      let chosenTasks = myActiveTasks
        .filter((t) => selectedShiftTaskIds.includes(t.id))
        .map((t) => {
          const item: { id: string; title: string; projectName?: string } = {
            id: String(t.id || ""),
            title: String(t.title || "Untitled Task"),
          };
          if (t.projectName) {
            item.projectName = String(t.projectName);
          }
          return item;
        });

      // Auto-select in-progress or first active task if none was explicitly checked so shift starts immediately on first click
      if (myActiveTasks.length > 0 && chosenTasks.length === 0 && !shiftTaskNote.trim()) {
        const autoTargets = myActiveTasks.filter((t) => t.status === "in-progress");
        const fallbackList = autoTargets.length > 0 ? autoTargets : [myActiveTasks[0]!];
        chosenTasks = fallbackList.map((t) => {
          const item: { id: string; title: string; projectName?: string } = {
            id: String(t.id || ""),
            title: String(t.title || "Untitled Task"),
          };
          if (t.projectName) {
            item.projectName = String(t.projectName);
          }
          return item;
        });
        setSelectedShiftTaskIds(fallbackList.map((t) => t.id));
      }

      setShiftBusy(true);
      try {
        const todayStr = cairoYmd(shiftClickTime);

        // Check today's authoritative shift status in Firestore first:
        // - If already completed today (`isActive: false`) -> strictly block (one shift per Cairo day).
        // - If already active today (another device/tab) -> attach seamlessly!
        const existingToday = await fetchTodayWorkSession(fb.db, uid, shiftClickTime).catch(() => null);
        if (existingToday && !existingToday.state.isActive) {
          setSession(existingToday.state);
          setShiftMode("view-only");
          setShowShiftChoiceModal(false);
          setOutsideLocationModalOpen(false);
          try {
            sessionStorage.setItem("workerShiftMode", "view-only");
          } catch {
            /* ignore */
          }
          toast.warning("تم إنهاء شيفت اليوم بالفعل — يُسمح بتسجيل حضور واحد فقط في اليوم", {
            description: "One regular shift per day is allowed. See you tomorrow!",
            duration: 7000,
          });
          return;
        }
        if (existingToday?.state.isActive) {
          const ws = existingToday.state;
          const otMins = resolveTodayOvertimeMinutes(todayStr, exceptions);
          const effHr = hrSettingsRef.current;
          const graceMs =
            typeof effHr.autoClockOutGraceMinutes === "number" && Number.isFinite(effHr.autoClockOutGraceMinutes)
              ? effHr.autoClockOutGraceMinutes * 60_000
              : DEFAULT_AUTO_CLOCK_OUT_GRACE_MS;
          const ev = evaluateShiftLifecycle(
            {
              id: ws.id,
              date: ws.date,
              isActive: ws.isActive,
              startTimeMs: ws.startTime.getTime(),
              segmentStartMs: ws.segmentStart.getTime(),
              priorMs: ws.priorMs,
              presenceStatus: ws.presenceStatus,
              lastActiveCheckAtMs: existingToday.lastCheckInMs,
              standardHours: ws.standardHours ?? effHr.standardHours ?? 8,
              checkInNotifiedForAtMs: ws.checkInNotifiedForAtMs,
              idleNotifiedForAtMs: ws.idleNotifiedForAtMs,
              shiftWarningNotifiedForMs: ws.shiftWarningNotifiedForMs,
              shiftCompleteNotifiedForMs: ws.shiftCompleteNotifiedForMs,
              autoClockOutNotifiedAtMs: ws.autoClockOutNotifiedAtMs,
            },
            {
              nowMs: shiftClickTime.getTime(),
              todayCairoYmd: todayStr,
              standardHours: effHr.standardHours || 8,
              overtimeMinutes: otMins,
              autoClockOutGraceMs: graceMs,
              policy2026Enabled: effHr.policy2026Enabled,
              shiftStartTime: effHr.shiftStartTime,
              lateCutoffTime: policyCfg.lateCutoffTime,
            },
          );
          if (ev.action === "auto_clock_out") {
            const wName = `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || (profile.email ?? uid);
            await executeAutoClockOut(ws, {
              userId: uid,
              workerName: wName,
              reason: ev.autoClockOutReason ?? "shift_limit_reached",
              cappedLogoutMs: ev.cappedLogoutMs,
              cappedTotalWorkTimeMs: ev.cappedTotalWorkTimeMs,
              shouldSendPush: ev.shouldSendAutoClockOutPush,
            });
            return;
          }

          setSession(ws);
          setOvertimeMinutes(otMins);
          setShiftMode("clocked-in");
          setShowShiftChoiceModal(false);
          setOutsideLocationModalOpen(false);
          const checkInTs = existingToday.lastCheckInMs || ws.segmentStart.getTime();
          lastCheckInTimeRef.current = checkInTs;
          try {
            sessionStorage.setItem("workerShiftMode", "clocked-in");
            sessionStorage.setItem("mft_office_verified_date", todayStr);
            sessionStorage.setItem("workerLoginTime", ws.startTime.toISOString());
            sessionStorage.setItem("workerLastCheckInTime", String(checkInTs));
            sessionStorage.setItem("workerOvertimeMinutes", String(otMins));
          } catch {
            /* ignore */
          }
          syncWorkSession(fb.db, ws, { nowMs: shiftClickTime.getTime(), maxTotalWorkTimeMs: ev.allowedMs })
            .then(() => setLastSyncAt(new Date()))
            .catch(() => {});
          toast.success("الشيفت يعمل بالفعل — تم مزامنة عداد الوقت من لحظة البدء ✓");
          return;
        }

        // Always fetch the latest HR settings (including universal mirror) so newly registered Wi-Fi IPs work immediately
        let effectiveHrSettings = hrSettings;
        try {
          effectiveHrSettings = await fetchLatestHrSettings(fb.db, hrSettings);
          hrSettingsLoadedRef.current = true;
          setHrSettings(effectiveHrSettings);
        } catch {
          /* fallback to current hrSettings */
        }

        // Non-GPS Office & Mission Gate (always enforced unless Admin explicitly turns off enforceGeofence)
        const officeGateEnforced = effectiveHrSettings.enforceGeofence !== false;
        const connInfo = detectConnectionInfo();

        const hasApprovedTodayMission = exceptions.some(
          (x) =>
            x.type === "external_mission" &&
            String(x.exceptionDate || "") === todayStr &&
            x.status === "approved",
        );

        // Non-GPS Office Verification Channels (Zero GPS usage):
        // 1) Worker verified today's 4-digit Office PIN right now (and is not on cellular data)
        const verifiedByOfficePin =
          !connInfo.isCellular &&
          effectiveHrSettings.officePinEnabled !== false &&
          (Boolean(opts?.pinJustVerified) || hasVerifiedOfficePinToday(uid, todayStr));

        // 2) Desktop PC browser is permanently authorized as a stationary Trusted Office PC
        const trustedPc =
          !connInfo.isCellular &&
          !connInfo.isMobileDevice &&
          (Boolean(opts?.pcJustAuthorized) || isTrustedOfficePc(effectiveHrSettings).trusted);

        // 3) Device is connected to an approved Company Wi-Fi / Public IP
        let verifiedByOfficeIp = Boolean(opts?.wifiJustVerified);
        if (
          officeGateEnforced &&
          !hasApprovedTodayMission &&
          !verifiedByOfficePin &&
          !trustedPc &&
          !verifiedByOfficeIp &&
          (effectiveHrSettings.officeNetworks ?? []).some((n) => n.active !== false && Boolean(n.ip?.trim()))
        ) {
          const clientIps = await fetchAllClientPublicIps();
          const matchedNet = matchOfficeNetworkIp(clientIps, effectiveHrSettings);
          if (matchedNet) {
            verifiedByOfficeIp = true;
          }
        }

        const passedOfficeGate =
          hasApprovedTodayMission || verifiedByOfficePin || trustedPc || verifiedByOfficeIp;

        if (officeGateEnforced && !passedOfficeGate) {
          setLastGeofenceResult(null);
          setLastGpsError(null);
          setShowShiftChoiceModal(false);
          setOutsideLocationModalOpen(true);
          setShiftBusy(false);
          if (connInfo.isCellular) {
            toast.warning("📵 لا يمكن بدء الشيفت وأنت فاتح باقة الموبايل (Mobile Data)!", {
              description: "أغلق بيانات الهاتف واتصل بـ Wi-Fi الشركة، أو أرسل طلب مأمورية خارجية.",
            });
          } else {
            toast.warning("🏢 يرجى تأكيد تواجدك داخل الشركة (عبر Wi-Fi الشركة أو كود المكتب) أو إرسال طلب مأمورية خارجية");
          }
          return;
        }

        // Consume one-time Office PIN token so switching to Mobile Data later cannot reuse it
        consumeOfficePinVerification(uid, todayStr);
        setOutsideLocationModalOpen(false);

        const approvedTodayOt = resolveTodayOvertimeMinutes(todayStr, exceptions);
        const initRes = await initWorkSession(
          fb.db,
          {
            uid,
            firstName: profile.firstName,
            lastName: profile.lastName,
            email: profile.email,
            department: profile.department,
            role: profile.role,
          },
          {
            selectedTasks: chosenTasks,
            note: shiftTaskNote.trim() || undefined,
            sendNotification: true,
            requestedStartTime: shiftClickTime,
            nowMs: getServerNowMs(),
            hrSettings: effectiveHrSettings,
            overtimeMinutes: approvedTodayOt,
          },
        );
        if (!initRes) throw new Error("no session");
        if (initRes.status === "already_completed_today") {
          setSession(initRes.state);
          setShiftMode("view-only");
          setShowShiftChoiceModal(false);
          try {
            sessionStorage.setItem("workerShiftMode", "view-only");
          } catch {
            /* ignore */
          }
          toast.warning("تم إنهاء شيفت اليوم بالفعل — يُسمح بتسجيل حضور واحد فقط في اليوم", {
            description: "One regular shift per day is allowed. See you tomorrow!",
            duration: 7000,
          });
          return;
        }
        const ws = initRes.state;

        // Mark any selected "assigned" tasks as "in-progress" automatically
        for (const t of myActiveTasks) {
          if (selectedShiftTaskIds.includes(t.id) && t.status === "assigned") {
            updateDoc(doc(fb.db, "tasks", t.id), {
              status: "in-progress",
              startedAt: serverTimestamp(),
            }).catch(() => {});
          }
        }

        const nowTs = getServerNowMs();
        const checkInBaseline = ws.lastActiveCheckAtMs || ws.segmentStart.getTime();
        try {
          sessionStorage.setItem("workerShiftMode", "clocked-in");
          sessionStorage.setItem("mft_office_verified_date", todayStr);
          const safeStartIso =
            ws.startTime instanceof Date && !isNaN(ws.startTime.getTime())
              ? ws.startTime.toISOString()
              : new Date(nowTs).toISOString();
          sessionStorage.setItem("workerLoginTime", safeStartIso);
          sessionStorage.setItem("workerLastCheckInTime", String(checkInBaseline));
          sessionStorage.setItem("workerOvertimeMinutes", String(approvedTodayOt));
        } catch {
          /* ignore sessionStorage quota/privacy errors on mobile */
        }
        lastCheckInTimeRef.current = checkInBaseline;
        checkInModalAutoOpenedRef.current = false;
        setCheckInModalOpen(false);
        setIsWorkerIdle(ws.presenceStatus === "idle");
        setCheckInSecondsRemaining(CHECKIN_EARLY_WINDOW_SECONDS);

        setSession(ws);
        setOvertimeMinutes(approvedTodayOt);
        setShiftMode("clocked-in");
        setShowShiftChoiceModal(false);
        lastSyncRef.current = nowTs;
        setLastSyncAt(new Date());
        playTerminalBeep();
        toast.success(
          initRes.status === "attached"
            ? "الشيفت يعمل بالفعل — تم مزامنة عداد الوقت ✓"
            : "تم بدء الشيفت وإرسال المهام المختارة للإدارة ✓",
          {
            description:
              "سيظهر تنبيه تأكيد الحضور الدوري كل ساعتين (مع مهلة ١٠ دقائق قبل نهاية الساعتين).",
          },
        );
      } catch (e) {
        console.error("Failed to init work session", e);
        toast.error("Couldn't clock you in", { description: "Check your connection and try again." });
      } finally {
        setShiftBusy(false);
      }
    },
    [
      uid,
      profile,
      shiftBusy,
      myActiveTasks,
      selectedShiftTaskIds,
      shiftTaskNote,
      hrSettings,
      exceptions,
      policyCfg.lateCutoffTime,
      getServerNowMs,
      executeAutoClockOut,
    ],
  );

  const handleConfirmCheckIn = useCallback(
    async (data: { taskId?: string; taskTitle?: string; note?: string }) => {
      stopContinuousCheckInAlarm();
      const fb = getFirebase();
      const ws = sessionRef.current;
      if (!fb || !ws?.isActive || !uid || !profile) {
        checkInModalAutoOpenedRef.current = false;
        setCheckInModalOpen(false);
        setIsWorkerIdle(false);
        return;
      }

      const nowTs = getServerNowMs();
      const wName =
        `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || (profile.email ?? "Worker");
      const checkInResult = await confirmPresenceCheckIn(fb.db, ws.id, uid, {
        ...data,
        workerName: wName,
        confirmedAtMs: nowTs,
      }).catch(() => ({ confirmed: false as const, reason: undefined, latestCheckInMs: undefined }));

      checkInModalAutoOpenedRef.current = false;
      setCheckInModalOpen(false);
      setIsWorkerIdle(false);
      setCheckInSecondsRemaining(CHECKIN_EARLY_WINDOW_SECONDS);

      if (!checkInResult.confirmed) {
        if (typeof checkInResult.latestCheckInMs === "number" && checkInResult.latestCheckInMs > 0) {
          lastCheckInTimeRef.current = checkInResult.latestCheckInMs;
          try {
            sessionStorage.setItem("workerLastCheckInTime", String(checkInResult.latestCheckInMs));
          } catch {
            /* ignore */
          }
        }
        if (checkInResult.reason === "inactive_or_invalid" || !sessionRef.current?.isActive) {
          toast.info("انتهى الشيفت بالفعل — لم يتم تسجيل تأكيد حضور جديد.");
        } else {
          toast.info("تم تأكيد الحضور بالفعل لهذه الدورة ✓", {
            description: "يُتاح تأكيد الحضور التالي في آخر ١٠ دقائق من دورة الساعتين.",
          });
        }
        return;
      }

      lastCheckInTimeRef.current = nowTs;
      try {
        sessionStorage.setItem("workerLastCheckInTime", String(nowTs));
      } catch {
        /* ignore */
      }
      toast.success("تم تأكيد الحضور وتجديد الشيفت لساعتين كمان ✓", {
        description: "تم إيقاف صوت التنبيه وبدء دورة ساعتين جديدة.",
      });
    },
    [uid, profile, getServerNowMs],
  );

  const chooseBrowseMode = useCallback(() => {
    sessionStorage.setItem("workerShiftMode", "view-only");
    sessionStorage.removeItem("workerLoginTime");
    setShiftMode("view-only");
    setShowShiftChoiceModal(false);
    toast.info("وضع التصفح بدون بدء الشيفت", {
      description: "يمكنك اختيار المهام وبدء الشيفت في أي وقت من الشريط العلوي.",
    });
  }, []);

  /**
   * Permanently ends today's single regular shift (keeping the worker signed in to view tasks).
   */
  const clockOut = useCallback(async (opts?: { silent?: boolean; reason?: string }) => {
    const fb = getFirebase();
    const ws = sessionRef.current;
    if (!opts?.silent) {
      // HR-POL-2026: leaving before completing shift or with unresolved lateness → smart modal.
      const gateEnd = policyEarlyGate();
      if (gateEnd) {
        setSmartOut({ mode: "clockout", requiredEnd: gateEnd });
        return;
      }
    }
    if (!opts?.silent) {
      const capMs = computeAllowedShiftMs(
        hrSettingsRef.current.standardHours || 8,
        overtimeMinutesRef.current,
      );
      const ok = await confirmDialog({
        title: "End today's shift & clock out?",
        message: `You've logged ${formatHM(workedMs(ws, getServerNowMs(), capMs))} today. Clocking out ends today's shift completely (only one shift per day is allowed). You'll stay signed in.`,
        confirmLabel: "Clock out & finish day",
      });
      if (!ok) return;
    }
    stopContinuousCheckInAlarm();
    checkInModalAutoOpenedRef.current = false;
    setCheckInModalOpen(false);
    setIsWorkerIdle(false);
    setShiftBusy(true);
    try {
      const nowMs = getServerNowMs();
      const maxTotalWorkTimeMs = computeAllowedShiftMs(
        hrSettingsRef.current.standardHours || 8,
        overtimeMinutesRef.current,
      );
      let banked = ws;
      if (fb && ws) {
        const res = await endWorkSession(fb.db, ws, { nowMs, maxTotalWorkTimeMs });
        banked = res.state;
      }
      if (uid) consumeOfficePinVerification(uid, cairoYmd(new Date(nowMs)));
      try {
        sessionStorage.setItem("workerShiftMode", "view-only");
        sessionStorage.removeItem("mft_office_verified_date");
        sessionStorage.removeItem("workerLoginTime");
        sessionStorage.removeItem("workerLastCheckInTime");
        sessionStorage.removeItem("workerOvertimeMinutes");
      } catch {
        /* ignore */
      }
      setSession(banked);
      setShiftMode("view-only");
      setShiftCompletedModalOpen(false);
      setShowOvertimeForm(false);
      playTerminalBeep();
      toast.success(opts?.reason ?? "Clocked out — shift completed for today", {
        description: `${formatHM(workedMs(banked, nowMs, maxTotalWorkTimeMs))} logged today. Nice work!`,
        duration: 6000,
      });
    } catch (e) {
      console.error(e);
      toast.error("Couldn't clock out", { description: "Check your connection and try again." });
    } finally {
      setShiftBusy(false);
    }
  }, [policyEarlyGate, uid, getServerNowMs]);

  const handleLogout = useCallback(async (opts?: { silent?: boolean; reasonNotice?: string }) => {
    if (loggingOutRef.current) return;
    if (!opts?.silent) {
      const gateEnd = policyEarlyGate();
      if (gateEnd) {
        setSmartOut({ mode: "logout", requiredEnd: gateEnd });
        return;
      }
    }
    if (!opts?.silent) {
      const onShift = !!sessionRef.current?.isActive;
      const ok = await confirmDialog({
        title: onShift ? "End shift and sign out?" : "Sign out?",
        message: onShift
          ? "You're still on shift. Signing out will permanently end today's shift (only one shift per day is allowed)."
          : "You'll need to sign in again to see your tasks.",
        confirmLabel: onShift ? "End shift & sign out" : "Sign out",
        tone: "default",
      });
      if (!ok) return;
    }

    loggingOutRef.current = true;
    stopContinuousCheckInAlarm();
    teardownListeners();

    const fb = getFirebase();
    const ws = sessionRef.current;
    const nowMs = getServerNowMs();
    if (fb && ws?.isActive) {
      try {
        const maxTotalWorkTimeMs = computeAllowedShiftMs(
          hrSettingsRef.current.standardHours || 8,
          overtimeMinutesRef.current,
        );
        await endWorkSession(fb.db, ws, { nowMs, maxTotalWorkTimeMs });
      } catch (e) {
        console.error(e);
      }
    }
    if (fb && uid) {
      updateDoc(doc(fb.db, "workers", uid), { isOnline: false, presenceStatus: "offline" }).catch(() => {});
    }

    if (opts?.reasonNotice) {
      sessionStorage.setItem("shiftEndNotice", opts.reasonNotice);
    }
    if (uid) {
      consumeOfficePinVerification(uid, cairoYmd(new Date(nowMs)));
      clearWorkerAiHistory(uid);
    }
    sessionStorage.removeItem("mft_office_verified_date");
    sessionStorage.removeItem("workerLoginTime");
    sessionStorage.removeItem("workerShiftMode");
    sessionStorage.removeItem("workerOvertimeMinutes");
    sessionStorage.removeItem("workerLastCheckInTime");

    if (fb) {
      signOut(fb.auth).catch(() => {});
    }
    window.location.href = "/";
  }, [teardownListeners, uid, policyEarlyGate, getServerNowMs]);

  /** Resolves the HR-POL-2026 smart clock-out alert. */
  const onSmartChoice = useCallback(
    async (choice: SmartClockOutChoice, ev: EarlyLeaveEvaluation) => {
      const ctx = smartOut;
      if (!ctx) return;
      if (choice === "stay") {
        setSmartOut(null);
        return;
      }
      const fb = getFirebase();
      const ws = sessionRef.current;

      if (choice === "excuse") {
        setSmartOut(null);
        await clockOut({ silent: true, reason: "تم تسجيل الانصراف — أرسل طلب الاستثناء الآن" });
        setExceptionType("late");
        setTab("exceptions");
        toast.info("تم فتح نموذج طلب استثناء (Exception)", {
          description: "اكتب سبب التأخير أو الانصراف المبكر لإرساله إلى الموارد البشرية.",
          duration: 8000,
        });
        return;
      }

      if ((choice === "permission" || choice === "deduct") && fb && uid && ws) {
        setSmartBusy(true);
        try {
          const range = getPayrollCycleRange(ws.startTime, hrSettings.monthStartDay);
          const wName = `${profile?.firstName ?? ""} ${profile?.lastName ?? ""}`.trim() || (profile?.email ?? "Worker");
          const dateYmd = cairoYmd(ws.startTime);

          if (ev.isEarly) {
            if (choice === "permission" && ev.canUsePermission) {
              const alreadyBookedEarly = exceptions.some(
                (x) =>
                  x.type === "early_permission" &&
                  String(x.exceptionDate || "") === dateYmd &&
                  (!x.status || x.status === "pending" || x.status === "approved"),
              );
              if (!alreadyBookedEarly) {
                await submitException(fb.db, {
                  workerId: uid,
                  workerName: wName,
                  workerEmail: profile?.email ?? "",
                  type: "early_permission",
                  lateMinutes: ev.chargedMinutes,
                  exceptionDate: dateYmd,
                  reason: `[طلب إذن انصراف مبكر (${ev.remainingMinutes} د متبقية ← ${ev.chargedMinutes} د من الرصيد الشهري)] بانتظار موافقة الأدمن`,
                  supportingEvidence: null,
                });
              }
            }
            // Do NOT count permission automatically by itself — record covered: false until Admin approves
            await chargeEarlyLeave(
              fb.db,
              { uid, name: wName, email: profile?.email },
              dateYmd,
              range.startYmd,
              ev,
              false,
              formatHm(minutesOfDay(ctx.requiredEnd)),
            ).catch((err) => console.warn("[early leave ledger]", err));
          }

          // Also record late arrival decision if the worker clocked in late today and hasn't recorded it yet
          const hasLateEntry = effectiveLedger.some((e) => e.date === dateYmd && e.kind === "late" && e.status === "applied");
          const lateEv = evaluateClockIn(ws.startTime, policyRef.current.usage, policyRef.current.cfg);
          if (choice === "permission" && !ev.isEarly && lateEv.status !== "on-time" && lateEv.covered) {
            const alreadyBookedLate = exceptions.some(
              (x) =>
                x.type === "advance_late" &&
                String(x.exceptionDate || "") === dateYmd &&
                (!x.status || x.status === "pending" || x.status === "approved"),
            );
            if (!alreadyBookedLate) {
              await submitException(fb.db, {
                workerId: uid,
                workerName: wName,
                workerEmail: profile?.email ?? "",
                type: "advance_late",
                lateMinutes: lateEv.chargedMinutes,
                exceptionDate: dateYmd,
                reason: `[طلب إذن تأخير صباحي (${lateEv.lateMinutes} د فعلي ← ${lateEv.chargedMinutes} د من الرصيد الشهري)] بانتظار موافقة الأدمن`,
                supportingEvidence: null,
              });
            }
          }
          if (!hasLateEntry && lateEv.status !== "on-time") {
            const penaltyDays: 0.25 | 0.5 = lateEv.fallbackPenaltyDays === 0.5 ? 0.5 : 0.25;
            await chargeLatePermission(
              fb.db,
              { uid, name: wName, email: profile?.email },
              dateYmd,
              range.startYmd,
              lateEv,
              {
                usePermission: false,
                penaltyDays,
                overwrite: true,
              },
            ).catch(() => {});
          }
        } catch (e) {
          console.error("early leave ledger failed", e);
          toast.error("تعذر تسجيل الاختيار", { description: "تحقق من الاتصال وحاول مرة أخرى." });
          setSmartBusy(false);
          return;
        }
        setSmartBusy(false);
      }
      setSmartOut(null);
      const reason =
        choice === "permission"
          ? "تم الانصراف وإرسال طلب الإذن للأدمن للموافقة ⏳"
          : choice === "deduct"
            ? "تم الانصراف وتطبيق خصم التأخير / عدم استكمال الساعات 💸"
            : undefined;
      if (ctx.mode === "logout") void handleLogout({ silent: true });
      else void clockOut({ silent: true, reason });
    },
    [smartOut, uid, profile, hrSettings.monthStartDay, effectiveLedger, exceptions, handleLogout, clockOut, setTab],
  );

  /** Resolves the HR-POL-2026 smart late clock-in choice (request permission vs. salary deduction). */
  const onSmartLateChoice = useCallback(
    async (choice: SmartLateClockInChoice, ev: ClockInEvaluation, penaltyDays: 0.25 | 0.5) => {
      const ctx = smartLateIn;
      const fb = getFirebase();
      if (!ctx || !fb || !uid || !profile) return;
      const date = cairoYmd(ctx.clockIn);
      const storageKey = `mft_late_choice_${uid}_${date}`;

      if (choice === "excuse") {
        sessionStorage.setItem(storageKey, "excuse");
        setSmartLateIn(null);
        setExceptionType("late");
        setLateMinsInput(Math.min(180, Math.max(1, ev.lateMinutes || 30)));
        setTab("exceptions");
        playTerminalBeep();
        toast.info("تم فتح نموذج طلب استثناء", {
          description: "اكتب سبب التأخير القهري لإرساله إلى الموارد البشرية.",
        });
        const range = getPayrollCycleRange(ctx.clockIn, hrSettings.monthStartDay);
        const name = `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || (profile.email ?? "Worker");
        void chargeLatePermission(fb.db, { uid, name, email: profile.email }, date, range.startYmd, ev, {
          usePermission: false,
          penaltyDays,
          overwrite: true,
        }).catch((err) => console.warn("[late choice excuse ledger]", err));
        return;
      }

      setSmartBusy(true);
      try {
        const range = getPayrollCycleRange(ctx.clockIn, hrSettings.monthStartDay);
        const name = `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || (profile.email ?? "Worker");
        const wantsPermission = choice === "permission" && ev.covered;

        if (wantsPermission) {
          const alreadyBooked = exceptions.some(
            (x) =>
              x.type === "advance_late" &&
              String(x.exceptionDate || "") === date &&
              (!x.status || x.status === "pending" || x.status === "approved"),
          );
          if (!alreadyBooked) {
            await submitException(fb.db, {
              workerId: uid,
              workerName: name,
              workerEmail: profile.email ?? "",
              type: "advance_late",
              lateMinutes: ev.chargedMinutes,
              exceptionDate: date,
              reason: `[طلب إذن تأخير صباحي (${ev.lateMinutes} د فعلي ← ${ev.chargedMinutes} د من الرصيد الشهري)] بانتظار موافقة الأدمن`,
              supportingEvidence: null,
            });
          }
          // Record lateness with usePermission: false initially — permission is counted in live quota via exceptionRequests & confirmed by Admin
          await chargeLatePermission(fb.db, { uid, name, email: profile.email }, date, range.startYmd, ev, {
            usePermission: false,
            penaltyDays,
            overwrite: true,
          }).catch((err) => console.warn("[late choice permission ledger]", err));
        } else {
          await chargeLatePermission(fb.db, { uid, name, email: profile.email }, date, range.startYmd, ev, {
            usePermission: false,
            penaltyDays,
            overwrite: true,
          }).catch((err) => console.warn("[late choice deduct ledger]", err));
        }

        sessionStorage.setItem(storageKey, wantsPermission ? "permission" : "deduct");
        playTerminalBeep();
        setSmartLateIn(null);
        if (wantsPermission) {
          toast.success("تم إرسال طلب إذن التأخير للأدمن للموافقة ⏳", {
            description: `تم طلب خصم ${ev.chargedMinutes} دقيقة من رصيد الأذونات الشهري. لن يُحتسب الإذن تلقائياً إلا بعد موافقة الإدارة.`,
            duration: 8000,
          });
        } else {
          toast.warning("تم اختيار خصم التأخير من الراتب 💸", {
            description: `تم الاحتفاظ برصيد أذوناتك الشهري كاملًا وتطبيق خصم التأخير (${penaltyDays === 0.5 ? "نصف يوم" : "ربع يوم"}).`,
            duration: 8000,
          });
        }
      } catch (e) {
        console.error("late choice ledger failed", e);
        const msg = e instanceof Error ? e.message : "";
        const locked = /HR|same day/.test(msg);
        if (locked) setSmartLateIn(null);
        toast.error(locked ? "لا يمكن تغيير الاختيار" : "تعذر حفظ اختيار التأخير", {
          description: msg.includes("HR")
            ? "قامت الموارد البشرية بتعديل هذا السجل — تواصل معهم لأي تغيير."
            : msg.includes("same day")
              ? "يمكن تغيير اختيار التأخير في نفس اليوم فقط."
              : "تحقق من الاتصال وحاول مرة أخرى.",
        });
      } finally {
        setSmartBusy(false);
      }
    },
    [smartLateIn, uid, profile, hrSettings.monthStartDay, exceptions, setTab],
  );

  const handleOvertimeSubmit = useCallback(async (requestedMins: number, reasonText: string) => {
    const fb = getFirebase();
    if (!fb || !uid || !profile) return;
    if (!reasonText.trim()) {
      toast.warning("Please provide a brief justification for overtime.");
      return;
    }

    setOvertimeSubmitting(true);
    try {
      const todayStr = cairoYmd(new Date(getServerNowMs()));
      await submitException(fb.db, {
        workerId: uid,
        workerName: `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || (profile.email ?? "Worker"),
        workerEmail: profile.email ?? "",
        type: "overtime",
        lateMinutes: requestedMins,
        exceptionDate: todayStr,
        reason: `[Overtime +${requestedMins}m]: ${reasonText.trim()}`,
        supportingEvidence: null,
      });

      // Strictly approved-only overtime: NEVER extend shift limit or write overtimeMinutes
      // to `workSessions` until an admin explicitly approves the request.
      setShowOvertimeForm(false);
      setIsProactiveOvertimeOpen(false);
      setOvertimeReason("");

      playTerminalBeep();
      toast.info("تم إرسال طلب العمل الإضافي بانتظار موافقة الأدمن ⏳", {
        description: `تم إرسال طلب +${requestedMins} دقيقة للإدارة. لن يتم احتساب الإضافي أو تمديد وقت الشيفت قبل موافقة الأدمن (Pending Admin Approval).`,
        duration: 9000,
      });
    } catch (e) {
      console.error("Overtime submission failed", e);
      toast.error("Could not submit overtime request. Please try again.");
    } finally {
      setOvertimeSubmitting(false);
    }
  }, [uid, profile, getServerNowMs]);

  /**
   * Syncs ONLY admin-approved (`status === "approved"`) today overtime requests from
   * Firestore `exceptionRequests` into local state. Pending/rejected requests NEVER extend
   * the shift, and worker clients NEVER write `overtimeMinutes` to `workSessions`.
   */
  useEffect(() => {
    if (!uid || exceptionsLoading) return;
    const prevOt = overtimeMinutesRef.current;
    const resolvedOt = resolveTodayOvertimeMinutes(todayCairoYmd, exceptions);

    if (resolvedOt !== prevOt) {
      setOvertimeMinutes(resolvedOt);
      overtimeMinutesRef.current = resolvedOt;
      try {
        sessionStorage.setItem("workerOvertimeMinutes", String(resolvedOt));
      } catch {
        /* ignore */
      }
      if (resolvedOt > prevOt && sessionRef.current?.isActive) {
        if (shiftCompletedModalOpenRef.current) {
          setShiftCompletedModalOpen(false);
        }
        playTerminalBeep();
        toast.success(`✅ تمت الموافقة على العمل الإضافي (+${resolvedOt}m)`, {
          description: "تم تمديد وقت الشيفت تلقائيًا بعد موافقة الإدارة.",
          duration: 7000,
        });
      }
    }
  }, [uid, exceptions, exceptionsLoading, todayCairoYmd]);

  /**
   * Authoritative shift lifecycle evaluator — called on 1s ticks AND immediately on
   * visibility/focus wake BEFORE syncing so overdue shifts auto clock out cleanly with
   * capped hours and NEVER fire a stale 2-hour check-in alert after shift end.
   * Returns `true` if auto clock-out was triggered (caller must skip `syncWorkSession`).
   */
  const runShiftLifecycleCheck = useCallback(
    (nowMs: number): boolean => {
      const fb = getFirebase();
      const ws = sessionRef.current;
      if (!fb || !uid || !ws?.isActive || loggingOutRef.current) return false;

      const currentCairoDay = cairoYmd(new Date(nowMs));
      if (currentCairoDay !== todayCairoYmd) {
        setTodayCairoYmd(currentCairoDay);
      }

      const effHr = hrSettingsRef.current;
      const effPolicy = policyRef.current.cfg;
      const effOt = Math.max(0, overtimeMinutesRef.current);
      const graceMs =
        typeof effHr.autoClockOutGraceMinutes === "number" &&
        Number.isFinite(effHr.autoClockOutGraceMinutes) &&
        effHr.autoClockOutGraceMinutes >= 0
          ? effHr.autoClockOutGraceMinutes * 60_000
          : DEFAULT_AUTO_CLOCK_OUT_GRACE_MS;

      const authoritativeCheckInMs =
        lastCheckInTimeRef.current > 0 ? lastCheckInTimeRef.current : ws.segmentStart.getTime();

      const ev = evaluateShiftLifecycle(
        {
          id: ws.id,
          date: ws.date,
          isActive: ws.isActive,
          startTimeMs: ws.startTime.getTime(),
          segmentStartMs: ws.segmentStart.getTime(),
          priorMs: ws.priorMs,
          presenceStatus: ws.presenceStatus,
          lastActiveCheckAtMs: authoritativeCheckInMs,
          standardHours: ws.standardHours ?? effHr.standardHours ?? 8,
          checkInNotifiedForAtMs: ws.checkInNotifiedForAtMs,
          idleNotifiedForAtMs: ws.idleNotifiedForAtMs,
          shiftWarningNotifiedForMs: ws.shiftWarningNotifiedForMs,
          shiftCompleteNotifiedForMs: ws.shiftCompleteNotifiedForMs,
          autoClockOutNotifiedAtMs: ws.autoClockOutNotifiedAtMs,
        },
        {
          nowMs,
          todayCairoYmd: currentCairoDay,
          standardHours: effHr.standardHours || 8,
          overtimeMinutes: effOt,
          autoClockOutGraceMs: graceMs,
          policy2026Enabled: effHr.policy2026Enabled,
          shiftStartTime: effHr.shiftStartTime,
          lateCutoffTime: effPolicy.lateCutoffTime,
        },
      );

      const p = profileRef.current;
      const wName = `${p?.firstName ?? ""} ${p?.lastName ?? ""}`.trim() || (p?.email ?? uid);

      // Priority 1 & 2: Auto clock-out (past-day unclosed OR shift limit + grace reached)
      if (ev.action === "auto_clock_out") {
        void executeAutoClockOut(ws, {
          userId: uid,
          workerName: wName,
          reason: ev.autoClockOutReason ?? "shift_limit_reached",
          cappedLogoutMs: ev.cappedLogoutMs,
          cappedTotalWorkTimeMs: ev.cappedTotalWorkTimeMs,
          shouldSendPush: ev.shouldSendAutoClockOutPush,
        });
        return true;
      }

      // Priority 3: Shift limit reached — show wall-clock countdown & suppress 2h check-in
      if (ev.action === "shift_complete") {
        stopContinuousCheckInAlarm();
        if (checkInModalAutoOpenedRef.current) {
          checkInModalAutoOpenedRef.current = false;
          setCheckInModalOpen(false);
        }
        setAutoLogoutSeconds(ev.autoClockOutSecondsRemaining);
        if (!shiftCompletedModalOpenRef.current) {
          setShiftCompletedModalOpen(true);
          playTerminalBeep();
        }
        const dedupKey = `shift_complete:${ws.id}:${ev.allowedMs}`;
        if (ev.shouldSendShiftCompletePush && !notifInFlightRef.current.has(dedupKey)) {
          notifInFlightRef.current.add(dedupKey);
          if (sessionRef.current) {
            sessionRef.current = { ...sessionRef.current, shiftCompleteNotifiedForMs: ev.allowedMs };
          }
          void markSessionNotificationSent(fb.db, ws.id, { shiftCompleteNotifiedForMs: ev.allowedMs }).catch(() => {});
          void dispatchSelfNotification({
            recipientUid: uid,
            title: "Shift Complete — Clock Out Required 🏁",
            body: "انتهت ساعات الشيفت المطلوبة. سجّل الانصراف الآن أو اطلب وقتًا إضافيًا (Overtime) قبل الانصراف التلقائي.",
            tab: "time",
            tag: `mft-shift-complete-${ws.id}-${ev.allowedMs}`,
            topic: `shift_done_${ws.date.replace(/-/g, "")}`,
            urgent: true,
          });
        }
        return false;
      }

      // Priority 4: 15-minute warning before shift end — suppress 2h check-in renewal prompt
      if (ev.action === "shift_warning_15m") {
        stopContinuousCheckInAlarm();
        if (checkInModalAutoOpenedRef.current) {
          checkInModalAutoOpenedRef.current = false;
          setCheckInModalOpen(false);
        }
        if (shiftCompletedModalOpenRef.current) {
          setShiftCompletedModalOpen(false);
        }
        const dedupKey = `shift_warn:${ws.id}:${ev.allowedMs}`;
        if (ev.shouldSendWarningPush && !notifInFlightRef.current.has(dedupKey)) {
          notifInFlightRef.current.add(dedupKey);
          if (sessionRef.current) {
            sessionRef.current = { ...sessionRef.current, shiftWarningNotifiedForMs: ev.allowedMs };
          }
          playTerminalBeep();
          toast.warning("15 minutes left in your shift", {
            description: "Wrap up, or request overtime if you need to keep going.",
            duration: 9000,
            action: { label: "Request overtime", onClick: () => openOvertime() },
          });
          void markSessionNotificationSent(fb.db, ws.id, { shiftWarningNotifiedForMs: ev.allowedMs }).catch(() => {});
          void dispatchSelfNotification({
            recipientUid: uid,
            title: "15 minutes left in your shift ⏰",
            body: "متبقي ١٥ دقيقة على نهاية الشيفت — استعد لتسجيل الانصراف أو اطلب وقتًا إضافيًا.",
            tab: "time",
            tag: `mft-shift-15m-${ws.id}-${ev.allowedMs}`,
            topic: `shift_15m_${ws.date.replace(/-/g, "")}`,
            urgent: true,
          });
        }
        return false;
      }

      // Priority 5: Active-shift 2-hour check-in cycle (strictly >15m before shift end)
      if (ev.action === "checkin_due") {
        if (shiftCompletedModalOpenRef.current) {
          setShiftCompletedModalOpen(false);
        }
        checkInModalAutoOpenedRef.current = true;
        setCheckInModalOpen(true);
        setCheckInSecondsRemaining(ev.checkInSecondsRemaining);

        const checkInKey = `checkin:${ws.id}:${ev.lastCheckInMs}`;
        if (ev.shouldSendCheckInPush && !notifInFlightRef.current.has(checkInKey)) {
          notifInFlightRef.current.add(checkInKey);
          if (sessionRef.current) {
            sessionRef.current = { ...sessionRef.current, checkInNotifiedForAtMs: ev.lastCheckInMs };
          }
          void markSessionNotificationSent(fb.db, ws.id, { checkInNotifiedForAtMs: ev.lastCheckInMs }).catch(() => {});
          void dispatchSelfNotification({
            recipientUid: uid,
            title: "🔔 موعد تأكيد الحضور الدوري (مهلة ١٠ دقائق)",
            body: "يتبقى ١٠ دقائق على نهاية الساعتين — ادخل الآن لتأكيد الحضور لساعتين كمان وإيقاف التنبيه.",
            tab: "time",
            tag: `mft-checkin-${ws.id}-${ev.lastCheckInMs}`,
            topic: `checkin_${ws.date.replace(/-/g, "")}`,
            urgent: true,
          });
        }

        const idleKey = `idle:${ws.id}:${ev.lastCheckInMs}`;
        if (ev.shouldMarkIdle && !notifInFlightRef.current.has(idleKey)) {
          notifInFlightRef.current.add(idleKey);
          setIsWorkerIdle(true);
          if (sessionRef.current) {
            sessionRef.current = {
              ...sessionRef.current,
              presenceStatus: "idle",
              idleNotifiedForAtMs: ev.lastCheckInMs,
            };
          }
          void markSessionIdle(fb.db, ws.id, uid, wName, ev.lastCheckInMs).catch(() => {});
        }
        return false;
      }

      // Priority 6: Normal active shift
      if (checkInModalAutoOpenedRef.current) {
        checkInModalAutoOpenedRef.current = false;
        stopContinuousCheckInAlarm();
        setCheckInModalOpen(false);
        setIsWorkerIdle(false);
      }
      if (shiftCompletedModalOpenRef.current) {
        setShiftCompletedModalOpen(false);
      }
      return false;
    },
    [uid, todayCairoYmd, dispatchSelfNotification, executeAutoClockOut],
  );

  /** Session duration display + capped Firebase sync + unified shift lifecycle evaluation */
  useEffect(() => {
    if (!uid || shiftMode !== "clocked-in") return;

    const id = window.setInterval(() => {
      if (loggingOutRef.current) return;
      bumpSessionRender((t) => t + 1);

      const fb = getFirebase();
      const ws = sessionRef.current;
      if (!ws?.isActive) return;

      const nowMs = getServerNowMs();
      const autoClockedOut = runShiftLifecycleCheck(nowMs);
      if (autoClockedOut) return;

      const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
      if (fb && isVisible && nowMs - lastSyncRef.current > 300_000) {
        lastSyncRef.current = nowMs;
        const maxAllowedMs = computeAllowedShiftMs(
          hrSettingsRef.current.standardHours || 8,
          overtimeMinutesRef.current,
        );
        syncWorkSession(fb.db, ws, { nowMs, maxTotalWorkTimeMs: maxAllowedMs })
          .then(() => setLastSyncAt(new Date()))
          .catch(() => {});
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [uid, shiftMode, getServerNowMs, runShiftLifecycleCheck]);

  /** Real-time cross-device / cross-tab shift synchronization (auto-rotates across Cairo midnight). */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;

    const unsub = registerUnsub(
      subscribeTodayWorkSession(
        fb.db,
        uid,
        (remote) => {
          if (loggingOutRef.current) return;

          if (remote?.state.isActive) {
            const rState = remote.state;
            setSession((prev) => {
              if (
                prev &&
                prev.id === rState.id &&
                prev.isActive === true &&
                prev.startTime.getTime() === rState.startTime.getTime() &&
                prev.segmentStart.getTime() === rState.segmentStart.getTime() &&
                prev.priorMs === rState.priorMs &&
                prev.overtimeMinutes === rState.overtimeMinutes &&
                prev.presenceStatus === rState.presenceStatus &&
                prev.lastActiveCheckAtMs === rState.lastActiveCheckAtMs &&
                prev.checkInNotifiedForAtMs === rState.checkInNotifiedForAtMs &&
                prev.idleNotifiedForAtMs === rState.idleNotifiedForAtMs &&
                prev.shiftWarningNotifiedForMs === rState.shiftWarningNotifiedForMs &&
                prev.shiftCompleteNotifiedForMs === rState.shiftCompleteNotifiedForMs
              ) {
                return prev;
              }
              return rState;
            });

            setIsWorkerIdle(rState.presenceStatus === "idle");

            // Always sync authoritative Firestore check-in timestamp (and close alarm/modal if confirmed on Device 2)
            if (remote.lastCheckInMs > 0) {
              const confirmedOnOtherDevice =
                lastCheckInTimeRef.current > 0 && remote.lastCheckInMs > lastCheckInTimeRef.current;
              lastCheckInTimeRef.current = remote.lastCheckInMs;
              try {
                sessionStorage.setItem("workerLastCheckInTime", String(remote.lastCheckInMs));
              } catch {
                /* ignore */
              }
              if (confirmedOnOtherDevice) {
                stopContinuousCheckInAlarm();
                checkInModalAutoOpenedRef.current = false;
                setCheckInModalOpen(false);
                setIsWorkerIdle(false);
                setCheckInSecondsRemaining(CHECKIN_EARLY_WINDOW_SECONDS);
              }
            }

            setShiftMode((prevMode) => {
              if (prevMode !== "clocked-in") {
                setShowShiftChoiceModal(false);
                setOutsideLocationModalOpen(false);
                try {
                  sessionStorage.setItem("workerShiftMode", "clocked-in");
                  sessionStorage.setItem("mft_office_verified_date", todayCairoYmd);
                  sessionStorage.setItem("workerLoginTime", rState.startTime.toISOString());
                } catch {
                  /* ignore */
                }
              }
              return "clocked-in";
            });
          } else if (remote && !remote.state.isActive) {
            // If clocked out on another device/tab or by server cron, stop timers/alarms immediately
            if (sessionRef.current?.isActive) {
              stopContinuousCheckInAlarm();
              checkInModalAutoOpenedRef.current = false;
              setCheckInModalOpen(false);
              setIsWorkerIdle(false);
              setShiftCompletedModalOpen(false);
              setShowOvertimeForm(false);
              setSession(remote.state);
              setShiftMode("view-only");
              setShowShiftChoiceModal(false);
              try {
                sessionStorage.setItem("workerShiftMode", "view-only");
                sessionStorage.removeItem("mft_office_verified_date");
                sessionStorage.removeItem("workerLoginTime");
                sessionStorage.removeItem("workerLastCheckInTime");
                sessionStorage.removeItem("workerOvertimeMinutes");
              } catch {
                /* ignore */
              }
              if (remote.state.autoClockedOut) {
                toast.info("تم تسجيل الانصراف تلقائيًا · Auto Clocked Out", {
                  description: `تم إنهاء الشيفت تلقائيًا (${formatHM(remote.state.priorMs)} مسجلة).`,
                  duration: 8000,
                });
              }
            } else {
              setSession(remote.state);
              setShowShiftChoiceModal(false);
            }
          } else if (remote === null) {
            // Admin deleted today's session or Cairo midnight rolled over to a brand-new day
            if (sessionRef.current?.isActive) {
              stopContinuousCheckInAlarm();
              checkInModalAutoOpenedRef.current = false;
              setCheckInModalOpen(false);
              setIsWorkerIdle(false);
              setShiftCompletedModalOpen(false);
              setShowOvertimeForm(false);
              setOvertimeMinutes(0);
              overtimeMinutesRef.current = 0;
              setSession(null);
              setShiftMode("view-only");
              try {
                sessionStorage.setItem("workerShiftMode", "view-only");
                sessionStorage.removeItem("mft_office_verified_date");
                sessionStorage.removeItem("workerLoginTime");
                sessionStorage.removeItem("workerLastCheckInTime");
                sessionStorage.removeItem("workerOvertimeMinutes");
              } catch {
                /* ignore */
              }
            } else if (sessionRef.current) {
              // Admin deleted today's completed session (HR override) or Cairo midnight rolled over
              setSession(null);
              setOvertimeMinutes(0);
              overtimeMinutesRef.current = 0;
            }
          }
        },
        todayCairoYmd,
      ),
    );
    return () => unsub();
  }, [uid, todayCairoYmd, registerUnsub]);

  /**
   * Wake & visibility reconciliation:
   * - On wake (`visible` / `focus`): re-sync server clock, evaluate shift lifecycle FIRST
   *   (auto-clocking-out overdue shifts BEFORE any sync so hours never inflate and 2h check-in never fires late).
   * - On hide / close (`hidden` / `pagehide`): flush capped elapsed work time to Firestore.
   */
  useEffect(() => {
    if (shiftMode !== "clocked-in") return;

    const handleWakeOrFlush = (isWake: boolean) => {
      const fb = getFirebase();
      const ws = sessionRef.current;
      if (!fb || !ws?.isActive || loggingOutRef.current) return;

      const run = (nowMs: number) => {
        const autoClosed = runShiftLifecycleCheck(nowMs);
        if (autoClosed) return;
        const latestWs = sessionRef.current;
        if (!latestWs?.isActive) return;
        // Throttle Firestore checkpoint writes on rapid tab/focus switches while still flushing on hide/close
        const minGapMs = isWake ? 120_000 : 30_000;
        if (nowMs - lastSyncRef.current <= minGapMs) return;
        lastSyncRef.current = nowMs;
        const maxAllowedMs = computeAllowedShiftMs(
          hrSettingsRef.current.standardHours || 8,
          overtimeMinutesRef.current,
        );
        syncWorkSession(fb.db, latestWs, { nowMs, maxTotalWorkTimeMs: maxAllowedMs })
          .then(() => setLastSyncAt(new Date()))
          .catch(() => {});
      };

      if (isWake) {
        void syncServerClock().then((nowMs) => run(nowMs));
      } else {
        run(getServerNowMs());
      }
    };

    const onVis = () => {
      handleWakeOrFlush(document.visibilityState === "visible");
    };
    const onFocus = () => handleWakeOrFlush(true);
    const onPageHide = () => handleWakeOrFlush(false);

    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [shiftMode, syncServerClock, getServerNowMs, runShiftLifecycleCheck]);

  /** Escape closes the overtime dialogs. */
  useEffect(() => {
    if (!isProactiveOvertimeOpen && !showOvertimeForm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isProactiveOvertimeOpen) setIsProactiveOvertimeOpen(false);
      else setShowOvertimeForm(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isProactiveOvertimeOpen, showOvertimeForm]);

  function openOvertime() {
    setOvertimeRequestedMins(60);
    setOvertimeReason("");
    setIsProactiveOvertimeOpen(true);
  }

  /** Service Worker notification click routing (handles `tab`, `taskId`, and `url`) + clear app badge */
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSwMessage = (ev: MessageEvent) => {
      const data = ev.data;
      if (data && data.type === "MFT_NOTIFICATION_CLICK") {
        let targetTab = data.tab as Tab | null;
        if (!targetTab && typeof data.url === "string") {
          try {
            const parsed = new URL(data.url, window.location.origin);
            const urlTab = parsed.searchParams.get("tab") as Tab | null;
            if (urlTab && TAB_IDS.includes(urlTab)) targetTab = urlTab;
          } catch {
            /* ignore */
          }
        }
        if (targetTab && TAB_IDS.includes(targetTab)) {
          setTab(targetTab);
        }
        if (data.taskId && typeof data.taskId === "string") {
          const url = new URL(window.location.href);
          url.searchParams.set("task", data.taskId);
          window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
          setTab("tasks");
        }
      }
    };
    const clearBadge = () => {
      if (document.visibilityState === "visible") {
        const nav = navigator as Navigator & { clearAppBadge?: () => Promise<void> };
        nav.clearAppBadge?.().catch(() => {});
      }
    };
    navigator.serviceWorker?.addEventListener("message", onSwMessage);
    document.addEventListener("visibilitychange", clearBadge);
    clearBadge();
    return () => {
      navigator.serviceWorker?.removeEventListener("message", onSwMessage);
      document.removeEventListener("visibilitychange", clearBadge);
    };
  }, [setTab]);

  /** Live HR alerts — toast when a new one arrives. */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;
    let first = true;
    let known = new Set<string>();
    const unsub = registerUnsub(
      subscribeAlertsForWorker(
        fb.db,
        uid,
        (rows) => {
          if (!first) {
            const fresh = rows.filter((r) => !known.has(r.id) && !r.isRead);
            if (fresh[0]) {
              const alert = fresh[0];
              const meta = classifyAlert(alert);
              const assigner = resolveAlertAssignerName(alert, meta.kind === "task");
              const titleStr = alert.title || (meta.kind === "task" ? "New Task Assigned" : "New HR notice");
              const rawMsg = (alert.message || "").trim();
              const alreadyMentionsAssigner =
                Boolean(assigner) &&
                (titleStr.toLowerCase().includes(assigner!.toLowerCase()) ||
                  rawMsg.toLowerCase().includes(assigner!.toLowerCase()));
              const assignerSuffix =
                assigner && !alreadyMentionsAssigner ? ` · Assigned by ${assigner}` : "";
              const toastDesc =
                fresh.length > 1
                  ? `${rawMsg ? rawMsg.slice(0, 80) : ""}${assignerSuffix} (+${fresh.length - 1} more)`.trim()
                  : `${rawMsg.slice(0, 110)}${assignerSuffix}`.trim() || undefined;
              const bgBody =
                `${rawMsg.slice(0, 120) || (meta.kind === "task" ? "You have a new task update." : "You have a new notice from HR.")}${assignerSuffix}`.trim();

              playTerminalBeep();
              toast.info(titleStr, {
                description: toastDesc,
                action: {
                  label: "View",
                  onClick: () => {
                    if (meta.taskId) {
                      setFocusTaskId(meta.taskId);
                      setTab("tasks");
                    } else {
                      setTab(meta.destinationTab);
                    }
                  },
                },
              });
              if (document.visibilityState !== "visible") {
                void showBackgroundNotification({
                  title: titleStr,
                  body: bgBody,
                  tab: meta.destinationTab,
                  taskId: meta.taskId,
                  tag: `mft-alert-${alert.id}`,
                  dedupe: true,
                  urgent: alert.priority === "high" || alert.type === "urgent" || alert.type === "penalty",
                });
              }
            }
          }
          known = new Set(rows.map((r) => r.id));
          first = false;
          setAlerts(rows);
          setAlertsLoading(false);
        },
        (e) => {
          console.warn("[alerts listener]", e.message);
          setAlertsLoading(false);
        },
      ),
    );
    return () => unsub();
  }, [uid, registerUnsub, setTab]);

  /** Live exception requests — toast when admin approves/rejects one. */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;
    let prev = new Map<string, string>();
    let first = true;
    const unsub = registerUnsub(
      subscribeWorkerExceptions(
        fb.db,
        uid,
        (rows) => {
          if (!first) {
            rows.forEach((r) => {
              const before = prev.get(r.id);
              const now = String(r.status || "pending");
              if (before && before !== now && (now === "approved" || now === "rejected")) {
                playTerminalBeep();
                const fn = now === "approved" ? toast.success : toast.error;
                const desc = r.adminResponse ? String(r.adminResponse) : `For ${String(r.exceptionDate ?? "today")}`;
                fn(`${exceptionLabel(r)} ${now}`, {
                  description: desc,
                  action: { label: "View", onClick: () => setTab("exceptions") },
                });
                if (document.visibilityState !== "visible") {
                  void showBackgroundNotification({
                    title: `${exceptionLabel(r)} ${now}`,
                    body: desc,
                    tab: "exceptions",
                    tag: `mft-exc-${r.id}-${now}`,
                    dedupe: true,
                  });
                }
              }
            });
          }
          prev = new Map(rows.map((r) => [r.id, String(r.status || "pending")]));
          first = false;
          setExceptions(rows);
          setExceptionsLoading(false);
        },
        (e) => {
          console.warn("[exceptions listener]", e.message);
          setExceptionsLoading(false);
        },
      ),
    );
    return () => unsub();
  }, [uid, registerUnsub, setTab]);

  /** Real-time HR Settings & Company Holidays (waits for auth uid so Firestore rules allow reading settings/hr) */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;
    const unsubSettings = registerUnsub(
      subscribeHrSettings(fb.db, (s, fromServer) => {
        if (fromServer) {
          hrSettingsLoadedRef.current = true;
        }
        setHrSettings(s);
      }),
    );
    const unsubHolidays = registerUnsub(subscribeHolidays(fb.db, setHolidays));
    return () => {
      unsubSettings();
      unsubHolidays();
    };
  }, [uid, registerUnsub]);

  /** Real-time Worker Payroll Adjustments (advances, allowances) */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;
    let first = true;
    let known = new Set<string>();
    const unsubAdj = registerUnsub(
      subscribeWorkerPayrollAdjustments(fb.db, uid, (rows) => {
        if (!first) {
          const fresh = rows.filter((r) => !known.has(r.id));
          if (fresh[0]) {
            playTerminalBeep();
            const label = fresh[0].type === "allowance" ? "New Allowance / Bonus Added 💰" : "Payroll Adjustment Recorded";
            const desc = `${fresh[0].reason || fresh[0].type}: ${fresh[0].amount} EGP`;
            toast.info(label, {
              description: desc,
              action: { label: "View", onClick: () => setTab("profile") },
            });
            if (document.visibilityState !== "visible") {
              void showBackgroundNotification({
                title: label,
                body: desc,
                tab: "profile",
                tag: `mft-adj-${fresh[0].id}`,
                dedupe: true,
              });
            }
          }
        }
        known = new Set(rows.map((r) => r.id));
        first = false;
        setAdjustments(rows);
      }),
    );
    return () => unsubAdj();
  }, [uid, registerUnsub, setTab]);

  /** Real-time Reimbursements Listener (notify when HR pre-approves, approves, or rejects a claim) */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;
    const q = query(collection(fb.db, "reimbursements"), where("workerId", "==", uid));
    let first = true;
    let prevStages = new Map<string, string>();
    const unsub = registerUnsub(
      onSnapshot(
        q,
        (snap) => {
          const nextStages = new Map<string, string>();
          snap.docs.forEach((d) => {
            const data = d.data();
            const stg = String(data.stage || "");
            nextStages.set(d.id, stg);
            if (!first) {
              const before = prevStages.get(d.id);
              if (before && before !== stg) {
                const titleText = String(data.purpose || data.title || "مأمورية / مصروفات");
                if (stg === "pending_invoice") {
                  playTerminalBeep();
                  toast.success("Purchase Pre-Approved ✓", {
                    description: `"${titleText}" was pre-approved! Upload the invoice when ready.`,
                    action: { label: "Open", onClick: () => setTab("expenses") },
                  });
                  if (document.visibilityState !== "visible") {
                    void showBackgroundNotification({
                      title: "Purchase Pre-Approved ✓",
                      body: `"${titleText}" was pre-approved! Upload the invoice when ready.`,
                      tab: "expenses",
                      tag: `mft-reimb-${d.id}-${stg}`,
                      dedupe: true,
                    });
                  }
                } else if (stg === "approved") {
                  playTerminalBeep();
                  const isInstant = data.payoutMethod === "instant_transfer";
                  const msgTitle = isInstant
                    ? "تم اعتماد المأمورية وتحويلها فوراً ⚡"
                    : "تم اعتماد المأمورية (تنزل مع المرتب) 📅";
                  const msgBody = isInstant
                    ? `تم اعتماد "${titleText}" كتحويل فوري الآن (لن يُضاف على مرتب أول الشهر).`
                    : `تم اعتماد "${titleText}" وسينزل أول الشهر مع المرتب.`;
                  toast.success(msgTitle, {
                    description: msgBody,
                    action: { label: "عرض", onClick: () => setTab("expenses") },
                  });
                  if (document.visibilityState !== "visible") {
                    void showBackgroundNotification({
                      title: msgTitle,
                      body: msgBody,
                      tab: "expenses",
                      tag: `mft-reimb-${d.id}-${stg}`,
                      dedupe: true,
                    });
                  }
                } else if (stg === "rejected") {
                  playTerminalBeep({ urgent: true });
                  toast.error("Reimbursement Rejected", {
                    description: `"${titleText}": ${String(data.adminNote || data.rejectionReason || "See details in Expenses tab.")}`,
                    action: { label: "Open", onClick: () => setTab("expenses") },
                  });
                  if (document.visibilityState !== "visible") {
                    void showBackgroundNotification({
                      title: "Reimbursement Rejected",
                      body: `"${titleText}": ${String(data.adminNote || data.rejectionReason || "See details in Expenses tab.")}`,
                      tab: "expenses",
                      tag: `mft-reimb-${d.id}-${stg}`,
                      dedupe: true,
                      urgent: true,
                    });
                  }
                }
              }
            }
          });
          prevStages = nextStages;
          first = false;
        },
        () => {},
      ),
    );
    return () => unsub();
  }, [uid, registerUnsub, setTab]);

  /** HR-POL-2026: live permission ledger for the current payroll cycle. */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;
    const range = getPayrollCycleRange(new Date(), hrSettings.monthStartDay);
    const unsub = registerUnsub(
      subscribeCycleLedger(fb.db, uid, range.startYmd, range.endYmd, (rows) => {
        setLedger(rows);
        setLedgerLoaded(true);
      }),
    );
    return () => unsub();
  }, [uid, hrSettings.monthStartDay, registerUnsub]);

  /**
   * HR-POL-2026 late arrival prompt: once today's first clock-in is known and late,
   * open SmartLateClockInModal so the worker chooses whether to use a monthly
   * permission or accept the salary deduction.
   */
  const lateCheckedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!uid || !profile || !session || !ledgerLoaded || exceptionsLoading || !policyActive || policyOffDay) return;
    const date = cairoYmd(session.startTime);
    if (date !== todayCairoYmd || lateCheckedRef.current === date) return;
    const storageKey = `mft_late_choice_${uid}_${date}`;
    if (
      sessionStorage.getItem(storageKey) ||
      effectiveLedger.some((e) => e.date === date && e.kind === "late" && e.status === "applied") ||
      exceptions.some(
        (x) =>
          (x.type === "advance_late" || x.type === "late") &&
          String(x.exceptionDate || "") === date &&
          x.status !== "rejected",
      )
    ) {
      lateCheckedRef.current = date;
      return;
    }
    const ev = evaluateClockIn(session.startTime, policyUsage, policyCfg);
    if (ev.status === "on-time") {
      lateCheckedRef.current = date;
      return;
    }
    lateCheckedRef.current = date;
    playTerminalBeep();
    setSmartLateIn({ clockIn: session.startTime, overwrite: false });
  }, [uid, profile, session, ledgerLoaded, exceptionsLoading, effectiveLedger, exceptions, policyUsage, policyActive, policyOffDay, policyCfg, todayCairoYmd]);

  /** Real-time Tasks Listener for Notifications (matches both single-string and array assignedTo) */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;

    const q = collection(fb.db, "tasks");

    let isInitialRender = true;
    let prevStatus = new Map<string, string>();

    const isTaskAssignedToUid = (data: Record<string, unknown>): boolean => {
      return getTaskAssigneeIds(data as unknown as TaskRow).includes(uid);
    };

    const unsub = registerUnsub(onSnapshot(q, (snap) => {
      let pendingCount = 0;
      let completedCount = 0;
      let reviewCount = 0;
      let dueTodayCount = 0;
      let overdueCount = 0;
      const cairoToday = cairoYmd();
      const nextStatus = new Map<string, string>();
      const myDocs = snap.docs.filter((d) => isTaskAssignedToUid(d.data() as Record<string, unknown>));

      const activeRows: TaskRow[] = [];
      const allOwnRows: TaskRow[] = [];
      const projMap = new Map<string, CommandPaletteProject>();

      myDocs.forEach((d) => {
        const data = d.data();
        const s = String(data.status ?? "assigned");
        nextStatus.set(d.id, s);
        const projId = typeof data.projectId === "string" && data.projectId.trim() ? data.projectId.trim() : undefined;
        const projName = typeof data.projectName === "string" && data.projectName.trim() ? data.projectName.trim() : undefined;

        const row: TaskRow = {
          id: d.id,
          title: String(data.title ?? "Untitled Task"),
          description: String(data.description ?? ""),
          status: s,
          priority: String(data.priority ?? "medium"),
          projectId: projId,
          projectName: projName,
          dueDate: data.dueDate ?? null,
        };
        allOwnRows.push(row);

        const isOpen = s === "assigned" || s === "in-progress" || s === "edit";
        if (isOpen) {
          pendingCount++;
          activeRows.push(row);
        }
        if (s === "pending-approval") {
          reviewCount++;
        }
        if (s === "completed") {
          completedCount++;
        }

        // Cairo-timezone dueToday / overdue computation for unfinished tasks (crash-proof for malformed dates & {seconds})
        if (s !== "completed" && data.dueDate) {
          const dueYmd = taskDateToCairoYmd(data.dueDate);
          if (dueYmd) {
            if (dueYmd === cairoToday) dueTodayCount++;
            else if (dueYmd < cairoToday) overdueCount++;
          }
        }

        if (projId) {
          const existing = projMap.get(projId) ?? {
            id: projId,
            name: projName || "Project",
            openCount: 0,
            totalCount: 0,
          };
          existing.totalCount++;
          if (s !== "completed") existing.openCount++;
          if (projName && existing.name === "Project") existing.name = projName;
          projMap.set(projId, existing);
        }
      });
      const sortedProjects = Array.from(projMap.values()).sort(
        (a, b) => b.openCount - a.openCount || a.name.localeCompare(b.name),
      );
      setMyActiveTasks(activeRows);
      setMyAllTasks(allOwnRows);
      setMyProjects(sortedProjects);
      setSelectedShiftTaskIds((prev) => {
        if (prev.length > 0) return prev.filter((id) => activeRows.some((r) => r.id === id));
        const inProg = activeRows.filter((r) => r.status === "in-progress").map((r) => r.id);
        if (inProg.length > 0) return inProg;
        return activeRows.length >= 1 ? [activeRows[0]!.id] : [];
      });

      if (!isInitialRender) {
        const added = myDocs.filter((d) => !prevStatus.has(d.id) && d.data().createdBy !== uid);
        const approved = myDocs.filter((d) => prevStatus.get(d.id) === "pending-approval" && nextStatus.get(d.id) === "completed");
        const sentBack = myDocs.filter(
          (d) => prevStatus.get(d.id) === "pending-approval" && ["assigned", "in-progress", "edit"].includes(nextStatus.get(d.id) ?? ""),
        );
        const openTaskToast = (tid?: string) => ({
          label: "Open",
          onClick: () => {
            if (tid) setFocusTaskId(tid);
            setTab("tasks");
          },
        });
        const open = openTaskToast(added.length === 1 ? added[0]!.id : undefined);
        if (added.length) {
          playTerminalBeep();
          const title = added.length > 1 ? `${added.length} new tasks assigned` : "New task assigned 📋";
          const desc = added.length === 1 ? String(added[0]!.data().title ?? "") : "Check your Tasks tab.";
          toast.info(title, {
            description: desc,
            action: open,
          });
          if (document.visibilityState !== "visible") {
            void showBackgroundNotification({
              title,
              body: desc,
              tab: "tasks",
              taskId: added.length === 1 ? added[0]!.id : undefined,
              tag: `mft-task-add-${added[0]!.id}`,
              dedupe: true,
            });
          }
        }
        approved.forEach((d) => {
          playTerminalBeep();
          const desc = String(d.data().title ?? "");
          toast.success("Approved & Completed by Sherif 🎉", { description: desc, action: openTaskToast(d.id) });
          if (document.visibilityState !== "visible") {
            void showBackgroundNotification({
              title: "Approved by Sherif 🎉",
              body: desc,
              tab: "tasks",
              taskId: d.id,
              tag: `mft-task-ok-${d.id}`,
              dedupe: true,
            });
          }
        });
        sentBack.forEach((d) => {
          playTerminalBeep({ urgent: true });
          const isSherifReturn = d.data().returnedBySherif === true || nextStatus.get(d.id) === "edit";
          const heading = isSherifReturn ? "Edits by Sherif" : "Changes requested";
          const desc = `${String(d.data().title ?? "A task")} was returned for edits.`;
          toast.warning(heading, {
            description: desc,
            action: openTaskToast(d.id),
            duration: 8000,
          });
          if (document.visibilityState !== "visible") {
            void showBackgroundNotification({
              title: heading,
              body: desc,
              tab: "tasks",
              taskId: d.id,
              tag: `mft-task-rev-${d.id}`,
              dedupe: true,
              urgent: true,
            });
          }
        });
      }

      prevStatus = nextStatus;
      isInitialRender = false;

      const totalCount = myDocs.length;
      const activeProjectsCount = sortedProjects.filter((p) => p.openCount > 0).length;
      setTaskStats({
        total: totalCount,
        completed: completedCount,
        pending: pendingCount,
        review: reviewCount,
        rate: totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0,
        dueToday: dueTodayCount,
        overdue: overdueCount,
        activeProjects: activeProjectsCount,
      });
    }, (err) => {
      console.warn("[tasks listener]", err.message);
    }));

    return () => unsub();
  }, [uid, registerUnsub, setTab]);

  /** Real-time Chat Notifications Listener */
  useEffect(() => {
    if (!uid) return;
    const fb = getFirebase();
    if (!fb) return;

    let unsub: (() => void) | undefined;
    try {
      unsub = registerUnsub(subscribeChatNotifications(fb.db, uid, (notifs) => {
        setChatNotifications(notifs);
        if (seenChatNotifIds.current === null) {
          seenChatNotifIds.current = new Set(notifs.map((n) => n.id));
        } else {
          for (const n of notifs) {
            if (!seenChatNotifIds.current.has(n.id)) {
              seenChatNotifIds.current.add(n.id);
              playTerminalBeep();
              toast.info(`💬 Message from ${n.senderName}`, {
                description: `${n.taskTitle}: ${n.messagePreview}`,
                action: {
                  label: "View",
                  onClick: () => {
                    if (n.taskId) setFocusTaskId(n.taskId);
                    setTab("tasks");
                  },
                },
              });
              if (document.visibilityState !== "visible") {
                void showBackgroundNotification({
                  title: `Message from ${n.senderName}`,
                  body: `${n.taskTitle}: ${n.messagePreview}`,
                  tab: "tasks",
                  taskId: n.taskId,
                  tag: `mft-chat-${n.id}`,
                  dedupe: true,
                });
              }
            }
          }
        }
        chatNotifCountRef.current = notifs.length;
      }));
    } catch (e) {
      console.warn("[chat notifs]", e);
    }

    return () => unsub?.();
  }, [uid, registerUnsub, setTab]);

  /** Global Ctrl/Cmd + K shortcut for the Worker Command Palette */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const triggerTasksFilter = useCallback(
    (
      next: Omit<NonNullable<typeof tasksExternalFilter>, "seq">,
    ) => {
      setTab("tasks");
      setTasksExternalFilter((prev) => ({
        ...next,
        seq: (prev?.seq ?? 0) + 1,
      }));
      window.setTimeout(() => {
        document.getElementById("worker-tasks-workspace")?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      }, 60);
    },
    [setTab],
  );

  const handleDesktopTabKeyDown = useCallback(
    (e: React.KeyboardEvent, idx: number) => {
      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % TABS.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + TABS.length) % TABS.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = TABS.length - 1;
      if (nextIdx === null) return;
      e.preventDefault();
      const targetTab = TABS[nextIdx]!.id;
      setTab(targetTab);
      const btn = desktopTabRefs.current[targetTab];
      btn?.focus();
      btn?.scrollIntoView({ block: "nearest", inline: "nearest" });
    },
    [setTab],
  );

  const handleNewAdminMessage = useCallback(() => {
    playTerminalBeep();
  }, []);

  async function saveSalary() {
    const fb = getFirebase();
    if (!fb || !uid) return;
    const n = parseFloat(salaryVal);
    if (!n || n < 0) {
      toast.warning("Please enter a valid salary.");
      return;
    }
    try {
      await updateDoc(doc(fb.db, "workers", uid), { expectedSalary: n });
      setProfile((p) => (p ? { ...p, expectedSalary: n } : p));
      setSalaryEdit(false);
      toast.success("Expected salary updated");
    } catch {
      toast.error("Could not update salary");
    }
  }

  async function onMarkRead(alertId: string) {
    const fb = getFirebase();
    if (!fb || !uid) return;
    // Optimistic: the live listener will confirm.
    setAlerts((list) => list.map((a) => (a.id === alertId ? { ...a, isRead: true } : a)));
    try {
      await markAlertRead(fb.db, alertId, uid);
    } catch {
      setAlerts((list) => list.map((a) => (a.id === alertId ? { ...a, isRead: false } : a)));
      toast.error("Couldn't mark alert as read");
    }
  }

  async function onMarkAllRead() {
    const fb = getFirebase();
    if (!fb || !uid) return;
    const ids = alerts.filter((a) => !a.isRead).map((a) => a.id);
    if (!ids.length) return;
    setMarkingAll(true);
    try {
      await markAlertsRead(fb.db, ids, uid);
      setAlerts((list) => list.map((a) => ({ ...a, isRead: true })));
      toast.success(`${ids.length} alert${ids.length === 1 ? "" : "s"} acknowledged`);
    } catch {
      toast.error("Couldn't update alerts");
    } finally {
      setMarkingAll(false);
    }
  }

  async function onMarkChatRead(chatNotifId: string) {
    const fb = getFirebase();
    if (!fb || !uid || !chatNotifId) return;
    const prev = chatNotifications;
    setChatNotifications((list) => list.filter((n) => n.id !== chatNotifId));
    try {
      await markChatNotificationRead(fb.db, chatNotifId);
    } catch {
      setChatNotifications(prev);
      toast.error("Couldn't mark message notification as read");
    }
  }

  async function onMarkAllChatsRead(chatNotifIds: string[]) {
    const fb = getFirebase();
    if (!fb || !uid || !chatNotifIds.length) return;
    const idSet = new Set(chatNotifIds);
    const prev = chatNotifications;
    setChatNotifications((list) => list.filter((n) => !idSet.has(n.id)));
    try {
      await markChatNotificationsRead(fb.db, chatNotifIds);
    } catch {
      setChatNotifications(prev);
      toast.error("Couldn't mark chat notifications as read");
    }
  }

  function toggleSound() {
    const next = !soundOn;
    setSoundEnabled(next);
    setSoundOn(next);
    if (next) playTerminalBeep({ force: true });
  }

  async function onExceptionSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // Capture the form now: React clears e.currentTarget once the handler yields.
    const form = e.currentTarget;
    const fb = getFirebase();
    if (!fb || !uid || !profile) return;
    const fd = new FormData(form);
    const type = String(fd.get("exceptionType") ?? "");
    const isLeave = ["annual_leave", "unpaid_leave", "sick_leave", "emergency_leave"].includes(type);
    const lateRaw = fd.get("lateMinutes");
    const lateMinutes = lateRaw ? parseInt(String(lateRaw), 10) : null;
    const requestedAmountRaw = fd.get("requestedAmount");
    const requestedAmount = requestedAmountRaw ? parseFloat(String(requestedAmountRaw)) : null;
    const exceptionDate = String(fd.get("exceptionDate") ?? "");
    const endDateRaw = fd.get("endDate") ? String(fd.get("endDate")) : "";
    const endDate = isLeave ? (endDateRaw || exceptionDate) : null;
    const reason = String(fd.get("exceptionReason") ?? "").trim();
    const supportingEvidence = String(fd.get("supportingEvidence") ?? "").trim() || null;

    if (isLeave && endDate && endDate < exceptionDate) {
      toast.warning("تاريخ نهاية الإجازة لا يمكن أن يكون قبل تاريخ البداية (End Date must be on or after Start Date).");
      return;
    }

    const isPermissionReq = type === "advance_late" || type === "early_permission";
    let effectiveMinutes = lateMinutes;

    if (isPermissionReq) {
      const dailyCtx = getDailyPermissionCtx(exceptionDate, type);
      const permVerdict = validatePermissionRequest(
        lateMinutes ?? 0,
        policyRef.current.usage,
        policyRef.current.cfg,
        dailyCtx,
      );
      if (!permVerdict.ok) {
        toast.error("لا يمكن تقديم طلب الإذن الشهري", {
          description: permVerdict.reasonAr ?? undefined,
          duration: 9000,
        });
        return;
      }
      effectiveMinutes = permVerdict.chargedMinutes;
    } else if (type === "late" && (!lateMinutes || lateMinutes < 1 || lateMinutes > 180)) {
      toast.warning("يرجى إدخال دقائق التأخير بين 1 و 180 دقيقة (1–180 mins).");
      return;
    }
    if (type === "overtime" && (!lateMinutes || lateMinutes < 15 || lateMinutes > 360)) {
      toast.warning("For overtime request, enter minutes between 15 and 360.");
      return;
    }
    if (type === "advance_request") {
      if (!requestedAmount || requestedAmount <= 0) {
        toast.warning("يرجى إدخال قيمة صحيحة للسلفة المطلوبة.");
        return;
      }
      const range = getPayrollCycleRange(new Date(getServerNowMs()), hrSettings.monthStartDay);
      const curYm = todayCairoYmd.slice(0, 7);
      const approvedAdv = adjustments
        .filter((a) => a.type === "advance" && a.status !== "cancelled" && a.date >= range.startYmd && a.date <= range.endYmd)
        .reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
      const pendingAdv = exceptions
        .filter((x) => {
          const d = String(x.exceptionDate || todayCairoYmd);
          return (
            x.type === "advance_request" &&
            (!x.status || x.status === "pending") &&
            ((d >= range.startYmd && d <= range.endYmd) || d.slice(0, 7) === curYm)
          );
        })
        .reduce((acc, x) => acc + (Number(x.requestedAmount) || 0), 0);
      const monthlySalary = Number(profile.expectedSalary) || 0;
      if (monthlySalary > 0 && approvedAdv + pendingAdv + requestedAmount > monthlySalary) {
        const rem = Math.max(0, monthlySalary - approvedAdv - pendingAdv);
        toast.error("لا يمكن إرسال طلب السلفة — يتجاوز المتبقي من الراتب", {
          description: `الراتب المسجل: ${monthlySalary} — السلف المسجلة/المعلقة: ${approvedAdv + pendingAdv} — المتاح للسحب: ${rem}.`,
          duration: 9000,
        });
        return;
      }
    }
    const leaveDaysRaw = fd.get("leaveDays");
    const wkndDays = hrSettings.weekendDays || [5, 6];
    const leaveRangeSummary = isLeave
      ? countWorkingLeaveDaysInRange(exceptionDate, endDate || exceptionDate, wkndDays, holidays)
      : null;
    const computedRangeDays = isLeave && leaveRangeSummary ? leaveRangeSummary.workingDays : 1;
    const parsedInputDays = leaveDaysRaw ? parseFloat(String(leaveDaysRaw)) : computedRangeDays;
    const leaveDaysVal =
      isLeave && leaveRangeSummary
        ? leaveRangeSummary.workingDays === 0
          ? 0
          : exceptionDate === (endDate || exceptionDate) && parsedInputDays === 0.5
            ? 0.5
            : Math.min(parsedInputDays > 0 ? parsedInputDays : computedRangeDays, leaveRangeSummary.workingDays)
        : parsedInputDays;
    if (isLeave) {
      if (leaveRangeSummary && leaveRangeSummary.workingDays === 0) {
        toast.warning("الأيام المختارة تقع بالكامل في عطلة نهاية الأسبوع الرسمية (الجمعة والسبت) أو إجازة رسمية ولا تُحتسب من الإجازات.");
        return;
      }
      if (!leaveDaysVal || leaveDaysVal < 0.5 || leaveDaysVal > 30) {
        toast.warning("يرجى تحديد عدد أيام الإجازة بشكل صحيح (من نصف يوم إلى 30 يومًا).");
        return;
      }
    }
    if (type === "annual_leave" || type === "emergency_leave") {
      // HR-POL-2026: no paid annual/emergency leave during probation or when balance is 0, no negative balance, 0.5-day steps.
      const hire = profile.hireDate || (profile.createdAt?.toDate ? cairoYmd(profile.createdAt.toDate()) : todayCairoYmd);
      const booked = exceptions
        .filter(
          (x) =>
            (x.type === "annual_leave" || x.type === "emergency_leave") &&
            (!x.status || x.status === "pending" || x.status === "approved"),
        )
        .map((x) => ({
          date: String(x.exceptionDate ?? ""),
          days: effectiveLeaveDaysForRequest(
            {
              exceptionDate: x.exceptionDate ? String(x.exceptionDate) : undefined,
              endDate: x.endDate ? String(x.endDate) : null,
              leaveDays: x.leaveDays != null ? Number(x.leaveDays) : null,
            },
            wkndDays,
            holidays,
          ),
        }))
        .filter((b) => b.days > 0);
      const acc = computeLeaveAccrual(
        hire,
        new Date(),
        {
          leaveLawType: profile.leaveLawType,
          usedLeave: booked,
          carriedOverApproved: Number(profile.carriedOverLeaveDays) || 0,
          priorUsedLeaveDays: Number(profile.priorUsedLeaveDays) || 0,
          priorUsedAsOf: priorUsedRecordedOn(profile, hrSettings),
        },
        policyRef.current.cfg,
      );
      const verdict = validateLeaveRequest(acc, leaveDaysVal || 0);
      if (acc.requestableDays <= 0 || !verdict.ok) {
        toast.error("لا يمكن إرسال طلب الإجازة المدفوعة من الرصيد السنوي", {
          description: `${!verdict.ok ? verdict.reasonAr : "رصيدك المتاح حالياً هو (٠ يوم)."} — يمكنك اختيار «إجازة بدون مرتب (Unpaid Leave)».`,
          duration: 9000,
        });
        return;
      }
    }
    if (!reason) {
      toast.warning("Please add a short reason so HR can review it.");
      return;
    }

    const dateRangeLabel =
      isLeave && endDate && endDate !== exceptionDate ? `من ${exceptionDate} إلى ${endDate}` : `ليوم ${exceptionDate}`;

    setExceptionSubmitting(true);
    try {
      await submitException(fb.db, {
        workerId: uid,
        workerName: `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || (profile.email ?? "Worker"),
        workerEmail: profile.email ?? "",
        type,
        lateMinutes: effectiveMinutes,
        exceptionDate,
        endDate,
        reason:
          type === "advance_request"
            ? `[Salary Advance $${requestedAmount}]: ${reason}`
            : type === "advance_late"
              ? `[طلب إذن تأخير شهري ليوم ${exceptionDate} (${effectiveMinutes} دقيقة من الرصيد - بانتظار موافقة الأدمن)]: ${reason}`
              : type === "early_permission"
                ? `[طلب إذن انصراف مبكر شهري ليوم ${exceptionDate} (${effectiveMinutes} دقيقة من الرصيد - بانتظار موافقة الأدمن)]: ${reason}`
                : type === "unpaid_leave"
                  ? `[إجازة بدون مرتب ${dateRangeLabel} (${leaveDaysVal || 1} يوم)]: ${reason}`
                  : isLeave
                    ? `[إجازة ${dateRangeLabel} (${leaveDaysVal || 1} يوم)]: ${reason}`
                    : reason,
        supportingEvidence,
        requestedAmount: type === "advance_request" ? requestedAmount : null,
        leaveDays: isLeave ? leaveDaysVal || 1 : null,
      });

      // Strictly approved-only overtime: NEVER extend shift limit or mutate workSessions
      // when submitting a pending overtime request — it takes effect only upon admin approval.
      const isTodayOt = type === "overtime" && !!effectiveMinutes && exceptionDate === todayCairoYmd;

      form.reset();
      setExceptionType("late");
      setAdvanceAmount(500);
      setLeaveDays(1);
      setLeaveStartDate(todayCairoYmd);
      setLeaveEndDate(todayCairoYmd);
      setLateMinsInput(30);
      const dateEl = form.elements.namedItem("exceptionDate") as HTMLInputElement | null;
      if (dateEl) dateEl.value = todayCairoYmd;
      toast.success(
        type === "overtime"
          ? "Overtime request sent (Pending Admin Approval) ⏳"
          : type === "advance_request"
          ? "Advance request sent"
          : type === "advance_late"
          ? "تم إرسال طلب إذن التأخير وتم حجزه في رصيد الأذونات ⏳"
          : type === "early_permission"
          ? "تم إرسال طلب إذن الانصراف المبكر وتم حجزه في رصيد الأذونات ⏳"
          : type === "unpaid_leave"
          ? "تم إرسال طلب الإجازة بدون مرتب ✓"
          : "Request sent to HR",
        {
          description: isPermissionReq
            ? `تم تسجيل وحجز إذن مدته ${effectiveMinutes} دقيقة ليوم ${exceptionDate} من رصيد أذوناتك الشهري (بانتظار اعتماد الأدمن).`
            : isTodayOt
              ? `Request for +${effectiveMinutes}m sent. Overtime is not counted and will only extend today's shift once an admin approves it.`
              : "You'll get a notification here as soon as it's reviewed.",
        },
      );
    } catch {
      toast.error("Couldn't submit your request", { description: "Check your connection and try again." });
    } finally {
      setExceptionSubmitting(false);
    }
  }

  if (!isFirebaseConfigured()) {
    return (
      <div className="p-6">
        <FirebaseSetupWarning />
      </div>
    );
  }

  if (authLoading || !uid || !profile) {
    return <DashboardSkeleton />;
  }

  const firebaseClient = getFirebase();
  if (!firebaseClient) {
    return <DashboardSkeleton />;
  }

  const onShift = shiftMode === "clocked-in" && !!session?.isActive;
  const todayCompletedSession = Boolean(session && !session.isActive && session.date === todayCairoYmd);
  const nowServerMs = getServerNowMs();
  const pendingOvertimeMinutes = resolveTodayPendingOvertimeMinutes(todayCairoYmd, exceptions);
  const allowedMs = computeAllowedShiftMs(hrSettings.standardHours || 8, overtimeMinutes);
  const durationMs = workedMs(session, nowServerMs, allowedMs);

  // Use authoritative shiftLimitAtMs (including HR-POL-2026 early-arrival protection)
  // so clocking in at 09:00 for a 10:00 shift accurately counts down to 18:00 instead of 0m at 17:00.
  const activeUiLifecycle =
    onShift && session
      ? evaluateShiftLifecycle(
          {
            id: session.id,
            date: session.date,
            isActive: true,
            startTimeMs: session.startTime.getTime(),
            segmentStartMs: session.segmentStart.getTime(),
            priorMs: session.priorMs,
            presenceStatus: session.presenceStatus,
            standardHours: session.standardHours ?? hrSettings.standardHours ?? 8,
          },
          {
            nowMs: nowServerMs,
            todayCairoYmd,
            standardHours: hrSettings.standardHours || 8,
            overtimeMinutes,
            policy2026Enabled: hrSettings.policy2026Enabled,
            shiftStartTime: hrSettings.shiftStartTime,
            lateCutoffTime: policyCfg.lateCutoffTime,
          },
        )
      : null;
  const shiftLimitAtMs = activeUiLifecycle?.shiftLimitAtMs ?? nowServerMs + Math.max(0, allowedMs - durationMs);
  const remainingMs = activeUiLifecycle
    ? Math.max(0, activeUiLifecycle.shiftLimitAtMs - nowServerMs)
    : Math.max(0, allowedMs - durationMs);
  const expectedTotalSpanMs =
    onShift && session
      ? Math.max(allowedMs, session.priorMs + Math.max(0, shiftLimitAtMs - session.segmentStart.getTime()))
      : allowedMs;
  const shiftPct =
    onShift && session
      ? Math.min(100, Math.round((Math.max(0, expectedTotalSpanMs - remainingMs) / Math.max(1, expectedTotalSpanMs)) * 100))
      : Math.min(100, Math.round((durationMs / Math.max(1, allowedMs)) * 100));
  const firstClockIn = session?.startTime ?? null;

  // Shared 2h check-in cycle & eligibility status (strictly gated: Confirm button ONLY when due <=10m or idle!)
  const showCheckInStatus = onShift && remainingMs > 15 * 60 * 1000;
  const baselineCheckInMs =
    lastCheckInTimeRef.current > 0
      ? lastCheckInTimeRef.current
      : (session?.lastActiveCheckAtMs || session?.segmentStart.getTime() || nowServerMs);
  const elapsedCheckInMs = Math.max(0, nowServerMs - baselineCheckInMs);
  const msUntilCheckInEnd = Math.max(0, CHECKIN_CYCLE_MS - elapsedCheckInMs);
  const canConfirmCheckInNow =
    showCheckInStatus &&
    (elapsedCheckInMs >= CHECKIN_TRIGGER_MS || isWorkerIdle || session?.presenceStatus === "idle");
  const openManualCheckInModal = () => {
    const secs = Math.max(
      60,
      Math.min(CHECKIN_EARLY_WINDOW_SECONDS, Math.ceil(msUntilCheckInEnd / 1000)),
    );
    checkInModalAutoOpenedRef.current = false;
    setCheckInSecondsRemaining(secs);
    setCheckInModalOpen(true);
  };

  // Real-time HR settings & policy evaluation (strictly in Africa/Cairo)
  const todayYmd = todayCairoYmd;
  const todayHoliday = isDateHoliday(todayYmd, holidays);
  const isTodayWeekend = (hrSettings.weekendDays || [5, 6]).includes(cairoDayOfWeek(todayYmd));
  const latenessInfo = firstClockIn
    ? evaluateWorkerLateness(firstClockIn, hrSettings)
    : {
        isLate: false,
        lateMinutes: 0,
        graceEndTimeStr: formatTimeAmPm(hrSettings.shiftStartTime),
        shiftStartTimeStr: formatTimeAmPm(hrSettings.shiftStartTime),
      };
  const isLate = latenessInfo.isLate;
  const cycleRange = getPayrollCycleRange(new Date(nowServerMs), hrSettings.monthStartDay);

  const cycleAdjustments = adjustments.filter(
    (a) => a.date >= cycleRange.startYmd && a.date <= cycleRange.endYmd,
  );
  const cycleAdvances = cycleAdjustments
    .filter((a) => a.type === "advance" && a.status !== "cancelled")
    .reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
  const pendingCycleAdvances = exceptions
    .filter((x) => {
      const d = String(x.exceptionDate || todayYmd);
      return (
        x.type === "advance_request" &&
        (!x.status || x.status === "pending") &&
        ((d >= cycleRange.startYmd && d <= cycleRange.endYmd) || d.slice(0, 7) === todayYmd.slice(0, 7))
      );
    })
    .reduce((acc, x) => acc + (Number(x.requestedAmount) || 0), 0);
  const cycleAllowances = cycleAdjustments
    .filter((a) => a.type === "allowance" && a.status !== "cancelled")
    .reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
  const approvedCycleOtMins = exceptions
    .filter((x) => {
      const d = String(x.exceptionDate || todayYmd);
      return (
        x.type === "overtime" &&
        x.status === "approved" &&
        ((d >= cycleRange.startYmd && d <= cycleRange.endYmd) || d.slice(0, 7) === todayYmd.slice(0, 7))
      );
    })
    .reduce((acc, x) => acc + (Number(x.lateMinutes) || 0), 0);
  const pendingCycleOtMins = exceptions
    .filter((x) => {
      const d = String(x.exceptionDate || todayYmd);
      return (
        x.type === "overtime" &&
        (!x.status || x.status === "pending") &&
        ((d >= cycleRange.startYmd && d <= cycleRange.endYmd) || d.slice(0, 7) === todayYmd.slice(0, 7))
      );
    })
    .reduce((acc, x) => acc + (Number(x.lateMinutes) || 0), 0);

  // HR-POL-2026 derived values (Time tab card & Exceptions tab)
  const todayRequiredEnd = firstClockIn && cairoYmd(firstClockIn) === todayYmd ? requiredShiftEnd(firstClockIn, policyCfg) : null;
  const hireFromProfile = profile.hireDate || null;
  const hireFallback = !hireFromProfile && profile.createdAt?.toDate ? cairoYmd(profile.createdAt.toDate()) : null;
  const bookedLeave = exceptions
    .filter(
      (x) =>
        (x.type === "annual_leave" || x.type === "emergency_leave") &&
        (!x.status || x.status === "pending" || x.status === "approved"),
    )
    .map((x) => ({
      date: String(x.exceptionDate ?? ""),
      days: effectiveLeaveDaysForRequest(
        {
          exceptionDate: x.exceptionDate ? String(x.exceptionDate) : undefined,
          endDate: x.endDate ? String(x.endDate) : null,
          leaveDays: x.leaveDays != null ? Number(x.leaveDays) : null,
        },
        hrSettings.weekendDays || [5, 6],
        holidays,
      ),
    }))
    .filter((b) => b.days > 0);
  const effectiveHire = hireFromProfile ?? hireFallback ?? todayYmd;
  const leaveAccrual = computeLeaveAccrual(
    effectiveHire,
    new Date(nowServerMs),
    {
      leaveLawType: profile.leaveLawType,
      usedLeave: bookedLeave,
      carriedOverApproved: Number(profile.carriedOverLeaveDays) || 0,
      priorUsedLeaveDays: Number(profile.priorUsedLeaveDays) || 0,
      priorUsedAsOf: priorUsedRecordedOn(profile, hrSettings),
    },
    policyCfg,
  );
  const todayLateEntry = effectiveLedger.find((e) => e.date === todayYmd && e.kind === "late" && e.status === "applied") ?? null;
  const usageBeforeTodayLate = usageFromLedger(
    effectiveLedger.filter((e) => !(e.date === todayYmd && e.kind === "late")),
  );

  const firstName = profile.firstName || "there";

  const unreadAlerts = alerts.filter((a) => !a.isRead).length;
  const unreadChatMessages = chatNotifications.length;
  const pendingRequests = exceptions.filter((x) => !x.status || x.status === "pending").length;

  return (
    <div className="min-h-[100dvh] pb-24 lg:pb-12 bg-[var(--mft-bg)]">
      {/* ── Top Header Bar (Obsidian / Linear Studio Glass) ── */}
      <header className="sticky top-0 z-30 border-b border-zinc-200/85 bg-white/90 backdrop-blur-md dark:border-zinc-800/90 dark:bg-zinc-950/90">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
          {/* Logo & Identity */}
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-red-600 to-rose-700 font-bold text-white shadow-sm shadow-red-600/25">
              M
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-extrabold tracking-tight text-zinc-950 dark:text-white">
                  MFT Monkeys
                </span>
                <span className="hidden sm:inline-block rounded-md border border-zinc-200/90 bg-zinc-100/80 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-600 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-300">
                  {profile.department || "Operations"}
                </span>
                {todayHoliday && (
                  <span className="hidden md:inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/60 dark:text-emerald-300">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    Holiday: {todayHoliday.name}
                  </span>
                )}
              </div>
              <p className="truncate text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                {profile.firstName ? `${profile.firstName} ${profile.lastName ?? ""}` : profile.email}
              </p>
            </div>
          </div>

          {/* Center: Live Shift Status Pill (or Urgent Due Check-In Quick Action) */}
          {onShift ? (
            <div className="hidden md:flex items-center gap-2">
              {canConfirmCheckInNow ? (
                <button
                  type="button"
                  onClick={openManualCheckInModal}
                  className="inline-flex items-center gap-2 rounded-full border border-red-300 bg-red-50 px-3.5 py-1.5 text-xs font-bold text-red-700 shadow-xs transition-colors hover:bg-red-100 dark:border-red-800 dark:bg-red-950/70 dark:text-red-300 cursor-pointer"
                >
                  <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-75" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-red-600" />
                  </span>
                  <span>2h Check-in Due</span>
                  <span className="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-bold text-white">
                    Confirm
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setTab("time")}
                  title="Open work session"
                  className="flex items-center gap-3 rounded-full border border-emerald-200/90 bg-emerald-50/80 py-1.5 pl-3.5 pr-4 transition-colors hover:bg-emerald-100/80 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:hover:bg-emerald-950/70 cursor-pointer"
                >
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
                  </span>
                  <span className="text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                    On shift ·{" "}
                    <span className="font-mono tabular-nums font-bold text-emerald-700 dark:text-emerald-300">
                      {formatSessionDuration(durationMs)}
                    </span>
                  </span>
                  <span className="h-1.5 w-16 overflow-hidden rounded-full bg-emerald-200/70 dark:bg-emerald-900/60" aria-hidden>
                    <span className="block h-full rounded-full bg-emerald-500 transition-all duration-700" style={{ width: `${shiftPct}%` }} />
                  </span>
                </button>
              )}
            </div>
          ) : todayCompletedSession ? (
            <button
              type="button"
              onClick={() => setTab("time")}
              className="hidden md:flex items-center gap-2 rounded-full border border-emerald-200/90 bg-emerald-50/80 py-1.5 px-3.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100/80 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300 cursor-pointer"
            >
              <span className="inline-flex h-2 w-2 rounded-full bg-emerald-500" />
              <span>Shift completed · <span className="font-mono tabular-nums">{formatHM(durationMs)}</span></span>
            </button>
          ) : (
            <div className="hidden md:flex items-center gap-2 rounded-full border border-amber-200/90 bg-amber-50/90 py-1 pl-3 pr-1 dark:border-amber-900/60 dark:bg-amber-950/40">
              <span className="inline-flex h-2 w-2 rounded-full bg-amber-500" />
              <span className="text-xs font-medium text-amber-800 dark:text-amber-200">
                Not clocked in
              </span>
              <button
                type="button"
                onClick={() => setShowShiftChoiceModal(true)}
                disabled={shiftBusy}
                className="ml-1 inline-flex items-center gap-1 rounded-full bg-emerald-600 px-3 py-1 text-[11px] font-bold text-white shadow-sm transition-colors hover:bg-emerald-500 disabled:opacity-60 cursor-pointer"
              >
                <Icon d={ICON.play} className="h-3.5 w-3.5" /> {shiftBusy ? "Starting…" : "Clock in"}
              </button>
            </div>
          )}

          {/* Right actions */}
          <div className="flex items-center gap-1.5">
            {/* Quick Clock In / Shift Status on mobile */}
            {!onShift && !todayCompletedSession && (
              <button
                type="button"
                onClick={() => setShowShiftChoiceModal(true)}
                disabled={shiftBusy}
                className="md:hidden inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-2.5 py-1.5 text-xs font-bold text-white shadow-sm hover:bg-emerald-500 disabled:opacity-60 transition-colors cursor-pointer"
              >
                <Icon d={ICON.play} className="h-3.5 w-3.5" /> Clock in
              </button>
            )}
            {!onShift && todayCompletedSession && (
              <button
                type="button"
                onClick={() => setTab("time")}
                className="md:hidden inline-flex items-center gap-1 rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 font-mono text-xs font-bold tabular-nums text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300 cursor-pointer"
              >
                <Icon d={ICON.check} className="h-3.5 w-3.5" />
                {formatHM(durationMs)}
              </button>
            )}
            {onShift && (
              <button
                type="button"
                onClick={canConfirmCheckInNow ? openManualCheckInModal : () => setTab("time")}
                className={`md:hidden inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 font-mono text-xs font-bold tabular-nums cursor-pointer ${
                  canConfirmCheckInNow
                    ? "border-red-300 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/60 dark:text-red-300"
                    : "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full animate-pulse ${canConfirmCheckInNow ? "bg-red-600" : "bg-emerald-500"}`} />
                {canConfirmCheckInNow ? "Check-in" : formatHM(durationMs)}
              </button>
            )}

            {/* Quick Command Palette Trigger (Ctrl/Cmd + K) */}
            <button
              id="worker-cmdk-trigger"
              type="button"
              onClick={() => setCommandPaletteOpen(true)}
              className="inline-flex h-9 items-center gap-2 rounded-xl border border-zinc-200 bg-zinc-50/90 px-2.5 text-xs font-medium text-zinc-500 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-700/80 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:border-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 cursor-pointer"
              title="Quick Command & Search (Ctrl/Cmd + K)"
              aria-label="Open Quick Command Palette"
            >
              <svg className="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
              <span className="hidden lg:inline">Search…</span>
              <kbd className="hidden sm:inline-block rounded border border-zinc-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-400">
                ⌘K
              </kbd>
            </button>

            {/* Personal AI Assistant (single primary entry point + ⌘K) */}
            {profile?.status === "approved" && (
              <button
                type="button"
                onClick={() => setAiAssistantOpen(true)}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-900 px-2.5 text-xs font-bold text-white hover:bg-red-600 hover:border-red-600 dark:border-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-red-600 dark:hover:text-white transition-colors cursor-pointer"
                title="Open MFT Personal Assistant"
                aria-label="Open MFT Assistant"
              >
                <Icon d={ICON.sparkles} className="h-4 w-4" />
                <span className="hidden sm:inline">AI</span>
              </button>
            )}

            {/* Header Notification Center */}
            <WorkerNotificationCenter
              key={uid}
              db={firebaseClient.db}
              uid={uid}
              workerName={
                profile.firstName
                  ? `${profile.firstName} ${profile.lastName ?? ""}`.trim()
                  : (profile.email ?? "Worker")
              }
              todayCairoYmd={todayYmd}
              nowMs={nowServerMs}
              alerts={alerts}
              chatNotifications={chatNotifications}
              exceptions={exceptions}
              soundOn={soundOn}
              onToggleSound={toggleSound}
              onMarkAlertRead={onMarkRead}
              onMarkAllAlertsRead={onMarkAllRead}
              onMarkChatRead={onMarkChatRead}
              onMarkAllChatsRead={onMarkAllChatsRead}
              onNavigateTab={(nextTab) => setTab(nextTab)}
              onOpenTask={(taskId) => {
                setFocusTaskId(taskId);
                setTab("tasks");
              }}
              openSettingsSignal={notifSettingsSignal}
            />

            {/* Profile shortcut */}
            <button
              type="button"
              onClick={() => setTab("profile")}
              title="Profile, appearance & preferences"
              aria-label="Open Profile & Preferences"
              className={`hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-xl border text-xs font-bold transition-colors cursor-pointer ${
                tab === "profile"
                  ? "border-red-500 bg-red-50 text-red-700 dark:border-red-700 dark:bg-red-950/50 dark:text-red-300"
                  : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-700"
              }`}
            >
              {profile.firstName ? profile.firstName[0].toUpperCase() : "U"}
            </button>

            {/* Sign Out */}
            <button
              type="button"
              onClick={() => void handleLogout()}
              title="Sign out"
              aria-label="Sign out"
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 hover:text-red-600 sm:px-3 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-700 dark:hover:text-red-400 transition-colors cursor-pointer"
            >
              <Icon d={ICON.logout} className="h-4 w-4 sm:hidden" />
              <span className="hidden sm:inline">Sign out</span>
            </button>
          </div>
        </div>

        {/* ── Accessible Desktop Navigation Tablist ── */}
        <div
          role="tablist"
          aria-label="Dashboard sections"
          className="mft-no-scrollbar mx-auto hidden max-w-6xl gap-1 px-4 sm:px-6 lg:flex overflow-x-auto"
        >
          {TABS.map((t, idx) => {
            const isActive = tab === t.id;
            const count =
              t.id === "alerts" ? unreadAlerts : t.id === "tasks" ? taskStats.pending : t.id === "exceptions" ? pendingRequests : 0;
            return (
              <button
                key={t.id}
                id={`worker-tab-${t.id}`}
                ref={(el) => {
                  desktopTabRefs.current[t.id] = el;
                }}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-controls={`worker-tabpanel-${t.id}`}
                tabIndex={isActive ? 0 : -1}
                onClick={() => {
                  setTab(t.id);
                  desktopTabRefs.current[t.id]?.scrollIntoView({ block: "nearest", inline: "nearest" });
                }}
                onKeyDown={(e) => handleDesktopTabKeyDown(e, idx)}
                className={`mft-tab-btn relative flex items-center gap-2 px-4 py-2.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  isActive
                    ? "text-zinc-950 dark:text-white"
                    : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                <Icon d={t.icon} className={isActive ? "h-4 w-4 text-red-600 dark:text-red-400" : "h-4 w-4"} />
                <span>{t.label}</span>
                {t.id === "time" && onShift && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" title="On shift" />}
                {count > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-px font-mono text-[10px] font-bold tabular-nums ${
                      t.id === "alerts"
                        ? "bg-red-600 text-white"
                        : isActive
                          ? "bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300"
                          : "bg-zinc-200/80 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                    }`}
                  >
                    {count}
                  </span>
                )}
                {t.id === "tasks" && unreadChatMessages > 0 && (
                  <span className="h-2 w-2 rounded-full bg-sky-500 animate-pulse" title={`${unreadChatMessages} unread messages`} />
                )}
              </button>
            );
          })}
        </div>
      </header>

      {/* Offline banner */}
      {!online && (
        <div className="sticky top-[57px] z-20 border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-xs font-medium text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200 animate-fade-in" role="status">
          <span className="inline-flex items-center gap-2">
            <Icon d={ICON.wifiOff} className="h-4 w-4" />
            You&apos;re offline. Your shift timer keeps running and will sync when you reconnect.
          </span>
        </div>
      )}
      {/* Account Pending Notice */}
      {profile.status === "pending" && (
        <div className="mx-auto max-w-6xl px-4 pt-4 sm:px-6">
          <div className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
            <Icon d={ICON.time} className="mt-0.5 h-5 w-5 shrink-0" />
            <div>
              <p className="font-semibold">Your account is awaiting approval</p>
              <p className="mt-0.5 text-xs leading-relaxed opacity-90">
                An administrator is reviewing your registration. You can look around, but some task actions are limited until you&apos;re approved.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── Main Content Area ── */}
      <main className="mx-auto max-w-6xl space-y-4 p-4 sm:p-5">
        <div id="worker-pwa-push-banner">
          <PwaPushBanner db={firebaseClient.db} uid={uid} workerName={firstName} />
        </div>

        {/* ── Sleek 1-Line Dismissible Unread HR Notices Strip ── */}
        {unreadAlerts > 0 && !alertsStripDismissed && tab !== "alerts" && (() => {
          const latestUnread = alerts.find((a) => !a.isRead);
          return (
            <div
              role="status"
              className="mft-compact-strip justify-between border-amber-300/90 bg-amber-50/90 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/35 dark:text-amber-100 animate-fade-in"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="shrink-0 text-sm" aria-hidden>📢</span>
                <span className="shrink-0 font-bold text-red-700 dark:text-red-300">
                  {unreadAlerts} unread HR notice{unreadAlerts === 1 ? "" : "s"}
                </span>
                {latestUnread?.title && (
                  <span
                    dir="auto"
                    className="hidden min-w-0 truncate text-xs text-amber-900/85 dark:text-amber-200/85 sm:inline"
                  >
                    · {latestUnread.title}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setTab("alerts")}
                  className="rounded-lg bg-zinc-900 px-2.5 py-1 text-[11px] font-bold text-white transition hover:bg-zinc-800 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
                >
                  Open Alerts
                </button>
                <button
                  type="button"
                  onClick={() => void onMarkAllRead()}
                  disabled={markingAll}
                  className="rounded-lg border border-amber-300 bg-white/90 px-2.5 py-1 text-[11px] font-semibold text-amber-900 transition hover:bg-white disabled:opacity-50 dark:border-amber-800 dark:bg-zinc-900/70 dark:text-amber-200 cursor-pointer"
                >
                  {markingAll ? "Marking…" : "Mark all read"}
                </button>
                <button
                  type="button"
                  onClick={() => setAlertsStripDismissed(true)}
                  aria-label="Dismiss unread notices strip"
                  className="rounded-lg p-1 text-amber-700/70 transition hover:bg-amber-200/60 hover:text-amber-950 dark:text-amber-300/70 dark:hover:bg-amber-900/50 cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>
          );
        })()}

        <div id={`worker-tabpanel-${tab}`} role="tabpanel" aria-labelledby={`worker-tab-${tab}`}>
        {/* TAB: TASKS (home) */}
        {tab === "tasks" && (
          <div className="space-y-4">
            <WorkerTodayHero
              greeting={greetingFor()}
              firstName={firstName}
              nowMs={nowServerMs}
              onShift={onShift}
              todayCompletedSession={todayCompletedSession}
              shiftBusy={shiftBusy}
              durationMs={durationMs}
              remainingMs={remainingMs}
              shiftPct={shiftPct}
              shiftLimitAtMs={shiftLimitAtMs}
              standardHours={hrSettings.standardHours || 8}
              approvedOvertimeMinutes={overtimeMinutes}
              pendingOvertimeMinutes={pendingOvertimeMinutes}
              canConfirmCheckInNow={canConfirmCheckInNow}
              showCheckInStatus={showCheckInStatus}
              msUntilCheckInEnd={msUntilCheckInEnd}
              todayHolidayName={todayHoliday?.name ?? null}
              isTodayWeekend={isTodayWeekend}
              remainingPermCount={Math.max(0, policyCfg.permissionMaxCount - policyUsage.count)}
              maxPermCount={policyCfg.permissionMaxCount}
              remainingPermMinutes={Math.max(0, policyCfg.permissionMaxMinutes - policyUsage.minutes)}
              isApprovedWorker={profile?.status === "approved"}
              stats={{
                dueToday: taskStats.dueToday,
                overdue: taskStats.overdue,
                inReview: taskStats.review,
                activeProjects: taskStats.activeProjects,
                completed: taskStats.completed,
                pending: taskStats.pending,
                total: taskStats.total,
              }}
              onClockIn={() => setShowShiftChoiceModal(true)}
              onClockOut={() => void clockOut()}
              onOpenTimeTab={() => setTab("time")}
              onConfirmCheckIn={openManualCheckInModal}
              onRequestOvertime={() => {
                if (onShift) setIsProactiveOvertimeOpen(true);
                else {
                  setExceptionType("overtime");
                  setTab("exceptions");
                }
              }}
              onRequestPermissionOrLeave={() => {
                setExceptionType("advance_late");
                setTab("exceptions");
              }}
              onLogExpense={() => setTab("expenses")}
              onOpenPushSetup={() => setNotifSettingsSignal((n) => n + 1)}
              onOpenAiAssistant={() => setAiAssistantOpen(true)}
              onOpenCommandPalette={() => setCommandPaletteOpen(true)}
              onKpiClick={(target) => {
                if (target === "due_today") {
                  triggerTasksFilter({ due: "today", status: "all", scope: "assigned-me", resetOthers: true });
                } else if (target === "overdue") {
                  triggerTasksFilter({ due: "overdue", status: "all", scope: "assigned-me", resetOthers: true });
                } else if (target === "in_review") {
                  triggerTasksFilter({ status: "pending-approval", scope: "assigned-me", resetOthers: true });
                } else if (target === "active_projects") {
                  triggerTasksFilter({ projectId: "all", groupByProject: true, status: "all", scope: "assigned-me", resetOthers: true });
                } else if (target === "completed") {
                  triggerTasksFilter({ status: "completed", scope: "assigned-me", resetOthers: true });
                }
              }}
            />

            <div id="worker-tasks-workspace">
              <TasksPanel
                db={firebaseClient.db}
                uid={uid}
                workerName={`${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || uid}
                workerEmail={firebaseClient.auth.currentUser?.email || profile.email}
                workerRole={profile.role}
                focusTaskId={focusTaskId}
                onFocusTaskHandled={() => setFocusTaskId(null)}
                onNewAdminMessage={handleNewAdminMessage}
                onOpenProjectVault={(projectId) => {
                  setVaultFocusProjectId(projectId);
                  setTab("vault");
                }}
                externalFilter={tasksExternalFilter}
                chatNotifications={chatNotifications}
              />
            </div>
          </div>
        )}

        {/* TAB: CLIENT VAULT (Canva, Drive, Strategies, Calendars, References) */}
        {tab === "vault" && (
          <ClientVaultPanel
            db={firebaseClient.db}
            auth={firebaseClient.auth}
            uid={uid}
            workerName={
              `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() ||
              (profile.email ?? "Team Member")
            }
            workerEmail={firebaseClient.auth.currentUser?.email || profile.email || ""}
            workerRole={profile.role}
            isApprovedWorker={
              profile.status === "approved" ||
              isWorkerAdminOrAccountManager({
                email: firebaseClient.auth.currentUser?.email || profile.email,
                role: profile.role,
              })
            }
            initialProjectId={vaultFocusProjectId}
            onInitialProjectConsumed={() => setVaultFocusProjectId(null)}
          />
        )}

        {/* TAB: WORK SESSION / TIME */}
        {tab === "time" && (
          <section className="space-y-4 animate-fade-in" aria-labelledby="time-heading">
            {/* Holiday Protection Banner */}
            {todayHoliday && (
              <div className="rounded-2xl border-2 border-emerald-500 bg-gradient-to-r from-emerald-500/10 via-teal-500/10 to-amber-500/10 p-5 dark:border-emerald-500/40">
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-md shadow-emerald-600/30">
                      <Icon d={ICON.sparkles} className="h-6 w-6" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                          Official Statutory Holiday
                        </span>
                        {todayHoliday.isPaid !== false && (
                          <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                            Paid Day Off 🏖️
                          </span>
                        )}
                      </div>
                      <h3 className="mt-1 text-base font-black text-zinc-900 dark:text-white">
                        🎉 {todayHoliday.name}
                      </h3>
                      <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-300">
                        Attendance penalty shield active today. Working is optional, and any clocked hours count as extra productivity!
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Weekend Rest Day Notice */}
            {!todayHoliday && isTodayWeekend && (
              <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-4 dark:border-blue-900/40 dark:bg-blue-950/20">
                <div className="flex items-center gap-3">
                  <span className="text-xl">☕</span>
                  <div>
                    <h4 className="text-xs font-bold text-blue-900 dark:text-blue-200">
                      Scheduled Weekend Rest Day (
                      {new Date(nowServerMs).toLocaleDateString("en-US", {
                        timeZone: CAIRO_TZ,
                        weekday: "long",
                      })}
                      )
                    </h4>
                    <p className="text-[11px] text-blue-700 dark:text-blue-300">
                      Today is an official weekly company rest day. Working today is optional.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {!onShift ? (
              todayCompletedSession ? (
                <div className="ui-card p-8 text-center relative overflow-hidden">
                  <div className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-emerald-500/10 blur-3xl" />
                  <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-100 text-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-400">
                    <Icon d={ICON.check} className="h-7 w-7" />
                  </div>
                  <h2 id="time-heading" className="mt-4 text-xl font-bold text-zinc-900 dark:text-white">
                    Shift Completed Today · تم إنهاء شيفت اليوم
                  </h2>
                  <p className="mx-auto mt-2 max-w-md text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">
                    You logged <strong className="text-zinc-800 dark:text-zinc-200">{formatHM(durationMs)}</strong> today
                    {firstClockIn ? ` (started ${formatCairoTime(firstClockIn)})` : ""}. Only one regular shift per day is allowed — see you tomorrow!
                  </p>
                  {durationMs > 0 && (
                    <div className="mx-auto mt-5 max-w-sm">
                      <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                        <div className="h-full rounded-full bg-emerald-500 transition-all duration-500" style={{ width: `${shiftPct}%` }} />
                      </div>
                      <p className="mt-1.5 text-[11px] font-medium text-zinc-500">
                        {shiftPct}% of today&apos;s {hrSettings.standardHours || 8}h shift logged
                      </p>
                    </div>
                  )}
                </div>
              ) : (
                <div className="ui-card p-8 text-center relative overflow-hidden">
                  <div className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-amber-500/10 blur-3xl" />
                  <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-100 text-amber-600 dark:bg-amber-950/60 dark:text-amber-400">
                    <Icon d={ICON.time} className="h-7 w-7" />
                  </div>
                  <h2 id="time-heading" className="mt-4 text-xl font-bold text-zinc-900 dark:text-white">
                    You haven&apos;t clocked in yet
                  </h2>
                  <p className="mx-auto mt-2 max-w-md text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">
                    You can browse tasks and notices freely. Clock in when you&apos;re ready to start your {hrSettings.standardHours || 8}-hour shift (one check-in per day).
                  </p>
                  <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                    <button
                      type="button"
                      onClick={() => setShowShiftChoiceModal(true)}
                      disabled={shiftBusy}
                      className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-6 py-3 text-sm font-bold text-white shadow-lg shadow-emerald-600/20 hover:bg-emerald-500 active:scale-95 disabled:opacity-60 transition-all cursor-pointer"
                    >
                      <Icon d={ICON.play} className="h-5 w-5" />
                      {shiftBusy ? "Starting…" : "Clock in & select tasks"}
                    </button>
                  </div>
                </div>
              )
            ) : (
              <div className="ui-card p-8 text-center relative overflow-hidden">
                <div className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-emerald-500/10 blur-3xl" />
                <p id="time-heading" className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                  <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" /> On shift
                </p>
                <div className="mt-3 text-5xl font-black tracking-tight text-zinc-900 dark:text-white font-mono tabular-nums sm:text-6xl">
                  {formatSessionDuration(durationMs)}
                </div>

                {/* Progress toward shift limit */}
                <div className="mx-auto mt-5 max-w-md">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-zinc-500 mb-1.5">
                    <span>{shiftPct}% complete</span>
                    <span>
                      {formatHM(remainingMs)} left
                      {overtimeMinutes > 0 ? ` · incl. +${overtimeMinutes}m approved OT` : ""}
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                    <div
                      className={`h-full rounded-full bg-gradient-to-r transition-all duration-500 ${remainingMs < 15 * 60 * 1000 ? "from-amber-500 to-orange-500" : "from-emerald-500 to-teal-500"}`}
                      style={{ width: `${shiftPct}%` }}
                    />
                  </div>
                </div>

                {/* 2-Hour Check-In Cycle & 10-Minute Early Window Card (only while >15m remain before shift end) */}
                {remainingMs > 15 * 60 * 1000 && (() => {
                  const baselineCheckInMs =
                    lastCheckInTimeRef.current > 0
                      ? lastCheckInTimeRef.current
                      : (session?.segmentStart.getTime() ?? nowServerMs);
                  const elapsedCheckIn = Math.max(0, nowServerMs - baselineCheckInMs);
                  const msUntil2hEnd = Math.max(0, CHECKIN_CYCLE_MS - elapsedCheckIn);
                  const inEarly10mWindow = elapsedCheckIn >= CHECKIN_TRIGGER_MS;
                  const canConfirmNow =
                    inEarly10mWindow || isWorkerIdle || session?.presenceStatus === "idle";
                  return (
                    <div
                      dir="rtl"
                      className={`mx-auto mt-5 max-w-lg rounded-2xl border p-3.5 text-right transition-all ${
                        canConfirmNow
                          ? "border-red-500 bg-red-50/90 dark:border-red-700 dark:bg-red-950/40 animate-pulse"
                          : "border-emerald-200 bg-emerald-50/60 dark:border-emerald-900/50 dark:bg-emerald-950/20"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-xs font-extrabold text-zinc-900 dark:text-white">
                            {canConfirmNow
                              ? "🔔 حان موعد الشيك إن الدوري (آخر ١٠ دقائق في الساعتين)!"
                              : "⏱️ دورة تأكيد الحضور كل ساعتين (مهلة ١٠ دقائق في آخر الساعتين)"}
                          </div>
                          <div className="mt-0.5 text-[11px] text-zinc-600 dark:text-zinc-300">
                            المتبقي على نهاية الساعتين الحاليتين:{" "}
                            <b dir="ltr" className="font-mono text-emerald-700 dark:text-emerald-300">
                              {formatSessionDuration(msUntil2hEnd)}
                            </b>
                          </div>
                        </div>
                        {canConfirmNow ? (
                          <button
                            type="button"
                            onClick={() => {
                              const secs = Math.max(60, Math.min(CHECKIN_EARLY_WINDOW_SECONDS, Math.ceil(msUntil2hEnd / 1000)));
                              checkInModalAutoOpenedRef.current = false;
                              setCheckInSecondsRemaining(secs);
                              setCheckInModalOpen(true);
                            }}
                            className="rounded-xl bg-red-600 px-3.5 py-2 text-xs font-extrabold text-white shadow-sm transition hover:bg-red-700 cursor-pointer"
                          >
                            ✓ تأكيد الشيك إن لساعتين كمان
                          </button>
                        ) : (
                          <span className="rounded-xl border border-emerald-200 bg-white/80 px-3 py-1.5 text-[11px] font-semibold text-emerald-800 dark:border-emerald-900/60 dark:bg-zinc-900/60 dark:text-emerald-300">
                            يفتح التأكيد في آخر ١٠ دقائق
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })()}

                <div className="mt-5 flex flex-wrap items-center justify-center gap-2 text-xs">
                  <span className="inline-flex items-center rounded-full bg-zinc-100 px-3 py-1 font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    Started {firstClockIn ? formatCairoTime(firstClockIn) : "—"}
                  </span>
                  <span className="inline-flex items-center rounded-full bg-zinc-100 px-3 py-1 font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    Ends ~{formatCairoTime(new Date(shiftLimitAtMs))}
                  </span>
                  {overtimeMinutes > 0 && (
                    <span className="inline-flex items-center rounded-full bg-blue-50 px-3 py-1 font-bold text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                      +{overtimeMinutes}m approved OT
                    </span>
                  )}
                  {pendingOvertimeMinutes > 0 && (
                    <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-3 py-1 font-bold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300">
                      ⏳ +{pendingOvertimeMinutes}m OT pending admin approval
                    </span>
                  )}
                </div>

                <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => void clockOut()}
                    disabled={shiftBusy}
                    className="inline-flex items-center gap-2 rounded-xl bg-zinc-900 px-5 py-2.5 text-sm font-semibold text-white hover:bg-zinc-800 active:scale-95 disabled:opacity-60 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 transition-all cursor-pointer"
                  >
                    <Icon d={ICON.stop} /> Clock out
                  </button>
                  <button
                    type="button"
                    onClick={openOvertime}
                    className="inline-flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-5 py-2.5 text-sm font-semibold text-amber-800 hover:bg-amber-100 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-900/60 transition-colors cursor-pointer"
                  >
                    <Icon d={ICON.bolt} /> Request overtime
                  </button>
                </div>
                <p className="mt-3 text-[11px] text-zinc-400">
                  Clocking out ends today&apos;s shift (one shift per day). You&apos;ll stay signed in to view tasks.
                </p>
              </div>
            )}

            {/* Combined Policy, Cycle & Live Sync Summary Card */}
            <div className="ui-card grid grid-cols-1 divide-y divide-zinc-200/80 dark:divide-zinc-800/80 md:grid-cols-2 md:divide-x md:divide-y-0">
              {/* Left: Attendance Policy + Live Sync */}
              <div className="p-4 sm:p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-bold text-zinc-900 dark:text-white">Attendance &amp; Sync</h3>
                    <span className="rounded bg-zinc-100 px-2 py-0.5 text-[10px] font-bold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                      {hrSettings.standardHours}h Shift
                    </span>
                  </div>
                  <span className={`inline-flex items-center gap-1.5 text-[11px] font-semibold ${online ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}`}>
                    <span className={`h-1.5 w-1.5 rounded-full ${online ? "bg-emerald-500" : "bg-amber-500"}`} />
                    {online
                      ? !onShift
                        ? "Online"
                        : lastSyncAt
                          ? `Synced ${lastSyncAt.toLocaleTimeString("en-US", {
                              timeZone: CAIRO_TZ,
                              hour: "2-digit",
                              minute: "2-digit",
                            })}`
                          : "Syncing…"
                      : "Offline — auto-retry"}
                  </span>
                </div>

                <p className="text-xs text-zinc-500 leading-relaxed">
                  Start <strong className="text-zinc-700 dark:text-zinc-200">{formatTimeAmPm(hrSettings.shiftStartTime)}</strong> · Grace <strong className="text-zinc-700 dark:text-zinc-200">{hrSettings.gracePeriodMinutes}m</strong> (until {latenessInfo.graceEndTimeStr}) · Auto-saves every 15s.
                </p>

                {!firstClockIn ? (
                  <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/80 px-3 py-2 text-xs text-zinc-600 dark:border-zinc-800/80 dark:bg-zinc-900/60 dark:text-zinc-300">
                    No check-in recorded yet today.
                  </div>
                ) : isLate ? (
                  <div className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>Checked in after {latenessInfo.graceEndTimeStr} (+{latenessInfo.lateMinutes}m late).</span>
                      {todayLateEntry && (
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            todayLateEntry.covered
                              ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                              : "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300"
                          }`}
                        >
                          {todayLateEntry.covered
                            ? `✓ مغطى بإذن (${todayLateEntry.chargedMinutes} د)`
                            : `💸 خصم من الراتب (${todayLateEntry.fallbackPenaltyDays || 0.25} يوم)`}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      {policyActive && todayLateEntry?.source !== "admin" && (
                        <button
                          type="button"
                          onClick={() => setSmartLateIn({ clockIn: firstClockIn, overwrite: true })}
                          className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-amber-500 cursor-pointer"
                        >
                          🔄 {todayLateEntry ? "تغيير الاختيار (إذن / خصم)" : "اختيار: إذن أم خصم؟"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setExceptionType("late");
                          setTab("exceptions");
                        }}
                        className="font-semibold underline underline-offset-2 cursor-pointer"
                      >
                        Submit excuse →
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-xl border border-emerald-200/90 bg-emerald-50/80 px-3 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/35 dark:text-emerald-300">
                    On time today — checked in at {formatCairoTime(firstClockIn)}.
                  </div>
                )}
              </div>

              {/* Right: Current Payroll Cycle */}
              <div className="p-4 sm:p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Icon d={ICON.calendar} className="h-4 w-4 text-red-600 dark:text-red-400" />
                    <h3 className="text-sm font-bold text-zinc-900 dark:text-white">Current Payroll Cycle</h3>
                  </div>
                  <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[10px] font-bold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    Cutoff: {hrSettings.monthStartDay === 1 ? "1st" : `${hrSettings.monthStartDay}th`}
                  </span>
                </div>
                <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  {cycleRange.label}
                </p>
                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/80 p-2.5 dark:border-zinc-800/80 dark:bg-zinc-900/60">
                    <span className="text-[10px] font-semibold text-zinc-500 uppercase tracking-wider">Advances (سلف)</span>
                    <p className="mt-0.5 font-mono text-sm font-bold text-amber-700 dark:text-amber-400">
                      {cycleAdvances > 0 ? `$${cycleAdvances.toLocaleString()}` : "$0"}
                      {pendingCycleAdvances > 0 && (
                        <span className="block text-[10px] font-semibold text-amber-600">
                          +${pendingCycleAdvances.toLocaleString()} قيد المراجعة
                        </span>
                      )}
                    </p>
                  </div>
                  <div className="rounded-xl border border-zinc-200/70 bg-zinc-50/80 p-2.5 dark:border-zinc-800/80 dark:bg-zinc-900/60">
                    <span className="text-[10px] font-semibold text-zinc-500 uppercase tracking-wider">Allowances (بدلات)</span>
                    <p className="mt-0.5 font-mono text-sm font-bold text-emerald-700 dark:text-emerald-400">
                      {cycleAllowances > 0 ? `+$${cycleAllowances.toLocaleString()}` : "$0"}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Personal 7-Day Working Hours SVG Chart */}
            <WorkerWeeklyHoursCard
              db={firebaseClient.db}
              uid={uid}
              exceptions={exceptions}
              hrSettings={hrSettings}
              todayCairoYmd={todayYmd}
              nowMs={nowServerMs}
              liveToday={
                session
                  ? {
                      isActive: onShift,
                      durationMs,
                      firstClockIn,
                    }
                  : null
              }
            />

            {/* HR-POL-2026 permissions & leave */}
            <PermissionLeaveCard
              cfg={policyCfg}
              policyActive={policyActive}
              effectiveFrom={hrSettings.policy2026EffectiveFrom ?? ""}
              usage={policyUsage}
              ledger={effectiveLedger}
              requiredEnd={todayRequiredEnd}
              now={new Date()}
              hireDate={hireFromProfile ?? hireFallback}
              hireDateIsFallback={!hireFromProfile && !!hireFallback}
              leaveLawType={profile.leaveLawType}
              usedLeave={bookedLeave}
              priorUsedLeaveDays={Number(profile.priorUsedLeaveDays) || 0}
              priorUsedAsOf={priorUsedRecordedOn(profile, hrSettings)}
              carriedOver={Number(profile.carriedOverLeaveDays) || 0}
              cycleLabel={cycleRange.label}
              onRequestLeave={() => {
                setExceptionType("annual_leave");
                setTab("exceptions");
              }}
              onRequestUnpaidLeave={() => {
                setExceptionType("unpaid_leave");
                setTab("exceptions");
              }}
              onRequestAdvanceLate={() => {
                setExceptionType("advance_late");
                setTab("exceptions");
              }}
              onRequestEarlyPermission={() => {
                setExceptionType("early_permission");
                setTab("exceptions");
              }}
              onRequestOvertime={() => {
                setExceptionType("overtime");
                setTab("exceptions");
              }}
              onOpenExpenses={() => setTab("expenses")}
            />
          </section>
        )}

        {/* TAB: HR ALERTS */}
        {tab === "alerts" && (
          <section className="space-y-4 animate-fade-in" aria-labelledby="alerts-heading">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 id="alerts-heading" className="text-xl font-bold text-zinc-900 dark:text-white">HR Notifications &amp; Alerts</h2>
                <p className="text-xs text-zinc-500">Announcements, schedule notices, and penalty adjustments sent by admin. Updates appear live.</p>
              </div>
              {unreadAlerts > 0 && (
                <div className="flex items-center gap-2">
                  <span className="rounded-full bg-red-100 px-3 py-1 text-xs font-semibold text-red-700 dark:bg-red-950/60 dark:text-red-400">
                    {unreadAlerts} unread
                  </span>
                  <button
                    type="button"
                    onClick={() => void onMarkAllRead()}
                    disabled={markingAll}
                    className="brutal-btn-outline"
                  >
                    <Icon d={ICON.check} className="h-3.5 w-3.5" />
                    {markingAll ? "Updating…" : "Mark all as read"}
                  </button>
                </div>
              )}
            </div>

            {alertsLoading ? (
              <div className="space-y-3">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="h-24 rounded-xl mft-skeleton" />
                ))}
              </div>
            ) : alerts.length === 0 ? (
              <div className="ui-card flex flex-col items-center justify-center p-12 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-zinc-100 text-zinc-400 dark:bg-zinc-800">
                  <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                  </svg>
                </div>
                <h3 className="mt-3 text-sm font-semibold text-zinc-900 dark:text-white">No notifications</h3>
                <p className="mt-1 text-xs text-zinc-500">You are all caught up with administrative updates.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {alerts.map((a) => {
                  const meta = classifyAlert(a);
                  const isTaskAlert = meta.kind === "task";
                  const b = alertBadgeClass(isTaskAlert ? "task_assigned" : a.type);
                  const assigner = resolveAlertAssignerName(a, isTaskAlert);
                  return (
                    <div
                      key={a.id}
                      className={`ui-card p-5 transition-all ${
                        !a.isRead ? "ring-2 ring-red-500/20 bg-red-50/20 dark:bg-red-950/10" : ""
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`rounded-md border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${b.cls}`}>
                            {b.label}
                          </span>
                          {assigner && (
                            <span className="inline-flex items-center gap-1 rounded-md border border-sky-200/90 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                              <span className="h-1.5 w-1.5 rounded-full bg-sky-500 dark:bg-sky-400" aria-hidden />
                              <span>Assigned by {assigner}</span>
                            </span>
                          )}
                          {a.priority && (
                            <span className="text-[10px] font-semibold text-zinc-500 uppercase tracking-wide">
                              · {a.priority}
                            </span>
                          )}
                        </div>
                        <span className="text-xs text-zinc-400">
                          {alertRelativeTime(a.sentAt ?? a.createdAt)}
                        </span>
                      </div>

                      <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        {a.title || (isTaskAlert ? "Task Update" : "HR Notice")}
                      </h3>
                      <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed whitespace-pre-wrap">
                        {a.message}
                      </p>

                      {a.hasPenalty && (
                        <div className="mt-3 inline-block rounded-md bg-violet-50 px-2.5 py-1 text-xs font-semibold text-violet-700 dark:bg-violet-950/60 dark:text-violet-300">
                          {Number(a.penaltyApplied) > 0 ? `Deduction: -${a.penaltyApplied} day(s)` : `Bonus: +${Math.abs(Number(a.penaltyApplied))} day(s)`}
                        </div>
                      )}

                      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-3 dark:border-zinc-800 text-xs text-zinc-500">
                        <span>
                          {assigner
                            ? `Assigned by: ${assigner}`
                            : `From: ${String(a.sentBy || "HR Administration")}`}
                        </span>
                        <div className="flex items-center gap-2">
                          {meta.taskId && (
                            <button
                              type="button"
                              onClick={() => {
                                setFocusTaskId(meta.taskId!);
                                setTab("tasks");
                              }}
                              className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-700 hover:bg-sky-100 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25 transition-colors cursor-pointer"
                            >
                              Open task →
                            </button>
                          )}
                          {!a.isRead && (
                            <button
                              type="button"
                              onClick={() => void onMarkRead(a.id)}
                              className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 transition-colors cursor-pointer"
                            >
                              Mark as read
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* TAB: EXCEPTIONS */}
        {tab === "exceptions" && (
          <section className="space-y-4 animate-fade-in" aria-labelledby="ex-head">
            <div>
              <h2 id="ex-head" className="text-xl font-bold text-zinc-900 dark:text-white">Requests &amp; Permissions (الطلبات والأذونات)</h2>
              <p className="text-xs text-zinc-500">
                Submit advance late permissions for a specific day, unpaid leave, annual leave, overtime, or late arrival excuses.
              </p>
            </div>

            {/* Collapsible Policy Quotas Strip */}
            {(() => {
              const permRemStrip = remainingQuota(policyUsage, policyCfg);
              return (
                <div className="overflow-hidden rounded-2xl border border-zinc-200/80 bg-white shadow-xs dark:border-zinc-800/80 dark:bg-zinc-900">
                  <button
                    type="button"
                    aria-expanded={requestsQuotasExpanded}
                    onClick={() => setRequestsQuotasExpanded((v) => !v)}
                    className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-left text-xs transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-800/50 cursor-pointer"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-zinc-900 dark:text-white">Policy Quotas</span>
                      <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 tabular-nums dark:bg-indigo-950/50 dark:text-indigo-300">
                        Permissions: {permRemStrip.count}/{policyCfg.permissionMaxCount} ({permRemStrip.minutes}m left)
                      </span>
                      <span className="rounded-md bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-700 tabular-nums dark:bg-sky-950/50 dark:text-sky-300">
                        Annual Leave: {leaveAccrual.requestableDays}d
                      </span>
                    </div>
                    <span className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                      {requestsQuotasExpanded ? "Hide details ▴" : "Full policy & ledger ▾"}
                    </span>
                  </button>
                  {requestsQuotasExpanded && (
                    <div className="border-t border-zinc-200/80 p-3 dark:border-zinc-800/80">
                      <PermissionLeaveCard
                        cfg={policyCfg}
                        policyActive={policyActive}
                        effectiveFrom={hrSettings.policy2026EffectiveFrom ?? ""}
                        usage={policyUsage}
                        ledger={effectiveLedger}
                        requiredEnd={todayRequiredEnd}
                        now={new Date()}
                        hireDate={hireFromProfile ?? hireFallback}
                        hireDateIsFallback={!hireFromProfile && !!hireFallback}
                        leaveLawType={profile.leaveLawType}
                        usedLeave={bookedLeave}
                        priorUsedLeaveDays={Number(profile.priorUsedLeaveDays) || 0}
                        priorUsedAsOf={priorUsedRecordedOn(profile, hrSettings)}
                        carriedOver={Number(profile.carriedOverLeaveDays) || 0}
                        cycleLabel={cycleRange.label}
                        onRequestLeave={() => setExceptionType("annual_leave")}
                        onRequestUnpaidLeave={() => setExceptionType("unpaid_leave")}
                        onRequestAdvanceLate={() => setExceptionType("advance_late")}
                        onRequestEarlyPermission={() => setExceptionType("early_permission")}
                        onRequestOvertime={() => setExceptionType("overtime")}
                        onOpenExpenses={() => setTab("expenses")}
                      />
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {/* Form */}
              <div className="ui-card p-6">
                {(() => {
                  const permRemTop = remainingQuota(policyUsage, policyCfg);
                  const hasPermBalance = permRemTop.count > 0 && permRemTop.minutes >= policyCfg.permissionMinMinutes;
                  return (
                    <div className="mb-4 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-zinc-900 dark:text-white">New request</h3>
                      </div>
                      <div dir="rtl" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div
                          className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs font-extrabold ${
                            hasPermBalance
                              ? "border-indigo-300 bg-indigo-50/80 text-indigo-950 dark:border-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-200"
                              : "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200"
                          }`}
                        >
                          <span>⏱️ رصيد الأذونات المتاح (تأخير/مبكر):</span>
                          <span className="rounded-lg bg-white px-2 py-0.5 font-mono text-xs font-black shadow-2xs dark:bg-zinc-900">
                            {toArabicDigits(permRemTop.count)}/{toArabicDigits(policyCfg.permissionMaxCount)} أذونات ·{" "}
                            {toArabicDigits(permRemTop.minutes)} د
                          </span>
                        </div>
                        <div
                          className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs font-extrabold ${
                            leaveAccrual.requestableDays > 0 && leaveAccrual.phase !== "probation"
                              ? "border-sky-300 bg-sky-50/80 text-sky-950 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-200"
                              : "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
                          }`}
                        >
                          <span>🌴 رصيد الإجازات السنوية المتاح:</span>
                          <span className="rounded-lg bg-white px-2 py-0.5 font-mono text-xs font-black shadow-2xs dark:bg-zinc-900">
                            {toArabicDigits(leaveAccrual.requestableDays)} يوم ({leavePhaseLabelAr(leaveAccrual)})
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })()}
                <form onSubmit={(e) => void onExceptionSubmit(e)} className="space-y-4">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1.5" htmlFor="exceptionType">
                      Request type *
                    </label>
                    <input type="hidden" id="exceptionType" name="exceptionType" value={exceptionType} />
                    {(() => {
                      const permRemBtn = remainingQuota(policyUsage, policyCfg);
                      return (
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2" role="radiogroup" aria-label="Request type">
                          {([
                            [
                              "advance_late",
                              `إذن تأخير شهري (${toArabicDigits(permRemBtn.count)} إذن / ${toArabicDigits(permRemBtn.minutes)} د)`,
                              ICON.time,
                            ],
                            [
                              "early_permission",
                              `إذن انصراف مبكر (${toArabicDigits(permRemBtn.count)} إذن / ${toArabicDigits(permRemBtn.minutes)} د)`,
                              ICON.time,
                            ],
                            ["unpaid_leave", "Unpaid Leave (إجازة بدون مرتب)", ICON.calendar],
                            ["late", "Late Excuse (استثناء تأخير)", ICON.time],
                            ["absent", "Absence Excuse (عذر غياب)", ICON.exceptions],
                            ["overtime", "Overtime (إضافي)", ICON.bolt],
                            [
                              "annual_leave",
                              `Annual Leave (إجازة سنوية — رصيدك: ${toArabicDigits(leaveAccrual.requestableDays)} يوم)`,
                              ICON.calendar,
                            ],
                            ["sick_leave", "Sick Leave (مرضية)", ICON.shield],
                            [
                              "emergency_leave",
                              `Emergency (إجازة عارضة — رصيدك: ${toArabicDigits(leaveAccrual.requestableDays)} يوم)`,
                              ICON.sparkles,
                            ],
                            ["advance_request", "Salary Advance (سلفة)", ICON.cash],
                          ] as const).map(([val, label, icon]) => (
                            <button
                              key={val}
                              type="button"
                              role="radio"
                              aria-checked={exceptionType === val}
                              onClick={() => {
                                setExceptionType(val);
                                if (["annual_leave", "unpaid_leave", "sick_leave", "emergency_leave"].includes(val)) {
                                  const wknd = hrSettings.weekendDays || [5, 6];
                                  const curSum = countWorkingLeaveDaysInRange(
                                    leaveStartDate,
                                    leaveEndDate || leaveStartDate,
                                    wknd,
                                    holidays,
                                  );
                                  if (curSum.workingDays === 0) {
                                    const nextWorkDay = addWorkingLeaveDaysYmd(leaveStartDate || todayYmd, 1, wknd, holidays);
                                    setLeaveStartDate(nextWorkDay);
                                    setLeaveEndDate(nextWorkDay);
                                    setLeaveDays(1);
                                  } else if (leaveEndDate > leaveStartDate) {
                                    setLeaveDays(curSum.workingDays);
                                  }
                                }
                              }}
                              className={`flex items-center gap-2 rounded-xl border p-2.5 text-xs font-semibold transition-all cursor-pointer ${
                                exceptionType === val
                                  ? "border-red-500 bg-red-50 text-red-700 ring-2 ring-red-500/15 dark:border-red-500 dark:bg-red-950/40 dark:text-red-300 font-bold"
                                  : "border-zinc-200 text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                              } ${val === "advance_request" ? "col-span-2 sm:col-span-3 border-amber-300 bg-amber-50/40 text-amber-900 dark:border-amber-800 dark:bg-amber-950/20 dark:text-amber-200" : ""}`}
                            >
                              <Icon d={icon} className="h-4 w-4 shrink-0" />
                              <span className="truncate">{label}</span>
                            </button>
                          ))}
                        </div>
                      );
                    })()}
                  </div>

                  {(exceptionType === "advance_late" || exceptionType === "early_permission") && (() => {
                    const permRem = remainingQuota(policyUsage, policyCfg);
                    const dailyCtx = getDailyPermissionCtx(permTargetDate, exceptionType);
                    const permVerdict = validatePermissionRequest(lateMinsInput, policyUsage, policyCfg, dailyCtx);
                    const maxAllowedNow = Math.max(
                      1,
                      Math.min(
                        policyCfg.permissionMaxSingleMinutes,
                        permVerdict.remainingDailyMinutes || policyCfg.permissionMaxSingleMinutes,
                        permRem.minutes || policyCfg.permissionMaxSingleMinutes,
                      ),
                    );
                    const durationOptions: { mins: number; label: string }[] = [
                      { mins: 30, label: "30 د (نصف ساعة)" },
                      { mins: 45, label: "45 د" },
                      { mins: 60, label: "60 د (ساعة)" },
                      { mins: 75, label: "75 د (ساعة وربع)" },
                      { mins: 90, label: "90 د (ساعة ونصف)" },
                      { mins: 105, label: "105 د" },
                      { mins: 120, label: "120 د (ساعتان - الحد الأقصى)" },
                    ];
                    return (
                      <div dir="rtl" className="space-y-3 rounded-2xl border border-indigo-200 bg-indigo-50/50 p-4 dark:border-indigo-900/60 dark:bg-indigo-950/25">
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-200/70 pb-2.5 dark:border-indigo-800/60">
                          <div>
                            <h4 className="text-xs font-extrabold text-indigo-950 dark:text-indigo-200">
                              ⏱️ {exceptionType === "advance_late" ? "طلب إذن تأخير من الرصيد الشهري" : "طلب إذن انصراف مبكر من الرصيد الشهري"}
                            </h4>
                            <p className="text-[11px] text-indigo-800/80 dark:text-indigo-300/80">
                              اختر مدة الإذن المطلوبة حسب رصيد أذوناتك المتاح (يتطلب موافقة الأدمن لاعتماده)
                            </p>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            <div className="rounded-xl bg-white px-3 py-1.5 text-[11px] font-bold text-indigo-900 shadow-sm dark:bg-zinc-900 dark:text-indigo-200">
                              المتبقي شهرياً: {toArabicDigits(permRem.count)} من {toArabicDigits(policyCfg.permissionMaxCount)} أذونات ·{" "}
                              {toArabicDigits(permRem.minutes)} من {toArabicDigits(policyCfg.permissionMaxMinutes)} د
                            </div>
                            <div
                              className={`rounded-xl px-3 py-1.5 text-[11px] font-bold shadow-sm ${
                                permVerdict.remainingDailyMinutes > 0 && !dailyCtx.sameKindAlreadyBooked
                                  ? "bg-white text-emerald-900 dark:bg-zinc-900 dark:text-emerald-300"
                                  : "bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300"
                              }`}
                            >
                              المتاح في يوم {permTargetDate}: {toArabicDigits(permVerdict.remainingDailyMinutes)} من {toArabicDigits(policyCfg.permissionMaxSingleMinutes)} د
                            </div>
                          </div>
                        </div>

                        {/* Policy Rules Box */}
                        <ul className="space-y-1 rounded-xl bg-white/80 p-3 text-[11px] leading-5 text-zinc-700 dark:bg-zinc-900/70 dark:text-zinc-300">
                          <li>• <b>أهلية التقديم:</b> الأذونات الشهرية متاحة لجميع الموظفين بشكل طبيعي بدءاً من الشهر الأول (بما في ذلك أول 6 أشهر).</li>
                          <li>• <b>الحد الأقصى الشهري:</b> 4 أذونات في الشهر فقط، بإجمالي لا يتجاوز 4 ساعات (240 دقيقة) شهرياً.</li>
                          <li>• <b>الحد الأقصى اليومي وللإذن الواحد:</b> الحد الأدنى للإذن الواحد 30 دقيقة، والحد الأقصى ساعتان (120 دقيقة) كإجمالي في اليوم الواحد.</li>
                          <li>• <b>احتساب تأخير البصمة (قاعدة الدقيقة الأولى):</b> أي تأخير ولو بدقيقة واحدة (مثل 11:01 بدلاً من 11:00) يُحتسب بحد أدنى نصف ساعة (30 دقيقة) وتُخصم من رصيد الساعات المتاح.</li>
                          <li>• <b>موافقة الإدارة:</b> يُحجز الإذن من رصيدك فور إرساله، ويُعتمد رسمياً بعد موافقة الأدمن (إذا رُفض يعود الرصيد تلقائياً).</li>
                        </ul>

                        {/* Duration Picker Based on Available Balance */}
                        <div>
                          <label className="block text-xs font-bold text-zinc-800 dark:text-zinc-200 mb-1.5" htmlFor="lateMinutes">
                            اختر مدة الإذن المطلوبة (أقصى متاح لليوم: {toArabicDigits(Math.min(permRem.minutes, permVerdict.remainingDailyMinutes))} دقيقة) *
                          </label>
                          <div className="flex flex-wrap gap-1.5">
                            {durationOptions.map((opt) => {
                              const allowed = permVerdict.allowedDurations.includes(opt.mins);
                              const active = lateMinsInput === opt.mins;
                              const overDaily = opt.mins > permVerdict.remainingDailyMinutes;
                              return (
                                <button
                                  key={opt.mins}
                                  type="button"
                                  onClick={() => setLateMinsInput(opt.mins)}
                                  className={`rounded-xl border px-3 py-1.5 text-xs font-bold transition-all cursor-pointer ${
                                    active
                                      ? allowed
                                        ? "border-indigo-600 bg-indigo-600 text-white shadow-sm"
                                        : "border-red-600 bg-red-600 text-white shadow-sm"
                                      : allowed
                                        ? "border-indigo-200 bg-white text-indigo-900 hover:bg-indigo-100 dark:border-indigo-800 dark:bg-zinc-900 dark:text-indigo-200"
                                        : "border-red-200 bg-red-50/60 text-red-700 opacity-75 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
                                  }`}
                                >
                                  {opt.label}{" "}
                                  {!allowed
                                    ? dailyCtx.sameKindAlreadyBooked
                                      ? " (مسجل لهذا اليوم)"
                                      : overDaily
                                        ? " (يتجاوز ١٢٠ د باليوم)"
                                        : " (يتجاوز الرصيد)"
                                    : ""}
                                </button>
                              );
                            })}
                          </div>
                          <div className="mt-2 flex items-center gap-2">
                            <input
                              id="lateMinutes"
                              name="lateMinutes"
                              type="number"
                              min={1}
                              max={maxAllowedNow}
                              step={1}
                              value={lateMinsInput}
                              onChange={(e) => setLateMinsInput(Number(e.target.value) || 0)}
                              required
                              className="brutal-input bg-white dark:bg-zinc-900"
                            />
                            <span className="shrink-0 text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                              دقيقة (يُحتسب: {toArabicDigits(permVerdict.chargedMinutes)} د)
                            </span>
                          </div>
                        </div>

                        {/* First-minute rule notice when input is 1..29 mins */}
                        {lateMinsInput > 0 && lateMinsInput < policyCfg.permissionMinMinutes && permVerdict.ok && (
                          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs leading-5 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                            ℹ️ <b>تطبيق قاعدة الدقيقة الأولى:</b> المدة المدخلة ({toArabicDigits(lateMinsInput)} دقيقة) أقل من الحد الأدنى للإذن الواحد (30 دقيقة) — سيتم احتساب <b>{toArabicDigits(permVerdict.chargedMinutes)} دقيقة (نصف ساعة)</b> من رصيد الساعات المتاح عند موافقة الأدمن.
                          </div>
                        )}

                        {/* Explicit Reason Why Worker Cannot Take Permission */}
                        {!permVerdict.ok ? (
                          <div className="rounded-xl border border-red-300 bg-red-50 p-3.5 text-xs leading-6 text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200">
                            <b className="block text-sm text-red-800 dark:text-red-300 mb-0.5">
                              ❌ سبب عدم إمكانية أخذ هذا الإذن:
                            </b>
                            <span>{permVerdict.reasonAr}</span>
                          </div>
                        ) : (
                          <div className="rounded-xl border border-emerald-300 bg-emerald-50/90 p-3 text-xs leading-5 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200">
                            ✓ <b>متاح للطلب ({toArabicDigits(permVerdict.chargedMinutes)} دقيقة):</b> سيتم إرسال الطلب للأدمن للموافقة وحجزه من رصيدك، ويتبقى لك في هذا اليوم{" "}
                            <b>{toArabicDigits(Math.max(0, permVerdict.remainingDailyMinutes - permVerdict.chargedMinutes))} دقيقة</b>، وفي الشهر{" "}
                            <b>{toArabicDigits(Math.max(0, permRem.count - 1))} أذونات</b> و{" "}
                            <b>{toArabicDigits(Math.max(0, permRem.minutes - permVerdict.chargedMinutes))} دقيقة</b>.
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {exceptionType === "late" && (
                    <div className="space-y-2.5">
                      <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="lateMinutes">
                        Estimated Minutes Late (دقائق التأخير الفعلية 1–180) *
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        {[15, 30, 60, 90, 120].map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setLateMinsInput(m)}
                            className={`rounded-lg border px-3 py-1 text-xs font-bold transition-all cursor-pointer ${
                              lateMinsInput === m
                                ? "border-red-600 bg-red-600 text-white"
                                : "border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                            }`}
                          >
                            {m} min ({m} د)
                          </button>
                        ))}
                      </div>
                      <input
                        id="lateMinutes"
                        name="lateMinutes"
                        type="number"
                        min={1}
                        max={180}
                        step={1}
                        value={lateMinsInput}
                        onChange={(e) => setLateMinsInput(Number(e.target.value) || 30)}
                        required
                        className="brutal-input"
                      />
                    </div>
                  )}

                  {exceptionType === "overtime" && (
                    <div className="space-y-2.5">
                      <div dir="rtl" className="rounded-xl border border-amber-200 bg-amber-50/60 p-3 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/25 dark:text-amber-200">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-bold">🌙 رصيد العمل الإضافي المسجل في هذه الدورة:</span>
                          <span className="font-mono font-bold">
                            {toArabicDigits(approvedCycleOtMins)} د معتمد · {toArabicDigits(pendingCycleOtMins)} د قيد المراجعة
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] opacity-85">
                          يُحسب العمل الإضافي المعتمد بمعامل {toArabicDigits(policyCfg.dayOtMultiplier)}x نهاري و{toArabicDigits(policyCfg.nightOtMultiplier)}x ليلي ويُضاف تلقائياً للراتب.
                        </p>
                      </div>
                      <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="lateMinutes">
                        Requested Overtime Minutes (15–360) *
                      </label>
                      <input
                        id="lateMinutes"
                        name="lateMinutes"
                        type="number"
                        min={15}
                        max={360}
                        step={15}
                        defaultValue={60}
                        required
                        className="brutal-input"
                      />
                    </div>
                  )}

                  {exceptionType === "advance_request" && (() => {
                    const monthlySalary = Number(profile.expectedSalary) || 0;
                    const totalBookedAdv = cycleAdvances + pendingCycleAdvances;
                    const remSalary = monthlySalary > 0 ? Math.max(0, monthlySalary - totalBookedAdv) : null;
                    const overSalary = remSalary !== null && advanceAmount > remSalary;
                    return (
                      <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-4 dark:border-amber-900/60 dark:bg-amber-950/30 space-y-3">
                        <div dir="rtl" className="rounded-xl bg-white/80 p-3 text-xs dark:bg-zinc-900/70 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 font-bold text-amber-950 dark:text-amber-200">
                            <span>💰 رصيد السلف في هذه الدورة:</span>
                            <span className="font-mono">
                              معتمد: ${cycleAdvances.toLocaleString()} · معلق: ${pendingCycleAdvances.toLocaleString()}
                              {remSalary !== null ? ` · المتاح من الراتب: $${remSalary.toLocaleString()}` : ""}
                            </span>
                          </div>
                          {overSalary && (
                            <p className="text-red-700 dark:text-red-300 font-bold">
                              ❌ المبلغ المطلوب (${advanceAmount}) يتجاوز المتبقي من راتبك المسجل (${remSalary}) بعد خصم السلف الحالية.
                            </p>
                          )}
                        </div>
                        <div className="flex items-center justify-between">
                          <label className="block text-xs font-bold text-amber-900 dark:text-amber-200" htmlFor="requestedAmount">
                            Requested Advance Amount (EGP / $) *
                          </label>
                          <span className="text-[10px] font-medium text-amber-700 dark:text-amber-400">
                            Deducted from next payroll
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {[200, 500, 1000, 2000].map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setAdvanceAmount(preset)}
                              className={`rounded-lg border px-3 py-1 text-xs font-bold transition-all cursor-pointer ${
                                advanceAmount === preset
                                  ? "border-amber-600 bg-amber-600 text-white shadow-sm"
                                  : "border-amber-300 bg-white text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-zinc-800 dark:text-amber-300"
                              }`}
                            >
                              ${preset}
                            </button>
                          ))}
                        </div>
                        <input
                          id="requestedAmount"
                          name="requestedAmount"
                          type="number"
                          min={50}
                          max={remSalary !== null && remSalary > 0 ? remSalary : undefined}
                          step={50}
                          value={advanceAmount}
                          onChange={(e) => setAdvanceAmount(Number(e.target.value) || 0)}
                          required
                          className="brutal-input bg-white dark:bg-zinc-900"
                          placeholder="Advance amount"
                        />
                      </div>
                    );
                  })()}

                  {["annual_leave", "unpaid_leave", "sick_leave", "emergency_leave"].includes(exceptionType) ? (
                    <div dir="rtl" className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50/60 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                      {(() => {
                        const leaveVerdict = validateLeaveRequest(leaveAccrual, leaveDays);
                        const noPaidLeaveBalance =
                          leaveAccrual.phase === "probation" || leaveAccrual.requestableDays <= 0;
                        const isPaidFromAnnualBalance =
                          exceptionType === "annual_leave" || exceptionType === "emergency_leave";
                        return (
                          <div className="space-y-2.5 rounded-xl border border-sky-200 bg-sky-50/50 p-3.5 text-xs dark:border-sky-900/60 dark:bg-sky-950/25">
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-sky-200/70 pb-2 dark:border-sky-800/60">
                              <span className="font-extrabold text-sky-950 dark:text-sky-200">
                                🌴 رصيد إجازاتك السنوية · {leavePhaseLabelAr(leaveAccrual)}
                              </span>
                              <span className="rounded-lg bg-white px-2.5 py-1 text-[11px] font-bold text-sky-900 shadow-xs dark:bg-zinc-900 dark:text-sky-200">
                                رصيدك المتاح للطلب: {toArabicDigits(leaveAccrual.requestableDays)} يوم (من إجمالي {toArabicDigits(leaveAccrual.balance)} يوم)
                              </span>
                            </div>

                            <ul className="space-y-1 rounded-lg bg-white/80 p-2.5 text-[11px] leading-5 text-zinc-700 dark:bg-zinc-900/70 dark:text-zinc-300">
                              {leaveAccrual.leaveLawType === "legacy_21" ? (
                                <li>• <b>استحقاق السنة الأولى (قانون عمل قديم — ٢١ يوم):</b> بعد إتمام أول ٦ شهور ينزل في رصيدك <b>١٠٫٥ يوم</b>، ثم يزيد بمعدل <b>{toArabicDigits(policyCfg.leaveRateYear2)} يوم شهرياً</b> ليكتمل <b>٢١ يوماً</b> بنهاية أول سنة.</li>
                              ) : (
                                <li>• <b>استحقاق السنة الأولى:</b> بعد إتمام أول ٦ شهور ينزل في رصيدك <b>٧٫٥ يوم</b>، ثم يزيد بمعدل <b>{toArabicDigits(policyCfg.leaveRateYear1)} يوم شهرياً</b> ليكتمل <b>١٥ يوماً</b> بنهاية أول سنة.</li>
                              )}
                              <li>• <b>استحقاق ما بعد السنة الأولى:</b> يرتفع الرصيد إلى <b>٢١ يوماً في السنة (بواقع {toArabicDigits(policyCfg.leaveRateYear2)} يوم شهرياً)</b>، ويُضاف إليه <b>الرصيد المُرحّل قانونياً والمُعتمد من الإدارة</b>.</li>
                            </ul>

                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-[11px]">
                              <div className="rounded-lg bg-white p-2 dark:bg-zinc-900">
                                <div className="font-mono font-bold text-zinc-900 dark:text-white">{toArabicDigits(leaveAccrual.accruedDays)}</div>
                                <div className="text-zinc-500">المستحق ({toArabicDigits(leaveAccrual.monthlyRate)}/ش)</div>
                              </div>
                              <div className="rounded-lg bg-emerald-50 p-2 dark:bg-emerald-950/40">
                                <div className="font-mono font-bold text-emerald-800 dark:text-emerald-300">+{toArabicDigits(leaveAccrual.totalCarryOverDays)}</div>
                                <div className="text-emerald-700 dark:text-emerald-400">مُرحّل ومعتمد</div>
                              </div>
                              <div className="rounded-lg bg-white p-2 dark:bg-zinc-900">
                                <div className="font-mono font-bold text-zinc-900 dark:text-white">{toArabicDigits(leaveAccrual.usedDays)}</div>
                                <div className="text-zinc-500">المستخدم والمعلق</div>
                              </div>
                              <div className="rounded-lg bg-sky-100/70 p-2 dark:bg-sky-950/50">
                                <div className="font-mono font-bold text-sky-900 dark:text-sky-200">{toArabicDigits(leaveAccrual.requestableDays)}</div>
                                <div className="text-sky-800 dark:text-sky-300">المتاح للطلب</div>
                              </div>
                            </div>

                            {leaveAccrual.totalCarryOverDays > 0 && (
                              <p className="text-[11px] text-emerald-800 dark:text-emerald-300">
                                ✓ يشمل رصيدك <b>{toArabicDigits(leaveAccrual.totalCarryOverDays)} يوم</b> رصيد مُرحّل (مُرحّل قانونياً: {toArabicDigits(leaveAccrual.legalCarryOverDays)} يوم + مُعتمد من الإدارة: {toArabicDigits(leaveAccrual.carriedOverApproved)} يوم).
                              </p>
                            )}

                            {isPaidFromAnnualBalance && (
                              leaveAccrual.phase === "probation" ? (
                                <div className="rounded-xl border border-red-300 bg-red-50 p-3 text-xs text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200 space-y-2">
                                  <p className="font-bold">
                                    🚫 لا يمكنك إرسال طلب {exceptionType === "emergency_leave" ? "إجازة عارضة" : "إجازة سنوية"} حالياً (رصيدك المتاح للطلب: ٠ يوم)
                                  </p>
                                  <p>
                                    أنت حاليًا في <strong>فترة الاختبار (حتى {leaveAccrual.probationEndsOn})</strong> — رصيد الإجازات السنوية والعارضة يفتح بعد إتمام أول ٦ شهور. يمكنك طلب <strong>إجازة بدون مرتب</strong> الآن:
                                  </p>
                                  <button
                                    type="button"
                                    onClick={() => setExceptionType("unpaid_leave")}
                                    className="rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-teal-500 cursor-pointer"
                                  >
                                    📅 التبديل إلى طلب إجازة بدون مرتب (Unpaid Leave)
                                  </button>
                                </div>
                              ) : noPaidLeaveBalance ? (
                                <div className="rounded-xl border border-red-300 bg-red-50 p-3 text-xs text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200 space-y-2">
                                  <p className="font-bold">
                                    🚫 لا يمكنك إرسال طلب {exceptionType === "emergency_leave" ? "إجازة عارضة" : "إجازة سنوية"} — رصيدك المتاح حالياً هو ٠ يوم
                                  </p>
                                  <p>
                                    لقد استنفدت كامل رصيد إجازاتك السنوية المستحق حتى الآن ({toArabicDigits(leaveAccrual.accruedDays + leaveAccrual.totalCarryOverDays)} يوم مستحق، تم استخدام/حجز {toArabicDigits(leaveAccrual.usedDays)} يوم). يمكنك التبديل إلى طلب إجازة بدون مرتب:
                                  </p>
                                  <button
                                    type="button"
                                    onClick={() => setExceptionType("unpaid_leave")}
                                    className="rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-teal-500 cursor-pointer"
                                  >
                                    📅 التبديل إلى طلب إجازة بدون مرتب (Unpaid Leave)
                                  </button>
                                </div>
                              ) : !leaveVerdict.ok ? (
                                <div className="rounded-xl border border-red-300 bg-red-50 p-3 text-xs text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200 space-y-2">
                                  <p>
                                    ❌ <b>لا يمكن طلب {toArabicDigits(leaveDays)} يوم:</b> {leaveVerdict.reasonAr}
                                  </p>
                                  {leaveAccrual.requestableDays > 0 && leaveDays > leaveAccrual.requestableDays && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const capped = leaveAccrual.requestableDays;
                                        setLeaveDays(capped);
                                        if (capped >= 1 && leaveStartDate) {
                                          setLeaveEndDate(addDaysYmd(leaveStartDate, Math.ceil(capped) - 1));
                                        }
                                      }}
                                      className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-red-600 cursor-pointer"
                                    >
                                      ✓ ضبط عدد الأيام إلى رصيدك المتاح ({toArabicDigits(leaveAccrual.requestableDays)} يوم)
                                    </button>
                                  )}
                                </div>
                              ) : (
                                <div className="rounded-xl border border-emerald-300 bg-emerald-50/90 p-2.5 text-xs text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200">
                                  ✓ <b>متاح للطلب ({toArabicDigits(leaveDays)} يوم):</b> رصيدك الحالي <b>{toArabicDigits(leaveAccrual.requestableDays)} يوم</b>، ويتبقى في رصيدك بعد الاعتماد <b>{toArabicDigits(Math.round((leaveAccrual.balance - leaveDays) * 100) / 100)} يوم</b>.
                                </div>
                              )
                            )}
                          </div>
                        );
                      })()}

                      {(() => {
                        const isPaidLeaveType =
                          exceptionType === "annual_leave" || exceptionType === "emergency_leave";
                        const disableAnnualInputs =
                          isPaidLeaveType &&
                          (leaveAccrual.phase === "probation" || leaveAccrual.requestableDays <= 0);
                        const wkndDays = hrSettings.weekendDays || [5, 6];
                        const rangeSummary = countWorkingLeaveDaysInRange(
                          leaveStartDate,
                          leaveEndDate || leaveStartDate,
                          wkndDays,
                          holidays,
                        );
                        return (
                          <>
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                              <div>
                                <label className="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="exceptionDate">
                                  📅 تاريخ بداية الإجازة (Start Date) *
                                </label>
                                <input
                                  id="exceptionDate"
                                  name="exceptionDate"
                                  type="date"
                                  required
                                  disabled={disableAnnualInputs}
                                  value={leaveStartDate}
                                  onChange={(e) => {
                                    const nextStart = e.target.value;
                                    setLeaveStartDate(nextStart);
                                    const nextEnd = !leaveEndDate || leaveEndDate < nextStart ? nextStart : leaveEndDate;
                                    setLeaveEndDate(nextEnd);
                                    const sum = countWorkingLeaveDaysInRange(nextStart, nextEnd, wkndDays, holidays);
                                    setLeaveDays(sum.workingDays);
                                  }}
                                  className="brutal-input disabled:opacity-50 disabled:cursor-not-allowed"
                                />
                              </div>
                              <div>
                                <label className="block text-xs font-bold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="endDate">
                                  📅 تاريخ نهاية الإجازة (End Date) *
                                </label>
                                <input
                                  id="endDate"
                                  name="endDate"
                                  type="date"
                                  required
                                  disabled={disableAnnualInputs}
                                  min={leaveStartDate}
                                  value={leaveEndDate}
                                  onChange={(e) => {
                                    const nextEnd = e.target.value;
                                    setLeaveEndDate(nextEnd);
                                    if (nextEnd >= leaveStartDate) {
                                      const sum = countWorkingLeaveDaysInRange(leaveStartDate, nextEnd, wkndDays, holidays);
                                      setLeaveDays(sum.workingDays);
                                    }
                                  }}
                                  className="brutal-input disabled:opacity-50 disabled:cursor-not-allowed"
                                />
                              </div>
                            </div>

                            <div>
                              <div className="flex flex-wrap items-center justify-between gap-1.5 mb-1">
                                <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300" htmlFor="leaveDays">
                                  صافي أيام الإجازة المحتسبة (بدون الجمعة والسبت والإجازات الرسمية)
                                  {isPaidLeaveType
                                    ? ` — الحد الأقصى المتاح لك: ${toArabicDigits(leaveAccrual.requestableDays)} يوم *`
                                    : " *"}
                                </label>
                                {leaveStartDate === leaveEndDate && rangeSummary.workingDays > 0 && !disableAnnualInputs && (
                                  <div className="flex gap-1.5">
                                    {[0.5, 1]
                                      .filter(
                                        (dVal) =>
                                          !isPaidLeaveType || dVal <= leaveAccrual.requestableDays
                                      )
                                      .map((dVal) => (
                                        <button
                                          key={dVal}
                                          type="button"
                                          onClick={() => setLeaveDays(dVal)}
                                          className={`rounded-md border px-2 py-0.5 text-[11px] font-bold cursor-pointer ${
                                            leaveDays === dVal
                                              ? "border-emerald-600 bg-emerald-600 text-white"
                                              : "border-zinc-300 bg-white text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                                          }`}
                                        >
                                          {dVal === 0.5 ? "نصف يوم (0.5)" : "يوم كامل (1)"}
                                        </button>
                                      ))}
                                  </div>
                                )}
                              </div>
                              <input
                                id="leaveDays"
                                name="leaveDays"
                                type="number"
                                min={0}
                                max={
                                  isPaidLeaveType && leaveAccrual.requestableDays > 0
                                    ? leaveAccrual.requestableDays
                                    : 30
                                }
                                step={0.5}
                                disabled={disableAnnualInputs}
                                value={leaveDays}
                                onChange={(e) => {
                                  const val = Math.max(0.5, Number(e.target.value) || 1);
                                  setLeaveDays(val);
                                  if (val >= 1 && leaveStartDate) {
                                    setLeaveEndDate(addWorkingLeaveDaysYmd(leaveStartDate, Math.ceil(val), wkndDays, holidays));
                                  }
                                }}
                                required
                                className="brutal-input disabled:opacity-50 disabled:cursor-not-allowed"
                              />
                              <p className="mt-1 text-[11px] text-zinc-500">
                                الفترة المختارة: من <strong className="font-mono">{leaveStartDate}</strong> إلى <strong className="font-mono">{leaveEndDate}</strong> — صافي المحتسب: <strong>{toArabicDigits(leaveDays)} يوم عمل</strong>.
                              </p>
                              {rangeSummary.excludedDaysCount > 0 && rangeSummary.workingDays > 0 && (
                                <p dir="rtl" className="mt-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-300">
                                  ✅ تم استبعاد <strong>{toArabicDigits(rangeSummary.excludedDaysCount)} يوم</strong> عطلة رسمية (الجمعة والسبت / إجازات رسمية) تلقائياً من الفترة ({toArabicDigits(rangeSummary.totalCalendarDays)} أيام تقويمية ← يُحسب <strong>{toArabicDigits(leaveDays)} يوم</strong> فقط من رصيد الإجازات).
                                </p>
                              )}
                              {rangeSummary.totalCalendarDays > 0 && rangeSummary.workingDays === 0 && (
                                <p dir="rtl" className="mt-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-bold text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                                  ⚠️ جميع الأيام المختارة تقع في العطلة الأسبوعية الرسمية (الجمعة والسبت) أو إجازة رسمية، لذلك لا تُحتسب ولا تُخصم من رصيد الإجازات — اختر أيام عمل فعلية.
                                </p>
                              )}
                            </div>
                          </>
                        );
                      })()}
                    </div>
                  ) : (
                    <div>
                      <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="exceptionDate">
                        {exceptionType === "advance_late" || exceptionType === "early_permission"
                          ? "تاريخ الإذن المطلوب (Target Date for Permission) *"
                          : "Effective Date (التاريخ) *"}
                      </label>
                      <input
                        id="exceptionDate"
                        name="exceptionDate"
                        type="date"
                        required
                        value={permTargetDate}
                        onChange={(e) => setPermTargetDate(e.target.value || todayYmd)}
                        className="brutal-input"
                      />
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="exceptionReason">
                      Detailed Reason *
                    </label>
                    <textarea
                      id="exceptionReason"
                      name="exceptionReason"
                      required
                      rows={3}
                      placeholder={
                        exceptionType === "advance_late"
                          ? "اكتب سبب طلب إذن التأخير والموعد المتوقع لوصولك…"
                          : exceptionType === "early_permission"
                            ? "اكتب سبب طلب إذن الانصراف المبكر…"
                            : exceptionType === "unpaid_leave"
                              ? "اكتب سبب طلب الإجازة بدون مرتب…"
                              : "Explain the reason for this exception request…"
                      }
                      className="brutal-input resize-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="supportingEvidence">
                      Supporting Evidence / Document Link (optional)
                    </label>
                    <input
                      id="supportingEvidence"
                      name="supportingEvidence"
                      type="url"
                      placeholder="https://..."
                      className="brutal-input"
                    />
                  </div>

                  {(() => {
                    const isPerm = exceptionType === "advance_late" || exceptionType === "early_permission";
                    const permCheck = isPerm
                      ? validatePermissionRequest(
                          lateMinsInput,
                          policyUsage,
                          policyCfg,
                          getDailyPermissionCtx(permTargetDate, exceptionType),
                        )
                      : null;
                    const blockedByPerm = isPerm && permCheck && !permCheck.ok;

                    const isAnyLeave = ["annual_leave", "unpaid_leave", "sick_leave", "emergency_leave"].includes(exceptionType);
                    const leaveRangeSum = isAnyLeave
                      ? countWorkingLeaveDaysInRange(
                          leaveStartDate,
                          leaveEndDate || leaveStartDate,
                          hrSettings.weekendDays || [5, 6],
                          holidays,
                        )
                      : null;
                    const blockedByOfficialWeekend = Boolean(isAnyLeave && leaveRangeSum && leaveRangeSum.workingDays <= 0);

                    const isPaidLeave =
                      exceptionType === "annual_leave" || exceptionType === "emergency_leave";
                    const leaveCheck = isPaidLeave
                      ? validateLeaveRequest(leaveAccrual, leaveDays)
                      : null;
                    const blockedByLeave =
                      isPaidLeave &&
                      (leaveAccrual.phase === "probation" ||
                        leaveAccrual.requestableDays <= 0 ||
                        Boolean(leaveCheck && !leaveCheck.ok));

                    const isAdv = exceptionType === "advance_request";
                    const monthlySal = Number(profile.expectedSalary) || 0;
                    const blockedByAdv =
                      isAdv &&
                      monthlySal > 0 &&
                      cycleAdvances + pendingCycleAdvances + advanceAmount > monthlySal;

                    return (
                      <button
                        type="submit"
                        disabled={
                          exceptionSubmitting ||
                          Boolean(blockedByPerm) ||
                          Boolean(blockedByOfficialWeekend) ||
                          Boolean(blockedByLeave) ||
                          Boolean(blockedByAdv)
                        }
                        className="brutal-btn w-full disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {exceptionSubmitting
                          ? "Sending…"
                          : blockedByPerm
                            ? "🚫 لا يمكن إرسال طلب الإذن (راجع السبب والرصيد أعلاه)"
                            : blockedByOfficialWeekend
                              ? "🚫 الأيام المختارة عطلة رسمية (جمعة/سبت) لا تُحسب من الإجازات"
                              : blockedByLeave
                                ? leaveAccrual.requestableDays <= 0 || leaveAccrual.phase === "probation"
                                  ? `🚫 لا يمكن إرسال الطلب (رصيد إجازاتك المتاح: ٠ يوم)`
                                  : `🚫 المطلوب (${toArabicDigits(leaveDays)} يوم) يتجاوز رصيدك المتاح (${toArabicDigits(leaveAccrual.requestableDays)} يوم)`
                                : blockedByAdv
                                  ? "🚫 مبلغ السلفة يتجاوز المتبقي من راتبك المسجل"
                                  : isPerm
                                    ? `إرسال طلب الإذن (${permCheck?.chargedMinutes ?? 30} دقيقة من رصيد الأذونات) لموافقة الأدمن`
                                    : isPaidLeave
                                      ? `إرسال طلب الإجازة (${toArabicDigits(leaveDays)} يوم من رصيدك: ${toArabicDigits(leaveAccrual.requestableDays)} يوم)`
                                      : "Send request to HR"}
                      </button>
                    );
                  })()}
                </form>
              </div>

              {/* History */}
              <div className="ui-card p-6">
                <div className="mb-4 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-zinc-900 dark:text-white">History</h3>
                  {pendingRequests > 0 && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                      {pendingRequests} awaiting review
                    </span>
                  )}
                </div>
                {exceptionsLoading ? (
                  <div className="space-y-3">
                    {[1, 2].map((i) => (
                      <div key={i} className="h-20 rounded-xl mft-skeleton" />
                    ))}
                  </div>
                ) : exceptions.length === 0 ? (
                  <div className="flex flex-col items-center justify-center p-8 text-center">
                    <span className="flex h-10 w-10 items-center justify-center rounded-full bg-zinc-100 text-zinc-400 dark:bg-zinc-800">
                      <Icon d={ICON.exceptions} className="h-5 w-5" />
                    </span>
                    <p className="mt-3 text-sm font-medium text-zinc-700 dark:text-zinc-300">No requests yet</p>
                    <p className="mt-0.5 text-xs text-zinc-500">Requests you send will appear here with their status.</p>
                  </div>
                ) : (
                  <div className="space-y-3 max-h-[480px] overflow-y-auto pr-1">
                    {exceptions.map((ex) => {
                      const isLeaveEx = ["annual_leave", "unpaid_leave", "sick_leave", "emergency_leave"].includes(String(ex.type ?? ""));
                      const startStr = String(ex.exceptionDate ?? "—");
                      const endStr = ex.endDate ? String(ex.endDate) : startStr;
                      return (
                        <div key={ex.id} className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900">
                          <div className="flex items-center justify-between mb-2">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-bold text-zinc-900 dark:text-white uppercase tracking-wider">
                                {exceptionLabel(ex)}
                              </span>
                              {Boolean(ex.requestedAmount) && (
                                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                  ${Number(ex.requestedAmount).toLocaleString()}
                                </span>
                              )}
                            </div>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                                ex.status === "approved"
                                  ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-400"
                                  : ex.status === "rejected"
                                  ? "bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-400"
                                  : "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-400"
                              }`}
                            >
                              {ex.status === "approved" ? "Approved" : ex.status === "rejected" ? "Declined" : "Pending"}
                            </span>
                          </div>
                          <p className="text-xs text-zinc-600 dark:text-zinc-300">
                            <strong className="font-semibold text-zinc-800 dark:text-zinc-200">Reason: </strong>
                            {String(ex.reason ?? "No reason specified")}
                          </p>
                          {Boolean(ex.adminResponse) && (
                            <div className="mt-2 rounded bg-white p-2 text-xs text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 border-l-2 border-red-500">
                              <strong>Admin feedback: </strong>{String(ex.adminResponse)}
                            </div>
                          )}
                          <div dir="rtl" className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-600 dark:text-zinc-300 border-t border-zinc-200/60 dark:border-zinc-800 pt-2.5">
                            <span className="inline-flex items-center gap-1 rounded-md bg-zinc-100 px-2 py-0.5 font-semibold dark:bg-zinc-800">
                              {isLeaveEx
                                ? `📅 الإجازة: من ${startStr} إلى ${endStr}`
                                : `📅 تاريخ الطلب: ${startStr}`}
                            </span>
                            <span className="inline-flex items-center gap-1 rounded-md bg-sky-50 px-2 py-0.5 font-semibold text-sky-800 dark:bg-sky-950/50 dark:text-sky-300">
                              📩 تاريخ تقديم الطلب: <span dir="ltr">{formatSubmittedDateTime(ex.createdAt)}</span>
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </section>
        )}

        {/* TAB: EXPENSES (HR-POL-2026 clause 5) */}
        {tab === "expenses" && (
          <ExpensesPanel
            db={firebaseClient.db}
            worker={{
              uid,
              name: `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || (profile.email ?? "Worker"),
              email: profile.email,
            }}
          />
        )}

        {/* TAB: PROFILE */}
        {tab === "profile" && (
          <section className="space-y-4 animate-fade-in" aria-labelledby="profile-heading">
            <div className="ui-card p-6">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between border-b border-zinc-200 pb-6 dark:border-zinc-800">
                <div className="flex items-center gap-4">
                  <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-br from-red-600 to-red-800 text-2xl font-bold text-white shadow-md shadow-red-900/20">
                    {profile.firstName ? profile.firstName[0].toUpperCase() : "M"}
                  </div>
                  <div>
                    <h2 className="text-xl font-bold text-zinc-900 dark:text-white">
                      {profile.firstName ? `${profile.firstName} ${profile.lastName ?? ""}` : "Worker Profile"}
                    </h2>
                    <p className="text-xs text-zinc-500 mt-0.5">{profile.email}</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-xs font-semibold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                        {formatRole(profile.role)}
                      </span>
                      <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-xs font-semibold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                        {profile.department || "General"}
                      </span>
                      <span className="rounded-md bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
                        {profile.status === "approved" ? "Active Member" : profile.status || "Pending"}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Profile Details Grid */}
              <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                  <p className="text-[11px] font-medium text-zinc-500">Phone</p>
                  <p className="mt-1 text-sm font-semibold text-zinc-900 dark:text-white">{profile.phone || "Not set"}</p>
                </div>

                <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                  <p className="text-[11px] font-medium text-zinc-500">Employment Type</p>
                  <p className="mt-1 text-sm font-semibold text-zinc-900 dark:text-white">{formatWorkType(profile.employmentType)}</p>
                </div>

                <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                  <p className="text-[11px] font-medium text-zinc-500">Experience</p>
                  <p className="mt-1 text-sm font-semibold text-zinc-900 dark:text-white">{profile.experience || "Not set"}</p>
                </div>

                <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                  <p className="text-[11px] font-medium text-zinc-500">Location</p>
                  <p className="mt-1 text-sm font-semibold text-zinc-900 dark:text-white">{profile.government ? `${profile.government}, ${profile.city ?? ""}` : "Not set"}</p>
                </div>

                <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                  <p className="text-[11px] font-medium text-zinc-500">Member Since</p>
                  <p className="mt-1 text-sm font-semibold text-zinc-900 dark:text-white">
                    {profile.createdAt
                      ? toDate(profile.createdAt)?.toLocaleDateString(undefined, { timeZone: CAIRO_TZ })
                      : "—"}
                  </p>
                </div>

                <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
                  <p className="text-[11px] font-medium text-zinc-500">Expected Monthly Salary</p>
                  <div className="mt-1 flex items-center gap-2">
                    {!salaryEdit ? (
                      <>
                        <span className="text-sm font-semibold text-zinc-900 dark:text-white">
                          {profile.expectedSalary != null ? `EGP ${profile.expectedSalary}` : "Not set"}
                        </span>
                        <button
                          type="button"
                          onClick={() => setSalaryEdit(true)}
                          className="text-xs font-semibold text-red-600 hover:text-red-700 cursor-pointer"
                        >
                          Edit
                        </button>
                      </>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          value={salaryVal}
                          onChange={(e) => setSalaryVal(e.target.value)}
                          className="brutal-input w-28 py-1 text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => void saveSalary()}
                          className="rounded bg-red-600 px-2.5 py-1 text-xs font-semibold text-white cursor-pointer"
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() => setSalaryEdit(false)}
                          className="rounded bg-zinc-200 px-2 py-1 text-xs font-semibold text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Skills and Portfolio */}
              <div className="mt-6 space-y-4">
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500 mb-2">Skills &amp; Expertise</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {profile.skills?.length ? (
                      profile.skills.map((s, idx) => (
                        <span key={idx} className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                          {s}
                        </span>
                      ))
                    ) : (
                      <p className="text-xs text-zinc-400">No skills specified.</p>
                    )}
                  </div>
                </div>

                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500 mb-2">Portfolio</h3>
                  {profile.portfolioLink ? (
                    <a
                      href={profile.portfolioLink}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-600 hover:underline"
                    >
                      <span>🔗 {profile.portfolioLink}</span>
                      <span>↗</span>
                    </a>
                  ) : (
                    <p className="text-xs text-zinc-400">No portfolio link provided.</p>
                  )}
                </div>
              </div>
            </div>

            {/* Preferences */}
            <div className="ui-card p-6">
              <h3 className="text-sm font-bold text-zinc-900 dark:text-white">Preferences</h3>
              <p className="mt-0.5 text-xs text-zinc-500">Saved on this device.</p>
              <div className="mt-5 divide-y divide-zinc-100 dark:divide-zinc-800">
                <div className="flex flex-wrap items-center justify-between gap-3 pb-4">
                  <div>
                    <p className="text-sm font-medium text-zinc-800 dark:text-zinc-200">Appearance</p>
                    <p className="text-xs text-zinc-500">Choose light, dark, or follow your device.</p>
                  </div>
                  <div className="grid grid-cols-3 gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-800" role="radiogroup" aria-label="Theme">
                    {([
                      ["light", "Light", ICON.sun],
                      ["dark", "Dark", ICON.moon],
                      ["system", "Auto", ICON.monitor],
                    ] as [Theme, string, string][]).map(([key, label, icon]) => (
                      <button
                        key={key}
                        type="button"
                        role="radio"
                        aria-checked={theme === key}
                        onClick={() => setTheme(key)}
                        className={`flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                          theme === key
                            ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-950 dark:text-white"
                            : "text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
                        }`}
                      >
                        <Icon d={icon} className="h-3.5 w-3.5" /> {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
                  <div>
                    <p className="text-sm font-medium text-zinc-800 dark:text-zinc-200">Notification sound</p>
                    <p className="text-xs text-zinc-500">Chime for new tasks, messages, alerts, and shift reminders.</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => playTerminalBeep({ force: true })}
                      className="brutal-btn-outline"
                    >
                      <Icon d={ICON.sound} className="h-3.5 w-3.5" /> Test
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={soundOn}
                      aria-label="Notification sound"
                      onClick={toggleSound}
                      className={`relative h-6 w-11 rounded-full transition-colors cursor-pointer ${soundOn ? "bg-red-600" : "bg-zinc-300 dark:bg-zinc-700"}`}
                    >
                      <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${soundOn ? "left-[22px]" : "left-0.5"}`} />
                    </button>
                  </div>
                </div>
                {MARKETING && (
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
                    <div>
                      <p className="text-sm font-medium text-zinc-800 dark:text-zinc-200">Company Website</p>
                      <p className="text-xs text-zinc-500">Visit the public MFT marketing website.</p>
                    </div>
                    <Link
                      href={MARKETING}
                      className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 transition-colors"
                    >
                      <span>Open Website ↗</span>
                    </Link>
                  </div>
                )}
              </div>
            </div>
          </section>
        )}
        </div>
      </main>

      {/* ── MODAL: Session Start Mode Choice & Task Selection ── */}
      {showShiftChoiceModal && !todayCompletedSession && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in"
          role="dialog"
          aria-modal="true"
          aria-labelledby="shift-choice-title"
        >
          <div
            dir="rtl"
            className="w-full max-w-xl overflow-hidden rounded-2xl border-2 border-zinc-900 bg-white p-6 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900 animate-scale-in text-right"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                  🟢 بدء يوم العمل وتحديد المهام
                </span>
                <h2 id="shift-choice-title" className="mt-1.5 text-xl font-extrabold tracking-tight text-zinc-900 dark:text-white">
                  أهلاً بك يا {firstName}! اختر المهام التي ستعمل عليها اليوم
                </h2>
                <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                  حدد المهام التي ستشتغل عليها في هذا الشيفت، وبمجرد الضغط على (ابدأ الشيفت الآن) سيتم إرسال إشعار فوري للإدارة (يُسمح بتسجيل حضور واحد فقط في اليوم).
                </p>
              </div>
            </div>

            {/* Task Selection List */}
            <div className="mt-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-extrabold text-zinc-800 dark:text-zinc-200">
                  📋 المهام المسندة إليك ({myActiveTasks.length}):
                </label>
                {myActiveTasks.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedShiftTaskIds.length === myActiveTasks.length) {
                        setSelectedShiftTaskIds([]);
                      } else {
                        setSelectedShiftTaskIds(myActiveTasks.map((t) => t.id));
                      }
                    }}
                    className="text-[11px] font-bold text-emerald-600 hover:underline cursor-pointer"
                  >
                    {selectedShiftTaskIds.length === myActiveTasks.length ? "إلغاء تحديد الكل" : "تحديد كل المهام"}
                  </button>
                )}
              </div>

              {myActiveTasks.length > 0 ? (
                <div className="max-h-52 space-y-1.5 overflow-y-auto rounded-xl border border-zinc-200 bg-zinc-50/70 p-2.5 dark:border-zinc-800 dark:bg-zinc-950/50">
                  {myActiveTasks.map((t) => {
                    const checked = selectedShiftTaskIds.includes(t.id);
                    return (
                      <label
                        key={t.id}
                        className={`flex items-start gap-2.5 rounded-xl border p-2.5 text-xs transition cursor-pointer ${
                          checked
                            ? "border-emerald-500 bg-emerald-50/90 dark:border-emerald-600 dark:bg-emerald-950/40"
                            : "border-zinc-200 bg-white hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleShiftTaskSelection(t.id)}
                          className="mt-0.5 h-4 w-4 rounded accent-emerald-600 cursor-pointer"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {t.projectName && (
                              <span className="rounded bg-zinc-900 px-1.5 py-0.5 text-[10px] font-bold text-white dark:bg-zinc-700">
                                {t.projectName}
                              </span>
                            )}
                            <span className="font-bold text-zinc-900 dark:text-white">{t.title}</span>
                          </div>
                          <span className="text-[10px] text-zinc-500">
                            الحالة: {t.status === "in-progress" ? "قيد التنفيذ" : "مسندة"} · الأولوية: {t.priority || "medium"}
                          </span>
                        </div>
                      </label>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-zinc-300 bg-zinc-50 p-3 text-xs text-zinc-500 dark:border-zinc-700 dark:bg-zinc-800/40">
                  لا توجد مهام مسندة في القائمة حالياً — يمكنك كتابة المهمة التي ستعمل عليها في الحقل بالأسفل والبدء فوراً.
                </div>
              )}

              <div>
                <label className="block text-[11px] font-bold text-zinc-600 dark:text-zinc-400 mb-1">
                  مهمة إضافية أو ملاحظة للأدمن والأكونت مانجر (اختياري):
                </label>
                <input
                  type="text"
                  value={shiftTaskNote}
                  onChange={(e) => setShiftTaskNote(e.target.value)}
                  placeholder="مثال: سأبدأ بتعديلات العميل ثم تسليم التصميم..."
                  className="w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-emerald-600 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
                />
              </div>
            </div>

            <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => void startActiveShift()}
                disabled={shiftBusy}
                autoFocus
                className="group flex flex-col items-start rounded-xl border-2 border-emerald-500 bg-emerald-50/70 p-4 text-right transition-all hover:-translate-y-0.5 hover:bg-emerald-50 hover:shadow-lg hover:shadow-emerald-600/10 disabled:opacity-60 dark:border-emerald-600 dark:bg-emerald-950/30 dark:hover:bg-emerald-950/50 cursor-pointer"
              >
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-md shadow-emerald-700/20 transition-transform group-hover:scale-105">
                  <Icon d={ICON.play} className="h-5 w-5" />
                </span>
                <span className="mt-2.5 text-sm font-extrabold text-zinc-900 dark:text-white">
                  {shiftBusy
                    ? "جاري بدء الشيفت..."
                    : "ابدأ الشيفت الآن وإبلاغ الإدارة"}
                </span>
                <span className="mt-1 text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                  يبدأ عداد الـ ٨ ساعات + إشعار فوري بالمهام المختارة + شيك إن كل ساعتين.
                </span>
              </button>

              <button
                type="button"
                onClick={chooseBrowseMode}
                className="group flex flex-col items-start rounded-xl border border-zinc-200 bg-zinc-50/60 p-4 text-right transition-all hover:-translate-y-0.5 hover:border-zinc-300 hover:bg-zinc-100/70 dark:border-zinc-700 dark:bg-zinc-800/40 dark:hover:border-zinc-600 dark:hover:bg-zinc-800/70 cursor-pointer"
              >
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-200 text-zinc-700 transition-transform group-hover:scale-105 dark:bg-zinc-700 dark:text-zinc-200">
                  <Icon d={ICON.eye} className="h-5 w-5" />
                </span>
                <span className="mt-2.5 text-sm font-bold text-zinc-900 dark:text-white">
                  تصفح فقط بدون بدء الشيفت (Just Browsing)
                </span>
                <span className="mt-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  الاطلاع على المهام والتنبيهات بدون تشغيل عداد الشيفت حالياً.
                </span>
              </button>
            </div>

            {(hrSettings.workLocations ?? []).some((l) => l.active !== false) && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-purple-200 bg-purple-50/70 px-3.5 py-2.5 text-xs text-purple-900 dark:border-purple-900/60 dark:bg-purple-950/30 dark:text-purple-200">
                <span>📍 جهازك بدون GPS داخل الشركة أو في مأمورية خارجية؟</span>
                <button
                  type="button"
                  onClick={() => {
                    setShowShiftChoiceModal(false);
                    setOutsideLocationModalOpen(true);
                  }}
                  className="rounded-lg bg-purple-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-purple-700 cursor-pointer"
                >
                  🏢 كود المكتب (بدون GPS) / 🚗 طلب مأمورية
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── MODAL: 8-Hour Shift Completion & Overtime Request ── */}
      {shiftCompletedModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md animate-fade-in"
          role="dialog"
          aria-modal="true"
          aria-labelledby="shift-end-title"
        >
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-zinc-200 bg-white p-6 shadow-2xl dark:border-zinc-800 dark:bg-zinc-900 animate-scale-in">
            <div className="flex items-center justify-between mb-3">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                Shift complete
              </span>
              {!showOvertimeForm && (
                <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-mono font-bold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-300">
                  Auto clock-out {Math.floor(autoLogoutSeconds / 60)}:{String(autoLogoutSeconds % 60).padStart(2, "0")}
                </span>
              )}
            </div>

            <h2 id="shift-end-title" className="text-xl font-bold tracking-tight text-zinc-900 dark:text-white">
              {showOvertimeForm ? "Request overtime" : `Great work today, ${firstName}!`}
            </h2>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">
              {showOvertimeForm
                ? "Pick how much extra time you need and tell HR why. Overtime is only counted and extends your shift once an admin approves it."
                : "You've completed today's scheduled hours. Clock out now, or submit an overtime request (takes effect only after admin approval)."}
            </p>

            {!showOvertimeForm ? (
              <div className="mt-6 space-y-4">
                <div className="rounded-xl border border-zinc-100 bg-zinc-50/80 p-4 dark:border-zinc-800 dark:bg-zinc-800/40 text-xs text-zinc-600 dark:text-zinc-300 space-y-1.5">
                  <div className="flex justify-between">
                    <span className="text-zinc-400">Logged today</span>
                    <span className="font-mono font-bold text-zinc-900 dark:text-white">{formatSessionDuration(durationMs)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-400">First clock-in</span>
                    <span>{firstClockIn ? formatCairoTime(firstClockIn) : "—"}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-400">Status</span>
                    <span className="font-semibold text-emerald-600 dark:text-emerald-400">Hours fulfilled</span>
                  </div>
                </div>

                <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/80 p-3 text-[11px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                  <Icon d={ICON.time} className="mt-px h-3.5 w-3.5 shrink-0" />
                  <span>
                    To keep your timesheet accurate, you&apos;ll be clocked out automatically in{" "}
                    <strong>
                      {Math.floor(autoLogoutSeconds / 60)}:{String(autoLogoutSeconds % 60).padStart(2, "0")}
                    </strong>{" "}
                    unless an admin approves overtime. You&apos;ll stay signed in.
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 pt-2">
                  <button
                    type="button"
                    autoFocus
                    onClick={() => void clockOut({ silent: true, reason: "Shift complete — clocked out" })}
                    disabled={shiftBusy}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-zinc-900 py-3 text-xs font-bold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 active:scale-95 disabled:opacity-60 transition-all cursor-pointer"
                  >
                    <Icon d={ICON.check} /> Clock out &amp; finish
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShowOvertimeForm(true);
                      setOvertimeRequestedMins(60);
                    }}
                    className="inline-flex items-center justify-center gap-2 rounded-xl border border-amber-300 bg-amber-50 py-3 text-xs font-bold text-amber-800 hover:bg-amber-100 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-900/60 active:scale-95 transition-all cursor-pointer"
                  >
                    <Icon d={ICON.bolt} /> Request overtime
                  </button>
                </div>
              </div>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleOvertimeSubmit(overtimeRequestedMins, overtimeReason);
                }}
                className="mt-6 space-y-4"
              >
                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1.5">
                    Select Overtime Duration *
                  </label>
                  <div className="grid grid-cols-4 gap-2">
                    {[
                      { mins: 30, label: "+30m" },
                      { mins: 60, label: "+1 hr" },
                      { mins: 90, label: "+1.5 hr" },
                      { mins: 120, label: "+2 hr" },
                    ].map((opt) => (
                      <button
                        key={opt.mins}
                        type="button"
                        onClick={() => setOvertimeRequestedMins(opt.mins)}
                        className={`rounded-lg py-2 text-xs font-bold transition-all cursor-pointer ${
                          overtimeRequestedMins === opt.mins
                            ? "bg-amber-500 text-white shadow-md shadow-amber-500/20"
                            : "border border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="ot-reason">
                    Reason for Overtime *
                  </label>
                  <textarea
                    id="ot-reason"
                    required
                    rows={3}
                    value={overtimeReason}
                    onChange={(e) => setOvertimeReason(e.target.value)}
                    placeholder="Describe pending directives or urgent deliverables needing extra time..."
                    className="brutal-input resize-none"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowOvertimeForm(false)}
                    className="rounded-xl border border-zinc-200 px-4 py-2.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    disabled={overtimeSubmitting || !overtimeReason.trim()}
                    className="rounded-xl bg-amber-600 px-5 py-2.5 text-xs font-bold text-white shadow-md shadow-amber-600/20 hover:bg-amber-500 disabled:opacity-50 active:scale-95 transition-all cursor-pointer"
                  >
                    {overtimeSubmitting
                      ? "Submitting…"
                      : `Submit Request (+${overtimeRequestedMins}m · Pending Admin Approval)`}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* ── MODAL: Proactive Overtime Request (From Time Tab) ── */}
      {isProactiveOvertimeOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in"
          role="dialog"
          aria-modal="true"
          aria-labelledby="proactive-ot-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setIsProactiveOvertimeOpen(false);
          }}
        >
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-zinc-200 bg-white p-6 shadow-2xl dark:border-zinc-800 dark:bg-zinc-900 animate-scale-in">
            <div className="flex items-center justify-between mb-3">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                <Icon d={ICON.bolt} className="h-3.5 w-3.5" /> Overtime
              </span>
              <button
                type="button"
                onClick={() => setIsProactiveOvertimeOpen(false)}
                aria-label="Close"
                className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
              >
                <Icon d="M6 18L18 6M6 6l12 12" />
              </button>
            </div>

            <h2 id="proactive-ot-title" className="text-xl font-bold tracking-tight text-zinc-900 dark:text-white">
              Request overtime
            </h2>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">
              Need to stay longer than your scheduled shift? Submit a request for admin review — overtime is only counted and extends your shift once an admin approves it.
            </p>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleOvertimeSubmit(overtimeRequestedMins, overtimeReason);
              }}
              className="mt-6 space-y-4"
            >
              <div>
                <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1.5">
                  Select Extra Time Needed *
                </label>
                <div className="grid grid-cols-4 gap-2">
                  {[
                    { mins: 30, label: "+30m" },
                    { mins: 60, label: "+1 hr" },
                    { mins: 90, label: "+1.5 hr" },
                    { mins: 120, label: "+2 hr" },
                  ].map((opt) => (
                    <button
                      key={opt.mins}
                      type="button"
                      onClick={() => setOvertimeRequestedMins(opt.mins)}
                      className={`rounded-lg py-2 text-xs font-bold transition-all cursor-pointer ${
                        overtimeRequestedMins === opt.mins
                          ? "bg-amber-500 text-white shadow-md shadow-amber-500/20"
                          : "border border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="proactive-ot-reason">
                  Reason / Task Reference *
                </label>
                <textarea
                  id="proactive-ot-reason"
                  required
                  rows={3}
                  value={overtimeReason}
                  onChange={(e) => setOvertimeReason(e.target.value)}
                  placeholder="Detail why extra time is needed (e.g. resolving priority bug, urgent client directive)..."
                  className="brutal-input resize-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsProactiveOvertimeOpen(false)}
                  className="rounded-xl border border-zinc-200 px-4 py-2.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={overtimeSubmitting || !overtimeReason.trim()}
                  className="rounded-xl bg-amber-600 px-5 py-2.5 text-xs font-bold text-white shadow-md shadow-amber-600/20 hover:bg-amber-500 disabled:opacity-50 active:scale-95 transition-all cursor-pointer"
                >
                  {overtimeSubmitting ? "Submitting…" : `Submit Request (+${overtimeRequestedMins}m · Pending Approval)`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* HR-POL-2026 smart early clock-out & lateness alert */}
      {smartOut && (
        <SmartClockOutModal
          requiredEnd={smartOut.requiredEnd}
          firstClockIn={firstClockIn ?? undefined}
          workedSoFarMs={durationMs}
          lateCovered={
            Boolean(todayLateEntry) ||
            exceptions.some(
              (x) =>
                (x.type === "advance_late" || x.type === "late") &&
                String(x.exceptionDate || "") === todayYmd &&
                x.status !== "rejected",
            )
          }
          dailyUsedMinutes={getDailyPermissionCtx(todayYmd, "early_permission").dailyUsedMinutes}
          nowOffsetMs={serverClockOffsetRef.current}
          usage={policyUsage}
          cfg={policyCfg}
          hourlyRate={hrSettings.defaultHourlyRate || 31.25}
          mode={smartOut.mode}
          busy={smartBusy}
          onChoose={(c, ev) => void onSmartChoice(c, ev)}
        />
      )}

      {/* HR-POL-2026 smart late clock-in choice (use permission vs. salary deduction) */}
      {smartLateIn && (
        <SmartLateClockInModal
          clockIn={smartLateIn.clockIn}
          usage={usageBeforeTodayLate}
          dailyUsedMinutes={
            effectiveLedger
              .filter(
                (e) =>
                  e.date === cairoYmd(smartLateIn.clockIn) &&
                  e.kind !== "late" &&
                  e.status === "applied" &&
                  e.covered &&
                  (e.chargedMinutes || 0) > 0,
              )
              .reduce((sum, e) => sum + (e.chargedMinutes || 0), 0)
          }
          cfg={policyCfg}
          hourlyRate={hrSettings.defaultHourlyRate || 31.25}
          busy={smartBusy}
          currentCoveredChoice={todayLateEntry ? todayLateEntry.covered : null}
          onChoose={(c, ev, penaltyDays) => void onSmartLateChoice(c, ev, penaltyDays)}
          onClose={() => {
            sessionStorage.setItem(`mft_late_choice_${uid}_${cairoYmd(smartLateIn.clockIn)}`, "dismissed");
            setSmartLateIn(null);
          }}
        />
      )}

      {/* ── 2-Hour Presence Check-In Modal (opens 10 minutes early before end of 2h cycle with continuous loud alarm) ── */}
      <ActiveCheckInModal
        isOpen={checkInModalOpen}
        workerName={firstName}
        tasks={myActiveTasks}
        secondsRemaining={checkInSecondsRemaining}
        isIdle={isWorkerIdle}
        onConfirm={handleConfirmCheckIn}
      />

      {/* ── Outside Work Location / External Mission Request Modal ── */}
      <OutsideLocationMissionModal
        open={outsideLocationModalOpen}
        db={firebaseClient.db}
        uid={uid}
        workerName={`${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() || (profile.email ?? "Worker")}
        workerEmail={profile.email ?? ""}
        hrSettings={hrSettings}
        geofenceResult={lastGeofenceResult}
        gpsError={lastGpsError}
        workerCoords={lastWorkerCoords}
        todayMissionRequests={exceptions.filter(
          (x) => x.type === "external_mission" && String(x.exceptionDate || "") === todayYmd,
        )}
        todayCairoYmd={todayYmd}
        busy={shiftBusy}
        onRetryGpsAndStartShift={(opts) => void startActiveShift(opts)}
        onClose={() => setOutsideLocationModalOpen(false)}
      />

      {/* ── Restricted Personal AI Assistant (Approved Workers Only · Self-Scoped) ── */}
      {uid && profile?.status === "approved" && (
        <WorkerAiAssistant
          auth={firebaseClient.auth}
          db={firebaseClient.db}
          uid={uid}
          workerFirstName={firstName}
          workerFullName={
            `${profile.firstName ?? ""} ${profile.lastName ?? ""}`.trim() ||
            (profile.email ?? "Team Member")
          }
          workerEmail={firebaseClient.auth.currentUser?.email || profile.email || ""}
          workerRole={profile.role}
          workerDepartment={profile.department}
          currentTab={tab}
          onShift={onShift}
          todayCompletedSession={todayCompletedSession}
          open={aiAssistantOpen}
          onOpenChange={setAiAssistantOpen}
          onSwitchTab={(nextTab) => setTab(nextTab)}
          onOpenRequest={(reqType) => {
            setExceptionType(reqType);
            setTab("exceptions");
          }}
          onOpenModal={(modal) => {
            if (modal === "shift_choice") {
              if (!onShift && !todayCompletedSession) setShowShiftChoiceModal(true);
              else setTab("time");
            } else if (modal === "overtime") {
              if (onShift) setIsProactiveOvertimeOpen(true);
              else {
                setExceptionType("overtime");
                setTab("exceptions");
              }
            } else if (modal === "outside_location") {
              setOutsideLocationModalOpen(true);
            }
          }}
          onOpenPushSetup={() => {
            setNotifSettingsSignal((n) => n + 1);
          }}
          onOpenTask={(taskId) => {
            setFocusTaskId(taskId);
            setTab("tasks");
          }}
        />
      )}

      {/* ── Worker Quick Command Palette (Ctrl/Cmd + K, native <dialog>) ── */}
      <WorkerCommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        tasks={myAllTasks}
        projects={myProjects}
        onShift={onShift}
        todayCompletedSession={todayCompletedSession}
        isApprovedWorker={profile?.status === "approved"}
        isDark={isDark}
        onOpenTask={(taskId) => {
          setFocusTaskId(taskId);
          setTab("tasks");
        }}
        onSelectProject={(projectId) => {
          triggerTasksFilter({ projectId, status: "all", resetOthers: true });
        }}
        onOpenProjectChat={(projectId) => {
          setFocusTaskId(`project:${projectId}`);
          setTab("tasks");
        }}
        onOpenProjectVault={(projectId) => {
          setVaultFocusProjectId(projectId);
          setTab("vault");
        }}
        onNavigateTab={(nextTab) => setTab(nextTab)}
        onStartShift={() => setShowShiftChoiceModal(true)}
        onRequestOvertime={() => {
          if (onShift) setIsProactiveOvertimeOpen(true);
          else {
            setExceptionType("overtime");
            setTab("exceptions");
          }
        }}
        onRequestLeaveOrPermission={(reqType) => {
          setExceptionType(reqType);
          setTab("exceptions");
        }}
        onLogExpense={() => setTab("expenses")}
        onOpenPushSetup={() => setNotifSettingsSignal((n) => n + 1)}
        onToggleTheme={toggleTheme}
        onOpenAiAssistant={() => setAiAssistantOpen(true)}
      />

      {/* ── Mobile Bottom Navigation Dock ── */}
      <nav
        className="fixed bottom-0 left-0 right-0 z-40 flex border-t border-zinc-200/90 bg-white/95 px-1.5 py-1 pb-[max(0.35rem,env(safe-area-inset-bottom))] lg:hidden dark:border-zinc-800/90 dark:bg-zinc-950/95 backdrop-blur-md shadow-[0_-4px_20px_rgba(9,9,11,0.06)] dark:shadow-[0_-4px_24px_rgba(0,0,0,0.45)]"
        aria-label="Mobile navigation"
      >
        {TABS.map((t) => {
          const isActive = tab === t.id;
          const count =
            t.id === "alerts"
              ? unreadAlerts
              : t.id === "tasks"
                ? taskStats.pending
                : t.id === "exceptions"
                  ? pendingRequests
                  : 0;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              aria-current={isActive ? "page" : undefined}
              className={`relative flex flex-1 flex-col items-center gap-1 rounded-xl py-2 text-[10px] font-semibold transition-colors cursor-pointer ${
                isActive
                  ? "text-red-600 dark:text-red-400"
                  : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
              }`}
            >
              {isActive && <span className="absolute top-0 h-0.5 w-7 rounded-full bg-red-600 dark:bg-red-500" />}
              <Icon d={t.icon} className="h-5 w-5" />
              <span className="leading-tight">{t.short}</span>
              {count > 0 && (
                <span
                  className={`absolute right-[calc(50%-20px)] top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[9px] font-bold tabular-nums text-white ${
                    t.id === "alerts"
                      ? "bg-red-600"
                      : t.id === "exceptions"
                        ? "bg-amber-500"
                        : "bg-zinc-800 dark:bg-zinc-600"
                  }`}
                >
                  {count > 99 ? "99+" : count}
                </span>
              )}
              {t.id === "tasks" && unreadChatMessages > 0 && (
                <span className="absolute right-[calc(50%-16px)] top-1.5 flex h-2 w-2 rounded-full bg-sky-500 animate-pulse" />
              )}
              {t.id === "time" && onShift && (
                <span className="absolute right-[calc(50%-16px)] top-1.5 flex h-2 w-2 rounded-full bg-emerald-500" />
              )}
            </button>
          );
        })}
      </nav>
    </div>
  );
}
