"use client";

import { useCallback, useEffect, useState } from "react";
import type { Firestore } from "firebase/firestore";
import {
  getNotificationPermission,
  isIosDevice,
  isStandalonePwa,
  isWebPushSupported,
  saveRotatedSubscription,
  sendWebPushToWorkers,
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

const DISMISS_KEY = "mft.pwaBanner.dismissed";

export default function PwaPushBanner({ db, uid, workerName }: Props) {
  const [mounted, setMounted] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">("default");
  const [subscribed, setSubscribed] = useState(false);
  const [standalone, setStandalone] = useState(false);
  const [ios, setIos] = useState(false);
  const [pushSupported, setPushSupported] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    setMounted(true);
    setStandalone(isStandalonePwa());
    setIos(isIosDevice());
    setPushSupported(isWebPushSupported());
    setPermission(getNotificationPermission());
    try {
      setDismissed(sessionStorage.getItem(DISMISS_KEY) === "1");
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
    return () => navigator.serviceWorker?.removeEventListener("message", onSwMessage);
  }, [mounted, db, uid]);

  const handleEnablePush = useCallback(async () => {
    if (!db || !uid) return;
    setBusy(true);
    try {
      const res = await subscribeWorkerWebPush(db, uid);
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

  const handleSendTestPush = useCallback(async () => {
    if (!db || !uid) return;
    setTesting(true);
    try {
      const subRes = await subscribeWorkerWebPush(db, uid);
      if (!subRes.ok) {
        setSubscribed(false);
        toast.error("Push subscription not active", {
          description:
            subRes.reason === "save_failed"
              ? "Failed to save device push token to server. Please check connection and retry."
              : "Please re-enable notifications first.",
        });
        return;
      }
      setSubscribed(true);
      toast.info("🔒 Lock your phone screen now! · اقفل شاشة الهاتف الآن!", {
        description:
          "سيصلك إشعار على شاشة القفل خلال 4 ثوانٍ... (Sending push in 4 seconds so you can lock your screen)",
        duration: 5000,
      });
      const result = await sendWebPushToWorkers(db, {
        recipientUids: [uid],
        title: "MFT Lock Screen Alert 🔔",
        body: `مرحبًا ${workerName || ""}! إشعارات شاشة القفل تعمل بنجاح على هاتفك حتى والموقع مغلق.`,
        tab: "tasks",
        tag: "mft-lock-screen-test",
        urgent: true,
        requireInteraction: true,
        delayMs: 4000,
        allowLocalFallback: true,
      });
      if (result.sent > 0) {
        toast.success("Lock screen push delivered ✓", {
          description: `Delivered to ${result.sent} active device endpoint${result.sent === 1 ? "" : "s"}.`,
        });
      } else {
        setSubscribed(false);
        toast.error("Test push failed to deliver", {
          description:
            "Your browser endpoint may have expired. Tap Enable Notifications to register this device again.",
          duration: 8000,
        });
      }
    } catch {
      toast.error("Could not send test push");
    } finally {
      setTesting(false);
    }
  }, [db, uid, workerName]);

  const dismiss = () => {
    setDismissed(true);
    try {
      sessionStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* ignore */
    }
  };

  if (!mounted || !uid) return null;

  const needsIosInstall = ios && !standalone;
  const isDenied = permission === "denied";
  const needsPushEnable = pushSupported && (permission !== "granted" || !subscribed);
  const canInstallChrome = Boolean(installPrompt) && !standalone;

  // When already subscribed & no install prompt needed, show a compact status bar with lock-screen test
  if (!needsIosInstall && !needsPushEnable && !canInstallChrome) {
    return (
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-300">
          <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" />
          <span className="font-semibold">
            Background &amp; Lock Screen Push Active · إشعارات شاشة القفل مفعّلة
          </span>
        </div>
        <button
          type="button"
          onClick={() => void handleSendTestPush()}
          disabled={testing}
          className="rounded-lg border border-emerald-500/40 bg-white/80 dark:bg-zinc-900/80 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
        >
          {testing ? "🔒 Lock screen now (4s)…" : "🔔 Test Lock Screen (4s) · تجربة شاشة القفل"}
        </button>
      </div>
    );
  }

  if (dismissed) return null;

  return (
    <div className="mb-4 rounded-xl border-2 border-red-600/80 bg-gradient-to-r from-red-600/10 via-amber-500/5 to-transparent p-3.5 sm:p-4 shadow-sm">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-red-600 text-xs font-bold text-white">
              🔔
            </span>
            <p className="text-sm font-bold text-[var(--mft-text)]">
              {needsIosInstall
                ? "Install MFT App for Background Notifications · ثبّت التطبيق لتفعيل الإشعارات في الخلفية"
                : isDenied
                  ? "Notifications Blocked in Browser Settings · الإشعارات محظورة من إعدادات المتصفح"
                  : "Enable Background Mobile Notifications · تفعيل الإشعارات في الخلفية"}
            </p>
          </div>

          {needsIosInstall ? (
            <div className="space-y-1 text-xs text-[var(--mft-muted)]">
              <p dir="rtl" className="font-medium text-[var(--mft-text)]">
                📲 على الآيفون (Safari): اضغط على زر المشاركة{" "}
                <span className="inline-block rounded border border-current px-1.5 py-0.5 font-mono text-[11px]">
                  Share ↑
                </span>{" "}
                بالأسفل ثم اختر{" "}
                <strong className="text-red-600 dark:text-red-400">
                  Add to Home Screen (إضافة إلى الشاشة الرئيسية)
                </strong>{" "}
                لتصلك جميع الإشعارات في الخلفية حتى والهاتف مغلق.
              </p>
              <p>
                On iPhone/iPad Safari (iOS 16.4+), tap <strong>Share ↑</strong> →{" "}
                <strong>&ldquo;Add to Home Screen&rdquo;</strong>, then open MFT from your Home Screen and tap Enable Notifications.
              </p>
            </div>
          ) : isDenied ? (
            <div className="space-y-1 text-xs text-[var(--mft-muted)]">
              <p dir="rtl" className="font-medium text-[var(--mft-text)]">
                {ios
                  ? "على الآيفون: افتح الإعدادات (Settings) ← الإشعارات (Notifications) ← MFT Worker ← فعّل السماح بالإشعارات (Allow Notifications) ثم أعد تحميل التطبيق."
                  : "على أندرويد / Chrome: اضغط على أيقونة القفل أو الإعدادات بجانب رابط الموقع ← الأذونات (Permissions) ← الإشعارات (Notifications) ← سماح (Allow) ثم أعد التحميل."}
              </p>
              <p>
                {ios
                  ? "iPhone: Settings → Notifications → MFT Worker → Allow Notifications, then reopen the app."
                  : "Android Chrome: Tap the site settings icon in the address bar → Permissions → Notifications → Allow."}
              </p>
            </div>
          ) : (
            <p className="text-xs text-[var(--mft-muted)]">
              Get persistent alerts for shift reminders, auto clock-out, new tasks, chat messages, and HR approvals even when Chrome/Safari is closed or your phone is locked.
              <span className="block mt-0.5 font-medium text-[var(--mft-text)]" dir="rtl">
                استقبل تنبيهات الشيفت والانصراف التلقائي والمهام والرسائل فورًا على هاتفك وتبقى على الشاشة حتى والموقع مغلق.
              </span>
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {canInstallChrome && (
            <button
              type="button"
              onClick={() => void handleInstallClick()}
              className="rounded-lg bg-zinc-900 dark:bg-white px-3.5 py-2 text-xs font-bold text-white dark:text-zinc-900 hover:opacity-90 cursor-pointer"
            >
              📲 Install App · تثبيت التطبيق
            </button>
          )}
          {needsPushEnable && !isDenied && (
            <button
              type="button"
              onClick={() => void handleEnablePush()}
              disabled={busy}
              className="rounded-lg bg-red-600 px-3.5 py-2 text-xs font-bold text-white shadow-sm hover:bg-red-700 disabled:opacity-60 cursor-pointer"
            >
              {busy ? "Enabling…" : "🔔 Enable Notifications · تفعيل الإشعارات"}
            </button>
          )}
          <button
            type="button"
            onClick={dismiss}
            className="rounded-lg px-2 py-1.5 text-xs text-[var(--mft-muted)] hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            aria-label="Dismiss"
          >
            ✕
          </button>
        </div>
      </div>
    </div>
  );
}
