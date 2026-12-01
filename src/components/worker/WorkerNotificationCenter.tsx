"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { Firestore } from "firebase/firestore";
import { useReducedMotion } from "@/hooks/useReducedMotion";
import type { AlertRow } from "@/lib/worker/alerts";
import type { ChatNotification } from "@/lib/worker/chatNotifications";
import type { ExceptionRow } from "@/lib/worker/exceptions";
import {
  buildWorkerNotificationFeed,
  filterWorkerNotifications,
  formatWorkerNotifTime,
  groupNotificationsByCairoDay,
  type WorkerNotifFilter,
  type WorkerNotifKind,
  type WorkerNotificationItem,
} from "@/lib/worker/notificationFeed";
import {
  getNotificationPermission,
  isIosDevice,
  isStandalonePwa,
  isWebPushSupported,
  sendWebPushToWorkers,
  showBackgroundNotification,
  subscribeWorkerWebPush,
  syncWorkerWebPushIfGranted,
} from "@/lib/worker/webPush";
import { playTerminalBeep } from "@/lib/sound";
import { toast } from "@/lib/worker/feedback";

export interface WorkerNotificationCenterProps {
  db: Firestore;
  uid: string;
  workerName: string;
  todayCairoYmd: string;
  nowMs: number;
  alerts: AlertRow[];
  chatNotifications: ChatNotification[];
  exceptions: ExceptionRow[];
  soundOn: boolean;
  onToggleSound: () => void;
  onMarkAlertRead: (alertId: string) => Promise<void>;
  onMarkAllAlertsRead: () => Promise<void>;
  onMarkChatRead: (chatNotifId: string) => Promise<void>;
  onMarkAllChatsRead: (chatNotifIds: string[]) => Promise<void>;
  onNavigateTab: (tab: "tasks" | "time" | "alerts" | "exceptions") => void;
  onOpenTask: (taskId: string) => void;
  /** External imperative trigger (e.g. from AI Assistant `open_push_setup`) to open straight into Settings. */
  openSettingsSignal?: number;
}

const ACK_STORAGE_PREFIX = "mft_worker_seen_ex_notifs_";

