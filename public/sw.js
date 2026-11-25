/* MFT Monkeys Worker Portal — Service Worker (Web Push + Mobile Lock Screen Notifications) */

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function buildNotificationOptions(payload) {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const title = String(safePayload.title || "MFT Monkeys").slice(0, 120);
  const body = String(safePayload.body || "You have a new update in MFT Worker Portal.").slice(0, 400);
  const url = typeof safePayload.url === "string" && safePayload.url.trim() ? safePayload.url.trim() : "/dashboard";

  // Dedupe mode preserves the exact stable tag so duplicate client/server triggers collapse
  // while `renotify: true` still wakes the Android/iOS lock screen.
  const rawTag = String(safePayload.tag || safePayload.taskId || "mft").slice(0, 64);
  let tag = rawTag;
  if (!safePayload.dedupe && !/-\d{10,}$/.test(rawTag)) {
    tag = `${rawTag}-${Date.now()}`;
  }

  const urgent = Boolean(safePayload.urgent);
  // Default to persistent notifications (stays on device until tapped or dismissed)
  const requireInteraction = safePayload.requireInteraction !== false;

  return {
    title,
    options: {
      body,
      icon: safePayload.icon || "/icons/icon-192.png",
      badge: safePayload.badge || "/icons/icon-192.png",
      tag,
      renotify: true,
      silent: false,
      requireInteraction,
      vibrate: urgent ? [300, 120, 300, 120, 400] : [200, 100, 200],
      timestamp: Date.now(),
      data: {
        url,
        tab: safePayload.tab || null,
        taskId: safePayload.taskId || null,
        ...(safePayload.data && typeof safePayload.data === "object" ? safePayload.data : {}),
      },
    },
  };
}

/**
 * Displays a notification with a 3-tier fallback so `event.waitUntil` NEVER rejects on
 * strict mobile browsers (prevents Apple iOS WebKit's 3-strike silent-push revocation).
 */
async function displayLockScreenNotification(payload) {
  const { title, options } = buildNotificationOptions(payload);
  try {
    await self.registration.showNotification(title, options);
  } catch {
    try {
      await self.registration.showNotification(title, {
        body: options.body,
        icon: "/icons/icon-192.png",
        tag: options.tag,
        data: options.data,
      });
    } catch {
      await self.registration.showNotification(title, {
        body: options.body || "You have a new MFT update.",
      });
    }
  }

  try {
    if (self.navigator && typeof self.navigator.setAppBadge === "function") {
      const count =
        payload && typeof payload.badgeCount === "number" && payload.badgeCount > 0
          ? payload.badgeCount
          : 1;
      await self.navigator.setAppBadge(count);
    }
  } catch {
    /* ignore badge errors */
  }
}

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        payload = { title: "MFT Monkeys", body: event.data.text() };
      } catch {
        payload = { title: "MFT Monkeys", body: "You have a new update." };
      }
    }
  }

  event.waitUntil(displayLockScreenNotification(payload));
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        let appServerKey = event.oldSubscription?.options?.applicationServerKey || null;
        if (!appServerKey) {
          const res = await fetch("/api/web-push", { cache: "no-store" });
          if (res.ok) {
            const data = await res.json();
            if (data && typeof data.publicKey === "string") {
              appServerKey = urlBase64ToUint8Array(data.publicKey).buffer;
            }
          }
        }
        if (!appServerKey) return;

        const newSub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey,
        });
        const subJson = newSub.toJSON();
        const clientList = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        for (const client of clientList) {
          client.postMessage({
            type: "MFT_PUSH_SUBSCRIPTION_CHANGED",
            subscription: subJson,
          });
        }
      } catch {
        /* will re-sync on next app open */
      }
    })(),
  );
});

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "SHOW_LOCAL_NOTIFICATION" && msg.payload) {
    event.waitUntil(displayLockScreenNotification(msg.payload));
  } else if (msg.type === "CLEAR_BADGE") {
    if (self.navigator && typeof self.navigator.clearAppBadge === "function") {
      event.waitUntil(self.navigator.clearAppBadge().catch(() => {}));
    }
  }
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = typeof data.url === "string" && data.url.trim() ? data.url.trim() : "/dashboard";
  const absUrl = new URL(targetUrl, self.location.origin).href;

  event.waitUntil(
    (async () => {
      try {
        if (self.navigator && typeof self.navigator.clearAppBadge === "function") {
          await self.navigator.clearAppBadge();
        }
      } catch {
        /* ignore */
      }

      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      // Prefer an already-open `/dashboard` window over `/` login or `/register`
      const sameOriginClients = clientList.filter((c) => {
        try {
          return new URL(c.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      const dashboardClient = sameOriginClients.find((c) => {
        try {
          return new URL(c.url).pathname.startsWith("/dashboard");
        } catch {
          return false;
        }
      });
      const chosen = dashboardClient || sameOriginClients[0] || null;

      if (chosen) {
        try {
          if (!dashboardClient && "navigate" in chosen && typeof chosen.navigate === "function") {
            await chosen.navigate(absUrl);
          } else if (chosen.url !== absUrl && "navigate" in chosen && typeof chosen.navigate === "function" && data.taskId) {
            await chosen.navigate(absUrl);
          }
        } catch {
          /* ignore navigate restrictions */
        }
        if ("focus" in chosen) {
          await chosen.focus();
        }
        chosen.postMessage({
          type: "MFT_NOTIFICATION_CLICK",
          url: targetUrl,
          tab: data.tab || null,
          taskId: data.taskId || null,
        });
        return;
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(absUrl);
      }
    })(),
  );
});
