"use client";

import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  updateDoc,
  where,
  type Firestore,
} from "firebase/firestore";
import { getFirebase } from "@/lib/firebase";

async function getWorkerPushAuthHeaders(): Promise<Record<string, string> | null> {
  if (typeof window === "undefined") return null;
  const token = await getFirebase()?.auth.currentUser?.getIdToken().catch(() => null);
  if (!token) return null;
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
}

export const DEFAULT_VAPID_PUBLIC_KEY =
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ||
  "BC4qV_AA_NGWwJUuOf3I5pKrblvWSHOhhSdY-F0ENgdfzZ3tqFEGPG6HcIj0tv-i8yGkeJA5puekWty8rLH5KQM";

const LOCAL_SUB_KEY = "mft.webPush.sub";
const NATIVE_EXPO_TOKEN_RE = /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/;

export type StoredPushSubscription = {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
  userAgent?: string;
  platform?: string;
  createdAt?: string;
};

export function isNativeExpoPushToken(val: unknown): val is string {
  return typeof val === "string" && NATIVE_EXPO_TOKEN_RE.test(val.trim());
}

export function extractNativeExpoTokens(data: Record<string, unknown> | undefined): string[] {
  if (!data) return [];
  const set = new Set<string>();
  if (isNativeExpoPushToken(data.expoPushToken)) {
    set.add(data.expoPushToken.trim());
  }
  if (Array.isArray(data.expoPushTokens)) {
    for (const t of data.expoPushTokens) {
      if (isNativeExpoPushToken(t)) set.add(t.trim());
    }
  }
  return Array.from(set);
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function extractWebPushSubscriptions(
  data: Record<string, unknown> | undefined,
): StoredPushSubscription[] {
  if (!data) return [];
  const map = new Map<string, StoredPushSubscription>();

  if (Array.isArray(data.webPushSubscriptions)) {
    for (const s of data.webPushSubscriptions) {
      if (s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) {
        map.set(s.endpoint, s as StoredPushSubscription);
      }
    }
  }

  // Legacy backwards-compatible read only (never matches native Expo tokens)
  if (typeof data.expoPushToken === "string" && data.expoPushToken.startsWith("webp:")) {
    try {
      const parsed = JSON.parse(data.expoPushToken.slice(5));
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const s of arr) {
        if (s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) {
          map.set(s.endpoint, s as StoredPushSubscription);
        }
      }
    } catch {
      /* ignore invalid JSON */
    }
  }

  return Array.from(map.values());
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return (
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    nav.standalone === true
  );
}

export function isIosDevice(): boolean {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent || "";
  const isIOS = /iPad|iPhone|iPod/.test(ua);
  const isIPadOS =
    window.navigator.platform === "MacIntel" && window.navigator.maxTouchPoints > 1;
  return isIOS || isIPadOS;
}

export function isMobileDevice(): boolean {
  if (typeof window === "undefined") return false;
  return (
    isIosDevice() ||
    /Android|webOS|BlackBerry|IEMobile|Opera Mini/i.test(window.navigator.userAgent || "")
  );
}

export function isWebPushSupported(): boolean {
  if (typeof window === "undefined") return false;
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export function getNotificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

export async function registerWorkerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
    void reg.update().catch(() => {});
    await navigator.serviceWorker.ready;
    return reg;
  } catch (err) {
    console.warn("[WebPush] Service worker registration failed:", err);
    return null;
  }
}

const LOCAL_SUB_SIG_KEY = "mft.webPush.subSig.v1";
const WORKER_PUSH_SIG_TTL_MS = 24 * 60 * 60 * 1000;

