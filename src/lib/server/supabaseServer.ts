/**
 * Server-only Supabase Postgres client & safe query helpers (`mft-monkeys-main`).
 *
 * Security invariants:
 * - Strictly server-side: NEVER imported by client components or exposed to the browser.
 * - Uses `SUPABASE_SERVICE_ROLE_KEY` (NEVER `NEXT_PUBLIC_` and rejects `sb_publishable_*`).
 * - Returns `null` when unconfigured so existing Firestore/local behavior works identically.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type SupabaseServerEnv = Record<string, string | undefined>;

export interface SupabaseServerConfig {
  url: string;
  serviceRoleKey: string;
}

export interface SupabaseServerOptions {
  env?: SupabaseServerEnv;
  fetchImpl?: typeof fetch;
  /** Allows unit tests to inject a mock client OR pass `null` explicitly to simulate unset env. */
  clientOverride?: SupabaseClient | null;
}

export interface ClientVaultIndexRow {
  id: string;
  project_id: string;
  project_name: string;
  client_name: string | null;
  title: string;
  url: string;
  platform: string;
  platform_label: string | null;
  category: string;
  category_label: string;
  month_key: string;
  month_label: string;
  description: string | null;
  tags: string[];
  created_by_name: string;
  updated_by_name: string;
  updated_at: string;
}

let cachedDefaultClient: { cacheKey: string; client: SupabaseClient } | null = null;

export function resolveSupabaseServerConfig(
  env: SupabaseServerEnv = process.env,
): SupabaseServerConfig | null {
  const url = String(env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceRoleKey = String(
    env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || "",
  ).trim();

  if (!url || !serviceRoleKey) return null;
  if (!/^https?:\/\/.+/i.test(url)) return null;
  if (/^sb_publishable_/i.test(serviceRoleKey)) return null;

  return { url, serviceRoleKey };
}

export function isSupabaseServerConfigured(env: SupabaseServerEnv = process.env): boolean {
  return resolveSupabaseServerConfig(env) !== null;
}

export function getSupabaseServerClient(
  opts: SupabaseServerOptions = {},
): SupabaseClient | null {
  if (opts.clientOverride !== undefined) {
    return opts.clientOverride;
  }

  const cfg = resolveSupabaseServerConfig(opts.env ?? process.env);
  if (!cfg) return null;

  const canCache = opts.env === undefined && opts.fetchImpl === undefined;
  const cacheKey = `${cfg.url}|${cfg.serviceRoleKey}`;
  if (canCache && cachedDefaultClient && cachedDefaultClient.cacheKey === cacheKey) {
    return cachedDefaultClient.client;
  }

  const client = createClient(cfg.url, cfg.serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    ...(opts.fetchImpl ? { global: { fetch: opts.fetchImpl } } : {}),
  });

  if (canCache) {
    cachedDefaultClient = { cacheKey, client };
  }
  return client;
}

export function buildBilingualSearchText(
  parts: Array<string | null | undefined>,
  maxChars = 6_000,
): string {
  const merged = parts
    .map((p) => (typeof p === "string" ? p.replace(/\s+/g, " ").trim() : ""))
    .filter(Boolean)
    .join(" ");
  if (merged.length <= maxChars) return merged;
  return merged.slice(0, maxChars).trim();
}

export function sanitizeIlikeQuery(raw: string): string {
  return String(raw || "")
    .replace(/[,()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .replace(/[\\%_]/g, "\\$&");
}

export async function queryClientVaultIndex(opts: {
  projectId?: string;
  platform?: string;
  category?: string;
  monthKey?: string;
  limit?: number;
  supabase?: SupabaseClient | null;
  env?: SupabaseServerEnv;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ configured: boolean; rows: ClientVaultIndexRow[] | null }> {
  const sb = getSupabaseServerClient({
    env: opts.env,
    fetchImpl: opts.fetchImpl,
    clientOverride: opts.supabase,
  });
  if (!sb) {
    return { configured: false, rows: null };
  }

  try {
    let q = sb
      .from("client_vault_index")
      .select(
        "id, project_id, project_name, client_name, title, url, platform, platform_label, category, category_label, month_key, month_label, description, tags, created_by_name, updated_by_name, updated_at",
      );

    const projectId = opts.projectId?.trim();
    if (projectId) q = q.eq("project_id", projectId);

    const platform = opts.platform?.trim().toLowerCase();
    if (platform && platform !== "all") q = q.eq("platform", platform);

    const category = opts.category?.trim().toLowerCase();
    if (category && category !== "all") q = q.eq("category", category);

    const monthKey = opts.monthKey?.trim().toLowerCase();
    if (monthKey && monthKey !== "all") q = q.eq("month_key", monthKey);

    const maxRows = Math.min(500, Math.max(1, Math.round(opts.limit ?? 300)));
    const { data, error } = await q.order("updated_at", { ascending: false }).limit(maxRows);

    if (error || !Array.isArray(data)) {
      if (error) {
        console.warn("[supabaseServer] queryClientVaultIndex error:", error.message);
      }
      return { configured: true, rows: null };
    }

    return {
      configured: true,
      rows: data as ClientVaultIndexRow[],
    };
  } catch (err) {
    console.warn(
      "[supabaseServer] queryClientVaultIndex failed:",
      err instanceof Error ? err.message : String(err),
    );
    return { configured: true, rows: null };
  }
}
