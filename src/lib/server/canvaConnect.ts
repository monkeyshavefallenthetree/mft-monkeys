/**
 * Server-side Canva Connect API OAuth 2.0 PKCE + AES-256-GCM encrypted cookie +
 * Design Search & Folder Browser engine for Client Vault imports.
 *
 * Security & privacy invariants:
 * - ZERO external npm dependencies (uses Node `node:crypto` + native `fetch`).
 * - NEVER hardcodes or commits `CANVA_CLIENT_SECRET`; reads `CANVA_CLIENT_ID` &
 *   `CANVA_CLIENT_SECRET` strictly from `env`.
 * - Verifies caller Firebase Bearer ID token via `verifyCanvaActorToken`, authorizing
 *   approved workers (`workers/{uid}.status === "approved"`) AND Admin/Account Managers
 *   (`isWorkerAdminOrAccountManager`, even when `workers/{uid}` is absent), while blocking
 *   unauthenticated (`401`) and pending/rejected non-admin tokens (`403`).
 * - Strictly binds `mft_canva_oauth_state` and `mft_canva_session` AES-256-GCM cookies
 *   to `auth.uid` and validates `returnTo` against open redirects.
 * - NEVER exposes raw access/refresh tokens, `CANVA_CLIENT_SECRET`, or internal traces.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  CANVA_SCOPES,
  extractCanvaDesignIdFromUrl,
  inferCanvaVaultMetadata,
  toCanonicalCanvaDesignUrl,
  type CanvaApiErrorCode,
  type CanvaDesignItem,
  type CanvaFolderItem,
} from "@/lib/worker/canvaShared";
import { sanitizeHttpUrl } from "@/lib/worker/tasks";
import {
  firestoreGetDocument,
  getFirebaseApiKey,
  extractBearerToken,
  type WorkerAuthDeps,
} from "./workerAiAuth";

export {
  CANVA_SCOPES,
  extractCanvaDesignIdFromUrl,
  inferCanvaVaultMetadata,
  toCanonicalCanvaDesignUrl,
};
export type {
  CanvaApiErrorCode,
  CanvaDesignItem,
  CanvaFolderItem,
  CanvaSearchResponse,
  CanvaStatusResponse,
  InferredCanvaVaultMetadata,
} from "@/lib/worker/canvaShared";

export const CANVA_AUTHORIZE_URL = "https://www.canva.com/api/oauth/authorize";
export const CANVA_TOKEN_URL = "https://api.canva.com/rest/v1/oauth/token";
export const CANVA_REVOKE_URL = "https://api.canva.com/rest/v1/oauth/revoke";
export const CANVA_API_BASE = "https://api.canva.com/rest/v1";

export const CANVA_OAUTH_STATE_COOKIE = "mft_canva_oauth_state";
export const CANVA_SESSION_COOKIE = "mft_canva_session";
export const CANVA_OAUTH_STATE_MAX_AGE_SEC = 600;
export const CANVA_SESSION_MAX_AGE_SEC = 2_592_000;

const DEFAULT_RETURN_PATH = "/dashboard?tab=vault";
const CANVA_REQUEST_TIMEOUT_MS = 15_000;

export interface CanvaConfig {
  configured: boolean;
  clientId: string;
  clientSecret: string;
  cookieSecret: string;
  explicitRedirectUri: string;
}

export interface CanvaOAuthStatePayload {
  state: string;
  codeVerifier: string;
  uid: string;
  returnTo: string;
  redirectUri: string;
  createdAtMs: number;
}

export interface CanvaSessionPayload {
  uid: string;
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  displayName: string | null;
  canvaUserId?: string | null;
  teamId?: string | null;
}

export interface CanvaHandlerDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  nowMs?: number;
}

export type CanvaActorAuthResult =
  | {
      ok: true;
      uid: string;
      email: string;
      idToken: string;
      isAdminOrAm: boolean;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
    };

function readEnv(env: Record<string, string | undefined>, key: string): string {
  return String(env[key] ?? "").trim();
}

function buildAbortSignal(timeoutMs: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  const ac = new AbortController();
  setTimeout(() => ac.abort(), timeoutMs);
  return ac.signal;
}

/**
 * Resolves Canva Connect OAuth credentials strictly from environment variables.
 * Never defaults or hardcodes `CANVA_CLIENT_SECRET`.
 */
export function resolveCanvaConfig(
  env: Record<string, string | undefined> = process.env,
): CanvaConfig {
  const clientId = readEnv(env, "CANVA_CLIENT_ID");
  const clientSecret = readEnv(env, "CANVA_CLIENT_SECRET");
  const sessionSecret = readEnv(env, "CANVA_SESSION_SECRET");
  const explicitRedirectUri = readEnv(env, "CANVA_REDIRECT_URI");
  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
    cookieSecret: sessionSecret || clientSecret,
    explicitRedirectUri,
  };
}

/**
 * Computes the Canva OAuth callback Redirect URI, automatically rewriting `localhost` to
 * `127.0.0.1` because Canva Connect rejects `localhost` redirect URIs.
 */