async function saveSubscriptionToWorkerDoc(
  db: Firestore,
  uid: string,
  subJson: PushSubscriptionJSON,
  opts?: { force?: boolean },
): Promise<StoredPushSubscription | null> {
  if (!subJson.endpoint || !subJson.keys?.p256dh || !subJson.keys?.auth) return null;

  const entry: StoredPushSubscription = {
    endpoint: subJson.endpoint,
    expirationTime: subJson.expirationTime ?? null,
    keys: {
      p256dh: subJson.keys.p256dh,
      auth: subJson.keys.auth,
    },
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 160) : "",
    platform: isIosDevice() ? "ios" : isMobileDevice() ? "android" : "desktop",
    createdAt: new Date().toISOString(),
  };

  try {
    localStorage.setItem(LOCAL_SUB_KEY, JSON.stringify(entry));
  } catch {
    /* ignore */
  }

  const sig = `${uid}|${entry.endpoint}|${entry.keys.p256dh}|${entry.keys.auth}`;
  if (!opts?.force) {
    try {
      const rawSig = localStorage.getItem(LOCAL_SUB_SIG_KEY);
      if (rawSig) {
        const parsed = JSON.parse(rawSig) as { sig?: string; syncedAt?: number };
        if (
          parsed.sig === sig &&
          typeof parsed.syncedAt === "number" &&
          Date.now() - parsed.syncedAt < WORKER_PUSH_SIG_TTL_MS
        ) {
          return entry;
        }
      }
    } catch {
      /* ignore */
    }
  }

  try {
    const ref = doc(db, "workers", uid);
    const snap = await getDoc(ref);
    const rawData = snap.exists() ? (snap.data() as Record<string, unknown>) : undefined;
    const existing = extractWebPushSubscriptions(rawData);
    const hasNativeExpoToken = isNativeExpoPushToken(rawData?.expoPushToken);

    const alreadyStored = existing.some(
      (item) =>
        item &&
        item.endpoint === entry.endpoint &&
        item.keys?.p256dh === entry.keys.p256dh &&
        item.keys?.auth === entry.keys.auth,
    );
    if (alreadyStored && !opts?.force) {
      try {
        localStorage.setItem(LOCAL_SUB_SIG_KEY, JSON.stringify({ sig, syncedAt: Date.now() }));
      } catch {
        /* ignore */
      }
      return entry;
    }

    // Replace matching endpoint and keep up to 8 most recent device subscriptions
    const filtered = existing.filter(
      (item) => item && typeof item.endpoint === "string" && item.endpoint !== entry.endpoint,
    );
    const next = [entry, ...filtered].slice(0, 8);

    // 1. Primary path: save to `webPushSubscriptions` + `webPushUpdatedAt` (never clobbers native Expo token)
    try {
      await updateDoc(ref, {
        webPushSubscriptions: next,
        webPushUpdatedAt: serverTimestamp(),
      });
      try {
        localStorage.setItem(LOCAL_SUB_SIG_KEY, JSON.stringify({ sig, syncedAt: Date.now() }));
      } catch {
        /* ignore */
      }
      return entry;
    } catch (primaryErr) {
      // 2. Fallback for older Firestore rules ONLY if `expoPushToken` is NOT a native Expo APK token
      if (!hasNativeExpoToken) {
        await updateDoc(ref, {
          expoPushToken: `webp:${JSON.stringify(next)}`,
        });
        try {
          localStorage.setItem(LOCAL_SUB_SIG_KEY, JSON.stringify({ sig, syncedAt: Date.now() }));
        } catch {
          /* ignore */
        }
        return entry;
      }
      console.warn("[WebPush] Primary save failed & native expoPushToken protected:", primaryErr);
      return null;
    }
  } catch (err) {
    console.warn("[WebPush] Could not save subscription to Firestore:", err);
    return null;
  }
}

/**
 * Persists a rotated subscription forwarded from the Service Worker's
 * `pushsubscriptionchange` handler.
 */
export async function saveRotatedSubscription(
  db: Firestore,
  uid: string,
  subJson: PushSubscriptionJSON,
): Promise<boolean> {
  const saved = await saveSubscriptionToWorkerDoc(db, uid, subJson);
  return Boolean(saved);
}

/**
 * Removes expired 404/410 Web Push endpoints and `DeviceNotRegistered` native Expo
 * tokens from `workers/{uid}` so dead entries don't crowd out the 4-device cap.
 */
