/**
 * Server HTTP handlers for `/api/ai/worker/sessions` (Supabase Postgres offload).
 *
 * Security & privacy invariants:
 * - Authenticates strictly via verified approved worker Firebase ID token (`verifyApprovedWorkerToken`).
 * - Strictly scoped to `owner_uid === auth.uid` AND `app === 'worker'` (ignores any foreign ownerUid or `allTeam`).
 * - Strips all internal admin/model diagnostics (`provider`, `model`, `sttProvider`, `sttModel`, `toolCalls`, `latencyMs`).
 * - Gracefully returns `{ configured: false, source: "fallback" }` when Supabase isn't configured.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  extractWorkerChatSessionMemory,
  sanitizeWorkerChatMemory,
} from "@/lib/worker/workerAiChatMemory";
import type { SavedWorkerChatMessage, SavedWorkerChatSession } from "@/lib/worker/workerAiChatStorage";
import {
  extractBearerToken,
  verifyApprovedWorkerToken,
  type WorkerAuthDeps,
} from "@/lib/server/workerAiAuth";
import { checkWorkerInputGuard } from "@/lib/server/workerAiGuard";
import {
  buildBilingualSearchText,
  getSupabaseServerClient,
  sanitizeIlikeQuery,
} from "@/lib/server/supabaseServer";

export interface WorkerAiSessionsDeps extends WorkerAuthDeps {
  supabase?: SupabaseClient | null;
}

export interface WorkerHttpHandlerOutcome {
  status: number;
  body: Record<string, unknown>;
}

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_MESSAGES = 50;

interface DbWorkerSessionRow {
  id: string;
  app: string;
  owner_uid: string;
  owner_email: string | null;
  owner_name: string | null;
  role: string;
  title: string;
  message_count: number;
  flagged_count: number;
  last_preview: string;
  memory_summary?: string | null;
  memory?: unknown;
  messages: unknown;
  created_at: string;
  updated_at: string;
}

function toEpochMs(isoOrMs: unknown, fallback = Date.now()): number {
  if (typeof isoOrMs === "number" && Number.isFinite(isoOrMs)) return isoOrMs;
  if (typeof isoOrMs === "string" && isoOrMs.trim()) {
    const t = Date.parse(isoOrMs);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

/**
 * Strips all sensitive/internal AI telemetry (`provider`, `model`, `sttProvider`, `sttModel`,
 * `toolCalls`, `latencyMs`) from stored or incoming worker messages.
 */
export function sanitizeWorkerSessionMessages(raw: unknown): SavedWorkerChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedWorkerChatMessage[] = [];
  for (const item of raw.slice(-MAX_MESSAGES)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const role = rec.role === "assistant" ? "assistant" : rec.role === "user" ? "user" : null;
    const content = typeof rec.content === "string" ? rec.content.slice(0, 10_000) : "";
    if (!role || !content.trim()) continue;

    const clean: SavedWorkerChatMessage = {
      id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim().slice(0, 96) : `wmsg_${out.length}`,
      role,
      content,
      createdAt:
        typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
          ? rec.createdAt
          : Date.now(),
    };
    if (rec.mode === "llm" || rec.mode === "local" || rec.mode === "guardrail") {
      clean.mode = rec.mode;
    }
    if (typeof rec.blocked === "boolean") clean.blocked = rec.blocked;
    if (Array.isArray(rec.actions)) {
      clean.actions = rec.actions as SavedWorkerChatMessage["actions"];
    }
    if (rec.inputSource === "text" || rec.inputSource === "voice") {
      clean.inputSource = rec.inputSource;
    }
    if (rec.feedback === "up" || rec.feedback === "down") clean.feedback = rec.feedback;
    if (typeof rec.feedbackNote === "string" && rec.feedbackNote.trim()) {
      clean.feedbackNote = rec.feedbackNote.trim().slice(0, 800);
    }
    out.push(clean);
  }
  return out;
}

