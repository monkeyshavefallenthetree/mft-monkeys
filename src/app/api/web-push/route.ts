import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import webpush from "web-push";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VAPID_PUBLIC_KEY =
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ||
  "BC4qV_AA_NGWwJUuOf3I5pKrblvWSHOhhSdY-F0ENgdfzZ3tqFEGPG6HcIj0tv-i8yGkeJA5puekWty8rLH5KQM";

const VAPID_PRIVATE_KEY =
  process.env.VAPID_PRIVATE_KEY ||
  "af3SqNjdI2lIBaIVJKL4jzjydfPpHJKT8Q1YkvmWxrk";

const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:admin@mft.com";

/** Maximum UTF-8 byte length safely below Apple APNs / FCM 4KB Web Push limit. */
const MAX_PAYLOAD_BYTES = 3600;

function base64UrlToBuffer(str: string): Buffer {
  const padding = "=".repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + padding).replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(b64, "base64");
}

function bufferToBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function validateVapidKeypair(subject: string, pub: string, priv: string): { valid: boolean; reason?: string } {
  if (!/^mailto:|^https:\/\//i.test(subject)) {
    return { valid: false, reason: "VAPID_SUBJECT must start with mailto: or https://" };
  }
  try {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(base64UrlToBuffer(priv));
    const derivedPub = bufferToBase64Url(ecdh.getPublicKey());
    if (derivedPub !== pub) {
      return { valid: false, reason: "VAPID_PUBLIC_KEY does not match VAPID_PRIVATE_KEY" };
    }
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Invalid VAPID key format",
    };
  }
}

let configured = false;
function ensureVapid() {
  if (configured) return;
  const check = validateVapidKeypair(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  if (!check.valid) {
    console.error("[web-push] VAPID configuration error:", check.reason);
  }
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  configured = true;
}

function truncateUtf8(str: string, maxChars: number): string {
  const clean = String(str || "").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function sanitizeTopic(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = String(raw).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  return cleaned || undefined;
}

function serializeCappedPayload(payload: WebPushPayload): string {
  const baseTag = String(payload.tag || payload.taskId || "mft").slice(0, 64);
  const tag = payload.dedupe && payload.tag ? baseTag : `${baseTag}-${Date.now()}`;
  const urgent = Boolean(payload.urgent);
  const requireInteraction = payload.requireInteraction !== false;

  const obj = {
    title: truncateUtf8(payload.title, 120),
    body: truncateUtf8(payload.body || "", 400),
    url: payload.url || "/dashboard",
    tab: payload.tab,
    taskId: payload.taskId,
    tag,
    dedupe: Boolean(payload.dedupe),
    urgent,
    requireInteraction,
    badgeCount: typeof payload.badgeCount === "number" && payload.badgeCount > 0 ? payload.badgeCount : 1,
    data: payload.data || {},
  };

  let serialized = JSON.stringify(obj);
  if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
    obj.body = truncateUtf8(obj.body, 160);
    obj.data = {};
    serialized = JSON.stringify(obj);
  }
  return serialized;
}

type StoredPushSubscription = {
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

type WebPushPayload = {
  title: string;
  body: string;
  url?: string;
  tab?: string;
  taskId?: string;
  tag?: string;
  dedupe?: boolean;
  urgent?: boolean;
  requireInteraction?: boolean;
  badgeCount?: number;
  topic?: string;
  data?: Record<string, string>;
};

export async function GET() {
  const check = validateVapidKeypair(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  return NextResponse.json(
    {
      publicKey: VAPID_PUBLIC_KEY,
      vapidValid: check.valid,
    },
    {
      headers: {
        "Cache-Control": "no-store",
      },
    },
  );
}

export async function POST(req: NextRequest) {
  try {
    ensureVapid();
    const body = (await req.json()) as {
      subscriptions?: StoredPushSubscription[];
      payload?: WebPushPayload;
      delayMs?: number;
    };

    const subs = Array.isArray(body.subscriptions) ? body.subscriptions : [];
    const payload = body.payload;

    if (!payload || !payload.title) {
      return NextResponse.json({ error: "Missing notification payload.title" }, { status: 400 });
    }
    if (subs.length === 0) {
      return NextResponse.json({ sent: 0, failed: 0, goneEndpoints: [], errors: [] });
    }

    const delayMs = typeof body.delayMs === "number" ? Math.min(Math.max(0, body.delayMs), 8000) : 0;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const validSubs = subs.filter(
      (s) => s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth,
    );

    const serialized = serializeCappedPayload(payload);
    const topic = sanitizeTopic(payload.topic);

    let sent = 0;
    let failed = 0;
    const goneEndpoints: string[] = [];
    const errors: Array<{ endpoint: string; statusCode: number; code: string }> = [];

    await Promise.all(
      validSubs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: {
                p256dh: sub.keys.p256dh,
                auth: sub.keys.auth,
              },
            },
            serialized,
            {
              TTL: 86400,
              urgency: "high",
              ...(topic ? { topic } : {}),
            },
          );
          sent += 1;
        } catch (err: unknown) {
          failed += 1;
          const statusCode =
            err && typeof err === "object" && "statusCode" in err
              ? Number((err as { statusCode?: number }).statusCode)
              : 0;
          if (statusCode === 404 || statusCode === 410) {
            goneEndpoints.push(sub.endpoint);
            errors.push({ endpoint: sub.endpoint, statusCode, code: "subscription_gone" });
          } else if (statusCode === 401 || statusCode === 403) {
            console.warn("[web-push] VAPID auth mismatch (401/403):", sub.endpoint);
            errors.push({ endpoint: sub.endpoint, statusCode, code: "vapid_auth_error" });
          } else {
            console.warn("[web-push] send error:", statusCode, err);
            errors.push({ endpoint: sub.endpoint, statusCode, code: "delivery_failed" });
          }
        }
      }),
    );

    return NextResponse.json({ sent, failed, goneEndpoints, errors });
  } catch (e) {
    console.error("[web-push] route error:", e);
    return NextResponse.json({ error: "Web push server error" }, { status: 500 });
  }
}
