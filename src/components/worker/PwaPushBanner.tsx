"use client";

import { useCallback, useEffect, useState } from "react";
import type { Firestore } from "firebase/firestore";
import {
  getNotificationPermission,
  isIosDevice,
  isStandalonePwa,
  isWebPushSupported,
  saveRotatedSubscription,
  showBackgroundNotification,
  subscribeWorkerWebPush,
  syncWorkerWebPushIfGranted,
} from "@/lib/worker/webPush";
import { toast } from "@/lib/worker/feedback";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

interface Props {
  db: Firestore | null;
  uid: string | null;
  workerName?: string;
}

const DISMISS_KEY = "mft.pwaBanner.snoozedUntil";
const STANDALONE_DISMISS_KEY = "mft.pwaBanner.standaloneSnoozedUntil";
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000; // 7-day snooze for regular browser tabs
const STANDALONE_SNOOZE_MS = 24 * 60 * 60 * 1000; // 24h max snooze inside Home Screen app

export default function PwaPushBanner({ db, uid }: Props) {
  const [mounted, setMounted] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">("default");
  const [subscribed, setSubscribed] = useState(false);
  const [standalone, setStandalone] = useState(false);
  const [ios, setIos] = useState(false);
  const [pushSupported, setPushSupported] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    setMounted(true);
    const isStandaloneNow = isStandalonePwa();
    setStandalone(isStandaloneNow);
    setIos(isIosDevice());
    setPushSupported(isWebPushSupported());
    setPermission(getNotificationPermission());
    try {
      // Never let an earlier Safari browser dismissal hide the 1-tap push activator
      // after the user adds the app to their iPhone/Android Home Screen.
      const activeKey = isStandaloneNow ? STANDALONE_DISMISS_KEY : DISMISS_KEY;
      const rawUntil = localStorage.getItem(activeKey);
      const untilMs = rawUntil ? Number(rawUntil) : 0;
      setDismissed(Number.isFinite(untilMs) && untilMs > Date.now());
    } catch {
      /* ignore */
    }

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    return () => window.removeEventListener("beforeinstallprompt", onBeforeInstall);
  }, []);

  // Automatically register Service Worker & sync Web Push subscription if permission is already granted
  useEffect(() => {
    if (!mounted || !db || !uid) return;
    syncWorkerWebPushIfGranted(db, uid)
      .then((ok) => {
        setSubscribed(ok);
        setPermission(getNotificationPermission());
      })
      .catch(() => {});

    // Persist rotated subscriptions from SW `pushsubscriptionchange`
    const onSwMessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (msg && msg.type === "MFT_PUSH_SUBSCRIPTION_CHANGED" && msg.subscription) {
        void saveRotatedSubscription(db, uid, msg.subscription).then((saved) => {
          if (saved) setSubscribed(true);
        });
      }
    };
    navigator.serviceWorker?.addEventListener("message", onSwMessage);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void syncWorkerWebPushIfGranted(db, uid).then((ok) => {
          setSubscribed(ok);
          setPermission(getNotificationPermission());
        });
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      navigator.serviceWorker?.removeEventListener("message", onSwMessage);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [mounted, db, uid]);

  const handleEnablePush = useCallback(async () => {
    if (!db || !uid) return;
    setBusy(true);
    try {
      const res = await subscribeWorkerWebPush(db, uid, { force: true });
      setPermission(getNotificationPermission());
      if (res.ok) {
        setSubscribed(true);
        void showBackgroundNotification({
          title: "MFT Notifications Enabled 🔔",
          body: "تم تفعيل إشعارات شاشة القفل والخلفية بنجاح!",
          tab: "tasks",
          tag: "mft-push-enabled",
          dedupe: true,
        });
        toast.success("Background notifications enabled 🔔", {
          description: "تم تفعيل الإشعارات في الخلفية بنجاح — ستصلك التنبيهات حتى والتطبيق مغلق.",
          duration: 6000,
        });
      } else if (res.reason === "ios_needs_install") {
        toast.info("Install to Home Screen first", {
          description:
            "على أجهزة iPhone: اضغط زر المشاركة (Share ↑) ثم اختر Add to Home Screen لتفعيل الإشعارات.",
          duration: 8000,
        });
      } else if (res.reason === "permission_denied") {
        toast.error("Notification permission blocked", {
          description: ios
            ? "On iPhone: Settings → Notifications → MFT Worker → Allow Notifications."
            : "On Android/Chrome: Tap the lock icon next to the URL → Permissions → Notifications → Allow.",
          duration: 9000,
        });
      } else if (res.reason === "save_failed") {
        toast.error("Could not save push subscription", {
          description:
            "Permission was granted, but saving to the server failed. Check your internet connection and tap Enable again.",
          duration: 8000,
        });
      } else {
        toast.error("Could not enable background push", {
          description: "Please try again or check your browser settings.",
        });
      }
    } finally {
      setBusy(false);
    }
  }, [db, uid, ios]);

  const handleInstallClick = useCallback(async () => {
    if (!installPrompt) return;
    try {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice.outcome === "accepted") {
        setInstallPrompt(null);
        setStandalone(true);
        if (db && uid && Notification.permission !== "granted") {
          void handleEnablePush();
        }
      }
    } catch {
      /* ignore */
    }
  }, [installPrompt, db, uid, handleEnablePush]);

  const dismiss = () => {
    setDismissed(true);
    try {
      if (standalone) {
        localStorage.setItem(STANDALONE_DISMISS_KEY, String(Date.now() + STANDALONE_SNOOZE_MS));
      } else {
        localStorage.setItem(DISMISS_KEY, String(Date.now() + SNOOZE_MS));
      }
    } catch {
      /* ignore */
    }
  };

  if (!mounted || !uid) return null;

  const needsIosInstall = ios && !standalone;
  const isDenied = permission === "denied";
  const needsPushEnable = pushSupported && (permission !== "granted" || !subscribed);
  const canInstallChrome = Boolean(installPrompt) && !standalone;

  // Already active & installed — stay completely silent (Push Settings + 4s test live inside Notification Bell)
  if (!needsIosInstall && !needsPushEnable && !canInstallChrome) {
    return null;
  }

  if (dismissed) return null;

  return (
    <div className="mft-compact-strip border-amber-300/80 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/30 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0 flex-1 flex items-center gap-2.5">
          <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-xs">
            🔔
          </span>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
              {needsIosInstall
                ? "Install MFT App on Home Screen for background alerts (Safari → Share ↑ → Add to Home Screen)"
                : isDenied
                  ? "Notifications are blocked — allow them in browser settings for shift & task alerts."
                  : "Enable mobile & desktop notifications for 2h check-in, tasks, and HR alerts."}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {canInstallChrome && (
            <button
              type="button"
              onClick={() => void handleInstallClick()}
              className="rounded-lg bg-zinc-900 dark:bg-white px-2.5 py-1 text-[11px] font-semibold text-white dark:text-zinc-900 hover:opacity-90 cursor-pointer"
            >
              Install App
            </button>
          )}
          {needsPushEnable && !isDenied && (
            <button
              type="button"
              onClick={() => void handleEnablePush()}
              disabled={busy}
              className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-xs hover:bg-red-700 disabled:opacity-60 cursor-pointer"
            >
              {busy ? "Enabling…" : "Enable Push"}
            </button>
          )}
          <button
            type="button"
            onClick={dismiss}
            className="rounded-lg px-2 py-1 text-[11px] font-medium text-zinc-500 hover:bg-black/5 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-100 cursor-pointer"
            title="Snooze for 7 days"
            aria-label="Snooze notification banner for 7 days"
          >
            ✕
          </button>
        </div>
      </div>
    </div>
  );
}