export async function pruneDeadWorkerPushTargets(
  db: Firestore,
  uid: string,
  goneEndpoints: string[],
  invalidExpoTokens: string[] = [],
): Promise<void> {
  if (!uid || (goneEndpoints.length === 0 && invalidExpoTokens.length === 0)) return;
  const goneSet = new Set(goneEndpoints);
  const invalidExpoSet = new Set(invalidExpoTokens);

  try {
    const ref = doc(db, "workers", uid);
    const snap = await getDoc(ref);
    if (!snap.exists()) return;
    const data = snap.data() as Record<string, unknown>;
    const patch: Record<string, unknown> = {};

    if (goneSet.size > 0 && Array.isArray(data.webPushSubscriptions)) {
      const prev = extractWebPushSubscriptions({ webPushSubscriptions: data.webPushSubscriptions });
      const remaining = prev.filter((s) => !goneSet.has(s.endpoint));
      if (remaining.length !== prev.length) {
        patch.webPushSubscriptions = remaining;
        patch.webPushUpdatedAt = serverTimestamp();
      }
    }

    if (goneSet.size > 0 && typeof data.expoPushToken === "string" && data.expoPushToken.startsWith("webp:")) {
      const legacySubs = extractWebPushSubscriptions({ expoPushToken: data.expoPushToken });
      const remainingLegacy = legacySubs.filter((s) => !goneSet.has(s.endpoint));
      if (remainingLegacy.length !== legacySubs.length) {
        patch.expoPushToken = remainingLegacy.length > 0 ? `webp:${JSON.stringify(remainingLegacy)}` : "";
      }
    }

    if (invalidExpoSet.size > 0 && isNativeExpoPushToken(data.expoPushToken)) {
      if (invalidExpoSet.has(data.expoPushToken.trim())) {
        patch.expoPushToken = "";
      }
    }

    if (Object.keys(patch).length > 0) {
      await updateDoc(ref, patch);
    }
  } catch {
    /* ignore permission errors when pruning peer worker docs */
  }
}

let cachedWorkerVapid: { publicKey: string; configured: boolean | null; fetchedAt: number } | null = null;

async function fetchWorkerVapidPublicKey(force = false): Promise<{ publicKey: string; configured: boolean | null }> {
  if (!force && cachedWorkerVapid && Date.now() - cachedWorkerVapid.fetchedAt < 60_000) {
    return { publicKey: cachedWorkerVapid.publicKey, configured: cachedWorkerVapid.configured };
  }
  try {
    const res = await fetch("/api/web-push", { cache: "no-store" });
    if (res.ok) {
      const json = (await res.json()) as { publicKey?: string; configured?: boolean; vapidValid?: boolean };
      const publicKey =
        typeof json.publicKey === "string" && json.publicKey.trim()
          ? json.publicKey.trim()
          : DEFAULT_VAPID_PUBLIC_KEY;
      const configured =
        typeof json.configured === "boolean"
          ? json.configured
          : typeof json.vapidValid === "boolean"
            ? json.vapidValid
            : null;
      cachedWorkerVapid = { publicKey, configured, fetchedAt: Date.now() };
      return { publicKey, configured };
    }
  } catch {
    /* fallback to default public key */
  }
  return {
    publicKey: DEFAULT_VAPID_PUBLIC_KEY,
    configured: cachedWorkerVapid?.configured ?? null,
  };
}

/**
 * Interactive subscription flow: requests permission, verifies live server VAPID key & expiration,
 * subscribes to PushManager, and saves the subscription to `workers/{uid}`.
 */
export async function subscribeWorkerWebPush(
  db: Firestore,
  uid: string,
  opts?: { force?: boolean },
): Promise<{ ok: boolean; reason?: string; subscription?: StoredPushSubscription; serverConfigured?: boolean | null }> {
  if (!isWebPushSupported()) {
    if (isIosDevice() && !isStandalonePwa()) {
      return { ok: false, reason: "ios_needs_install" };
    }
    return { ok: false, reason: "unsupported" };
  }

  const perm =
    Notification.permission === "default"
      ? await Notification.requestPermission()
      : Notification.permission;

  if (perm !== "granted") {
    return { ok: false, reason: "permission_denied" };
  }

  const reg = await registerWorkerServiceWorker();
  if (!reg) {
    return { ok: false, reason: "sw_failed" };
  }

  try {
    const vapidInfo = await fetchWorkerVapidPublicKey(Boolean(opts?.force));
    const appServerKey = urlBase64ToUint8Array(vapidInfo.publicKey);
    let sub = await reg.pushManager.getSubscription();

    if (sub) {
      const isExpired =
        typeof sub.expirationTime === "number" &&
        Number.isFinite(sub.expirationTime) &&
        sub.expirationTime <= Date.now() + 60_000;
      const existingKeyBuf = sub.options?.applicationServerKey;
      const keyMismatch =
        existingKeyBuf instanceof ArrayBuffer &&
        !uint8ArraysEqual(new Uint8Array(existingKeyBuf), appServerKey);

      if (isExpired || keyMismatch) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }

    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey.buffer as ArrayBuffer,
      });
    }

    const saved = await saveSubscriptionToWorkerDoc(db, uid, sub.toJSON(), { force: opts?.force });
    if (!saved) {
      return { ok: false, reason: "save_failed", serverConfigured: vapidInfo.configured };
    }
    return { ok: true, subscription: saved, serverConfigured: vapidInfo.configured };
  } catch (err) {
    console.warn("[WebPush] pushManager.subscribe error:", err);
    return { ok: false, reason: "subscribe_failed" };
  }
}

