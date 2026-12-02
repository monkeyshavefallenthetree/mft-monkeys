/**
 * Zero-SDK Firebase Auth ID token verifier & Firestore REST helpers for the Worker AI route.
 *
 * Security guarantees:
 * - Authoritative `uid` is ALWAYS derived from Firebase Identity Toolkit `accounts:lookup`
 *   (NEVER from client request body).
 * - Fetches ONLY `workers/{verifiedUid}` using the worker's own Bearer ID token and requires
 *   `status === "approved"` (blocks `pending`, `rejected`, missing doc, and invalid tokens).
 */

const DEFAULT_API_KEY = "AIzaSyAszc76bGqYvAOSqZ5ZuxWDQNqdw8We2uc";
const DEFAULT_PROJECT_ID = "monkeys-have-fallen-tree";

export interface FirestoreDocRecord {
  id: string;
  path: string;
  data: Record<string, unknown>;
}

export interface VerifiedWorkerAuth {
  ok: true;
  uid: string;
  email: string;
  idToken: string;
  workerDoc: Record<string, unknown>;
}

export interface RejectedWorkerAuth {
  ok: false;
  status: 401 | 403;
  error: string;
}

export type VerifyWorkerAuthResult = VerifiedWorkerAuth | RejectedWorkerAuth;

export interface WorkerAuthDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export function getFirebaseApiKey(env: Record<string, string | undefined> = process.env): string {
  return String(env.NEXT_PUBLIC_FIREBASE_API_KEY || DEFAULT_API_KEY).trim();
}

export function getFirebaseProjectId(env: Record<string, string | undefined> = process.env): string {
  return String(env.FIREBASE_PROJECT_ID || env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
}

export function decodeFirestoreValue(fsVal: Record<string, unknown> | undefined): unknown {
  if (!fsVal || typeof fsVal !== "object") return null;
  if ("nullValue" in fsVal) return null;
  if ("booleanValue" in fsVal) return Boolean(fsVal.booleanValue);
  if ("integerValue" in fsVal) return Number(fsVal.integerValue);
  if ("doubleValue" in fsVal) return Number(fsVal.doubleValue);
  if ("stringValue" in fsVal) return String(fsVal.stringValue);
  if ("timestampValue" in fsVal) return String(fsVal.timestampValue);
  if ("arrayValue" in fsVal) {
    const arr = (fsVal.arrayValue as { values?: Array<Record<string, unknown>> })?.values;
    return Array.isArray(arr) ? arr.map((v) => decodeFirestoreValue(v)) : [];
  }
  if ("mapValue" in fsVal) {
    const fields = (fsVal.mapValue as { fields?: Record<string, Record<string, unknown>> })?.fields || {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return null;
}

export function decodeFirestoreDoc(raw: {
  name?: string;
  fields?: Record<string, Record<string, unknown>>;
}): FirestoreDocRecord {
  const fullName = raw.name || "";
  const idx = fullName.indexOf("/documents/");
  const relPath = idx >= 0 ? fullName.slice(idx + "/documents/".length) : fullName;
  const segments = relPath.split("/");
  const id = segments[segments.length - 1] || "";
  const data: Record<string, unknown> = {};
  if (raw.fields && typeof raw.fields === "object") {
    for (const [k, v] of Object.entries(raw.fields)) {
      data[k] = decodeFirestoreValue(v);
    }
  }
  return { id, path: relPath, data };
}

function encodeFilterValue(val: unknown): Record<string, unknown> {
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  return { stringValue: String(val) };
}

export async function firestoreGetDocument(
  docPath: string,
  idToken: string,
  deps: WorkerAuthDeps = {},
): Promise<FirestoreDocRecord | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const projectId = getFirebaseProjectId(env);
  const cleanPath = docPath.replace(/^\/+/, "");
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${cleanPath}`;

  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (res.status === 404 || res.status === 403 || !res.ok) {
    return null;
  }
  const raw = (await res.json().catch(() => null)) as {
    name?: string;
    fields?: Record<string, Record<string, unknown>>;
  } | null;
  if (!raw || !raw.fields) return null;
  return decodeFirestoreDoc(raw);
}

export async function firestoreQueryCollection(
  collectionId: string,
  filters: Array<{ field: string; op: "EQUAL" | "ARRAY_CONTAINS"; value: unknown }>,
  idToken: string,
  opts: { limit?: number } & WorkerAuthDeps = {},
): Promise<FirestoreDocRecord[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const projectId = getFirebaseProjectId(env);
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runQuery`;

  const fieldFilters = filters.map((f) => ({
    fieldFilter: {
      field: { fieldPath: f.field },
      op: f.op,
      value: encodeFilterValue(f.value),
    },
  }));

  const structuredQuery: Record<string, unknown> = {
    from: [{ collectionId }],
    ...(opts.limit ? { limit: opts.limit } : {}),
  };

  if (fieldFilters.length === 1) {
    structuredQuery.where = fieldFilters[0];
  } else if (fieldFilters.length > 1) {
    structuredQuery.where = {
      compositeFilter: {
        op: "AND",
        filters: fieldFilters,
      },
    };
  }

  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ structuredQuery }),
  });

  if (!res.ok) return [];
  const rows = (await res.json().catch(() => [])) as Array<{
    document?: { name?: string; fields?: Record<string, Record<string, unknown>> };
  }>;
  if (!Array.isArray(rows)) return [];
  const docs: FirestoreDocRecord[] = [];
  for (const row of rows) {
    if (row?.document?.fields) {
      docs.push(decodeFirestoreDoc(row.document));
    }
  }
  return docs;
}