function loadAckedExceptionKeys(uid: string): Set<string> {
  if (typeof window === "undefined" || !uid) return new Set();
  try {
    const raw = localStorage.getItem(`${ACK_STORAGE_PREFIX}${uid}`);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

function saveAckedExceptionKeys(uid: string, keys: Set<string>): void {
  if (typeof window === "undefined" || !uid) return;
  try {
    const list = Array.from(keys).slice(-120);
    localStorage.setItem(`${ACK_STORAGE_PREFIX}${uid}`, JSON.stringify(list));
  } catch {
    /* ignore storage quota errors */
  }
}

function hasArabic(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

function CategoryIcon({ kind }: { kind: WorkerNotifKind }) {
  const wrapBase =
    "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition-colors";

  if (kind === "chat") {
    return (
      <span
        className={`${wrapBase} border-sky-200/80 bg-sky-50 text-sky-600 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-400`}
        aria-hidden
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M8 10h.01M12 10h.01M16 10h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
          />
        </svg>
      </span>
    );
  }

  if (kind === "task") {
    return (
      <span
        className={`${wrapBase} border-indigo-200/80 bg-indigo-50 text-indigo-600 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-400`}
        aria-hidden
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
          />
        </svg>
      </span>
    );
  }

  if (kind === "hr_urgent") {
    return (
      <span
        className={`${wrapBase} border-red-200/90 bg-red-50 text-red-600 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-400`}
        aria-hidden
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"
          />
        </svg>
      </span>
    );
  }

  if (kind === "hr_penalty") {
    return (
      <span
        className={`${wrapBase} border-violet-200/80 bg-violet-50 text-violet-600 dark:border-violet-900/60 dark:bg-violet-950/50 dark:text-violet-400`}
        aria-hidden
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
          />
        </svg>
      </span>
    );
  }

  if (kind === "shift_schedule") {
    return (
      <span
        className={`${wrapBase} border-emerald-200/80 bg-emerald-50 text-emerald-600 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-400`}
        aria-hidden
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      </span>
    );
  }

  if (kind === "request_approved") {
    return (
      <span
        className={`${wrapBase} border-emerald-200/80 bg-emerald-50 text-emerald-600 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-400`}
        aria-hidden
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      </span>
    );
  }

  if (kind === "request_rejected") {
    return (
      <span
        className={`${wrapBase} border-rose-200/80 bg-rose-50 text-rose-600 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-400`}
        aria-hidden
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      </span>
    );
  }

  // General HR notice
  return (
    <span
      className={`${wrapBase} border-zinc-200/90 bg-zinc-100/80 text-zinc-600 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-300`}
      aria-hidden
    >
      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M11 5.882V19.24a1.76 1.76 0 01-3.417.592l-2.147-6.15M18 13a3 3 0 100-6M5.436 13.683A4.001 4.001 0 017 6h1.832c4.1 0 7.625-1.234 9.168-3v14c-1.543-1.766-5.067-3-9.168-3H7a3.988 3.988 0 01-1.564-.317z"
        />
      </svg>
    </span>
  );
}

const FILTER_TABS: Array<{ id: WorkerNotifFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "unread", label: "Unread" },
  { id: "chat_tasks", label: "Chat & Tasks" },
  { id: "hr_shifts", label: "HR & Shifts" },
];

export default function WorkerNotificationCenter({
  db,
  uid,
  workerName,
  todayCairoYmd,
  nowMs,
  alerts,
  chatNotifications,
  exceptions,
  soundOn,
  onToggleSound,
  onMarkAlertRead,
  onMarkAllAlertsRead,
  onMarkChatRead,
  onMarkAllChatsRead,
  onNavigateTab,
  onOpenTask,
  openSettingsSignal = 0,
}: WorkerNotificationCenterProps) {
  const reducedMotion = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"inbox" | "settings">("inbox");
  const [filter, setFilter] = useState<WorkerNotifFilter>("all");
  const [markingAll, setMarkingAll] = useState(false);

  // Local acknowledgment state for read-only reviewed exceptions
  const [ackedExKeys, setAckedExKeys] = useState<Set<string>>(() => loadAckedExceptionKeys(uid));

  // Push status state (hydrated lazily via async effect — never sync setState)
  const [pushState, setPushState] = useState<{
    permission: NotificationPermission | "unsupported";
    subscribed: boolean;
    ios: boolean;
    standalone: boolean;
    supported: boolean;
  }>({
    permission: "default",
    subscribed: false,
    ios: false,
    standalone: false,
    supported: false,
  });
  const [pushBusy, setPushBusy] = useState(false);
  const [pushTesting, setPushTesting] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number }>({ top: 64, right: 16 });
  const tabRefs = useRef<Record<WorkerNotifFilter, HTMLButtonElement | null>>({
    all: null,
    unread: null,
    chat_tasks: null,
    hr_shifts: null,
  });
  const lastSignalRef = useRef(openSettingsSignal);

  const measureAnchor = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn || typeof window === "undefined") return;
    const rect = btn.getBoundingClientRect();
    setAnchorPos({
      top: Math.max(56, Math.round(rect.bottom + 8)),
      right: Math.max(12, Math.round(window.innerWidth - rect.right)),
    });
  }, []);

  // Refresh Web Push capability & subscription status asynchronously
  useEffect(() => {
    let active = true;
    void syncWorkerWebPushIfGranted(db, uid)
      .then((subOk) => {
        if (!active) return;
        setPushState({
          permission: getNotificationPermission(),
          subscribed: subOk,
          ios: isIosDevice(),
          standalone: isStandalonePwa(),
          supported: isWebPushSupported(),
        });
      })
      .catch(() => {
        if (!active) return;
        setPushState({
          permission: getNotificationPermission(),
          subscribed: false,
          ios: isIosDevice(),
          standalone: isStandalonePwa(),
          supported: isWebPushSupported(),
        });
      });
    return () => {
      active = false;
    };
  }, [db, uid, open]);

  // Support external trigger to open Settings sub-view (e.g. from AI Assistant "Open Push Setup")
  useEffect(() => {
    if (openSettingsSignal > 0 && openSettingsSignal !== lastSignalRef.current) {
      lastSignalRef.current = openSettingsSignal;
      const timer = window.setTimeout(() => {
        measureAnchor();
        setView("settings");
        setOpen(true);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [openSettingsSignal, measureAnchor]);

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    setView("inbox");
    if (restoreFocus) {
      window.setTimeout(() => triggerRef.current?.focus(), 0);
    }
  }, []);

  // Keep desktop popover aligned on resize/scroll + Escape / outside-click dismissal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (view === "settings") {
          setView("inbox");
        } else {
          closePopover(true);
        }
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const insideTrigger = containerRef.current?.contains(target) ?? false;
      const insideDialog = dialogRef.current?.contains(target) ?? false;
      if (!insideTrigger && !insideDialog) {
        closePopover(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", measureAnchor, { passive: true });
    window.addEventListener("scroll", measureAnchor, { passive: true });
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", measureAnchor);
      window.removeEventListener("scroll", measureAnchor);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, view, closePopover, measureAnchor]);

  const feed = useMemo(
    () =>
      buildWorkerNotificationFeed({
        uid,
        alerts,
        chatNotifications,
        exceptions,
        ackedExceptionKeys: ackedExKeys,
        nowMs,
      }),
    [uid, alerts, chatNotifications, exceptions, ackedExKeys, nowMs],
  );

  const counts = useMemo(() => {
    let unreadTotal = 0;
    let unreadChatTasks = 0;
    let unreadHrShifts = 0;
    for (const item of feed) {
      if (!item.isRead) {
        unreadTotal++;
        if (item.category === "chat_tasks") unreadChatTasks++;
        else unreadHrShifts++;
      }
    }
    return {
      all: feed.length,
      unread: unreadTotal,
      chat_tasks: unreadChatTasks,
      hr_shifts: unreadHrShifts,
    };
  }, [feed]);

  const filteredItems = useMemo(() => filterWorkerNotifications(feed, filter), [feed, filter]);
  const grouped = useMemo(
    () => groupNotificationsByCairoDay(filteredItems, todayCairoYmd),
    [filteredItems, todayCairoYmd],
  );

  const acknowledgeExceptionKey = useCallback(
    (ackKey: string) => {
      setAckedExKeys((prev) => {
        if (prev.has(ackKey)) return prev;
        const next = new Set(prev);
        next.add(ackKey);
        saveAckedExceptionKeys(uid, next);
        return next;
      });
    },
    [uid],
  );

  const handleMarkItemRead = useCallback(
    async (item: WorkerNotificationItem) => {
      if (item.isRead) return;
      if (item.source === "alert") {
        await onMarkAlertRead(item.sourceId);
      } else if (item.source === "chat") {
        await onMarkChatRead(item.sourceId);
      } else if (item.source === "exception" && item.ackKey) {
        acknowledgeExceptionKey(item.ackKey);
      }
    },
    [onMarkAlertRead, onMarkChatRead, acknowledgeExceptionKey],
  );

  const handleItemClick = useCallback(
    (item: WorkerNotificationItem) => {
      if (!item.isRead) {
        void handleMarkItemRead(item);
      }
      closePopover(false);
      if (item.taskId) {
        onOpenTask(item.taskId);
      } else {
        onNavigateTab(item.destinationTab);
      }
    },
    [handleMarkItemRead, closePopover, onOpenTask, onNavigateTab],
  );

  const handleMarkAllRead = useCallback(async () => {
    if (counts.unread === 0 || markingAll) return;
    setMarkingAll(true);
    try {
      const unreadAlertExists = feed.some((i) => i.source === "alert" && !i.isRead);
      const unreadChatIds = feed
        .filter((i) => i.source === "chat" && !i.isRead)
        .map((i) => i.sourceId);
      const unreadExKeys = feed
        .filter((i) => i.source === "exception" && !i.isRead && i.ackKey)
        .map((i) => i.ackKey as string);

      await Promise.all([
        unreadAlertExists ? onMarkAllAlertsRead() : Promise.resolve(),
        unreadChatIds.length > 0 ? onMarkAllChatsRead(unreadChatIds) : Promise.resolve(),
      ]);

      if (unreadExKeys.length > 0) {
        setAckedExKeys((prev) => {
          const next = new Set(prev);
          for (const k of unreadExKeys) next.add(k);
          saveAckedExceptionKeys(uid, next);
          return next;
        });
        if (!unreadAlertExists && unreadChatIds.length === 0) {
          toast.success("All notifications marked as read");
        }
      } else if (!unreadAlertExists && unreadChatIds.length > 0) {
        toast.success("All chat messages marked as read");
      }
    } finally {
      setMarkingAll(false);
    }
  }, [counts.unread, markingAll, feed, onMarkAllAlertsRead, onMarkAllChatsRead, uid]);

  const handleSelectTab = useCallback((next: WorkerNotifFilter) => {
    setFilter(next);
    tabRefs.current[next]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);

  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent, idx: number) => {
      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % FILTER_TABS.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + FILTER_TABS.length) % FILTER_TABS.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = FILTER_TABS.length - 1;
      if (nextIdx === null) return;
      e.preventDefault();
      const nextTab = FILTER_TABS[nextIdx]!;
      handleSelectTab(nextTab.id);
      tabRefs.current[nextTab.id]?.focus();
    },
    [handleSelectTab],
  );

  const handleEnableOrRefreshPush = useCallback(async () => {
    setPushBusy(true);
    try {
      const res = await subscribeWorkerWebPush(db, uid);
      const perm = getNotificationPermission();
      setPushState((prev) => ({
        ...prev,
        permission: perm,
        subscribed: res.ok,
      }));
      if (res.ok) {
        void showBackgroundNotification({
          title: "MFT Notifications Enabled",
          body: "تم تفعيل إشعارات شاشة القفل والخلفية بنجاح!",
          tab: "tasks",
          tag: "mft-push-enabled",
          dedupe: true,
        });
        toast.success("Background notifications enabled", {
          description: "ستصلك التنبيهات على شاشة القفل حتى والتطبيق مغلق.",
        });
      } else if (res.reason === "ios_needs_install") {
        toast.info("Install to Home Screen first", {
          description: "Safari → Share ↑ → Add to Home Screen, then open the installed app.",
          duration: 7000,
        });
      } else if (res.reason === "permission_denied") {
        toast.error("Notification permission blocked", {
          description: pushState.ios
            ? "iPhone Settings → Notifications → MFT Worker → Allow Notifications."
            : "Tap the site icon next to the URL → Permissions → Notifications → Allow.",
          duration: 8000,
        });
      } else {
        toast.error("Could not activate background push", {
          description: "Check your connection and try again.",
        });
      }
    } finally {
      setPushBusy(false);
    }
  }, [db, uid, pushState.ios]);

  const handleTestPush = useCallback(async () => {
    setPushTesting(true);
    try {
      const subRes = await subscribeWorkerWebPush(db, uid);
      if (!subRes.ok) {
        setPushState((prev) => ({ ...prev, subscribed: false }));
        toast.error("Enable notifications first before running a lock-screen test.");
        return;
      }
      setPushState((prev) => ({ ...prev, subscribed: true, permission: getNotificationPermission() }));
      toast.info("Lock your phone screen now — sending in 4s", {
        description: "اقفل شاشة الهاتف الآن؛ سيصلك إشعار تجريبي خلال ٤ ثوانٍ.",
        duration: 5000,
      });
      const result = await sendWebPushToWorkers(db, {
        recipientUids: [uid],
        title: "MFT Lock Screen Alert",
        body: `مرحبًا ${workerName || ""}! إشعارات شاشة القفل تعمل بنجاح على جهازك.`,
        tab: "tasks",
        tag: "mft-lock-screen-test",
        urgent: true,
        requireInteraction: true,
        delayMs: 4000,
        allowLocalFallback: true,
      });
      if (result.sent > 0) {
        toast.success("Lock-screen test push delivered", {
          description: `Delivered to ${result.sent} active device endpoint${result.sent === 1 ? "" : "s"}.`,
        });
      } else {
        setPushState((prev) => ({ ...prev, subscribed: false }));
        toast.error("Test push did not reach an active endpoint", {
          description: "Tap Enable / Refresh Push to re-register this device.",
        });
      }
    } catch {
      toast.error("Could not send test push");
    } finally {
      setPushTesting(false);
    }
  }, [db, uid, workerName]);

  const pushInactive = !pushState.subscribed || pushState.permission !== "granted";
  const badgeText = counts.unread > 99 ? "99+" : String(counts.unread);

  const emptyMeta = useMemo(() => {
    if (filter === "unread") {
      return {
        title: "No unread notifications",
        sub: "You're all caught up — new HR notices and messages appear here live.",
      };
    }
    if (filter === "chat_tasks") {
      return {
        title: "No chat or task notifications",
        sub: "Replies from your team and task updates will show up here.",
      };
    }
    if (filter === "hr_shifts") {
      return {
        title: "No HR or shift notices",
        sub: "Announcements, schedule notices, and request reviews appear here.",
      };
    }
    return {
      title: "You're all caught up",
      sub: "No notifications yet. Everything is quiet and up to date.",
    };
  }, [filter]);

  return (
    <div ref={containerRef} className="relative">
      {/* Header Bell Trigger */}
      <button
        ref={triggerRef}
        id="worker-notifications-bell"
        type="button"
        onClick={() => {
          if (open) closePopover(false);
          else {
            measureAnchor();
            setView("inbox");
            setOpen(true);
          }
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="worker-notif-dialog"
        aria-label={
          counts.unread > 0
            ? `Notifications (${counts.unread} unread)`
            : "Notifications"
        }
        title="Notifications"
        className={`relative inline-flex h-9 w-9 items-center justify-center rounded-xl border transition-colors cursor-pointer ${
          open
            ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
            : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 hover:text-zinc-950 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-700/80 dark:hover:text-white"
        }`}
      >
        <svg className="h-[18px] w-[18px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"
          />
        </svg>

        {counts.unread > 0 ? (
          <span className="pointer-events-none absolute -right-1.5 -top-1.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-red-600 px-1 font-mono text-[10px] font-bold leading-none text-white ring-2 ring-white dark:ring-zinc-900 tabular-nums">
            {badgeText}
          </span>
        ) : pushInactive ? (
          <span
            className="pointer-events-none absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-white dark:ring-zinc-900"
            aria-hidden
          />
        ) : null}
      </button>

      {/* Portaled Responsive Desktop Popover + Mobile Sheet (escapes sticky header backdrop-blur containing block & z-40 mobile nav) */}
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            {/* Mobile Backdrop */}
            <div
              className="fixed inset-0 z-[55] bg-zinc-950/45 backdrop-blur-[2px] sm:hidden"
              onClick={() => closePopover(false)}
              aria-hidden
            />

            <div
              ref={dialogRef}
              id="worker-notif-dialog"
              role="dialog"
              aria-modal="false"
              aria-labelledby="worker-notif-heading"
              style={
                {
                  "--notif-top": `${anchorPos.top}px`,
                  "--notif-right": `${anchorPos.right}px`,
                } as CSSProperties
              }
              className={`fixed inset-x-2 top-16 bottom-3 z-[60] flex flex-col overflow-hidden rounded-2xl border border-zinc-200/90 bg-white shadow-2xl overscroll-contain sm:inset-auto sm:top-[var(--notif-top)] sm:right-[var(--notif-right)] sm:w-[420px] sm:max-w-[calc(100vw-2rem)] sm:max-h-[min(620px,calc(100dvh-5.5rem))] dark:border-zinc-800 dark:bg-zinc-950 ${
                reducedMotion ? "" : "animate-scale-in"
              }`}
            >
          {/* ── Top Header ── */}
          <div className="flex items-center justify-between gap-2 border-b border-zinc-200/80 px-4 py-3 dark:border-zinc-800/90">
            <div className="flex items-center gap-2 min-w-0">
              {view === "settings" && (
                <button
                  type="button"
                  onClick={() => setView("inbox")}
                  aria-label="Back to notifications"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white transition-colors cursor-pointer"
                >
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                  </svg>
                </button>
              )}
              <h2
                id="worker-notif-heading"
                className="truncate text-sm font-bold tracking-tight text-zinc-900 dark:text-zinc-50"
              >
                {view === "settings" ? "Notification Settings" : "Notifications"}
              </h2>
              {view === "inbox" && counts.unread > 0 && (
                <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 font-mono text-[10px] font-bold text-red-700 dark:bg-red-950/70 dark:text-red-300 tabular-nums">
                  {counts.unread}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {view === "inbox" && counts.unread > 0 && (
                <button
                  type="button"
                  onClick={() => void handleMarkAllRead()}
                  disabled={markingAll}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white transition-colors cursor-pointer"
                >
                  <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                  </svg>
                  <span>{markingAll ? "Marking…" : "Mark all read"}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setView((v) => (v === "settings" ? "inbox" : "settings"))}
                aria-label={view === "settings" ? "Close settings" : "Notification settings"}
                title="Notification settings"
                className={`relative inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer ${
                  view === "settings"
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white"
                }`}
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
                  />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
                {pushInactive && view !== "settings" && (
                  <span
                    className="pointer-events-none absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-white dark:ring-zinc-950"
                    aria-hidden
                  />
                )}
              </button>

              <button
                type="button"
                onClick={() => closePopover(true)}
                aria-label="Close notifications"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 sm:hidden dark:hover:bg-zinc-800 dark:hover:text-white transition-colors cursor-pointer"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>

          {view === "settings" ? (
            /* ── Collapsible Settings Sub-View ── */
            <div className="flex-1 overflow-y-auto p-4 space-y-3.5 overscroll-contain">
              {/* Background & Lock-Screen Push Card */}
              <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/70 p-3.5 space-y-3 dark:border-zinc-800 dark:bg-zinc-900/70">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" />
                      </svg>
                    </span>
                    <div>
                      <p className="text-xs font-bold text-zinc-900 dark:text-zinc-100">
                        Lock-Screen &amp; Background Push
                      </p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                        Receive 2-hour check-in, shift, chat, and HR alerts even when the app is closed.
                      </p>
                    </div>
                  </div>
                  <span
                    className={`shrink-0 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      pushState.subscribed && pushState.permission === "granted"
                        ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300"
                        : pushState.permission === "denied"
                          ? "bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300"
                          : "bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        pushState.subscribed && pushState.permission === "granted"
                          ? "bg-emerald-500"
                          : pushState.permission === "denied"
                            ? "bg-red-500"
                            : "bg-amber-500"
                      }`}
                    />
                    {pushState.subscribed && pushState.permission === "granted"
                      ? "Active"
                      : pushState.permission === "denied"
                        ? "Blocked"
                        : pushState.ios && !pushState.standalone
                          ? "Install PWA"
                          : "Off"}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleEnableOrRefreshPush()}
                    disabled={pushBusy}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-2 text-xs font-semibold text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 transition-colors cursor-pointer"
                  >
                    <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                    <span>
                      {pushBusy
                        ? "Connecting…"
                        : pushState.subscribed && pushState.permission === "granted"
                          ? "Refresh Push"
                          : "Enable Push"}
                    </span>
                  </button>

                  {pushState.subscribed && pushState.permission === "granted" && (
                    <button
                      type="button"
                      onClick={() => void handleTestPush()}
                      disabled={pushTesting}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
                    >
                      {pushTesting ? "Sending…" : "Test (4s)"}
                    </button>
                  )}
                </div>
              </div>

              {/* iPhone / iPad Safari Home Screen PWA Guidance (only when iOS & not standalone) */}
              {pushState.ios && !pushState.standalone && (
                <div
                  dir="rtl"
                  className="rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 text-right dark:border-amber-900/60 dark:bg-amber-950/30"
                >
                  <p className="text-xs font-bold text-amber-950 dark:text-amber-200">
                    إعداد إشعارات iPhone / iPad (iOS 16.4+)
                  </p>
                  <ol className="mt-1.5 list-decimal space-y-1 ps-4 text-[11px] leading-relaxed text-amber-900/90 dark:text-amber-200/80">
                    <li>افتح البوابة في متصفح <strong>Safari</strong>.</li>
                    <li>اضغط زر المشاركة <strong>Share</strong> ثم <strong>Add to Home Screen</strong>.</li>
                    <li>افتح التطبيق من الشاشة الرئيسية ثم اضغط <strong>Enable Push</strong>.</li>
                  </ol>
                </div>
              )}

              {/* Notification Sound Row */}
              <div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200/90 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/70">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
                      {soundOn ? (
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"
                        />
                      ) : (
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15zm11.414-5l4 4m0-4l-4 4"
                        />
                      )}
                    </svg>
                  </span>
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-zinc-900 dark:text-zinc-100">Notification Sound</p>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      Play chime for new alerts &amp; chat messages
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => playTerminalBeep({ force: true })}
                    className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
                  >
                    Test
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={soundOn}
                    aria-label="Toggle notification sound"
                    onClick={onToggleSound}
                    className={`relative h-6 w-10 rounded-full transition-colors cursor-pointer ${
                      soundOn ? "bg-red-600" : "bg-zinc-300 dark:bg-zinc-700"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${
                        soundOn ? "left-[18px]" : "left-0.5"
                      }`}
                    />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            /* ── Inbox View: Filter Tablist + Time-Grouped Feed ── */
            <>
              <div
                role="tablist"
                aria-label="Filter notifications"
                className="mft-no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-zinc-200/80 px-3 dark:border-zinc-800/90"
              >
                {FILTER_TABS.map((t, idx) => {
                  const selected = filter === t.id;
                  const pillCount =
                    t.id === "all"
                      ? counts.unread
                      : t.id === "unread"
                        ? counts.unread
                        : t.id === "chat_tasks"
                          ? counts.chat_tasks
                          : counts.hr_shifts;

                  return (
                    <button
                      key={t.id}
                      id={`worker-notif-tab-${t.id}`}
                      ref={(el) => {
                        tabRefs.current[t.id] = el;
                      }}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls="worker-notif-tabpanel"
                      tabIndex={selected ? 0 : -1}
                      onClick={() => handleSelectTab(t.id)}
                      onKeyDown={(e) => handleTabKeyDown(e, idx)}
                      className={`mft-tab-btn inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 py-2.5 text-xs font-semibold cursor-pointer ${
                        selected
                          ? "text-zinc-950 dark:text-white"
                          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                      }`}
                    >
                      <span>{t.label}</span>
                      {t.id !== "all" && pillCount > 0 && (
                        <span
                          className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[10px] font-bold tabular-nums ${
                            selected
                              ? "bg-red-100 text-red-700 dark:bg-red-950/80 dark:text-red-300"
                              : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                          }`}
                        >
                          {pillCount > 99 ? "99+" : pillCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div
                id="worker-notif-tabpanel"
                role="tabpanel"
                aria-labelledby={`worker-notif-tab-${filter}`}
                className="flex-1 overflow-y-auto overscroll-contain"
              >
                {grouped.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-zinc-200/80 bg-zinc-50 text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-500">
                      <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4"
                        />
                      </svg>
                    </div>
                    <p className="mt-3 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      {emptyMeta.title}
                    </p>
                    <p className="mt-1 max-w-[260px] text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                      {emptyMeta.sub}
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-100 dark:divide-zinc-900">
                    {grouped.map((group) => (
                      <div key={group.key}>
                        <div className="sticky top-0 z-10 flex items-center justify-between bg-zinc-50/95 px-4 py-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500 backdrop-blur-sm dark:bg-zinc-900/95 dark:text-zinc-400">
                          <span>{group.label}</span>
                          <span className="font-normal tracking-normal text-zinc-400 dark:text-zinc-500">
                            {group.labelAr}
                          </span>
                        </div>

                        <ul className="divide-y divide-zinc-100/90 dark:divide-zinc-800/70">
                          {group.items.map((item) => {
                            const ts = formatWorkerNotifTime(item, nowMs, todayCairoYmd);
                            const rtl = hasArabic(item.title) || hasArabic(item.preview);
                            return (
                              <li
                                key={item.id}
                                className={`group relative flex items-start gap-3 px-4 py-3 transition-colors ${
                                  !item.isRead
                                    ? "bg-red-50/40 hover:bg-red-50/75 dark:bg-red-500/[0.06] dark:hover:bg-red-500/[0.11]"
                                    : "hover:bg-zinc-50 dark:hover:bg-zinc-900/70"
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() => handleItemClick(item)}
                                  className="flex flex-1 items-start gap-3 text-left min-w-0 cursor-pointer focus-visible:outline-none"
                                >
                                  <div className="relative">
                                    <CategoryIcon kind={item.kind} />
                                    {!item.isRead && (
                                      <span
                                        className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-red-600 ring-2 ring-white dark:ring-zinc-950"
                                        aria-label="Unread"
                                      />
                                    )}
                                  </div>

                                  <div className="min-w-0 flex-1" dir={rtl ? "rtl" : "ltr"}>
                                    <div className="flex items-start justify-between gap-2">
                                      <p
                                        className={`truncate text-xs leading-snug ${
                                          !item.isRead
                                            ? "font-bold text-zinc-950 dark:text-white"
                                            : "font-semibold text-zinc-800 dark:text-zinc-200"
                                        }`}
                                      >
                                        {item.title}
                                      </p>
                                      <span
                                        dir="ltr"
                                        title={ts.tooltip}
                                        className="shrink-0 whitespace-nowrap font-mono text-[10px] font-medium text-zinc-400 dark:text-zinc-500 tabular-nums"
                                      >
                                        {ts.short}
                                      </span>
                                    </div>

                                    <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400">
                                      {item.preview}
                                    </p>

                                    {/* Visual 5-Stage Checkpoint Stepper for Task Notifications */}
                                    {item.kind === "task" && item.taskStage && (
                                      <div
                                        dir="ltr"
                                        className="mt-2 rounded-lg border border-zinc-200/80 bg-white/80 px-2 py-1.5 dark:border-zinc-800 dark:bg-zinc-950/70"
                                      >
                                        <div className="flex items-center justify-between gap-1">
                                          {(
                                            [
                                              { id: "assigned", short: "Assigned" },
                                              { id: "in-progress", short: "Work" },
                                              { id: "edit", short: "AM Edit" },
                                              { id: "pending-approval", short: "Sherif" },
                                              { id: "completed", short: "Done" },
                                            ] as const
                                          ).map((step, si, arr) => {
                                            const activeIdx = arr.findIndex((s) => s.id === item.taskStage);
                                            const reached = activeIdx >= si;
                                            const isCurrent = activeIdx === si;
                                            const isSherifBounce = isCurrent && item.taskStage === "edit" && item.returnedBySherif;
                                            return (
                                              <div key={step.id} className="flex flex-1 items-center gap-1 min-w-0">
                                                <span
                                                  className={`h-2 w-2 shrink-0 rounded-full ${
                                                    isSherifBounce
                                                      ? "bg-red-600 ring-2 ring-red-500/30"
                                                      : isCurrent
                                                        ? "bg-sky-600 ring-2 ring-sky-500/30 dark:bg-sky-400"
                                                        : reached
                                                          ? "bg-emerald-500"
                                                          : "bg-zinc-300 dark:bg-zinc-700"
                                                  }`}
                                                />
                                                <span
                                                  className={`truncate text-[9px] font-semibold ${
                                                    isSherifBounce
                                                      ? "text-red-700 dark:text-red-300"
                                                      : isCurrent
                                                        ? "text-zinc-900 dark:text-white"
                                                        : reached
                                                          ? "text-zinc-600 dark:text-zinc-400"
                                                          : "text-zinc-400 dark:text-zinc-600"
                                                  }`}
                                                >
                                                  {step.short}
                                                </span>
                                                {si < arr.length - 1 && (
                                                  <span
                                                    className={`h-[1.5px] flex-1 rounded-full ${
                                                      activeIdx > si
                                                        ? "bg-emerald-400 dark:bg-emerald-600"
                                                        : "bg-zinc-200 dark:bg-zinc-800"
                                                    }`}
                                                  />
                                                )}
                                              </div>
                                            );
                                          })}
                                        </div>
                                      </div>
                                    )}

                                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-400 dark:text-zinc-500">
                                      {(() => {
                                        const rawSender = item.sender?.trim() || "";
                                        const isGenericSender = /^(system|admin|hr administration|hr|team)$/i.test(rawSender);
                                        const assignerLabel =
                                          item.assignedByName ||
                                          (item.kind === "task" && rawSender && !isGenericSender ? rawSender : null);
                                        if (assignerLabel) {
                                          return (
                                            <span className="inline-flex items-center gap-1 rounded-md border border-sky-200/90 bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300">
                                              <span className="h-1.5 w-1.5 rounded-full bg-sky-500 dark:bg-sky-400" aria-hidden />
                                              <span>Assigned by {assignerLabel}</span>
                                            </span>
                                          );
                                        }
                                        return rawSender ? (
                                          <span className="truncate max-w-[160px]">{rawSender}</span>
                                        ) : null;
                                      })()}
                                      {item.workerNames && item.workerNames.length > 0 && (
                                        <span className="rounded-md border border-zinc-200/80 bg-zinc-50 px-1.5 py-0.5 font-semibold text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                                          Team: {item.workerNames.slice(0, 2).join(", ")}
                                        </span>
                                      )}
                                      {item.finishedAtIso && (
                                        <span className="rounded-md border border-violet-200/80 bg-violet-50 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-violet-700 dark:border-violet-800 dark:bg-violet-950/50 dark:text-violet-300">
                                          Finished{" "}
                                          {(() => {
                                            const fd = new Date(item.finishedAtIso);
                                            return Number.isNaN(fd.getTime())
                                              ? item.finishedAtIso.slice(11, 16)
                                              : fd.toLocaleTimeString("en-US", {
                                                  timeZone: "Africa/Cairo",
                                                  hour: "2-digit",
                                                  minute: "2-digit",
                                                  hour12: false,
                                                });
                                          })()}
                                        </span>
                                      )}
                                      {(item.returnedBySherif || (item.editsCount && item.editsCount > 0)) && (
                                        <span className="rounded-md border border-red-200 bg-red-50 px-1.5 py-0.5 font-bold text-red-700 dark:border-red-800 dark:bg-red-950/60 dark:text-red-300">
                                          Edits by Sherif
                                          {item.editsPreview
                                            ? ` · ${item.editsPreview.slice(0, 36)}`
                                            : item.editsCount
                                              ? ` (${item.editsCount})`
                                              : ""}
                                        </span>
                                      )}
                                      {item.badgeText && (
                                        <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                                          {item.badgeText}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </button>

                                {/* Hover / Focus-Visible Quick Mark Read Action */}
                                {!item.isRead && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleMarkItemRead(item);
                                    }}
                                    title="Mark as read"
                                    aria-label={`Mark "${item.title}" as read`}
                                    className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-transparent text-zinc-400 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 focus-visible:opacity-100 hover:border-zinc-200 hover:bg-white hover:text-emerald-600 dark:hover:border-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-emerald-400 transition-all cursor-pointer"
                                  >
                                    <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                                    </svg>
                                  </button>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Clean Footer */}
              <div className="flex items-center justify-between border-t border-zinc-200/80 bg-zinc-50/70 px-4 py-2 text-[11px] dark:border-zinc-800/90 dark:bg-zinc-900/60">
                <button
                  type="button"
                  onClick={() => {
                    closePopover(false);
                    onNavigateTab("alerts");
                  }}
                  className="font-semibold text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-white transition-colors cursor-pointer"
                >
                  View all HR alerts →
                </button>
                <button
                  type="button"
                  onClick={() => {
                    closePopover(false);
                    onNavigateTab("exceptions");
                  }}
                  className="font-semibold text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white transition-colors cursor-pointer"
                >
                  My requests
                </button>
              </div>
            </>
          )}
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}