/**
 * Silent background sync on login: if permission is already granted, ensure
 * the service worker is registered and the PushSubscription is saved in Firestore.
 */
export async function syncWorkerWebPushIfGranted(
  db: Firestore,
  uid: string,
): Promise<boolean> {
  if (!isWebPushSupported() || Notification.permission !== "granted") {
    await registerWorkerServiceWorker();
    return false;
  }
  const res = await subscribeWorkerWebPush(db, uid);
  return res.ok;
}

/**
 * Fires a native OS notification through the Service Worker so it appears in the
 * mobile notification shade and lock screen.
 */
export async function showBackgroundNotification(payload: {
  title: string;
  body: string;
  url?: string;
  tab?: string;
  taskId?: string;
  tag?: string;
  dedupe?: boolean;
  urgent?: boolean;
  requireInteraction?: boolean;
}): Promise<void> {
  if (typeof window === "undefined" || !("Notification" in window)) return;
  if (Notification.permission !== "granted") return;

  const baseTag = payload.tag || payload.taskId || "mft";
  const resolvedTag = payload.dedupe && payload.tag ? baseTag : `${baseTag}-${Date.now()}`;
  const requireInteraction = payload.requireInteraction !== false;

  try {
    const reg = await navigator.serviceWorker?.getRegistration("/");
    if (reg && typeof reg.showNotification === "function") {
      try {
        await reg.showNotification(payload.title, {
          body: payload.body,
          icon: "/icons/icon-192.png",
          badge: "/icons/icon-192.png",
          tag: resolvedTag,
          silent: false,
          requireInteraction,
          data: {
            url: payload.url || (payload.tab ? `/dashboard?tab=${payload.tab}` : "/dashboard"),
            tab: payload.tab || null,
            taskId: payload.taskId || null,
          },
        });
        return;
      } catch {
        await reg.showNotification(payload.title, {
          body: payload.body,
          icon: "/icons/icon-192.png",
          tag: resolvedTag,
          data: {
            url: payload.url || (payload.tab ? `/dashboard?tab=${payload.tab}` : "/dashboard"),
            tab: payload.tab || null,
            taskId: payload.taskId || null,
          },
        });
        return;
      }
    }
    if (reg && reg.active) {
      reg.active.postMessage({
        type: "SHOW_LOCAL_NOTIFICATION",
        payload: { ...payload, tag: resolvedTag, requireInteraction },
      });
      return;
    }
  } catch {
    /* fallback below */
  }

  try {
    new Notification(payload.title, {
      body: payload.body,
      icon: "/icons/icon-192.png",
      tag: resolvedTag,
    });
  } catch {
    /* mobile browsers require ServiceWorkerRegistration.showNotification */
  }
}

/**
 * Sends a real Web Push + native Expo Push notification to one or more workers
 * via `/api/web-push` and `/api/expo-push`, with `keepalive: true` and dead-endpoint cleanup.
 */