function mapDbRowToWorkerSession(row: DbWorkerSessionRow): SavedWorkerChatSession {
  const messages = sanitizeWorkerSessionMessages(row.messages);
  const createdAt = toEpochMs(row.created_at, messages[0]?.createdAt ?? 0);
  const updatedAt = toEpochMs(
    row.updated_at,
    messages[messages.length - 1]?.createdAt ?? createdAt,
  );
  const memory = sanitizeWorkerChatMemory(row.memory, {
    stripBlocked: (t) => checkWorkerInputGuard(t).blocked,
  });
  const rawSummary =
    typeof row.memory_summary === "string" && row.memory_summary.trim()
      ? row.memory_summary.trim()
      : "";
  const safeSummary =
    rawSummary && !checkWorkerInputGuard(rawSummary).blocked ? rawSummary : memory?.summary;
  return {
    id: String(row.id),
    app: "worker",
    ownerUid: String(row.owner_uid || ""),
    ...(row.owner_email ? { ownerEmail: String(row.owner_email) } : {}),
    ...(row.owner_name ? { ownerName: String(row.owner_name) } : {}),
    role: String(row.role || "member"),
    title: String(row.title || "Chat"),
    createdAt,
    updatedAt,
    messageCount: Number.isFinite(row.message_count)
      ? Number(row.message_count)
      : messages.length,
    flaggedCount: Number.isFinite(row.flagged_count) ? Number(row.flagged_count) : 0,
    lastPreview: String(row.last_preview || ""),
    ...(safeSummary ? { memorySummary: safeSummary } : {}),
    ...(memory ? { memory } : {}),
    messages,
  };
}

export async function handleWorkerAiSessionsGet(params: {
  authHeader: string | null | undefined;
  searchParams: URLSearchParams;
  deps?: WorkerAiSessionsDeps;
}): Promise<WorkerHttpHandlerOutcome> {
  const token = extractBearerToken(params.authHeader);
  const auth = await verifyApprovedWorkerToken(token, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", sessions: [] },
    };
  }

  const rawQ = String(params.searchParams.get("q") || "").trim();
  const rawLimit = Number(params.searchParams.get("limit"));
  const limitNum = Math.min(50, Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.round(rawLimit) : 35));

  try {
    let q = sb
      .from("ai_chat_sessions")
      .select(
        "id, app, owner_uid, owner_email, owner_name, role, title, message_count, flagged_count, last_preview, memory_summary, memory, messages, created_at, updated_at",
      )
      .eq("owner_uid", auth.uid)
      .eq("app", "worker");

    if (rawQ) {
      const safe = sanitizeIlikeQuery(rawQ);
      if (safe) {
        q = q.or(`title.ilike.%${safe}%,last_preview.ilike.%${safe}%,search_text.ilike.%${safe}%`);
      }
    }

    const { data, error } = await q.order("updated_at", { ascending: false }).limit(limitNum);
    if (error || !Array.isArray(data)) {
      return {
        status: 200,
        body: {
          ok: true,
          configured: true,
          source: "fallback",
          error: error?.message || "Failed loading worker sessions.",
          sessions: [],
        },
      };
    }

    const sessions = (data as DbWorkerSessionRow[]).map(mapDbRowToWorkerSession);
    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", sessions },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        error: err instanceof Error ? err.message : "Supabase query failed.",
        sessions: [],
      },
    };
  }
}