export function resolveCanvaRedirectUri(
  reqUrl: string,
  headers?: Headers | Record<string, string | undefined> | null,
  env: Record<string, string | undefined> = process.env,
): string {
  const normalizeLocalhostOrigin = (raw: string): string =>
    raw.replace(/^(https?:\/\/)localhost(?=(?::\d+)?(?:\/|$))/i, "$1127.0.0.1");

  const explicit = readEnv(env, "CANVA_REDIRECT_URI");
  if (explicit) return normalizeLocalhostOrigin(explicit);

  const readHeader = (name: string): string => {
    if (!headers) return "";
    if (typeof (headers as Headers).get === "function") {
      return String((headers as Headers).get(name) ?? "").trim();
    }
    const rec = headers as Record<string, string | undefined>;
    return String(rec[name] ?? rec[name.toLowerCase()] ?? "").trim();
  };

  let origin = "";
  const fwdHost = readHeader("x-forwarded-host") || readHeader("host");
  const fwdProto = readHeader("x-forwarded-proto");

  if (fwdHost) {
    const cleanHost = fwdHost.split(",")[0]!.trim();
    const isLocalHost = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(cleanHost);
    const proto = fwdProto ? fwdProto.split(",")[0]!.trim() : isLocalHost ? "http" : "https";
    origin = `${proto}://${cleanHost}`;
  } else {
    try {
      const parsed = new URL(reqUrl);
      origin = parsed.origin;
    } catch {
      origin = "http://127.0.0.1:3002";
    }
  }

  // Canva requires 127.0.0.1 instead of localhost
  origin = normalizeLocalhostOrigin(origin);
  return `${origin.replace(/\/+$/, "")}/api/canva/callback`;
}

/**
 * Validates `returnTo` strictly as a relative same-origin path starting with `/`,
 * rejecting `//`, `https://`, `javascript:`, backslashes, and control characters.
 */
export function sanitizeSafeReturnPath(
  raw: unknown,
  fallback: string = DEFAULT_RETURN_PATH,
): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!trimmed.startsWith("/")) return fallback;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return fallback;
  if (trimmed.includes("\\") || /[\r\n\0]/.test(trimmed)) return fallback;
  try {
    const parsed = new URL(trimmed, "https://mft.local");
    if (parsed.origin !== "https://mft.local") return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

/* ─────────────────────────── PKCE & AES-256-GCM Cookies ─────────────────────────── */

export function computePkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
  state: string;
} {
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = computePkceChallenge(codeVerifier);
  const state = randomBytes(24).toString("base64url");
  return { codeVerifier, codeChallenge, state };
}

function deriveAesKey(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

export function encryptCanvaCookiePayload(payload: unknown, secret: string): string {
  if (!secret) {
    throw new Error("Missing Canva cookie encryption secret");
  }
  const key = deriveAesKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptCanvaCookiePayload<T>(
  rawCookie: string | null | undefined,
  secret: string,
): T | null {
  if (!rawCookie || !secret) return null;
  const parts = String(rawCookie).trim().split(".");
  if (parts.length !== 3) return null;
  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) return null;

  try {
    const iv = Buffer.from(ivB64, "base64url");
    const tag = Buffer.from(tagB64, "base64url");
    const ciphertext = Buffer.from(dataB64, "base64url");
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) return null;

    const key = deriveAesKey(secret);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString("utf8")) as T;
  } catch {
    return null;
  }
}