export async function sendWebPushToWorkers(
  db: Firestore,
  opts: {
    recipientUids: string[];
    title: string;
    body: string;
    tab?: string;
    taskId?: string;
    url?: string;
    tag?: string;
    dedupe?: boolean;
    urgent?: boolean;
    requireInteraction?: boolean;
    topic?: string;
    delayMs?: number;
    channelId?: string;
    /** Only allow localStorage self-fallback for explicit self-test buttons (never peer sends). */
    allowLocalFallback?: boolean;
  },
): Promise<{ sent: number; failed: number; goneEndpoints: string[] }> {
  const subMap = new Map<string, StoredPushSubscription>();
  const endpointOwners = new Map<string, Set<string>>();
  const expoTokens = new Map<string, Set<string>>();

  for (const uid of opts.recipientUids) {
    try {
      const snap = await getDoc(doc(db, "workers", uid));
      if (!snap.exists()) continue;
      const data = snap.data() as Record<string, unknown>;
      const extracted = extractWebPushSubscriptions(data);
      for (const s of extracted) {
        subMap.set(s.endpoint, s);
        if (!endpointOwners.has(s.endpoint)) endpointOwners.set(s.endpoint, new Set());
        endpointOwners.get(s.endpoint)!.add(uid);
      }
      const nativeTokens = extractNativeExpoTokens(data);
      for (const tok of nativeTokens) {
        if (!expoTokens.has(tok)) expoTokens.set(tok, new Set());
        expoTokens.get(tok)!.add(uid);
      }
    } catch {
      /* ignore */
    }
  }

  // Only fall back to local device subscription when explicitly requested (e.g. self lock-screen test)
  if (subMap.size === 0 && opts.allowLocalFallback === true && typeof window !== "undefined") {
    try {
      const raw = localStorage.getItem(LOCAL_SUB_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as StoredPushSubscription;
        if (parsed?.endpoint && parsed?.keys?.p256dh && parsed?.keys?.auth) {
          subMap.set(parsed.endpoint, parsed);
        }
      }
    } catch {
      /* ignore */
    }
  }

  const allSubs = Array.from(subMap.values());
  const allExpoTokens = Array.from(expoTokens.keys());
  if (allSubs.length === 0 && allExpoTokens.length === 0) {
    return { sent: 0, failed: 0, goneEndpoints: [] };
  }

  const targetUrl = opts.url || (opts.tab ? `/dashboard?tab=${opts.tab}` : "/dashboard");
  let totalSent = 0;
  let totalFailed = 0;
  const goneEndpoints: string[] = [];
  const invalidExpoTokens: string[] = [];

  const authHeaders = await getWorkerPushAuthHeaders();
  if (!authHeaders) {
    return { sent: 0, failed: 0, goneEndpoints: [] };
  }

  const tasks: Promise<void>[] = [];

  if (allSubs.length > 0) {
    tasks.push(
      (async () => {
        try {
          const payloadStr = JSON.stringify({
            subscriptions: allSubs,
            delayMs: opts.delayMs,
            payload: {
              title: opts.title,
              body: opts.body,
              url: targetUrl,
              tab: opts.tab,
              taskId: opts.taskId,
              tag: opts.tag,
              dedupe: Boolean(opts.dedupe),
              urgent: Boolean(opts.urgent),
              requireInteraction: opts.requireInteraction !== false,
              topic: opts.topic,
            },
          });
          const res = await fetch("/api/web-push", {
            method: "POST",
            headers: authHeaders,
            keepalive: payloadStr.length < 60_000,
            body: payloadStr,
          });
          if (res.ok) {
            const data = (await res.json()) as {
              sent?: number;
              failed?: number;
              goneEndpoints?: string[];
            };
            totalSent += data.sent ?? 0;
            totalFailed += data.failed ?? 0;
            if (Array.isArray(data.goneEndpoints)) {
              goneEndpoints.push(...data.goneEndpoints);
            }
          } else {
            totalFailed += allSubs.length;
          }
        } catch (err) {
          totalFailed += allSubs.length;
          console.warn("[WebPush] sendWebPushToWorkers failed:", err);
        }
      })(),
    );
  }

  if (allExpoTokens.length > 0) {
    tasks.push(
      (async () => {
        try {
          const messages = allExpoTokens.map((to) => ({
            to,
            title: opts.title,
            body: opts.body,
            urgent: Boolean(opts.urgent),
            channelId: opts.channelId || (opts.urgent ? "urgent" : "default"),
            data: {
              url: targetUrl,
              tab: opts.tab || "tasks",
              taskId: opts.taskId || "",
            },
          }));
          const payloadStr = JSON.stringify({ messages });
          const res = await fetch("/api/expo-push", {
            method: "POST",
            headers: authHeaders,
            keepalive: payloadStr.length < 60_000,
            body: payloadStr,
          });
          if (res.ok) {
            const data = (await res.json()) as {
              sent?: number;
              failed?: number;
              invalidTokens?: string[];
            };
            totalSent += data.sent ?? 0;
            totalFailed += data.failed ?? 0;
            if (Array.isArray(data.invalidTokens)) {
              invalidExpoTokens.push(...data.invalidTokens);
            }
          }
        } catch (err) {
          console.warn("[ExpoPush] sendWebPushToWorkers expo delivery failed:", err);
        }
      })(),
    );
  }

  await Promise.all(tasks);

  // Best-effort dead-endpoint / dead-Expo-token pruning
  if (goneEndpoints.length > 0 || invalidExpoTokens.length > 0) {
    const affectedUids = new Set<string>();
    for (const ep of goneEndpoints) {
      endpointOwners.get(ep)?.forEach((u) => affectedUids.add(u));
    }
    for (const tok of invalidExpoTokens) {
      expoTokens.get(tok)?.forEach((u) => affectedUids.add(u));
    }
    await Promise.all(
      Array.from(affectedUids).map((uid) =>
        pruneDeadWorkerPushTargets(db, uid, goneEndpoints, invalidExpoTokens),
      ),
    );
  }

  return { sent: totalSent, failed: totalFailed, goneEndpoints };
}

