import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import webpush from "web-push";
import {
  decodeFirestoreDoc,
  extractBearerToken,
  firestoreGetDocument,
  getFirebaseApiKey,
  getFirebaseProjectId,
} from "@/lib/server/workerAiAuth";
import { isAllowedWebPushEndpoint } from "@/lib/server/pushValidation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_VAPID_PUBLIC_KEY =
  "BC4qV_AA_NGWwJUuOf3I5pKrblvWSHOhhSdY-F0ENgdfzZ3tqFEGPG6HcIj0tv-i8yGkeJA5puekWty8rLH5KQM";

const notifiedUids = new Map<string, number>();

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function loadServiceAccount(): { clientEmail: string; privateKey: string } | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as { client_email?: string; private_key?: string };
      if (parsed.client_email && parsed.private_key) {
        return {
          clientEmail: parsed.client_email,
          privateKey: parsed.private_key.replace(/\\n/g, "\n"),
        };
      }
    } catch {
      /* ignore */
    }
  }
  const email = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const key = process.env.FIREBASE_PRIVATE_KEY?.trim();
  if (email && key) {
    return { clientEmail: email, privateKey: key.replace(/\\n/g, "\n") };
  }
  return null;
}

async function getServiceAccountToken(): Promise<string | null> {
  const sa = loadServiceAccount();
  if (!sa) return null;
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 3600;
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: sa.clientEmail,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: "https://oauth2.googleapis.com/token",
      iat,
      exp,
    }),
  );
  const signingInput = `${header}.${claim}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const assertion = `${signingInput}.${base64UrlEncode(signer.sign(sa.privateKey))}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { access_token?: string };
  return json.access_token || null;
}

/**
 * Authenticated registration notifier for newly signed-up (pending) workers.
 * Verifies the Firebase ID token & confirms `workers/{uid}` exists with `status === "pending"`,
 * then dispatches Web Push directly to `super_admin` (Sherif) & `hr_admin` devices without
 * ever exposing `adminPushSubscriptions` to unapproved accounts.
 */
export async function POST(req: NextRequest) {
  try {
    const idToken = extractBearerToken(req.headers.get("authorization"));
    if (!idToken) {
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    const apiKey = getFirebaseApiKey();
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken }),
      },
    );
    if (!lookupRes.ok) {
      return NextResponse.json({ ok: false, error: "Invalid token" }, { status: 401 });
    }
    const lookupJson = (await lookupRes.json()) as { users?: Array<{ localId?: string; email?: string }> };
    const uid = lookupJson.users?.[0]?.localId;
    if (!uid) {
      return NextResponse.json({ ok: false, error: "Invalid user" }, { status: 401 });
    }

    // Strict 1/hour per-UID anti-spam lock
    const prevNotified = notifiedUids.get(uid) ?? 0;
    if (Date.now() - prevNotified < 3_600_000) {
      return NextResponse.json({ ok: true, deduped: true });
    }

    const workerDoc = await firestoreGetDocument(`workers/${uid}`, idToken).catch(() => null);
    if (!workerDoc || String(workerDoc.data.status || "") !== "pending") {
      return NextResponse.json({ ok: false, error: "Not a pending registration" }, { status: 403 });
    }
    notifiedUids.set(uid, Date.now());

    const fullName =
      `${String(workerDoc.data.firstName || "").trim()} ${String(workerDoc.data.lastName || "").trim()}`.trim() ||
      String(workerDoc.data.email || "New Hire");
    const roleLabel = String(workerDoc.data.role || "Team Member");
    const deptLabel = String(workerDoc.data.department || "General");

    const pub = (
      process.env.VAPID_PUBLIC_KEY ||
      process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ||
      DEFAULT_VAPID_PUBLIC_KEY
    ).trim();
    const priv = (process.env.VAPID_PRIVATE_KEY || "").trim();
    const subject = (process.env.VAPID_SUBJECT || "mailto:admin@mft.com").trim();
    if (!priv || !pub) {
      return NextResponse.json({ ok: true, pushSkipped: "vapid_unconfigured" });
    }

    const saToken = await getServiceAccountToken().catch(() => null);
    if (!saToken) {
      return NextResponse.json({ ok: true, pushSkipped: "no_service_account" });
    }

    const projectId = getFirebaseProjectId();
    const listUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/adminPushSubscriptions?pageSize=50`;
    const subsRes = await fetch(listUrl, {
      headers: { Authorization: `Bearer ${saToken}` },
      cache: "no-store",
    });
    if (!subsRes.ok) {
      return NextResponse.json({ ok: true, pushSkipped: "subs_read_failed" });
    }
    const subsJson = (await subsRes.json()) as {
      documents?: Array<{ name?: string; fields?: Record<string, Record<string, unknown>> }>;
    };

    const subsMap = new Map<string, { endpoint: string; keys: { p256dh: string; auth: string } }>();
    for (const raw of subsJson.documents ?? []) {
      const rec = decodeFirestoreDoc(raw);
      const adminRole = String(rec.data.role || "");
      if (adminRole !== "super_admin" && adminRole !== "hr_admin") continue;
      const list = Array.isArray(rec.data.subscriptions)
        ? rec.data.subscriptions
        : rec.data.subscription
          ? [rec.data.subscription]
          : [];
      for (const s of list) {
        const sub = s as { endpoint?: string; keys?: { p256dh?: string; auth?: string } } | undefined;
        if (sub?.endpoint && sub.keys?.p256dh && sub.keys?.auth && isAllowedWebPushEndpoint(sub.endpoint)) {
          subsMap.set(sub.endpoint, {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
          });
        }
      }
    }

    if (subsMap.size === 0) {
      return NextResponse.json({ ok: true, sent: 0 });
    }

    webpush.setVapidDetails(subject, pub, priv);
    const payload = JSON.stringify({
      title: `👤 New Hire Registration: ${fullName}`,
      body: `${fullName} (${roleLabel} · ${deptLabel}) registered and is awaiting approval.`,
      url: "/admin/workers?status=pending",
      tag: `mft-ev-worker_reg_${uid}`,
      dedupe: true,
      urgent: true,
      requireInteraction: true,
      badgeCount: 1,
    });

    let sent = 0;
    await Promise.all(
      Array.from(subsMap.values()).map(async (sub) => {
        try {
          await webpush.sendNotification(sub, payload, { TTL: 86400, urgency: "high" });
          sent += 1;
        } catch {
          /* ignore individual delivery errors */
        }
      }),
    );

    return NextResponse.json({ ok: true, sent });
  } catch (err) {
    console.warn("[notify-registration] error:", err);
    return NextResponse.json({ ok: false, error: "Server error" }, { status: 500 });
  }
}