function readRequestCookie(req: NextRequest, name: string): string | null {
  const viaNext = req.cookies?.get?.(name)?.value;
  if (typeof viaNext === "string" && viaNext.length > 0) return viaNext;

  const rawHeader = req.headers.get("cookie") || "";
  if (!rawHeader) return null;
  for (const part of rawHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return null;
}

function shouldUseSecureCookies(
  reqUrl: string,
  env: Record<string, string | undefined>,
): boolean {
  if (readEnv(env, "NODE_ENV") === "production") return true;
  try {
    return new URL(reqUrl).protocol === "https:";
  } catch {
    return false;
  }
}

function serializeSetCookie(
  name: string,
  value: string,
  opts: { maxAge: number; secure: boolean },
): string {
  const attrs = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${opts.maxAge}`,
  ];
  if (opts.secure) attrs.push("Secure");
  return attrs.join("; ");
}

function appendSetCookies(res: NextResponse, cookies: string[]): NextResponse {
  for (const c of cookies) {
    res.headers.append("Set-Cookie", c);
  }
  return res;
}

/* ─────────────────────────── Worker & Admin/AM Auth Gate ─────────────────────────── */

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function parseServerEmailSet(raw: string | undefined, defaults: string[]): Set<string> {
  const set = new Set<string>(defaults.map((e) => e.trim().toLowerCase()));
  for (const part of (raw ?? "").split(",")) {
    const clean = part.trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

function isVerifiedAdminOrAm(
  email: string,
  customAttributesRaw?: string | null,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const cleanEmail = (email || "").trim().toLowerCase();
  const superEmails = parseServerEmailSet(env.ADMIN_SUPER_EMAILS, ["admin@mft.com"]);
  const opsEmails = parseServerEmailSet(env.ADMIN_OPS_EMAILS, ["doaa@mft.com", "gloria@mft.com"]);
  if (superEmails.has(cleanEmail) || opsEmails.has(cleanEmail)) return true;

  if (customAttributesRaw) {
    try {
      const claims = JSON.parse(customAttributesRaw) as { admin?: boolean; role?: string };
      if (claims?.admin === true || claims?.role === "super_admin" || claims?.role === "ops_admin") {
        return true;
      }
    } catch {
      /* ignore malformed customAttributes */
    }
  }
  return false;
}

/**
 * Verifies the Firebase Bearer ID token and authorizes:
 * 1. Approved workers (`workers/{uid}.status === "approved"`), OR
 * 2. Verified Admin / Account Managers derived STRICTLY from Firebase custom claims or server
 *    email allowlists (NEVER from self-asserted `workers/{uid}.role`!).
 * Strictly blocks unauthenticated (`401`) and pending/rejected non-admin users (`403`).
 */
export async function verifyCanvaActorToken(
  idToken: string | null | undefined,
  deps: WorkerAuthDeps = {},
): Promise<CanvaActorAuthResult> {
  const token = String(idToken ?? "").trim();
  if (!token || token.length < 20) {
    return { ok: false, status: 401, error: "Authentication required" };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const apiKey = getFirebaseApiKey(env);

  let uid = "";
  let email = "";
  let customAttributes: string | null = null;
  try {
    const lookupRes = await fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: token }),
      },
    );
    if (!lookupRes.ok) {
      return { ok: false, status: 401, error: "Invalid or expired session token" };
    }
    const lookupJson = (await lookupRes.json().catch(() => null)) as {
      users?: Array<{
        localId?: string;
        email?: string;
        customAttributes?: string;
        disabled?: boolean;
      }>;
    } | null;
    const user = lookupJson?.users?.[0];
    if (!user?.localId || user.disabled) {
      return { ok: false, status: 401, error: "Invalid or disabled account" };
    }
    uid = String(user.localId);
    email = String(user.email || "").trim().toLowerCase();
    customAttributes = typeof user.customAttributes === "string" ? user.customAttributes : null;
  } catch {
    return { ok: false, status: 401, error: "Unable to verify session token" };
  }

  try {
    const isAdminOrAm = isVerifiedAdminOrAm(email, customAttributes, env);
    const workerRec = await firestoreGetDocument(`workers/${encodeURIComponent(uid)}`, token, deps);
    const workerStatus = String(workerRec?.data?.status || "").toLowerCase();

    if (workerStatus === "rejected" && !isAdminOrAm) {
      return { ok: false, status: 403, error: "Account is rejected" };
    }
    if (workerStatus === "approved" || isAdminOrAm) {
      return {
        ok: true,
        uid,
        email,
        idToken: token,
        isAdminOrAm,
      };
    }

    if (!workerRec) {
      return { ok: false, status: 403, error: "Worker profile not found" };
    }
    return { ok: false, status: 403, error: "Account is awaiting HR approval" };
  } catch {
    return { ok: false, status: 403, error: "Unable to verify worker approval status" };
  }
}

/* ─────────────────────────── Canva Connect REST Client ─────────────────────────── */

export function buildCanvaAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(CANVA_AUTHORIZE_URL);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", CANVA_SCOPES.join(" "));
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  return url.toString();
}

export function classifyCanvaApiError(
  status: number,
  body: unknown,
): { code: CanvaApiErrorCode; status: number; message: string } {
  const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const rawCode = String(obj.code ?? obj.error ?? "").trim().toLowerCase();
  const rawMsg = String(obj.message ?? obj.error_description ?? "").trim().toLowerCase();
  const combined = `${rawCode} ${rawMsg}`;

  if (
    status === 402 ||
    status === 403 ||
    /insufficient_credits|app_inactive|credits|billing|not_active|access_denied|api_access/.test(
      combined,
    )
  ) {
    return {
      code: "api_inactive_or_credits",
      status: status === 402 ? 402 : 403,
      message:
        "Canva API access is inactive or needs API credits on the Canva Developer Portal (A P SCH). Activate API access / credits on A P SCH and try again.",
    };
  }

  if (status === 401 || /invalid_token|expired_token|unauthorized|invalid_grant/.test(combined)) {
    return {
      code: "unauthorized",
      status: 401,
      message: "Your Canva session expired or was revoked — please reconnect your Canva account.",
    };
  }

  if (status === 429 || /rate_limit|too_many_requests/.test(combined)) {
    return {
      code: "rate_limited",
      status: 429,
      message: "Canva API rate limit reached — please wait a moment and try again.",
    };
  }

  if (status === 404 || /not_found/.test(combined)) {
    return {
      code: "not_found",
      status: 404,
      message: "Canva folder or design could not be found.",
    };
  }

  if (status === 400) {
    return {
      code: "invalid_request",
      status: 400,
      message: "Invalid request sent to Canva.",
    };
  }

  return {
    code: "canva_error",
    status: status >= 400 && status < 600 ? status : 502,
    message: "Could not load items from Canva right now. Please try again.",
  };
}

function buildBasicAuthHeader(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64")}`;
}

export async function exchangeCanvaCode(params: {
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<
  | { ok: true; accessToken: string; refreshToken: string; expiresAtMs: number }
  | { ok: false; code: CanvaApiErrorCode; status: number; message: string }
> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
  });

  try {
    const res = await fetchImpl(CANVA_TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: buildBasicAuthHeader(params.clientId, params.clientSecret),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      signal: buildAbortSignal(CANVA_REQUEST_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      return { ok: false, ...classifyCanvaApiError(res.status, json) };
    }
    const accessToken = typeof json?.access_token === "string" ? json.access_token.trim() : "";
    const refreshToken = typeof json?.refresh_token === "string" ? json.refresh_token.trim() : "";
    const expiresInSec =
      typeof json?.expires_in === "number" && Number.isFinite(json.expires_in)
        ? json.expires_in
        : 14400;
    if (!accessToken) {
      return { ok: false, code: "canva_error", status: 502, message: "Missing Canva access token." };
    }
    return {
      ok: true,
      accessToken,
      refreshToken,
      expiresAtMs: nowMs + Math.max(60, expiresInSec) * 1000,
    };
  } catch {
    return {
      ok: false,
      code: "canva_error",
      status: 502,
      message: "Could not complete Canva OAuth exchange.",
    };
  }
}

export async function refreshCanvaToken(params: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<
  | { ok: true; accessToken: string; refreshToken: string; expiresAtMs: number }
  | { ok: false; code: CanvaApiErrorCode; status: number; message: string }
> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
  });

  try {
    const res = await fetchImpl(CANVA_TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: buildBasicAuthHeader(params.clientId, params.clientSecret),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      signal: buildAbortSignal(CANVA_REQUEST_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      return { ok: false, ...classifyCanvaApiError(res.status, json) };
    }
    const accessToken = typeof json?.access_token === "string" ? json.access_token.trim() : "";
    const nextRefresh =
      typeof json?.refresh_token === "string" && json.refresh_token.trim()
        ? json.refresh_token.trim()
        : params.refreshToken;
    const expiresInSec =
      typeof json?.expires_in === "number" && Number.isFinite(json.expires_in)
        ? json.expires_in
        : 14400;
    if (!accessToken) {
      return { ok: false, code: "unauthorized", status: 401, message: "Canva session expired." };
    }
    return {
      ok: true,
      accessToken,
      refreshToken: nextRefresh,
      expiresAtMs: nowMs + Math.max(60, expiresInSec) * 1000,
    };
  } catch {
    return {
      ok: false,
      code: "canva_error",
      status: 502,
      message: "Could not refresh Canva session.",
    };
  }
}