/**
 * Sends a real Web Push notification to subscribed admins matching the given roles
 * (e.g., `["super_admin", "ops_admin"]` for task/chat updates, or `["super_admin", "hr_admin"]` for HR requests).
 */
export async function sendWebPushToAdmins(
  db: Firestore,
  opts: {
    roles: Array<"super_admin" | "ops_admin" | "account_manager" | "hr_admin">;
    targetEmails?: string[];
    title: string;
    body: string;
    url?: string;
    taskId?: string;
    tag?: string;
    dedupe?: boolean;
    urgent?: boolean;
    requireInteraction?: boolean;
    topic?: string;
  },
): Promise<void> {
  const subMap = new Map<string, StoredPushSubscription>();
  const targetEmailSet =
    Array.isArray(opts.targetEmails) && opts.targetEmails.length > 0
      ? new Set(opts.targetEmails.map((e) => e.trim().toLowerCase()).filter(Boolean))
      : null;

  const collectFromDoc = (data: Record<string, unknown> | undefined) => {
    if (!data) return;
    const role = data.role as
      | "super_admin"
      | "ops_admin"
      | "account_manager"
      | "hr_admin"
      | undefined;
    const normalizedRole = role === "account_manager" ? "ops_admin" : role;
    if (
      normalizedRole &&
      !opts.roles.includes(normalizedRole) &&
      !(role && opts.roles.includes(role))
    ) {
      return;
    }
    if (targetEmailSet && normalizedRole === "ops_admin") {
      const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
      if (!email || !targetEmailSet.has(email)) {
        return;
      }
    }

    if (Array.isArray(data.subscriptions)) {
      for (const s of data.subscriptions) {
        if (s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) {
          subMap.set(s.endpoint, s as StoredPushSubscription);
        }
      }
    } else if (
      data.subscription &&
      typeof (data.subscription as StoredPushSubscription).endpoint === "string" &&
      (data.subscription as StoredPushSubscription).keys?.p256dh &&
      (data.subscription as StoredPushSubscription).keys?.auth
    ) {
      const s = data.subscription as StoredPushSubscription;
      subMap.set(s.endpoint, s);
    }
  };

  try {
    const snap = await getDocs(collection(db, "adminPushSubscriptions"));
    snap.forEach((d) => collectFromDoc(d.data() as Record<string, unknown>));
  } catch {
    /* fallback below when adminPushSubscriptions is not in deployed Firestore rules */
  }

  try {
    const fallbackSnap = await getDocs(
      query(collection(db, "alerts"), where("type", "==", "admin_push_sub")),
    );
    fallbackSnap.forEach((d) => collectFromDoc(d.data() as Record<string, unknown>));
  } catch {
    /* ignore */
  }

  const allSubs = Array.from(subMap.values());
  if (allSubs.length === 0) return;

  try {
    const authHeaders = await getWorkerPushAuthHeaders();
    if (!authHeaders) return;
    const payloadStr = JSON.stringify({
      subscriptions: allSubs,
      payload: {
        title: opts.title,
        body: opts.body,
        url: opts.url || "/admin",
        taskId: opts.taskId,
        tag: opts.tag,
        dedupe: Boolean(opts.dedupe),
        urgent: Boolean(opts.urgent),
        requireInteraction: opts.requireInteraction !== false,
        topic: opts.topic,
      },
    });
    await fetch("/api/web-push", {
      method: "POST",
      headers: authHeaders,
      keepalive: payloadStr.length < 60_000,
      body: payloadStr,
    });
  } catch (err) {
    console.warn("[WebPush] sendWebPushToAdmins failed:", err);
  }
}
