import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import webpush from "web-push";
import { extractBearerToken, verifyApprovedWorkerToken } from "@/lib/server/workerAiAuth";
import { isAllowedWebPushEndpoint } from "@/lib/server/pushValidation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_VAPID_PUBLIC_KEY =
  "BC4qV_AA_NGWwJUuOf3I5pKrblvWSHOhhSdY-F0ENgdfzZ3tqFEGPG6HcIj0tv-i8yGkeJA5puekWty8rLH5KQM";

const MAX_PAYLOAD_BYTES = 3600;
const MAX_SUBSCRIPTIONS_PER_REQUEST = 50;
const MAX_DELAY_MS = 3000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_CALLS = 60;
const uidRateBuckets = new Map<string, number[]>();

function getVapidConfig() {
  return {
    publicKey: (
      process.env.VAPID_PUBLIC_KEY ||
      process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ||
      DEFAULT_VAPID_PUBLIC_KEY
    ).trim(),
    privateKey: (process.env.VAPID_PRIVATE_KEY || "").trim(),
    subject: (process.env.VAPID_SUBJECT || "mailto:admin@mft.com").trim(),
  };
}

function checkRateLimit(uid: string): boolean {
  const now = Date.now();
  const prev = (uidRateBuckets.get(uid) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (prev.length >= RATE_LIMIT_MAX_CALLS) {
    uidRateBuckets.set(uid, prev);
    return false;
  }
  prev.push(now);
  uidRateBuckets.set(uid, prev);
  return true;
}

function base64UrlToBuffer(str: string): Buffer {
  const padding = "=".repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + padding).replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(b64, "base64");
}

function bufferToBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function validateVapidKeypair(subject: string, pub: string, priv: string): { valid: boolean; reason?: string } {
  if (!priv) {
    return { valid: false, reason: "VAPID_PRIVATE_KEY is not configured" };
  }
  if (!pub) {
    return { valid: false, reason: "VAPID_PUBLIC_KEY is not configured" };
  }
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

let configuredSig = "";
function ensureVapid(): { valid: boolean; reason?: string } {
  const cfg = getVapidConfig();
  const check = validateVapidKeypair(cfg.subject, cfg.publicKey, cfg.privateKey);
  if (!check.valid) {
    return check;
  }
  const sig = `${cfg.subject}|${cfg.publicKey}|${cfg.privateKey}`;
  if (configuredSig !== sig) {
    webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
    configuredSig = sig;
  }
  return { valid: true };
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
  const cfg = getVapidConfig();
  const check = validateVapidKeypair(cfg.subject, cfg.publicKey, cfg.privateKey);
  return NextResponse.json(
    {
      publicKey: cfg.publicKey,
      configured: check.valid,
      vapidValid: check.valid,
      reason: check.valid ? undefined : check.reason,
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
    const auth = await verifyApprovedWorkerToken(extractBearerToken(req.headers.get("authorization")));
    if (!auth.ok) {
      return NextResponse.json(
        { error: auth.error, sent: 0, failed: 0, goneEndpoints: [], errors: [] },
        { status: auth.status },
      );
    }

    if (!checkRateLimit(auth.uid)) {
      return NextResponse.json(
        { error: "Too many push requests. Please slow down.", sent: 0, failed: 0, goneEndpoints: [], errors: [] },
        { status: 429 },
      );
    }

    const vapidCheck = ensureVapid();
    if (!vapidCheck.valid) {
      console.error("[web-push] VAPID configuration error:", vapidCheck.reason);
      return NextResponse.json(
        { error: "Web push service is not configured", sent: 0, failed: 0, goneEndpoints: [], errors: [] },
        { status: 503 },
      );
    }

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
    if (subs.length > MAX_SUBSCRIPTIONS_PER_REQUEST) {
      return NextResponse.json(
        { error: `Too many subscriptions (max ${MAX_SUBSCRIPTIONS_PER_REQUEST})` },
        { status: 400 },
      );
    }

    const delayMs = typeof body.delayMs === "number" ? Math.min(Math.max(0, body.delayMs), MAX_DELAY_MS) : 0;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const errors: Array<{ endpoint: string; statusCode: number; code: string }> = [];
    const validSubs = subs.filter((s) => {
      if (!s || typeof s.endpoint !== "string" || !s.keys?.p256dh || !s.keys?.auth) return false;
      if (!isAllowedWebPushEndpoint(s.endpoint)) {
        errors.push({ endpoint: s.endpoint.slice(0, 120), statusCode: 400, code: "disallowed_endpoint" });
        return false;
      }
      return true;
    });

    if (validSubs.length === 0 && errors.length > 0) {
      return NextResponse.json(
        { error: "No allowed push subscription endpoints provided", sent: 0, failed: errors.length, goneEndpoints: [], errors },
        { status: 400 },
      );
    }

    const serialized = serializeCappedPayload(payload);
    const topic = sanitizeTopic(payload.topic);

    let sent = 0;
    let failed = errors.length;
    const goneEndpoints: string[] = [];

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