export async function canvaGetProfile(params: {
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<{ displayName: string | null }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${CANVA_API_BASE}/users/me/profile`, {
      method: "GET",
      headers: { Authorization: `Bearer ${params.accessToken}` },
      signal: buildAbortSignal(CANVA_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return { displayName: null };
    const json = (await res.json().catch(() => null)) as {
      profile?: { display_name?: unknown };
      display_name?: unknown;
    } | null;
    const raw = json?.profile?.display_name ?? json?.display_name;
    return { displayName: typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 80) : null };
  } catch {
    return { displayName: null };
  }
}

function toTimestampMs(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 10_000_000_000 ? val * 1000 : val;
  }
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeRawCanvaDesign(
  raw: Record<string, unknown>,
  folderPath?: string | readonly string[] | null,
  nowMs?: number,
): CanvaDesignItem | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const urlsObj =
    raw.urls && typeof raw.urls === "object"
      ? (raw.urls as { edit_url?: unknown; view_url?: unknown })
      : null;
  const url = toCanonicalCanvaDesignUrl(id, urlsObj);
  if (!url) return null;

  const title =
    (typeof raw.title === "string" && raw.title.trim()) ||
    "Untitled Canva Design";
  const thumbObj =
    raw.thumbnail && typeof raw.thumbnail === "object"
      ? (raw.thumbnail as { url?: unknown })
      : null;
  const thumbnailUrl = sanitizeHttpUrl(thumbObj?.url) || null;
  const updatedAtMs = toTimestampMs(raw.updated_at);
  const createdAtMs = toTimestampMs(raw.created_at);
  const pageCount =
    typeof raw.page_count === "number" && Number.isFinite(raw.page_count)
      ? raw.page_count
      : null;

  const inferred = inferCanvaVaultMetadata({
    title,
    folderPath,
    updatedAtMs,
    nowMs,
  });

  return {
    id,
    title: title.slice(0, 140),
    url,
    thumbnailUrl,
    updatedAtMs,
    createdAtMs,
    pageCount,
    suggestedCategory: inferred.category,
    suggestedCategoryLabel: inferred.categoryLabel,
    suggestedMonthKey: inferred.monthKey,
    suggestedMonthLabel: inferred.monthLabel,
  };
}

export async function canvaSearchDesigns(params: {
  accessToken: string;
  query?: string;
  continuation?: string;
  sortBy?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<
  | { ok: true; items: CanvaDesignItem[]; continuation: string | null }
  | { ok: false; code: CanvaApiErrorCode; status: number; message: string }
> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const url = new URL(`${CANVA_API_BASE}/designs`);
  url.searchParams.set("ownership", "any");
  if (params.query && params.query.trim()) {
    url.searchParams.set("query", params.query.trim().slice(0, 200));
  }
  if (params.continuation && params.continuation.trim()) {
    url.searchParams.set("continuation", params.continuation.trim());
  }
  if (params.sortBy && params.sortBy.trim()) {
    url.searchParams.set("sort_by", params.sortBy.trim());
  }

  try {
    const res = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${params.accessToken}` },
      signal: buildAbortSignal(CANVA_REQUEST_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      return { ok: false, ...classifyCanvaApiError(res.status, json) };
    }
    const rawItems = Array.isArray(json?.items) ? json.items : [];
    const items: CanvaDesignItem[] = [];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object") continue;
      const mapped = normalizeRawCanvaDesign(raw as Record<string, unknown>, null, params.nowMs);
      if (mapped) items.push(mapped);
    }
    const continuation =
      typeof json?.continuation === "string" && json.continuation.trim()
        ? json.continuation.trim()
        : null;
    return { ok: true, items, continuation };
  } catch {
    return {
      ok: false,
      code: "canva_error",
      status: 502,
      message: "Could not search Canva designs right now.",
    };
  }
}