export async function handleWorkerAiSessionsPost(params: {
  authHeader: string | null | undefined;
  body: unknown;
  deps?: WorkerAiSessionsDeps;
}): Promise<WorkerHttpHandlerOutcome> {
  const token = extractBearerToken(params.authHeader);
  const auth = await verifyApprovedWorkerToken(token, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  if (!params.body || typeof params.body !== "object") {
    return { status: 400, body: { error: "Invalid request body." } };
  }
  const rec = params.body as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!SAFE_ID_RE.test(id)) {
    return { status: 400, body: { error: "Invalid session ID." } };
  }

  const messages = sanitizeWorkerSessionMessages(rec.messages);
  if (messages.length === 0) {
    return { status: 400, body: { error: "messages must be a non-empty array." } };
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
    const existingRes = await sb
      .from("ai_chat_sessions")
      .select("id, owner_uid, app, created_at")
      .eq("id", id)
      .maybeSingle();

    const existing = existingRes?.data as {
      id: string;
      owner_uid: string;
      app: string;
      created_at?: string;
    } | null;

    if (existing && (existing.owner_uid !== auth.uid || existing.app !== "worker")) {
      return {
        status: 403,
        body: { error: "Forbidden: You cannot overwrite another user's session." },
      };
    }

    const firstUser = messages.find((m) => m.role === "user" && m.content.trim().length > 0);
    const derivedTitle =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim().slice(0, 120)
        : firstUser
          ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 64)
          : "New Chat";
    const lastMsg = messages[messages.length - 1]!;
    const flaggedCount = messages.filter((m) => m.feedback === "down").length;
    const lastPreview = lastMsg.content.replace(/\s+/g, " ").trim().slice(0, 120);
    const createdAtMs =
      typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
        ? rec.createdAt
        : existing?.created_at
          ? toEpochMs(existing.created_at)
          : messages[0]?.createdAt ?? Date.now();
    const updatedAtMs = Math.max(createdAtMs, lastMsg.createdAt || Date.now());

    const first = String(auth.workerDoc.firstName || "").trim();
    const last = String(auth.workerDoc.lastName || "").trim();
    const ownerName = `${first} ${last}`.trim() || auth.email || "Team Member";
    const workerRole = String(auth.workerDoc.role || "member");

    const stripBlocked = (t: string) => Boolean(checkWorkerInputGuard(t).blocked);
    const explicitMemoryReset =
      rec.memory === null ||
      (rec.memory !== undefined &&
        typeof rec.memory === "object" &&
        !Array.isArray(rec.memory) &&
        Object.keys(rec.memory as Record<string, unknown>).length === 0);
    const incomingMemory = explicitMemoryReset
      ? undefined
      : sanitizeWorkerChatMemory(rec.memory, { stripBlocked });
    const derivedMemory = explicitMemoryReset
      ? null
      : extractWorkerChatSessionMemory(messages, incomingMemory, { stripBlocked });
    const rawMemorySummary =
      !explicitMemoryReset && typeof rec.memorySummary === "string" && rec.memorySummary.trim()
        ? rec.memorySummary.trim().slice(0, 400)
        : "";
    const memorySummary = explicitMemoryReset
      ? ""
      : rawMemorySummary && !stripBlocked(rawMemorySummary)
        ? rawMemorySummary
        : (derivedMemory?.summary ?? "").slice(0, 400);

    const searchText = buildBilingualSearchText([
      derivedTitle,
      lastPreview,
      ownerName,
      memorySummary,
      ...(derivedMemory?.facts ?? []),
      ...(derivedMemory?.pinnedNotes ?? []),
      ...messages.map((m) => `${m.content} ${m.feedbackNote || ""}`),
    ]);

    const { error } = await sb.from("ai_chat_sessions").upsert(
      {
        id,
        app: "worker",
        owner_uid: auth.uid,
        owner_email: auth.email,
        owner_name: ownerName,
        role: workerRole,
        title: derivedTitle,
        message_count: messages.length,
        flagged_count: flaggedCount,
        last_preview: lastPreview,
        memory_summary: memorySummary,
        memory: derivedMemory ?? {},
        messages,
        search_text: searchText,
        created_at: new Date(createdAtMs).toISOString(),
        updated_at: new Date(updatedAtMs).toISOString(),
      },
      { onConflict: "id" },
    );

    if (error) {
      console.error("[workerAiSessionsHandler] Supabase upsert error:", error.message);
      return {
        status: 200,
        body: { ok: true, configured: true, source: "fallback", error: "Session sync temporarily unavailable.", id },
      };
    }

    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", id },
    };
  } catch (err) {
    console.error("[workerAiSessionsHandler] Unexpected upsert error:", err);
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        error: "Session sync temporarily unavailable.",
        id,
      },
    };
  }
}

export async function handleWorkerAiSessionsDelete(params: {
  authHeader: string | null | undefined;
  searchParams: URLSearchParams;
  deps?: WorkerAiSessionsDeps;
}): Promise<WorkerHttpHandlerOutcome> {
  const token = extractBearerToken(params.authHeader);
  const auth = await verifyApprovedWorkerToken(token, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  const id = String(params.searchParams.get("id") || "").trim();
  if (!SAFE_ID_RE.test(id)) {
    return { status: 400, body: { error: "Missing or invalid session id." } };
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
    const existingRes = await sb
      .from("ai_chat_sessions")
      .select("id, owner_uid, app")
      .eq("id", id)
      .maybeSingle();

    const existing = existingRes?.data as {
      id: string;
      owner_uid: string;
      app: string;
    } | null;

    if (existing && (existing.owner_uid !== auth.uid || existing.app !== "worker")) {
      return {
        status: 403,
        body: { error: "Forbidden: You cannot delete another user's session." },
      };
    }

    const { error } = await sb
      .from("ai_chat_sessions")
      .delete()
      .eq("id", id)
      .eq("owner_uid", auth.uid)
      .eq("app", "worker");

    if (error) {
      console.error("[workerAiSessionsHandler] Supabase delete error:", error.message);
      return {
        status: 200,
        body: { ok: true, configured: true, source: "fallback", error: "Session delete temporarily unavailable.", id },
      };
    }

    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", id },
    };
  } catch (err) {
    console.error("[workerAiSessionsHandler] Unexpected delete error:", err);
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        error: "Session delete temporarily unavailable.",
        id,
      },
    };
  }
}
