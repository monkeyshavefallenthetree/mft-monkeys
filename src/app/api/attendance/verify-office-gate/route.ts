import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { cairoYmd } from "@/lib/worker/cairoTime";
import {
  computeDailyOfficePin,
  matchOfficeNetworkIp,
  normalizeIpString,
  type HrSettings,
  type OfficeNetworkItem,
} from "@/lib/worker/hrShared";
import {
  extractBearerToken,
  firestoreGetDocument,
  verifyApprovedWorkerToken,
} from "@/lib/server/workerAiAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_SECRET_ATTEMPTS = 10;
const secretAttemptBuckets = new Map<string, number[]>();

interface CachedServiceToken {
  token: string;
  expiresAtMs: number;
}
let cachedSaToken: CachedServiceToken | null = null;

function checkSecretRateLimit(uid: string): boolean {
  const now = Date.now();
  const prev = (secretAttemptBuckets.get(uid) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (prev.length >= RATE_MAX_SECRET_ATTEMPTS) {
    secretAttemptBuckets.set(uid, prev);
    return false;
  }
  prev.push(now);
  secretAttemptBuckets.set(uid, prev);
  return true;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeDigits(str: string): string {
  return str
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();
}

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
      /* ignore invalid JSON */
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
  const nowMs = Date.now();
  if (cachedSaToken && cachedSaToken.expiresAtMs - 60_000 > nowMs) {
    return cachedSaToken.token;
  }
  const iat = Math.floor(nowMs / 1000);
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
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) return null;
  cachedSaToken = {
    token: json.access_token,
    expiresAtMs: nowMs + (Number(json.expires_in) || 3600) * 1000,
  };
  return cachedSaToken.token;
}

function getTrustedPcHmacKey(deviceSecret: string): string {
  const serverKey = (
    process.env.OFFICE_GATE_SIGNING_SECRET ||
    process.env.CRON_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "mft-office-gate-hmac-v1"
  ).trim();
  return crypto.createHash("sha256").update(`${serverKey}::${deviceSecret}`).digest("hex");
}

