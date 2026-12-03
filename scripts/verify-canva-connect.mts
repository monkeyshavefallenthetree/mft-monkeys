/**
 * Automated verification & security test suite for Canva Connect OAuth 2.0 PKCE
 * & Client Vault Importer (`mft-monkeys-main`).
 *
 * Covers:
 *  1. PKCE S256 generation (`generatePkcePair` & `computePkceChallenge`)
 *  2. AES-256-GCM cookie encryption/decryption, tampering rejection, & cross-user UID isolation
 *  3. Redirect URI `localhost` -> `127.0.0.1` normalization & open-redirect path sanitization
 *  4. Role & approval gate (`verifyCanvaActorToken`): unauth 401, pending non-admin 403,
 *     approved worker 200, Admin / Account Manager allowed even if `workers/{uid}` is absent
 *  5. Full OAuth lifecycle: `/api/canva/status`, `/api/canva/connect`, `/api/canva/callback`
 *     (state verification, PKCE token exchange, profile fetch, cookie rotation, clean redirect),
 *     transparent `refresh_token` rotation, `/api/canva/search` (designs + folders + pagination),
 *     `402/403` A P SCH API credits error mapping, & `/api/canva/disconnect` revocation
 *  6. Canonical Canva URL generation, design ID extraction, & bilingual auto-classification
 *     (`calendar`, `mood-boards`, `strategy`, `brand-kit`, English typos & Arabic months)
 *  7. Static source invariants (zero `node:crypto` or secret leaks in browser code; all 5 routes valid)
 *
 * Run:  node scripts/verify-canva-connect.mts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import module from "node:module";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") {
      return nextResolve("next/server.js", context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(ROOT, "src", specifier.slice(2));
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return { url: pathToFileURL(cand).href, shortCircuit: true };
        }
      }
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(parentDir, specifier);
      if (!fs.existsSync(base) || fs.statSync(base).isDirectory()) {
        for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            return { url: pathToFileURL(cand).href, shortCircuit: true };
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const { NextRequest } = await import("next/server");
const {
  CANVA_SCOPES,
  extractCanvaDesignIdFromUrl,
  inferCanvaVaultMetadata,
  parseCanvaBulkInput,
  toCanonicalCanvaDesignUrl,
} = await import("../src/lib/worker/canvaShared.ts");
const {
  CANVA_OAUTH_STATE_COOKIE,
  CANVA_SESSION_COOKIE,
  computePkceChallenge,
  decryptCanvaCookiePayload,
  encryptCanvaCookiePayload,
  generatePkcePair,
  handleCanvaCallbackGet,
  handleCanvaConnectPost,
  handleCanvaDisconnectPost,
  handleCanvaSearchGet,
  handleCanvaStatusGet,
  resolveCanvaConfig,
  resolveCanvaRedirectUri,
  sanitizeSafeReturnPath,
  verifyCanvaActorToken,
} = await import("../src/lib/server/canvaConnect.ts");

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    throw err;
  }
}

const TEST_ENV: Record<string, string> = {
  NODE_ENV: "test",
  NEXT_PUBLIC_FIREBASE_API_KEY: "test-firebase-api-key",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: "test-project-id",
  CANVA_CLIENT_ID: "OC-AaI22_RiTucH",
  CANVA_CLIENT_SECRET: "test-canva-secret-value-999",
};

interface MockActorRecord {
  uid: string;
  email: string;
  workerStatus?: "approved" | "pending" | "rejected" | "missing";
  workerRole?: string;
}

const ACTORS: Record<string, MockActorRecord> = {
  "mock-firebase-id-token-worker-approved": {
    uid: "uid-worker-1",
    email: "designer@mft-studio.test",
    workerStatus: "approved",
    workerRole: "worker",
  },
  "mock-firebase-id-token-worker-other": {
    uid: "uid-worker-2",
    email: "copywriter@mft-studio.test",
    workerStatus: "approved",
    workerRole: "worker",
  },
  "mock-firebase-id-token-worker-pending": {
    uid: "uid-pending",
    email: "newbie@mft-studio.test",
    workerStatus: "pending",
    workerRole: "worker",
  },
  "mock-firebase-id-token-admin-no-worker-doc": {
    uid: "uid-admin-1",
    email: "admin@mft.com",
    workerStatus: "missing",
  },
};

interface MockCanvaFetchState {
  tokenRequests: Array<Record<string, string>>;
  searchCalls: string[];
  folderCalls: string[];
  revokeCalls: string[];
  forceCreditsError: boolean;
}

function createMockState(): MockCanvaFetchState {
  return {
    tokenRequests: [],
    searchCalls: [],
    folderCalls: [],
    revokeCalls: [],
    forceCreditsError: false,
  };
}

function createMockFetch(state: MockCanvaFetchState): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    // 1. Firebase Auth lookup
    if (url.includes("identitytoolkit.googleapis.com/v1/accounts:lookup")) {
      const bodyObj = JSON.parse(String(init?.body || "{}")) as { idToken?: string };
      const actor = bodyObj.idToken ? ACTORS[bodyObj.idToken] : undefined;
      if (!actor) {
        return new Response(JSON.stringify({ error: { message: "INVALID_ID_TOKEN" } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({ users: [{ localId: actor.uid, email: actor.email }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // 2. Firestore workers/{uid} lookup
    if (url.includes("firestore.googleapis.com/v1/projects/test-project-id/databases/(default)/documents/workers/")) {
      const uid = decodeURIComponent(url.split("/workers/")[1]?.split("?")[0] || "");
      const actor = Object.values(ACTORS).find((a) => a.uid === uid);
      if (!actor || actor.workerStatus === "missing") {
        return new Response(JSON.stringify({ error: { status: "NOT_FOUND" } }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          fields: {
            email: { stringValue: actor.email },
            status: { stringValue: actor.workerStatus ?? "pending" },
            role: { stringValue: actor.workerRole ?? "worker" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // 3. Canva OAuth Token exchange / refresh
    if (url === "https://api.canva.com/rest/v1/oauth/token") {
      const params = new URLSearchParams(String(init?.body || ""));
      const captured: Record<string, string> = {};
      params.forEach((v, k) => {
        captured[k] = v;
      });
      state.tokenRequests.push(captured);

      const grantType = params.get("grant_type");
      if (grantType === "authorization_code") {
        return new Response(
          JSON.stringify({
            access_token: "canva-access-tok-initial",
            refresh_token: "canva-refresh-tok-initial",
            expires_in: 14400,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (grantType === "refresh_token") {
        return new Response(
          JSON.stringify({
            access_token: "canva-access-tok-refreshed",
            refresh_token: "canva-refresh-tok-rotated",
            expires_in: 14400,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "unsupported_grant_type" }), { status: 400 });
    }

    // 4. Canva OAuth revoke
    if (url === "https://api.canva.com/rest/v1/oauth/revoke") {
      state.revokeCalls.push(String(init?.body || ""));
      return new Response(JSON.stringify({}), { status: 200 });
    }

    // 5. Canva Profile
    if (url === "https://api.canva.com/rest/v1/users/me/profile") {
      return new Response(
        JSON.stringify({ profile: { display_name: "Studio Designer" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // 6. Canva Designs search
    if (url.startsWith("https://api.canva.com/rest/v1/designs")) {
      state.searchCalls.push(url);
      if (state.forceCreditsError) {
        return new Response(
          JSON.stringify({ code: "forbidden", message: "API credits required for this app" }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              id: "DAGcal_12345",
              title: "Silk Meadow Content Calender Nov 2026",
              urls: {
                edit_url: "https://www.canva.com/design/DAGcal_12345/edit?exp=temporary",
                view_url: "https://www.canva.com/design/DAGcal_12345/view?exp=temporary",
              },
              thumbnail: { url: "https://media.canva.test/thumb1.png" },
              page_count: 14,
              updated_at: 1762000000,
              created_at: 1761000000,
            },
            {
              id: "DAGbrand_999",
              title: "Brand Kit & Logo Identity",
              urls: {
                edit_url: "https://www.canva.com/design/DAGbrand_999/edit",
              },
              thumbnail: null,
              page_count: 6,
            },
          ],
          continuation: "next-cursor-page-2",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // 7. Canva Folder items browse
    if (url.startsWith("https://api.canva.com/rest/v1/folders/")) {
      state.folderCalls.push(url);
      if (state.forceCreditsError) {
        return new Response(
          JSON.stringify({ error: "payment_required", message: "Activate API credits" }),
          { status: 402, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              type: "folder",
              folder: {
                id: "FAFolderSub1",
                name: "2026-04 Ramadan Assets",
                created_at: 1760000000,
                updated_at: 1761000000,
              },
            },
            {
              type: "design",
              design: {
                id: "DAGfolderDesign1",
                title: "Moad Boards Visual Direction",
                urls: {
                  edit_url: "https://www.canva.com/design/DAGfolderDesign1/edit?token=abc",
                },
                thumbnail: { url: "https://media.canva.test/thumb2.png" },
                page_count: 8,
              },
            },
          ],
          continuation: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    throw new Error(`Unexpected fetch URL in mock: ${url}`);
  }) as typeof fetch;
}

function extractCookieValue(setCookieHeaders: string[], name: string): string | null {
  for (const header of setCookieHeaders) {
    const [pair] = header.split(";");
    if (!pair) continue;
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) continue;
    if (pair.slice(0, eqIdx).trim() === name) {
      return pair.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

function getSetCookieLine(setCookieHeaders: string[], name: string): string | null {
  return setCookieHeaders.find((h) => h.startsWith(`${name}=`)) ?? null;
}

console.log("\n=== Canva Connect OAuth & Vault Importer Verification ===");

await test("1. PKCE S256 generation matches SHA-256 base64url without padding", () => {
  const pair = generatePkcePair();
  assert.ok(pair.codeVerifier.length >= 43, "verifier length >= 43");
  assert.ok(pair.state.length >= 32, "state length >= 32");
  assert.ok(!pair.codeChallenge.includes("="), "challenge must omit '=' padding");
  assert.ok(!pair.codeChallenge.includes("+") && !pair.codeChallenge.includes("/"), "base64url charset");

  const expected = crypto.createHash("sha256").update(pair.codeVerifier).digest("base64url");
  assert.equal(pair.codeChallenge, expected);
  assert.equal(computePkceChallenge(pair.codeVerifier), expected);
});

await test("2. AES-256-GCM cookie encryption round-trip, tamper rejection & wrong secret rejection", () => {
  const secret = "unit-test-cookie-secret";
  const payload = {
    uid: "uid-worker-1",
    accessToken: "secret-access-token",
    refreshToken: "secret-refresh-token",
    expiresAtMs: 1_900_000_000_000,
    displayName: "Designer One",
  };
  const sealed = encryptCanvaCookiePayload(payload, secret);
  const parts = sealed.split(".");
  assert.equal(parts.length, 3, "iv.tag.ciphertext structure");

  const decoded = decryptCanvaCookiePayload<typeof payload>(sealed, secret);
  assert.deepEqual(decoded, payload);

  // Tamper 1 char of ciphertext
  const badCipher = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -1)}${parts[2]!.endsWith("a") ? "b" : "a"}`;
  assert.equal(decryptCanvaCookiePayload(badCipher, secret), null);

  // Wrong secret
  assert.equal(decryptCanvaCookiePayload(sealed, "wrong-secret"), null);
});

await test("3. Redirect URI normalizes localhost -> 127.0.0.1 and blocks open redirects", () => {
  assert.equal(
    resolveCanvaRedirectUri("http://localhost:3002/api/canva/connect", new Headers(), {}),
    "http://127.0.0.1:3002/api/canva/callback",
  );
  assert.equal(
    resolveCanvaRedirectUri(
      "http://localhost:3002/api/canva/connect",
      new Headers([
        ["x-forwarded-host", "workers.mft.studio"],
        ["x-forwarded-proto", "https"],
      ]),
      {},
    ),
    "https://workers.mft.studio/api/canva/callback",
  );
  assert.equal(
    resolveCanvaRedirectUri("http://localhost:3002/api/canva/connect", new Headers(), {
      CANVA_REDIRECT_URI: "https://custom.app/api/canva/callback",
    }),
    "https://custom.app/api/canva/callback",
  );
  assert.equal(
    resolveCanvaRedirectUri("http://localhost:3002/api/canva/connect", new Headers(), {
      CANVA_REDIRECT_URI: "http://localhost:3002/api/canva/callback",
    }),
    "http://127.0.0.1:3002/api/canva/callback",
  );

  // Open redirect guard
  assert.equal(sanitizeSafeReturnPath("/dashboard?tab=vault"), "/dashboard?tab=vault");
  assert.equal(sanitizeSafeReturnPath("//evil.example/phish"), "/dashboard?tab=vault");
  assert.equal(sanitizeSafeReturnPath("https://evil.example/steal"), "/dashboard?tab=vault");
  assert.equal(sanitizeSafeReturnPath("/\\evil.example"), "/dashboard?tab=vault");
  assert.equal(sanitizeSafeReturnPath("javascript:alert(1)"), "/dashboard?tab=vault");
});

await test("4. Auth & role gate: 401 unauth, 403 pending non-admin, 200 approved worker & Admin without worker doc", async () => {
  const state = createMockState();
  const mockFetch = createMockFetch(state);

  const missing = await verifyCanvaActorToken(null, { fetchImpl: mockFetch, env: TEST_ENV });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 401);

  const invalid = await verifyCanvaActorToken("bad-token", { fetchImpl: mockFetch, env: TEST_ENV });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.status, 401);

  const pending = await verifyCanvaActorToken("mock-firebase-id-token-worker-pending", {
    fetchImpl: mockFetch,
    env: TEST_ENV,
  });
  assert.equal(pending.ok, false);
  if (!pending.ok) assert.equal(pending.status, 403);

  const approved = await verifyCanvaActorToken("mock-firebase-id-token-worker-approved", {
    fetchImpl: mockFetch,
    env: TEST_ENV,
  });
  assert.equal(approved.ok, true);
  if (approved.ok) assert.equal(approved.uid, "uid-worker-1");

  const admin = await verifyCanvaActorToken("mock-firebase-id-token-admin-no-worker-doc", {
    fetchImpl: mockFetch,
    env: TEST_ENV,
  });
  assert.equal(admin.ok, true);
  if (admin.ok) assert.equal(admin.uid, "uid-admin-1");
});

await test("5. Unconfigured env returns configured:false safely with zero secrets", async () => {
  const state = createMockState();
  const mockFetch = createMockFetch(state);
  const unconfiguredEnv = {
    NODE_ENV: "test",
    NEXT_PUBLIC_FIREBASE_API_KEY: "test-firebase-api-key",
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: "test-project-id",
  };
  assert.equal(resolveCanvaConfig(unconfiguredEnv).configured, false);

  const req = new NextRequest("http://localhost:3002/api/canva/status", {
    headers: { Authorization: "Bearer mock-firebase-id-token-worker-approved" },
  });
  const res = await handleCanvaStatusGet(req, { fetchImpl: mockFetch, env: unconfiguredEnv });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.configured, false);
  assert.equal(body.connected, false);
  assert.equal(body.redirectUri, "http://127.0.0.1:3002/api/canva/callback");
  assert.deepEqual(body.scopes, [...CANVA_SCOPES]);
});

await test("6. Full OAuth Connect -> State Mismatch Reject -> Callback Exchange -> Status -> UID Isolation", async () => {
  const state = createMockState();
  const mockFetch = createMockFetch(state);
  const nowMs = 1_762_000_000_000;

  // Step A: POST /api/canva/connect
  const connectReq = new NextRequest("http://localhost:3002/api/canva/connect", {
    method: "POST",
    headers: {
      Authorization: "Bearer mock-firebase-id-token-worker-approved",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ returnTo: "//evil.com/override" }),
  });
  const connectRes = await handleCanvaConnectPost(connectReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
    nowMs,
  });
  assert.equal(connectRes.status, 200);
  const connectJson = (await connectRes.json()) as { ok: boolean; authorizeUrl: string };
  assert.equal(connectJson.ok, true);
  const authUrl = new URL(connectJson.authorizeUrl);
  assert.equal(authUrl.origin, "https://www.canva.com");
  assert.equal(authUrl.pathname, "/api/oauth/authorize");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("client_id"), "OC-AaI22_RiTucH");
  assert.equal(authUrl.searchParams.get("redirect_uri"), "http://127.0.0.1:3002/api/canva/callback");
  const oauthState = authUrl.searchParams.get("state") || "";
  assert.ok(oauthState.length >= 32);

  const connectSetCookies = connectRes.headers.getSetCookie();
  const stateCookieLine = getSetCookieLine(connectSetCookies, CANVA_OAUTH_STATE_COOKIE) || "";
  assert.ok(stateCookieLine.includes("HttpOnly"));
  assert.ok(stateCookieLine.includes("SameSite=Lax"));
  const stateCookieVal = extractCookieValue(connectSetCookies, CANVA_OAUTH_STATE_COOKIE);
  assert.ok(stateCookieVal);

  // Step B: Callback with wrong state rejected safely
  const badCallbackReq = new NextRequest(
    `http://127.0.0.1:3002/api/canva/callback?code=auth-code-1&state=wrong-state`,
    { headers: { Cookie: `${CANVA_OAUTH_STATE_COOKIE}=${stateCookieVal}` } },
  );
  const badCallbackRes = await handleCanvaCallbackGet(badCallbackReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
    nowMs: nowMs + 1000,
  });
  assert.equal(badCallbackRes.status, 302);
  const badLoc = badCallbackRes.headers.get("location") || "";
  assert.ok(badLoc.includes("/dashboard?tab=vault&canva_error=invalid_state"), `got: ${badLoc}`);

  // Step C: Valid callback exchanges code via PKCE + sets encrypted session cookie
  const goodCallbackReq = new NextRequest(
    `http://127.0.0.1:3002/api/canva/callback?code=auth-code-good&state=${encodeURIComponent(oauthState)}`,
    { headers: { Cookie: `${CANVA_OAUTH_STATE_COOKIE}=${stateCookieVal}` } },
  );
  const goodCallbackRes = await handleCanvaCallbackGet(goodCallbackReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
    nowMs: nowMs + 2000,
  });
  assert.equal(goodCallbackRes.status, 302);
  const goodLoc = goodCallbackRes.headers.get("location") || "";
  // Note open redirect attempt "//evil.com/override" was sanitized back to "/dashboard?tab=vault"
  assert.ok(goodLoc.endsWith("/dashboard?tab=vault&canva=connected"), `got: ${goodLoc}`);
  assert.equal(state.tokenRequests.length, 1);
  assert.equal(state.tokenRequests[0]?.grant_type, "authorization_code");
  assert.ok(state.tokenRequests[0]?.code_verifier);

  const cbSetCookies = goodCallbackRes.headers.getSetCookie();
  const clearedState = getSetCookieLine(cbSetCookies, CANVA_OAUTH_STATE_COOKIE) || "";
  assert.ok(clearedState.includes("Max-Age=0"));
  const sessionCookieLine = getSetCookieLine(cbSetCookies, CANVA_SESSION_COOKIE) || "";
  assert.ok(sessionCookieLine.includes("HttpOnly"));
  const sessionCookieVal = extractCookieValue(cbSetCookies, CANVA_SESSION_COOKIE);
  assert.ok(sessionCookieVal);

  // Step D: Status for owner uid-worker-1 returns connected:true without secret leakage
  const statusReq = new NextRequest("http://127.0.0.1:3002/api/canva/status", {
    headers: {
      Authorization: "Bearer mock-firebase-id-token-worker-approved",
      Cookie: `${CANVA_SESSION_COOKIE}=${sessionCookieVal}`,
    },
  });
  const statusRes = await handleCanvaStatusGet(statusReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
  });
  const statusText = await statusRes.text();
  assert.ok(!statusText.includes("canva-access-tok"), "access token must never appear in JSON");
  assert.ok(!statusText.includes("canva-refresh-tok"), "refresh token must never appear in JSON");
  assert.ok(!statusText.includes(TEST_ENV.CANVA_CLIENT_SECRET!), "client secret must never leak");
  const statusJson = JSON.parse(statusText) as { connected: boolean; displayName?: string };
  assert.equal(statusJson.connected, true);
  assert.equal(statusJson.displayName, "Studio Designer");

  // Step E: Cross-worker UID isolation: worker-2 presenting worker-1's cookie gets connected:false / 401
  const otherStatusReq = new NextRequest("http://127.0.0.1:3002/api/canva/status", {
    headers: {
      Authorization: "Bearer mock-firebase-id-token-worker-other",
      Cookie: `${CANVA_SESSION_COOKIE}=${sessionCookieVal}`,
    },
  });
  const otherStatusJson = (await (
    await handleCanvaStatusGet(otherStatusReq, { fetchImpl: mockFetch, env: TEST_ENV })
  ).json()) as { connected: boolean };
  assert.equal(otherStatusJson.connected, false);

  const otherSearchReq = new NextRequest("http://127.0.0.1:3002/api/canva/search?q=Silk", {
    headers: {
      Authorization: "Bearer mock-firebase-id-token-worker-other",
      Cookie: `${CANVA_SESSION_COOKIE}=${sessionCookieVal}`,
    },
  });
  const otherSearchRes = await handleCanvaSearchGet(otherSearchReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
  });
  assert.equal(otherSearchRes.status, 401);
});

await test("7. Token refresh, search designs, folder browse, 403/402 A P SCH error, and disconnect", async () => {
  const state = createMockState();
  const mockFetch = createMockFetch(state);
  const nowMs = 1_762_000_000_000;
  const config = resolveCanvaConfig(TEST_ENV);

  // Expiring session (< 60s remaining) triggers transparent refresh_token flow
  const expiringSessionCookie = encryptCanvaCookiePayload(
    {
      uid: "uid-worker-1",
      accessToken: "stale-access",
      refreshToken: "valid-refresh",
      expiresAtMs: nowMs + 10_000,
      displayName: "Studio Designer",
    },
    config.cookieSecret,
  );

  // Search Designs
  const searchReq = new NextRequest("http://127.0.0.1:3002/api/canva/search?mode=designs&q=Silk", {
    headers: {
      Authorization: "Bearer mock-firebase-id-token-worker-approved",
      Cookie: `${CANVA_SESSION_COOKIE}=${expiringSessionCookie}`,
    },
  });
  const searchRes = await handleCanvaSearchGet(searchReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
    nowMs,
  });
  assert.equal(searchRes.status, 200);
  assert.equal(state.tokenRequests.length, 1);
  assert.equal(state.tokenRequests[0]?.grant_type, "refresh_token");
  const refreshedCookie = extractCookieValue(searchRes.headers.getSetCookie(), CANVA_SESSION_COOKIE);
  assert.ok(refreshedCookie, "refreshed session cookie emitted");

  const searchJson = (await searchRes.json()) as {
    ok: boolean;
    items: Array<{
      id: string;
      url: string;
      suggestedCategory: string;
      suggestedMonthKey: string;
      pageCount: number | null;
    }>;
    continuation: string | null;
  };
  assert.equal(searchJson.ok, true);
  assert.equal(searchJson.continuation, "next-cursor-page-2");
  assert.equal(searchJson.items.length, 2);
  assert.equal(
    searchJson.items[0]?.url,
    "https://www.canva.com/design/DAGcal_12345/edit?exp=temporary",
    "Canva edit_url must be returned VERBATIM (tokens required to open)",
  );
  assert.equal(searchJson.items[0]?.suggestedCategory, "calendar");
  assert.equal(searchJson.items[0]?.suggestedMonthKey, "2026-11");
  assert.equal(searchJson.items[1]?.suggestedCategory, "brand-kit");
  assert.equal(searchJson.items[1]?.suggestedMonthKey, "evergreen");

  // Folder Browse with folderPath passed for folder-aware month inference
  const folderReq = new NextRequest(
    "http://127.0.0.1:3002/api/canva/search?mode=folder&folderId=FAFolder1&folderPath=Clients/2026-04",
    {
      headers: {
        Authorization: "Bearer mock-firebase-id-token-worker-approved",
        Cookie: `${CANVA_SESSION_COOKIE}=${refreshedCookie}`,
      },
    },
  );
  const folderRes = await handleCanvaSearchGet(folderReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
    nowMs,
  });
  assert.equal(folderRes.status, 200);
  const folderJson = (await folderRes.json()) as {
    ok: boolean;
    folders: Array<{ id: string; name: string }>;
    items: Array<{ id: string; url: string; suggestedCategory: string; suggestedMonthKey: string }>;
  };
  assert.equal(folderJson.folders[0]?.id, "FAFolderSub1");
  assert.equal(
    folderJson.items[0]?.url,
    "https://www.canva.com/design/DAGfolderDesign1/edit?token=abc",
  );
  assert.equal(folderJson.items[0]?.suggestedCategory, "mood-boards");
  assert.equal(folderJson.items[0]?.suggestedMonthKey, "2026-04");

  // 403 / 402 A P SCH API credits error mapping
  state.forceCreditsError = true;
  const blockedRes = await handleCanvaSearchGet(folderReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
    nowMs,
  });
  assert.equal(blockedRes.status, 402);
  const blockedJson = (await blockedRes.json()) as { ok: boolean; code: string; error: string };
  assert.equal(blockedJson.ok, false);
  assert.equal(blockedJson.code, "api_inactive_or_credits");
  assert.ok(blockedJson.error.includes("A P SCH"), "mentions A P SCH API credits clearly");

  // Disconnect clears cookies + calls Canva revoke endpoint
  const disconnectReq = new NextRequest("http://127.0.0.1:3002/api/canva/disconnect", {
    method: "POST",
    headers: {
      Authorization: "Bearer mock-firebase-id-token-worker-approved",
      Cookie: `${CANVA_SESSION_COOKIE}=${refreshedCookie}`,
    },
  });
  const disconnectRes = await handleCanvaDisconnectPost(disconnectReq, {
    fetchImpl: mockFetch,
    env: TEST_ENV,
  });
  assert.equal(disconnectRes.status, 200);
  assert.equal(state.revokeCalls.length, 1);
  const clearedSession = getSetCookieLine(disconnectRes.headers.getSetCookie(), CANVA_SESSION_COOKIE) || "";
  assert.ok(clearedSession.includes("Max-Age=0"));
});

await test("8. Canonical URLs, design ID extraction & bilingual metadata classifier (typos + Arabic)", () => {
  assert.equal(
    toCanonicalCanvaDesignUrl("DAGxyz123", {
      edit_url: "https://www.canva.com/design/DAGxyz123/edit?exp=99999",
    }),
    "https://www.canva.com/design/DAGxyz123/edit?exp=99999",
  );
  assert.equal(
    toCanonicalCanvaDesignUrl("DAGxyz123", null),
    "https://www.canva.com/design/DAGxyz123/edit",
  );
  assert.equal(
    extractCanvaDesignIdFromUrl("https://www.canva.com/design/DAGabc_99/view?utm_source=test"),
    "DAGabc_99",
  );
  assert.equal(extractCanvaDesignIdFromUrl("https://drive.google.com/file/d/123"), null);

  const cal = inferCanvaVaultMetadata({
    title: "Silk Meadow Content Calender Nov 2026",
    nowMs: 1_760_000_000_000,
  });
  assert.equal(cal.category, "calendar");
  assert.equal(cal.monthKey, "2026-11");

  const mood = inferCanvaVaultMetadata({
    title: "Moad Boards & Visuals - يناير 2026",
    nowMs: 1_760_000_000_000,
  });
  assert.equal(mood.category, "mood-boards");
  assert.equal(mood.monthKey, "2026-01");

  const arStrat = inferCanvaVaultMetadata({
    title: "خطة استراتيجية رمضان - مارس 2026",
    nowMs: 1_760_000_000_000,
  });
  assert.equal(arStrat.category, "strategy");
  assert.equal(arStrat.monthKey, "2026-03");

  const brand = inferCanvaVaultMetadata({
    title: "Brand Guidelines & Logo Kit",
    nowMs: 1_760_000_000_000,
  });
  assert.equal(brand.category, "brand-kit");
  assert.equal(brand.monthKey, "evergreen");
});

await test("9. Static client-safety & route-export invariants", () => {
  const sharedSrc = fs.readFileSync(path.join(ROOT, "src/lib/worker/canvaShared.ts"), "utf8");
  const modalSrc = fs.readFileSync(path.join(ROOT, "src/components/worker/CanvaImportModal.tsx"), "utf8");
  assert.ok(!sharedSrc.includes("node:crypto"), "canvaShared must stay browser-safe");
  assert.ok(!modalSrc.includes("node:crypto"), "modal must stay browser-safe");
  assert.ok(!modalSrc.includes("@/lib/server/canvaConnect"), "modal must never import server module");
  assert.ok(
    !/CANVA_CLIENT_SECRET\s*=\s*[^<\s]/i.test(modalSrc),
    "never commit real secret values",
  );
  assert.ok(
    modalSrc.includes("/dashboard?tab=vault&project="),
    "CanvaImportModal preserves selected project across OAuth return",
  );
  assert.ok(
    modalSrc.includes("127.0.0.1") && modalSrc.includes("localhost"),
    "CanvaImportModal shows localhost -> 127.0.0.1 loopback notice",
  );
  assert.ok(
    modalSrc.includes("Bulk Paste / JSON") && modalSrc.includes("parseCanvaBulkInput"),
    "CanvaImportModal provides Bulk Paste / JSON import mode",
  );

  const expectedRoutes = [
    { file: "src/app/api/canva/status/route.ts", verb: "GET" },
    { file: "src/app/api/canva/connect/route.ts", verb: "POST" },
    { file: "src/app/api/canva/callback/route.ts", verb: "GET" },
    { file: "src/app/api/canva/disconnect/route.ts", verb: "POST" },
    { file: "src/app/api/canva/search/route.ts", verb: "GET" },
  ];
  for (const r of expectedRoutes) {
    const src = fs.readFileSync(path.join(ROOT, r.file), "utf8");
    assert.ok(src.includes('export const runtime = "nodejs"'), `${r.file} runtime=nodejs`);
    assert.ok(src.includes('export const dynamic = "force-dynamic"'), `${r.file} dynamic=force-dynamic`);
    assert.ok(src.includes(`export async function ${r.verb}(`), `${r.file} exports ${r.verb}`);
  }
});

await test("10. parseCanvaBulkInput handles JSON arrays, pipe/dash/markdown/bare lines, dedup & bilingual classification", () => {
  const fixedNow = Date.UTC(2026, 2, 15, 10, 0, 0);

  // A) JSON array with id-only entry, canonical URL normalization, explicit overrides & unsafe URL filtered out
  const jsonItems = parseCanvaBulkInput(
    JSON.stringify([
      {
        id: "DAGjsonIdOnly1",
        title: "Brand Kit Master Deck",
        description: "MCP exported brand deck",
        tags: ["vip", "identity"],
      },
      {
        title: "Campaign Moods",
        url: "https://www.canva.com/design/DAGmood_222/view?exp=999",
        category: "Mood Boards",
        monthKey: "2026-11",
      },
      {
        // Duplicate of DAGmood_222 with different query string -> deduplicated
        title: "Duplicate Moods",
        url: "https://www.canva.com/design/DAGmood_222/edit?utm=dup",
      },
      {
        // Unsafe URL skipped cleanly
        title: "Unsafe",
        url: "javascript:alert(1)",
      },
    ]),
    { nowMs: fixedNow },
  );
  assert.equal(jsonItems.length, 2);
  assert.equal(jsonItems[0]?.url, "https://www.canva.com/design/DAGjsonIdOnly1/edit");
  assert.equal(jsonItems[0]?.suggestedCategory, "brand-kit");
  assert.equal(jsonItems[0]?.suggestedMonthKey, "evergreen");
  assert.equal(jsonItems[0]?.description, "MCP exported brand deck");
  assert.deepEqual(jsonItems[0]?.tags, ["vip", "identity"]);

  assert.equal(jsonItems[1]?.url, "https://www.canva.com/design/DAGmood_222/view?exp=999");
  assert.equal(jsonItems[1]?.suggestedCategory, "mood-boards");
  assert.equal(jsonItems[1]?.suggestedMonthKey, "2026-11");

  // B) Line-by-line text (`Title | url`, `url — Title`, markdown `[Title](url)`, bare URL + dedup)
  const lineItems = parseCanvaBulkInput(
    [
      "Silk Meadow Calender | https://www.canva.com/design/DAGline111/view?exp=123",
      "https://www.canva.com/design/DAGline222/edit — Brand Guidelines & Logo",
      "- [كالندر استراتيجي رمضان](https://www.canva.com/design/DAGline333/edit)",
      "www.canva.com/design/DAGline444/edit",
      "Duplicate first | https://www.canva.com/design/DAGline111/edit",
      "non-url line should be ignored safely",
    ].join("\n"),
    { folderHint: "April 2026", nowMs: fixedNow },
  );

  assert.equal(lineItems.length, 4);
  assert.equal(lineItems[0]?.title, "Silk Meadow Calender");
  assert.equal(lineItems[0]?.url, "https://www.canva.com/design/DAGline111/view?exp=123");
  assert.equal(lineItems[0]?.suggestedCategory, "calendar");
  assert.equal(lineItems[0]?.suggestedMonthKey, "2026-04");

  assert.equal(lineItems[1]?.title, "Brand Guidelines & Logo");
  assert.equal(lineItems[1]?.suggestedCategory, "brand-kit");

  assert.equal(lineItems[2]?.title, "كالندر استراتيجي رمضان");
  assert.equal(lineItems[2]?.suggestedCategory, "calendar");

  assert.equal(lineItems[3]?.url, "https://www.canva.com/design/DAGline444/edit");
  assert.ok(lineItems[3]?.title.includes("DAGline444"));
});

await test("11. Canva URLs stay verbatim (tokens / canva.com/d shortlinks), d:<short> dedupe ids & 'Copy of' classification", () => {
  const shortUrl = "https://www.canva.com/d/sO-Vj4XP3ERlose";
  const tokenUrl = "https://www.canva.com/design/DAG123456/tokABC/edit";

  // toCanonicalCanvaDesignUrl prefers real URLs verbatim
  assert.equal(toCanonicalCanvaDesignUrl("DAG123456", { edit_url: tokenUrl }), tokenUrl);
  assert.equal(toCanonicalCanvaDesignUrl("DAG123456", { view_url: shortUrl }), shortUrl);

  // ID extraction handles /design/<id>/<token>/edit and /d/<short>
  assert.equal(extractCanvaDesignIdFromUrl(tokenUrl), "DAG123456");
  assert.equal(extractCanvaDesignIdFromUrl(shortUrl), "d:sO-Vj4XP3ERlose");

  // parseCanvaBulkInput keeps pasted URLs verbatim (lines + JSON) and dedupes by id / d:short
  const lines = parseCanvaBulkInput(
    [`Studio Moodboard | ${shortUrl}`, `${tokenUrl} - Strategy Deck`, `Duplicate | ${shortUrl}`].join("\n"),
    { nowMs: Date.UTC(2026, 2, 15) },
  );
  assert.equal(lines.length, 2);
  assert.equal(lines[0]?.url, shortUrl);
  assert.equal(lines[0]?.id, "d:sO-Vj4XP3ERlose");
  assert.equal(lines[1]?.url, tokenUrl);

  const json = parseCanvaBulkInput(JSON.stringify([{ title: "Token Design", url: tokenUrl }]));
  assert.equal(json[0]?.url, tokenUrl);

  // "Copy of ..." duplicates are NOT scripts
  assert.equal(inferCanvaVaultMetadata({ title: "Copy of Six seven studio" }).category, "assets");
  assert.equal(inferCanvaVaultMetadata({ title: "نسخة من Six seven studio" }).category, "assets");
  assert.equal(inferCanvaVaultMetadata({ title: "Ad Copy & Reels Scripts" }).category, "scripts");
  assert.equal(inferCanvaVaultMetadata({ title: "Ad Copy Deck" }).category, "scripts");
  assert.equal(inferCanvaVaultMetadata({ title: "craft hub SCRIPTS" }).category, "scripts");
});

console.log(`\nAll ${passed} Canva Connect verification checks passed.\n`);
