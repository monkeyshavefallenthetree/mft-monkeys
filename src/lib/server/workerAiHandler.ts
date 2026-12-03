/**
 * Core server handler for `POST /api/ai/worker` (kept outside `route.ts` so Next.js 16
 * route export validation remains strict while automated tests can inject `fetchImpl`/`env`).
 *
 * Security & restriction layers:
 * 1. Verifies Firebase Bearer ID token + `workers/{uid}.status === "approved"` (401 / 403).
 * 2. Strict per-UID rate limiting: 10 requests/minute AND 60 requests/Cairo day (-> 429).
 * 3. Validates body (`message` 1..800 chars, `history` <= 8 turns) and IGNORES any client
 *    `uid`/`workerId`/`role`/`systemPrompt` fields.
 * 4. Pre-LLM input guard (`checkWorkerInputGuard`) blocks restricted queries BEFORE loading
 *    context or calling any external LLM.
 * 5. Self-only context (`loadWorkerAiContext`) strictly scoped to `auth.uid`.
 * 6. Multi-provider free AI gateway (`callAiGatewayWithTools`) with native self-scoped read tools
 *    and seamless deterministic local fallback.
 * 7. Post-LLM output guardrail & strict action whitelist (`sanitizeWorkerOutput`).
 * 8. Never exposes admin env details, API keys, or internal provider error traces to workers.
 */

import { NextRequest, NextResponse } from "next/server";
import { cairoYmd } from "@/lib/worker/cairoTime";
import {
  formatWorkerMemoryForPrompt,
  sanitizeWorkerChatMemory,
} from "@/lib/worker/workerAiChatMemory";
import {
  callAiGatewayWithTools,
  extractMftActionsBlock,
  type AiChatMessage,
} from "./aiGateway";
import {
  extractBearerToken,
  verifyApprovedWorkerToken,
} from "./workerAiAuth";
import {
  buildWorkerSystemPrompt,
  loadWorkerAiContext,
} from "./workerAiContext";
import {
  WORKER_AI_TOOLS,
  createWorkerToolExecutor,
} from "./workerAiTools";
import {
  checkWorkerInputGuard,
  sanitizeWorkerDrafts,
  sanitizeWorkerOutput,
  type WorkerAiAction,
  type WorkerAiDraft,
  type WorkerTabId,
  type WorkerVoiceDialect,
} from "./workerAiGuard";
import { generateWorkerLocalReply } from "./workerAiLocal";
import {
  isWorkerTaskCreationIntent,
  parseWorkerTaskDraftsFromPrompt,
} from "./workerAiTaskParser";
import {
  parseCreateExceptionDraft,
  parsePersonalReportDraft,
  parseUpdateOwnTaskStatusDraft,
} from "./workerAiIntentParser";

export const WORKER_AI_PER_MINUTE_LIMIT = 10;
export const WORKER_AI_PER_DAY_LIMIT = 60;

interface RateEntry {
  minuteWindowStartMs: number;
  minuteCount: number;
  cairoDay: string;
  dayCount: number;
}

const rateLimits = new Map<string, RateEntry>();

export function resetWorkerAiRateLimiter(): void {
  rateLimits.clear();
}

export function checkWorkerRateLimit(
  uid: string,
  nowMs: number = Date.now(),
): { allowed: true } | { allowed: false; retryAfterSec: number; reason: "minute" | "day" } {
  const day = cairoYmd(new Date(nowMs));
  const cur = rateLimits.get(uid);
  if (!cur) {
    rateLimits.set(uid, {
      minuteWindowStartMs: nowMs,
      minuteCount: 1,
      cairoDay: day,
      dayCount: 1,
    });
    return { allowed: true };
  }

  let minuteWindowStartMs = cur.minuteWindowStartMs;
  let minuteCount = cur.minuteCount;
  if (nowMs - minuteWindowStartMs >= 60_000) {
    minuteWindowStartMs = nowMs;
    minuteCount = 0;
  }

  let cairoDay = cur.cairoDay;
  let dayCount = cur.dayCount;
  if (cairoDay !== day) {
    cairoDay = day;
    dayCount = 0;
  }

  if (minuteCount >= WORKER_AI_PER_MINUTE_LIMIT) {
    const retryAfterSec = Math.max(1, Math.ceil((60_000 - (nowMs - minuteWindowStartMs)) / 1000));
    return { allowed: false, retryAfterSec, reason: "minute" };
  }

  if (dayCount >= WORKER_AI_PER_DAY_LIMIT) {
    return { allowed: false, retryAfterSec: 3600, reason: "day" };
  }

  rateLimits.set(uid, {
    minuteWindowStartMs,
    minuteCount: minuteCount + 1,
    cairoDay,
    dayCount: dayCount + 1,
  });
  return { allowed: true };
}

const VALID_TABS = new Set<WorkerTabId>([
  "tasks",
  "vault",
  "time",
  "alerts",
  "exceptions",
  "expenses",
  "profile",
]);