function signTrustedPcToken(deviceSecret: string, label: string): string {
  const payload = base64UrlEncode(
    JSON.stringify({
      v: 1,
      label: label.trim().slice(0, 80) || "جهاز كمبيوتر الشركة",
      iat: Date.now(),
    }),
  );
  const sig = crypto
    .createHmac("sha256", getTrustedPcHmacKey(deviceSecret))
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifyTrustedPcToken(token: string, deviceSecret: string): { valid: boolean; label?: string } {
  if (!token || !token.includes(".")) return { valid: false };
  const [payload, sig] = token.split(".", 2);
  if (!payload || !sig) return { valid: false };
  const expected = crypto
    .createHmac("sha256", getTrustedPcHmacKey(deviceSecret))
    .update(payload)
    .digest("base64url");
  if (!timingSafeEqualStr(sig, expected)) return { valid: false };
  try {
    const raw = Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const parsed = JSON.parse(raw) as { label?: string };
    return { valid: true, label: parsed.label || "جهاز كمبيوتر الشركة" };
  } catch {
    return { valid: false };
  }
}

function extractRequestIp(req: NextRequest): string {
  const raw =
    req.headers.get("x-vercel-forwarded-for") ||
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for") ||
    req.headers.get("x-real-ip") ||
    "";
  const first = raw.split(",")[0]?.trim() || "";
  return normalizeIpString(first);
}

async function loadOfficeGateConfig(workerIdToken: string): Promise<{
  hr: Partial<HrSettings>;
  secrets: {
    officePinFixedCode: string;
    officePinSalt: string;
    officeDeviceAuthSecret: string;
  };
}> {
  const hrDoc = await firestoreGetDocument("settings/hr", workerIdToken);
  const hr = (hrDoc?.data ?? {}) as Partial<HrSettings>;

  let secretDocData: Record<string, unknown> = {};
  const saToken = await getServiceAccountToken().catch(() => null);
  if (saToken) {
    const secDoc = await firestoreGetDocument("settings/hrSecrets", saToken).catch(() => null);
    if (secDoc?.data) secretDocData = secDoc.data;
  }

  const officePinFixedCode = String(
    secretDocData.officePinFixedCode ||
      process.env.OFFICE_PIN_FIXED_CODE ||
      hr.officePinFixedCode ||
      "2026",
  ).trim();

  const officePinSalt = String(
    secretDocData.officePinSalt ||
      process.env.OFFICE_PIN_SALT ||
      hr.officePinSalt ||
      "mft_office_pin_2026",
  ).trim();

  const officeDeviceAuthSecret = String(
    secretDocData.officeDeviceAuthSecret ||
      process.env.OFFICE_DEVICE_AUTH_SECRET ||
      hr.officeDeviceAuthSecret ||
      "MFT-OFFICE-2026",
  ).trim();

  return {
    hr,
    secrets: { officePinFixedCode, officePinSalt, officeDeviceAuthSecret },
  };
}

export async function POST(req: NextRequest) {
  try {
    const auth = await verifyApprovedWorkerToken(extractBearerToken(req.headers.get("authorization")));
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status });
    }

    const body = (await req.json().catch(() => ({}))) as {
      action?: "check_wifi" | "verify_pin" | "authorize_pc" | "verify_trusted_pc";
      pin?: string;
      setupCode?: string;
      deviceLabel?: string;
      trustedToken?: string;
    };

    const action = body.action || "check_wifi";
    const { hr, secrets } = await loadOfficeGateConfig(auth.idToken);

    if (action === "check_wifi") {
      const serverIp = extractRequestIp(req);
      const networks = Array.isArray(hr.officeNetworks) ? (hr.officeNetworks as OfficeNetworkItem[]) : [];
      const matched = serverIp ? matchOfficeNetworkIp(serverIp, { officeNetworks: networks }) : null;
      return NextResponse.json(
        {
          ok: Boolean(matched),
          ip: serverIp || null,
          matchedNetworkName: matched?.name || null,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (action === "verify_trusted_pc") {
      const token = typeof body.trustedToken === "string" ? body.trustedToken.trim() : "";
      const res = verifyTrustedPcToken(token, secrets.officeDeviceAuthSecret);
      return NextResponse.json(
        { ok: res.valid, label: res.label || null },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    // Secret-verifying actions are strictly rate-limited per UID
    if (!checkSecretRateLimit(auth.uid)) {
      return NextResponse.json(
        { ok: false, error: "محاولات كثيرة جدًا. يرجى الانتظار دقيقة ثم المحاولة مرة أخرى." },
        { status: 429 },
      );
    }

    if (action === "verify_pin") {
      if (hr.officePinEnabled === false) {
        return NextResponse.json({ ok: false, error: "كود حضور المكتب معطّل من إعدادات الـ HR." }, { status: 403 });
      }
      const cleanedInput = normalizeDigits(String(body.pin || ""));
      if (!cleanedInput) {
        return NextResponse.json({ ok: false, error: "يرجى إدخال كود حضور المكتب." }, { status: 400 });
      }
      const todayYmd = cairoYmd();
      const expected = computeDailyOfficePin(
        {
          officePinMode: hr.officePinMode || "daily_auto",
          officePinFixedCode: secrets.officePinFixedCode,
          officePinSalt: secrets.officePinSalt,
        },
        todayYmd,
      );
      const matched =
        timingSafeEqualStr(cleanedInput, expected) ||
        (hr.officePinMode === "fixed" &&
          Boolean(secrets.officePinFixedCode) &&
          timingSafeEqualStr(cleanedInput, normalizeDigits(secrets.officePinFixedCode)));

      if (!matched) {
        return NextResponse.json(
          { ok: false, error: "كود حضور المكتب غير صحيح." },
          { status: 401 },
        );
      }
      return NextResponse.json(
        { ok: true, method: "pin", verifiedDate: todayYmd },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (action === "authorize_pc") {
      const inputCode = normalizeDigits(String(body.setupCode || "")).toUpperCase();
      const expectedCode = normalizeDigits(secrets.officeDeviceAuthSecret).toUpperCase();
      if (!inputCode || !expectedCode || !timingSafeEqualStr(inputCode, expectedCode)) {
        return NextResponse.json(
          { ok: false, error: "كود اعتماد الجهاز غير صحيح." },
          { status: 401 },
        );
      }
      const label = String(body.deviceLabel || "كمبيوتر مكتبي بالشركة").trim().slice(0, 80);
      const trustedToken = signTrustedPcToken(secrets.officeDeviceAuthSecret, label);
      return NextResponse.json(
        { ok: true, trustedToken, label },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    return NextResponse.json({ ok: false, error: "Invalid action" }, { status: 400 });
  } catch (err) {
    console.error("[verify-office-gate] error:", err);
    return NextResponse.json({ ok: false, error: "Office gate verification error" }, { status: 500 });
  }
}