export async function canvaListFolderItems(params: {
  accessToken: string;
  folderId?: string;
  folderPath?: string | readonly string[] | null;
  continuation?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<
  | {
      ok: true;
      folders: CanvaFolderItem[];
      items: CanvaDesignItem[];
      continuation: string | null;
    }
  | { ok: false; code: CanvaApiErrorCode; status: number; message: string }
> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const rawFolderId = (params.folderId || "root").trim() || "root";
  const url = new URL(`${CANVA_API_BASE}/folders/${encodeURIComponent(rawFolderId)}/items`);
  url.searchParams.set("item_types", "folder,design");
  if (params.continuation && params.continuation.trim()) {
    url.searchParams.set("continuation", params.continuation.trim());
  }

  try {
    const res = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${params.accessToken}` },
      signal: buildAbortSignal(CANVA_REQUEST_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      return { ok: false, ...classifyCanvaApiError(res.status, json) };
    }
    const rawItems = Array.isArray(json?.items) ? json.items : [];
    const folders: CanvaFolderItem[] = [];
    const items: CanvaDesignItem[] = [];

    for (const entry of rawItems) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      const type = String(row.type || "").toLowerCase();
      if (type === "folder" && row.folder && typeof row.folder === "object") {
        const f = row.folder as Record<string, unknown>;
        const fid = typeof f.id === "string" ? f.id.trim() : "";
        const fname = typeof f.name === "string" ? f.name.trim() : "";
        if (!fid || !fname) continue;
        const fThumb =
          f.thumbnail && typeof f.thumbnail === "object"
            ? sanitizeHttpUrl((f.thumbnail as { url?: unknown }).url)
            : null;
        folders.push({
          id: fid,
          name: fname.slice(0, 120),
          thumbnailUrl: fThumb || null,
          createdAtMs: toTimestampMs(f.created_at),
          updatedAtMs: toTimestampMs(f.updated_at),
        });
      } else {
        const designObj =
          row.design && typeof row.design === "object"
            ? (row.design as Record<string, unknown>)
            : type === "design" || "id" in row
              ? row
              : null;
        if (designObj) {
          const mapped = normalizeRawCanvaDesign(designObj, params.folderPath, params.nowMs);
          if (mapped) items.push(mapped);
        }
      }
    }

    const continuation =
      typeof json?.continuation === "string" && json.continuation.trim()
        ? json.continuation.trim()
        : null;
    return { ok: true, folders, items, continuation };
  } catch {
    return {
      ok: false,
      code: "canva_error",
      status: 502,
      message: "Could not browse Canva folder right now.",
    };
  }
}

/* ─────────────────────────── Session Refresh & Route Handlers ─────────────────────────── */

async function ensureFreshSession(params: {
  session: CanvaSessionPayload;
  config: CanvaConfig;
  fetchImpl: typeof fetch;
  nowMs: number;
}): Promise<
  | { ok: true; session: CanvaSessionPayload; refreshed: boolean }
  | { ok: false; code: CanvaApiErrorCode; status: number; message: string }
> {
  if (params.session.expiresAtMs > params.nowMs + 60_000) {
    return { ok: true, session: params.session, refreshed: false };
  }
  if (!params.session.refreshToken) {
    return {
      ok: false,
      code: "unauthorized",
      status: 401,
      message: "Canva session expired — please reconnect your Canva account.",
    };
  }
  const ref = await refreshCanvaToken({
    clientId: params.config.clientId,
    clientSecret: params.config.clientSecret,
    refreshToken: params.session.refreshToken,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
  if (!ref.ok) {
    return ref;
  }
  return {
    ok: true,
    refreshed: true,
    session: {
      ...params.session,
      accessToken: ref.accessToken,
      refreshToken: ref.refreshToken,
      expiresAtMs: ref.expiresAtMs,
    },
  };
}

/**
 * `GET /api/canva/status`: returns whether Canva Connect is configured + whether
 * the authenticated actor has an active Canva session cookie bound to `auth.uid`.
 */
export async function handleCanvaStatusGet(
  req: NextRequest,
  deps: CanvaHandlerDeps = {},
): Promise<NextResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now();

  const token = extractBearerToken(req.headers.get("authorization"));
  const auth = await verifyCanvaActorToken(token, { fetchImpl, env });
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  const config = resolveCanvaConfig(env);
  const redirectUri = resolveCanvaRedirectUri(req.url, req.headers, env);
  const secure = shouldUseSecureCookies(req.url, env);

  if (!config.configured) {
    return NextResponse.json(
      {
        ok: true,
        configured: false,
        connected: false,
        redirectUri,
        scopes: [...CANVA_SCOPES],
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }

  const rawSessionCookie = readRequestCookie(req, CANVA_SESSION_COOKIE);
  const session = decryptCanvaCookiePayload<CanvaSessionPayload>(
    rawSessionCookie,
    config.cookieSecret,
  );

  if (!session || session.uid !== auth.uid || !session.accessToken) {
    return NextResponse.json(
      {
        ok: true,
        configured: true,
        connected: false,
        redirectUri,
        scopes: [...CANVA_SCOPES],
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }

  const fresh = await ensureFreshSession({ session, config, fetchImpl, nowMs });
  if (!fresh.ok) {
    const res = NextResponse.json(
      {
        ok: true,
        configured: true,
        connected: false,
        redirectUri,
        scopes: [...CANVA_SCOPES],
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
    return appendSetCookies(res, [
      serializeSetCookie(CANVA_SESSION_COOKIE, "", { maxAge: 0, secure }),
    ]);
  }

  const res = NextResponse.json(
    {
      ok: true,
      configured: true,
      connected: true,
      displayName: fresh.session.displayName ?? null,
      expiresAtMs: fresh.session.expiresAtMs,
      redirectUri,
      scopes: [...CANVA_SCOPES],
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
  if (fresh.refreshed) {
    const encrypted = encryptCanvaCookiePayload(fresh.session, config.cookieSecret);
    appendSetCookies(res, [
      serializeSetCookie(CANVA_SESSION_COOKIE, encrypted, {
        maxAge: CANVA_SESSION_MAX_AGE_SEC,
        secure,
      }),
    ]);
  }
  return res;
}

/**
 * `POST /api/canva/connect`: generates PKCE + state + encrypted `mft_canva_oauth_state`
 * cookie bound to `auth.uid`, returning `{ ok: true, authorizeUrl }`.
 */
export async function handleCanvaConnectPost(
  req: NextRequest,
  deps: CanvaHandlerDeps = {},
): Promise<NextResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now();

  const token = extractBearerToken(req.headers.get("authorization"));
  const auth = await verifyCanvaActorToken(token, { fetchImpl, env });
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  const config = resolveCanvaConfig(env);
  const redirectUri = resolveCanvaRedirectUri(req.url, req.headers, env);
  if (!config.configured) {
    return NextResponse.json(
      {
        ok: false,
        code: "not_configured",
        error: "Canva Connect OAuth credentials are not configured on this server.",
        redirectUri,
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed = (await req.json()) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    /* optional JSON body */
  }

  const returnTo = sanitizeSafeReturnPath(body.returnTo, DEFAULT_RETURN_PATH);
  const pkce = generatePkcePair();
  const statePayload: CanvaOAuthStatePayload = {
    state: pkce.state,
    codeVerifier: pkce.codeVerifier,
    uid: auth.uid,
    returnTo,
    redirectUri,
    createdAtMs: nowMs,
  };

  const encryptedState = encryptCanvaCookiePayload(statePayload, config.cookieSecret);
  const authorizeUrl = buildCanvaAuthorizeUrl({
    clientId: config.clientId,
    redirectUri,
    state: pkce.state,
    codeChallenge: pkce.codeChallenge,
  });

  const secure = shouldUseSecureCookies(req.url, env);
  const res = NextResponse.json(
    { ok: true, authorizeUrl },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
  return appendSetCookies(res, [
    serializeSetCookie(CANVA_OAUTH_STATE_COOKIE, encryptedState, {
      maxAge: CANVA_OAUTH_STATE_MAX_AGE_SEC,
      secure,
    }),
  ]);
}

function buildRedirectTarget(
  reqUrl: string,
  safeReturnTo: string,
  params: Record<string, string>,
): URL {
  let baseOrigin = "http://127.0.0.1:3002";
  try {
    baseOrigin = new URL(reqUrl).origin;
  } catch {
    /* keep default */
  }
  baseOrigin = baseOrigin.replace(
    /^(https?:\/\/)localhost(?=(?::\d+)?(?:\/|$))/i,
    "$1127.0.0.1",
  );
  const target = new URL(safeReturnTo, baseOrigin);
  for (const [k, v] of Object.entries(params)) {
    target.searchParams.set(k, v);
  }
  return target;
}

/**
 * `GET /api/canva/callback`: validates the encrypted `mft_canva_oauth_state` cookie,
 * exchanges the authorization code via PKCE, loads Canva display name, encrypts
 * `mft_canva_session` bound to `statePayload.uid`, clears state cookie, and redirects.
 */
export async function handleCanvaCallbackGet(
  req: NextRequest,
  deps: CanvaHandlerDeps = {},
): Promise<NextResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now();
  const config = resolveCanvaConfig(env);
  const secure = shouldUseSecureCookies(req.url, env);

  const clearStateCookie = serializeSetCookie(CANVA_OAUTH_STATE_COOKIE, "", {
    maxAge: 0,
    secure,
  });

  if (!config.configured) {
    const target = buildRedirectTarget(req.url, DEFAULT_RETURN_PATH, {
      canva_error: "not_configured",
    });
    return appendSetCookies(
      NextResponse.redirect(target, { status: 302, headers: { "Cache-Control": "no-store" } }),
      [clearStateCookie],
    );
  }

  const rawStateCookie = readRequestCookie(req, CANVA_OAUTH_STATE_COOKIE);
  const statePayload = decryptCanvaCookiePayload<CanvaOAuthStatePayload>(
    rawStateCookie,
    config.cookieSecret,
  );

  if (
    !statePayload ||
    !statePayload.state ||
    !statePayload.codeVerifier ||
    !statePayload.uid ||
    nowMs - statePayload.createdAtMs > CANVA_OAUTH_STATE_MAX_AGE_SEC * 1000
  ) {
    const target = buildRedirectTarget(req.url, DEFAULT_RETURN_PATH, {
      canva_error: "invalid_state",
    });
    return appendSetCookies(
      NextResponse.redirect(target, { status: 302, headers: { "Cache-Control": "no-store" } }),
      [clearStateCookie],
    );
  }

  const safeReturnTo = sanitizeSafeReturnPath(statePayload.returnTo, DEFAULT_RETURN_PATH);
  const parsedUrl = new URL(req.url);
  const oauthError = parsedUrl.searchParams.get("error");
  const code = parsedUrl.searchParams.get("code");
  const returnedState = parsedUrl.searchParams.get("state");

  if (oauthError) {
    const errCode = oauthError === "access_denied" ? "access_denied" : "oauth_failed";
    const target = buildRedirectTarget(req.url, safeReturnTo, { canva_error: errCode });
    return appendSetCookies(
      NextResponse.redirect(target, { status: 302, headers: { "Cache-Control": "no-store" } }),
      [clearStateCookie],
    );
  }

  if (!code || !returnedState || !timingSafeEqualStr(returnedState, statePayload.state)) {
    const target = buildRedirectTarget(req.url, safeReturnTo, {
      canva_error: "invalid_state",
    });
    return appendSetCookies(
      NextResponse.redirect(target, { status: 302, headers: { "Cache-Control": "no-store" } }),
      [clearStateCookie],
    );
  }

  const tokenOut = await exchangeCanvaCode({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    code,
    codeVerifier: statePayload.codeVerifier,
    redirectUri: statePayload.redirectUri,
    fetchImpl,
    nowMs,
  });

  if (!tokenOut.ok) {
    const target = buildRedirectTarget(req.url, safeReturnTo, {
      canva_error: tokenOut.code,
    });
    return appendSetCookies(
      NextResponse.redirect(target, { status: 302, headers: { "Cache-Control": "no-store" } }),
      [clearStateCookie],
    );
  }

  const profile = await canvaGetProfile({
    accessToken: tokenOut.accessToken,
    fetchImpl,
  });

  const sessionPayload: CanvaSessionPayload = {
    uid: statePayload.uid,
    accessToken: tokenOut.accessToken,
    refreshToken: tokenOut.refreshToken,
    expiresAtMs: tokenOut.expiresAtMs,
    displayName: profile.displayName ?? "Canva Account",
  };
  const encryptedSession = encryptCanvaCookiePayload(sessionPayload, config.cookieSecret);

  const successTarget = buildRedirectTarget(req.url, safeReturnTo, { canva: "connected" });
  const res = NextResponse.redirect(successTarget, {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });
  return appendSetCookies(res, [
    clearStateCookie,
    serializeSetCookie(CANVA_SESSION_COOKIE, encryptedSession, {
      maxAge: CANVA_SESSION_MAX_AGE_SEC,
      secure,
    }),
  ]);
}

/**
 * `POST /api/canva/disconnect`: revokes token best-effort and clears encrypted Canva cookies.
 */
export async function handleCanvaDisconnectPost(
  req: NextRequest,
  deps: CanvaHandlerDeps = {},
): Promise<NextResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;

  const token = extractBearerToken(req.headers.get("authorization"));
  const auth = await verifyCanvaActorToken(token, { fetchImpl, env });
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  const config = resolveCanvaConfig(env);
  const secure = shouldUseSecureCookies(req.url, env);
  const rawSession = readRequestCookie(req, CANVA_SESSION_COOKIE);
  const session = decryptCanvaCookiePayload<CanvaSessionPayload>(rawSession, config.cookieSecret);

  if (config.configured && session && session.uid === auth.uid && (session.refreshToken || session.accessToken)) {
    const revokeToken = session.refreshToken || session.accessToken;
    await fetchImpl(CANVA_REVOKE_URL, {
      method: "POST",
      headers: {
        Authorization: buildBasicAuthHeader(config.clientId, config.clientSecret),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: revokeToken }).toString(),
      signal: buildAbortSignal(5_000),
    }).catch(() => {});
  }

  const res = NextResponse.json(
    { ok: true, connected: false },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
  return appendSetCookies(res, [
    serializeSetCookie(CANVA_SESSION_COOKIE, "", { maxAge: 0, secure }),
    serializeSetCookie(CANVA_OAUTH_STATE_COOKIE, "", { maxAge: 0, secure }),
  ]);
}

/**
 * `GET /api/canva/search`: searches designs (`mode=designs`) or browses folders
 * (`mode=folder&folderId=...`) using the caller's UID-bound Canva session cookie,
 * transparently refreshing expired access tokens and auto-classifying metadata.
 */
export async function handleCanvaSearchGet(
  req: NextRequest,
  deps: CanvaHandlerDeps = {},
): Promise<NextResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now();

  const token = extractBearerToken(req.headers.get("authorization"));
  const auth = await verifyCanvaActorToken(token, { fetchImpl, env });
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  const config = resolveCanvaConfig(env);
  if (!config.configured) {
    return NextResponse.json(
      { ok: false, code: "not_configured", error: "Canva Connect is not configured on this server." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const secure = shouldUseSecureCookies(req.url, env);
  const rawSession = readRequestCookie(req, CANVA_SESSION_COOKIE);
  const session = decryptCanvaCookiePayload<CanvaSessionPayload>(rawSession, config.cookieSecret);

  if (!session || session.uid !== auth.uid || !session.accessToken) {
    return NextResponse.json(
      { ok: false, code: "not_connected", error: "Connect your Canva account first." },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }

  const fresh = await ensureFreshSession({ session, config, fetchImpl, nowMs });
  if (!fresh.ok) {
    const res = NextResponse.json(
      { ok: false, code: fresh.code, error: fresh.message },
      { status: fresh.status, headers: { "Cache-Control": "no-store" } },
    );
    if (fresh.status === 401) {
      appendSetCookies(res, [serializeSetCookie(CANVA_SESSION_COOKIE, "", { maxAge: 0, secure })]);
    }
    return res;
  }

  const activeSession = fresh.session;
  const setCookieIfRefreshed = (res: NextResponse): NextResponse => {
    if (fresh.refreshed) {
      const encrypted = encryptCanvaCookiePayload(activeSession, config.cookieSecret);
      appendSetCookies(res, [
        serializeSetCookie(CANVA_SESSION_COOKIE, encrypted, {
          maxAge: CANVA_SESSION_MAX_AGE_SEC,
          secure,
        }),
      ]);
    }
    return res;
  };

  const url = new URL(req.url);
  const rawMode = (url.searchParams.get("mode") || "").trim().toLowerCase();
  const folderId = (url.searchParams.get("folderId") || "root").trim() || "root";
  const folderPath = (url.searchParams.get("folderPath") || "").trim();
  const query = (url.searchParams.get("q") || url.searchParams.get("query") || "").trim();
  const continuation = (url.searchParams.get("continuation") || "").trim() || undefined;
  const mode: "designs" | "folder" =
    rawMode === "folder" || (!rawMode && url.searchParams.has("folderId")) ? "folder" : "designs";

  if (mode === "folder") {
    const folderOut = await canvaListFolderItems({
      accessToken: activeSession.accessToken,
      folderId,
      folderPath,
      continuation,
      fetchImpl,
      nowMs,
    });
    if (!folderOut.ok) {
      const res = NextResponse.json(
        { ok: false, code: folderOut.code, error: folderOut.message },
        { status: folderOut.status, headers: { "Cache-Control": "no-store" } },
      );
      if (folderOut.status === 401) {
        return appendSetCookies(res, [
          serializeSetCookie(CANVA_SESSION_COOKIE, "", { maxAge: 0, secure }),
        ]);
      }
      return setCookieIfRefreshed(res);
    }

    return setCookieIfRefreshed(
      NextResponse.json(
        {
          ok: true,
          mode: "folder",
          folderId,
          items: folderOut.items,
          folders: folderOut.folders,
          continuation: folderOut.continuation,
          displayName: activeSession.displayName ?? null,
        },
        { status: 200, headers: { "Cache-Control": "no-store" } },
      ),
    );
  }

  const designOut = await canvaSearchDesigns({
    accessToken: activeSession.accessToken,
    query,
    continuation,
    fetchImpl,
    nowMs,
  });
  if (!designOut.ok) {
    const res = NextResponse.json(
      { ok: false, code: designOut.code, error: designOut.message },
      { status: designOut.status, headers: { "Cache-Control": "no-store" } },
    );
    if (designOut.status === 401) {
      return appendSetCookies(res, [
        serializeSetCookie(CANVA_SESSION_COOKIE, "", { maxAge: 0, secure }),
      ]);
    }
    return setCookieIfRefreshed(res);
  }

  return setCookieIfRefreshed(
    NextResponse.json(
      {
        ok: true,
        mode: "designs",
        items: designOut.items,
        folders: [],
        continuation: designOut.continuation,
        displayName: activeSession.displayName ?? null,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    ),
  );
}