function sanitizeHistory(raw: unknown): AiChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: AiChatMessage[] = [];
  for (const item of raw.slice(-8)) {
    if (!item || typeof item !== "object") continue;
    const role = (item as { role?: unknown }).role;
    const content = String((item as { content?: unknown }).content ?? "").trim();
    if ((role === "user" || role === "assistant") && content.length > 0) {
      out.push({ role, content: content.slice(0, 400) });
    }
  }
  return out;
}

/**
 * Guards untrusted multi-turn `history` against prompt-injection smuggled across turns:
 * - Any turn triggering `prompt_injection` immediately blocks the request before calling any LLM.
 * - Any other blocked historical user turn (and its paired assistant reply) is stripped from LLM context.
 */
function guardAndFilterHistory(history: AiChatMessage[]):
  | { blocked: true; reply: string; actions: WorkerAiAction[] }
  | { blocked: false; history: AiChatMessage[] } {
  const safeHistory: AiChatMessage[] = [];
  for (let i = 0; i < history.length; i++) {
    const turn = history[i]!;
    const turnGuard = checkWorkerInputGuard(turn.content);
    if (turnGuard.blocked && turnGuard.category === "prompt_injection") {
      return {
        blocked: true,
        reply: turnGuard.reply ?? "Restricted worker assistant cannot process this request.",
        actions: turnGuard.actions ?? [],
      };
    }
    if (turn.role === "user" && turnGuard.blocked) {
      if (i + 1 < history.length && history[i + 1]!.role === "assistant") {
        i++;
      }
      continue;
    }
    if (turn.role === "assistant" && turnGuard.blocked) {
      continue;
    }
    safeHistory.push(turn);
  }
  return { blocked: false, history: safeHistory };
}

export interface WorkerAiHandlerDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  nowMs?: number;
}

export interface WorkerAiSuccessPayload {
  ok: true;
  reply: string;
  blocked?: boolean;
  mode: "llm" | "local" | "guardrail";
  actions: WorkerAiAction[];
  draft?: WorkerAiDraft | null;
  drafts?: WorkerAiDraft[];
}