export async function firestoreListCollection(
  collectionId: string,
  idToken: string,
  opts: { pageSize?: number } & WorkerAuthDeps = {},
): Promise<FirestoreDocRecord[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const projectId = getFirebaseProjectId(env);
  const pageSize = Math.min(Math.max(1, opts.pageSize ?? 120), 250);
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collectionId)}?pageSize=${pageSize}`;

  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (!res.ok) return [];
  const json = (await res.json().catch(() => null)) as {
    documents?: Array<{ name?: string; fields?: Record<string, Record<string, unknown>> }>;
  } | null;
  if (!json || !Array.isArray(json.documents)) return [];
  return json.documents.filter((d) => Boolean(d?.fields)).map((d) => decodeFirestoreDoc(d));
}

/**
 * Runs a Firestore REST `collectionGroup` query (`allDescendants: true`) using the verified
 * worker's own Bearer ID token so Firestore security rules enforce access cleanly.
 */
export async function firestoreQueryCollectionGroup(
  collectionId: string,
  idToken: string,
  opts: {
    filters?: Array<{ field: string; op: "EQUAL" | "ARRAY_CONTAINS"; value: unknown }>;
    limit?: number;
  } & WorkerAuthDeps = {},
): Promise<FirestoreDocRecord[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const projectId = getFirebaseProjectId(env);
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runQuery`;

  const fieldFilters = (opts.filters ?? []).map((f) => ({
    fieldFilter: {
      field: { fieldPath: f.field },
      op: f.op,
      value: encodeFilterValue(f.value),
    },
  }));

  const structuredQuery: Record<string, unknown> = {
    from: [{ collectionId, allDescendants: true }],
    ...(opts.limit ? { limit: Math.min(Math.max(1, opts.limit), 300) } : { limit: 250 }),
  };

  if (fieldFilters.length === 1) {
    structuredQuery.where = fieldFilters[0];
  } else if (fieldFilters.length > 1) {
    structuredQuery.where = {
      compositeFilter: {
        op: "AND",
        filters: fieldFilters,
      },
    };
  }

  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ structuredQuery }),
  });

  if (!res.ok) return [];
  const rows = (await res.json().catch(() => [])) as Array<{
    document?: { name?: string; fields?: Record<string, Record<string, unknown>> };
  }>;
  if (!Array.isArray(rows)) return [];
  const docs: FirestoreDocRecord[] = [];
  for (const row of rows) {
    if (row?.document?.fields) {
      docs.push(decodeFirestoreDoc(row.document));
    }
  }
  return docs;
}

/**
 * Extracts `Bearer <token>` from an `Authorization` header.
 */
export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader) return null;
  const m = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
  return m ? m[1] : null;
}

/**
 * Verifies a worker's Firebase ID token AND confirms `workers/{uid}.status === "approved"`.
 * - Missing/invalid token -> 401
 * - Missing worker doc or non-approved status (`pending`/`rejected`) -> 403
 */
export async function verifyApprovedWorkerToken(
  idToken: string | null | undefined,
  deps: WorkerAuthDeps = {},
): Promise<VerifyWorkerAuthResult> {
  const token = String(idToken ?? "").trim();
  if (!token || token.length < 20) {
    return { ok: false, status: 401, error: "Authentication required" };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const apiKey = getFirebaseApiKey(env);

  let uid = "";
  let email = "";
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
      users?: Array<{ localId?: string; email?: string; disabled?: boolean }>;
    } | null;
    const user = lookupJson?.users?.[0];
    if (!user?.localId || user.disabled) {
      return { ok: false, status: 401, error: "Invalid or disabled account" };
    }
    uid = String(user.localId);
    email = String(user.email || "");
  } catch {
    return { ok: false, status: 401, error: "Unable to verify session token" };
  }

  try {
    const workerRec = await firestoreGetDocument(`workers/${encodeURIComponent(uid)}`, token, deps);
    if (!workerRec) {
      return { ok: false, status: 403, error: "Worker profile not found" };
    }
    const status = String(workerRec.data.status || "").toLowerCase();
    if (status !== "approved") {
      return {
        ok: false,
        status: 403,
        error: status === "rejected" ? "Account is rejected" : "Account is awaiting HR approval",
      };
    }
    return {
      ok: true,
      uid,
      email,
      idToken: token,
      workerDoc: workerRec.data,
    };
  } catch {
    return { ok: false, status: 403, error: "Unable to verify worker approval status" };
  }
}
