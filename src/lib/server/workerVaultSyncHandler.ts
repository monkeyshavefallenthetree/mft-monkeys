/**
 * Server HTTP handlers for `/api/worker/vault-sync` (Supabase Postgres search index mirror).
 *
 * Security & privacy invariants:
 * - Authenticates strictly via verified approved worker Firebase ID token (`verifyApprovedWorkerToken`).
 * - Validates `http://` / `https://` URLs via `sanitizeHttpUrl`.
 * - Never writes internal/admin email addresses to `client_vault_index`.
 * - Gracefully returns `{ configured: false, source: "fallback" }` when Supabase isn't configured.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { sanitizeHttpUrl } from "@/lib/worker/tasks";
import {
  detectVaultPlatformFromUrl,
  formatVaultMonthLabel,
  normalizeVaultCategorySlug,
  normalizeVaultMonthKey,
  normalizeVaultPlatform,
  resolveVaultCategoryLabel,
  sanitizeVaultTags,
  VAULT_PLATFORM_MAP,
  type VaultPlatform,
} from "@/lib/worker/projectVault";
import {
  extractBearerToken,
  firestoreGetDocument,
  verifyApprovedWorkerToken,
  type WorkerAuthDeps,
} from "@/lib/server/workerAiAuth";
import { buildBilingualSearchText, getSupabaseServerClient } from "@/lib/server/supabaseServer";

export interface WorkerVaultSyncDeps extends WorkerAuthDeps {
  supabase?: SupabaseClient | null;
  nowMs?: number;
}

export interface WorkerVaultSyncOutcome {
  status: number;
  body: Record<string, unknown>;
}

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function normalizeId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : "";
}

function cleanDisplayName(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().slice(0, 80);
  if (!trimmed || trimmed.includes("@")) return fallback;
  return trimmed;
}

export async function handleWorkerVaultSyncPost(params: {
  authHeader: string | null | undefined;
  body: unknown;
  deps?: WorkerVaultSyncDeps;
}): Promise<WorkerVaultSyncOutcome> {
  const token = extractBearerToken(params.authHeader);
  const auth = await verifyApprovedWorkerToken(token, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  if (!params.body || typeof params.body !== "object") {
    return { status: 400, body: { error: "Invalid JSON payload." } };
  }

  const rec = params.body as Record<string, unknown>;
  const id = normalizeId(rec.id);
  const projectId = normalizeId(rec.projectId);
  const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 140) : "";
  const safeUrl = sanitizeHttpUrl(rec.url);

  if (!id || !projectId || !title) {
    return { status: 400, body: { error: "Valid id, projectId, and title are required." } };
  }
  if (!safeUrl) {
    return { status: 400, body: { error: "A valid http:// or https:// url is required." } };
  }

  const projectName =
    typeof rec.projectName === "string" && rec.projectName.trim()
      ? rec.projectName.trim().slice(0, 120)
      : "Project";
  const clientName =
    typeof rec.clientName === "string" && rec.clientName.trim()
      ? rec.clientName.trim().slice(0, 120)
      : null;

  const platform: VaultPlatform =
    typeof rec.platform === "string" && rec.platform.trim()
      ? normalizeVaultPlatform(rec.platform)
      : detectVaultPlatformFromUrl(safeUrl);
  const platformLabel =
    typeof rec.platformLabel === "string" && rec.platformLabel.trim()
      ? rec.platformLabel.trim().slice(0, 40)
      : VAULT_PLATFORM_MAP[platform]?.label || "Link";

  const category = normalizeVaultCategorySlug(
    typeof rec.category === "string" ? rec.category : "assets",
  );
  const categoryLabel = resolveVaultCategoryLabel(
    category,
    typeof rec.categoryLabel === "string" ? rec.categoryLabel : null,
  );
  const monthKey = normalizeVaultMonthKey(
    typeof rec.monthKey === "string" ? rec.monthKey : undefined,
  );
  const monthLabel =
    typeof rec.monthLabel === "string" && rec.monthLabel.trim()
      ? rec.monthLabel.trim().slice(0, 40)
      : formatVaultMonthLabel(monthKey);
  const description =
    typeof rec.description === "string" && rec.description.trim()
      ? rec.description.trim().slice(0, 1_200)
      : null;
  const tags = sanitizeVaultTags(
    Array.isArray(rec.tags)
      ? rec.tags.filter((t): t is string => typeof t === "string")
      : typeof rec.tags === "string"
        ? rec.tags
        : [],
  );

  const first = String(auth.workerDoc.firstName || "").trim();
  const last = String(auth.workerDoc.lastName || "").trim();
  const workerName = `${first} ${last}`.trim() || "Team Member";
  const createdByName = cleanDisplayName(rec.createdByName, workerName);
  const updatedByName = cleanDisplayName(rec.updatedByName, workerName);

  const parsedUpdatedAt =
    typeof rec.updatedAt === "string" && rec.updatedAt.trim() ? Date.parse(rec.updatedAt) : NaN;
  const updatedAtIso = new Date(
    Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : (params.deps?.nowMs ?? Date.now()),
  ).toISOString();

  const searchText = buildBilingualSearchText([
    projectName,
    clientName,
    title,
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    monthLabel,
    description,
    ...tags,
    safeUrl,
  ]);

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", id },
    };
  }

  const upsertPayload: Record<string, unknown> = {
    id,
    project_id: projectId,
    project_name: projectName,
    client_name: clientName,
    title,
    url: safeUrl,
    platform,
    platform_label: platformLabel,
    category,
    category_label: categoryLabel,
    month_key: monthKey,
    month_label: monthLabel,
    description,
    tags,
    created_by_uid: auth.uid,
    created_by_name: createdByName,
    updated_by_name: updatedByName,
    updated_at: updatedAtIso,
    search_text: searchText,
  };

  try {
    let { error } = await sb.from("client_vault_index").upsert(upsertPayload, { onConflict: "id" });

    // Graceful backward compatibility before 20261213000003 migration is applied in Postgres
    if (error && /created_by_uid/i.test(error.message || "")) {
      const legacyPayload = { ...upsertPayload };
      delete legacyPayload.created_by_uid;
      ({ error } = await sb.from("client_vault_index").upsert(legacyPayload, { onConflict: "id" }));
    }

    if (error) {
      console.error("[workerVaultSyncHandler] Supabase upsert error:", error.message);
      return {
        status: 503,
        body: { ok: false, configured: true, source: "error", id, error: "Vault index sync failed." },
      };
    }

    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", id },
    };
  } catch (err) {
    console.error("[workerVaultSyncHandler] Supabase upsert exception:", err);
    return {
      status: 503,
      body: {
        ok: false,
        configured: true,
        source: "error",
        id,
        error: "Vault index sync failed.",
      },
    };
  }
}

export async function handleWorkerVaultSyncDelete(params: {
  authHeader: string | null | undefined;
  searchParams: URLSearchParams;
  body?: unknown;
  deps?: WorkerVaultSyncDeps;
}): Promise<WorkerVaultSyncOutcome> {
  const token = extractBearerToken(params.authHeader);
  const auth = await verifyApprovedWorkerToken(token, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  const bodyRec =
    params.body && typeof params.body === "object"
      ? (params.body as Record<string, unknown>)
      : {};
  const id = normalizeId(params.searchParams.get("id") ?? bodyRec.id);
  const projectId = normalizeId(params.searchParams.get("projectId") ?? bodyRec.projectId);

  if (!id) {
    return { status: 400, body: { error: "Valid vault item id is required." } };
  }

  // Verify Firestore ownership if the vault item document still exists (blocks workers deleting peers' live links)
  if (projectId) {
    const existingFsDoc = await firestoreGetDocument(
      `projects/${encodeURIComponent(projectId)}/vaultItems/${encodeURIComponent(id)}`,
      auth.idToken,
      params.deps,
    ).catch(() => null);
    if (existingFsDoc) {
      const ownerUid = String(existingFsDoc.data.createdByUid || "").trim();
      if (ownerUid && ownerUid !== auth.uid) {
        return {
          status: 403,
          body: { error: "Forbidden: you can only delete vault links you created." },
        };
      }
    }
  }

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", id },
    };
  }

  try {
    // Also verify Supabase row ownership when `created_by_uid` is stored
    const existingRes = await sb
      .from("client_vault_index")
      .select("id, created_by_uid")
      .eq("id", id)
      .limit(1);
    const existingRow = Array.isArray(existingRes.data)
      ? (existingRes.data[0] as { id?: string; created_by_uid?: string | null } | undefined)
      : undefined;
    if (existingRow?.created_by_uid && existingRow.created_by_uid !== auth.uid) {
      return {
        status: 403,
        body: { error: "Forbidden: you can only delete vault links you created." },
      };
    }

    let q = sb.from("client_vault_index").delete().eq("id", id);
    if (projectId) {
      q = q.eq("project_id", projectId);
    }
    const { error } = await q;

    if (error) {
      console.error("[workerVaultSyncHandler] Supabase delete error:", error.message);
      return {
        status: 503,
        body: { ok: false, configured: true, source: "error", id, error: "Vault index delete failed." },
      };
    }

    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", id },
    };
  } catch (err) {
    console.error("[workerVaultSyncHandler] Supabase delete exception:", err);
    return {
      status: 503,
      body: {
        ok: false,
        configured: true,
        source: "error",
        id,
        error: "Vault index delete failed.",
      },
    };
  }
}