export async function handleWorkerAiRequest(
  req: NextRequest,
  deps: WorkerAiHandlerDeps = {},
): Promise<NextResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now();

  // 1. Verify Firebase Bearer ID token & approved worker status
  const token = extractBearerToken(req.headers.get("authorization"));
  const auth = await verifyApprovedWorkerToken(token, { fetchImpl, env });
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  // 2. Enforce strict per-UID rate limit (10/min, 60/day)
  const rl = checkWorkerRateLimit(auth.uid, nowMs);
  if (!rl.allowed) {
    return NextResponse.json(
      {
        ok: false,
        error:
          rl.reason === "day"
            ? "Daily assistant message limit reached. Please try again tomorrow."
            : "Too many messages right now. Please wait a moment and try again.",
      },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(rl.retryAfterSec),
        },
      },
    );
  }

  // 3. Parse & validate request body (strictly ignore any spoofed uid/workerId/role)
  let body: Record<string, unknown>;
  try {
    const raw = (await req.json()) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ ok: false, error: "Invalid request payload" }, { status: 400 });
    }
    body = raw as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  const message = String(body.message ?? "").trim();
  if (message.length < 1 || message.length > 800) {
    return NextResponse.json(
      { ok: false, error: "Message must be between 1 and 800 characters." },
      { status: 400 },
    );
  }

  const rawTab = String(body.currentTab ?? "tasks").trim() as WorkerTabId;
  const currentTab: WorkerTabId = VALID_TABS.has(rawTab) ? rawTab : "tasks";
  const rawDialect = String(body.dialect ?? "").trim();
  const dialect: WorkerVoiceDialect | undefined =
    rawDialect === "ar-EG" || rawDialect === "ar-SA" || rawDialect === "en-US"
      ? rawDialect
      : undefined;
  const voiceMode = body.voiceMode === true;
  const rawHistory = sanitizeHistory(body.history);

  // 4. Pre-LLM input restriction guard on BOTH current message AND untrusted multi-turn history
  const guard = checkWorkerInputGuard(message);
  if (guard.blocked && guard.reply) {
    const payload: WorkerAiSuccessPayload = {
      ok: true,
      reply: guard.reply,
      blocked: true,
      mode: "guardrail",
      actions: guard.actions ?? [],
    };
    return NextResponse.json(payload, { status: 200, headers: { "Cache-Control": "no-store" } });
  }

  const historyGuard = guardAndFilterHistory(rawHistory);
  if (historyGuard.blocked) {
    const payload: WorkerAiSuccessPayload = {
      ok: true,
      reply: historyGuard.reply,
      blocked: true,
      mode: "guardrail",
      actions: historyGuard.actions,
    };
    return NextResponse.json(payload, { status: 200, headers: { "Cache-Control": "no-store" } });
  }
  const safeHistory = historyGuard.history;
  const sessionMemory = sanitizeWorkerChatMemory(body.sessionMemory, {
    stripBlocked: (t) => Boolean(checkWorkerInputGuard(t).blocked),
  });
  const sessionMemoryBlock = formatWorkerMemoryForPrompt(sessionMemory);

  // 5. Load strictly self-scoped context for verified auth.uid
  const ctx = await loadWorkerAiContext(auth, currentTab, { fetchImpl, env, nowMs });

  // 6. Try free AI gateway chain WITH native self-scoped read tools (custom -> opencode -> gemini -> groq -> openrouter)
  const systemPrompt = buildWorkerSystemPrompt(ctx, {
    dialect,
    voiceMode,
    sessionMemoryBlock: sessionMemoryBlock || undefined,
  });
  const messages: AiChatMessage[] = [...safeHistory, { role: "user", content: message }];
  const executeTool = createWorkerToolExecutor({
    ctx,
    auth,
    deps: { fetchImpl, env },
  });
  const gw = await callAiGatewayWithTools(
    {
      systemPrompt,
      messages,
      tools: WORKER_AI_TOOLS,
      executeTool,
      maxToolRounds: 3,
      maxTokens: 1500,
      temperature: 0.25,
      profile: "worker",
    },
    { fetchImpl, env },
  );

  // Use ALL own tasks (from fullData) so status updates work on any of the worker's own tasks (not just top 12)
  const ownOpenTaskSummaries = ctx.fullData.tasks
    .filter((t) => t.status !== "completed")
    .map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority,
      dueDate: t.dueDate,
      projectName: t.projectName,
    }));
  const tasksById = new Map(
    ctx.fullData.tasks.map((item) => [item.id, { title: item.title, projectName: item.projectName }]),
  );
  const draftSanitizeCtx = {
    projects: ctx.projects,
    allowedProjectIds: ctx.allowedProjectIds,
    allowedTaskIds: ctx.allowedTaskIds,
    tasksById,
    todayCairoYmd: ctx.todayCairoYmd,
    defaultDepartment: ctx.profile.department || "general",
  };

  if (gw.ok && gw.text) {
    const { reply: rawReply, parsed } = extractMftActionsBlock(gw.text);
    const sanitized = sanitizeWorkerOutput(rawReply, parsed?.actions, ctx.allowedTaskIds);
    let safeDrafts = sanitizeWorkerDrafts(parsed?.draft, parsed?.drafts, draftSanitizeCtx);

    // Automatic structured fallback when the worker asked for an actionable card or report
    // but the external LLM answered in plain text without emitting a valid mft-actions draft block
    if (safeDrafts.length === 0) {
      const fallbackCandidates: WorkerAiDraft[] = [];
      const repDraft = parsePersonalReportDraft(message);
      if (repDraft) fallbackCandidates.push(repDraft);

      const statusDraft = parseUpdateOwnTaskStatusDraft(message, ownOpenTaskSummaries);
      if (statusDraft) fallbackCandidates.push(statusDraft);

      const excRes = parseCreateExceptionDraft(message, ctx.todayCairoYmd);
      if (excRes?.kind === "draft") fallbackCandidates.push(excRes.draft);

      if (fallbackCandidates.length === 0 && isWorkerTaskCreationIntent(message)) {
        fallbackCandidates.push(
          ...parseWorkerTaskDraftsFromPrompt(message, {
            todayCairoYmd: ctx.todayCairoYmd,
            projects: ctx.projects,
            defaultDepartment: ctx.profile.department || "general",
          }),
        );
      }

      if (fallbackCandidates.length > 0) {
        safeDrafts = sanitizeWorkerDrafts(null, fallbackCandidates, draftSanitizeCtx);
      }
    }

    if (sanitized.reply.length > 0) {
      const fallbackActions =
        sanitized.actions.length > 0
          ? sanitized.actions
          : generateWorkerLocalReply(message, ctx, { dialect, voiceMode }).actions;
      const safeFallback = sanitizeWorkerOutput(
        sanitized.reply,
        fallbackActions,
        ctx.allowedTaskIds,
      );
      const payload: WorkerAiSuccessPayload = {
        ok: true,
        reply: safeFallback.reply,
        blocked: false,
        mode: "llm",
        actions: safeFallback.actions,
        ...(safeDrafts.length > 0 ? { draft: safeDrafts[0]!, drafts: safeDrafts } : {}),
      };
      return NextResponse.json(payload, { status: 200, headers: { "Cache-Control": "no-store" } });
    }
  }

  // 7. Deterministic bilingual local fallback (always works with zero API keys!)
  const local = generateWorkerLocalReply(message, ctx, { dialect, voiceMode });
  const safeLocal = sanitizeWorkerOutput(local.reply, local.actions, ctx.allowedTaskIds);
  const safeLocalDrafts = sanitizeWorkerDrafts(local.draft, local.drafts, draftSanitizeCtx);
  const payload: WorkerAiSuccessPayload = {
    ok: true,
    reply: safeLocal.reply,
    blocked: false,
    mode: "local",
    actions: safeLocal.actions,
    ...(safeLocalDrafts.length > 0 ? { draft: safeLocalDrafts[0]!, drafts: safeLocalDrafts } : {}),
  };
  return NextResponse.json(payload, { status: 200, headers: { "Cache-Control": "no-store" } });
}
