/**
 * Strictly self-scoped Read Tools for the Worker AI Assistant (plus team Client Data Vault).
 *
 * Security invariants:
 * - `get_my_tasks`, `get_my_shift_and_hours`, and `get_my_requests_and_balances` read EXCLUSIVELY
 *   from `ctx.fullData` which was already strictly filtered to `auth.uid` by `buildSelfScopedWorkerContext`.
 * - `search_client_vault` queries `vaultItems` collectionGroup using the worker's OWN verified
 *   Bearer ID token (matching `firestore.rules:710-712`), caches results per request, and returns
 *   ONLY safe team-visible Vault fields (never internal admin emails or sensitive audit metadata).
 */

import { cairoDayGap } from "@/lib/worker/cairoTime";
import {
  VAULT_CATEGORY_PRESETS,
  mapVaultDoc,
  normalizeVaultCategorySlug,
  normalizeVaultMonthKey,
  normalizeVaultPlatform,
  smartSearchVaultItems,
  type ProjectVaultItem,
} from "@/lib/worker/projectVault";
import type { AiToolDefinition, AiToolExecutor } from "./aiGateway";
import {
  firestoreQueryCollectionGroup,
  type FirestoreDocRecord,
  type VerifiedWorkerAuth,
  type WorkerAuthDeps,
} from "./workerAiAuth";
import type { WorkerAiContext } from "./workerAiContext";

export const WORKER_AI_TOOLS: AiToolDefinition[] = [
  {
    name: "get_my_tasks",
    description:
      "Search and read full details of ONLY the authenticated worker's own assigned tasks, including full description, Brief & Strategy items, Task Submissions, unresolved Edits by Sherif, assignedByName, dueDate, priority, and completed archive.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          description: "Optional workflow stage filter.",
          enum: ["assigned", "in-progress", "edit", "pending-approval", "completed"],
        },
        projectName: {
          type: "string",
          description: "Optional project name filter (partial/bilingual match).",
        },
        onlySherifEdits: {
          type: "boolean",
          description: "Set true to list only tasks returned by Sherif or with unresolved Edits by Sherif.",
        },
        includeCompleted: {
          type: "boolean",
          description: "Include completed/archived tasks (default false unless status is 'completed').",
        },
        query: {
          type: "string",
          description: "Optional keyword search across task title, description, project, briefs, submissions, or Sherif edit notes.",
        },
      },
    },
  },
  {
    name: "search_client_vault",
    description:
      "Search the team Client Data Vault (Canva boards, Google Drive folders, Figma files, Strategies, Content Calendars, Mood Boards, References, Brand Kits) across all projects with typo-tolerant English & Arabic search.",
    parameters: {
      type: "object",
      properties: {
        projectName: {
          type: "string",
          description: "Optional client/project name filter (e.g. 'Silk Meadow').",
        },
        platform: {
          type: "string",
          description: "Optional platform filter.",
          enum: ["canva", "drive", "figma", "notion", "loom", "social", "other"],
        },
        category: {
          type: "string",
          description: "Optional category filter (e.g. 'strategy', 'calendar', 'references', 'mood-boards', 'brand-kit', 'scripts', 'assets', 'reports').",
        },
        month: {
          type: "string",
          description: "Optional month filter ('YYYY-MM' like '2026-11' or 'evergreen').",
        },
        query: {
          type: "string",
          description: "Free-text search in English or Arabic (e.g. 'strategy silk meadow nov', 'كالندر نوفمبر', 'canva mood boards').",
        },
      },
    },
  },
  {
    name: "get_my_shift_and_hours",
    description:
      "Get the authenticated worker's own shift status, 2-hour check-in countdown, approved/pending overtime, and daily worked-hours log for today, last 7 days, or current payroll cycle.",
    parameters: {
      type: "object",
      properties: {
        period: {
          type: "string",
          description: "Time window to summarize.",
          enum: ["today", "week", "cycle"],
        },
      },
      required: ["period"],
    },
  },
  {
    name: "get_my_requests_and_balances",
    description:
      "Get the authenticated worker's exact monthly permission quota, annual leave accrual/probation dates, all recent exception/leave/overtime/advance requests with admin feedback, and expense reimbursements.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
];

const KNOWN_CATEGORY_SLUGS = new Set<string>(VAULT_CATEGORY_PRESETS.map((c) => c.slug));
const ARABIC_CATEGORY_ALIAS: Array<[RegExp, string]> = [
  [/استراتيج/i, "strategy"],
  [/كالندر|كاليندر|جدول/i, "calendar"],
  [/مرجع|مراجع|ريفرنس/i, "references"],
  [/مود\s*بورد|بورد/i, "mood-boards"],
  [/براند|هويه|لوجو/i, "brand-kit"],
  [/سكريبت|كابشن/i, "scripts"],
  [/ملف|ميديا|اصول/i, "assets"],
  [/تقرير|تقارير/i, "reports"],
];

function resolveOptionalCategorySlug(rawCategory: string): {
  slug: string | null;
  fallbackText: string | null;
} {
  if (!rawCategory || rawCategory.toLowerCase() === "all") {
    return { slug: null, fallbackText: null };
  }
  const direct = normalizeVaultCategorySlug(rawCategory);
  if (KNOWN_CATEGORY_SLUGS.has(direct)) {
    return { slug: direct, fallbackText: null };
  }
  const norm = normText(rawCategory);
  for (const [re, slug] of ARABIC_CATEGORY_ALIAS) {
    if (re.test(norm)) return { slug, fallbackText: null };
  }
  return { slug: null, fallbackText: rawCategory };
}

function normText(raw: unknown): string {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/\s+/g, " ")
    .trim();
}

function extractProjectIdFromVaultPath(docPath: string): string {
  const m = /^projects\/([^/]+)\/vaultItems\//.exec(String(docPath || "").replace(/^\/+/, ""));
  return m ? m[1]! : "";
}

function decodeVaultRecords(
  docs: FirestoreDocRecord[],
  ctx: WorkerAiContext,
): ProjectVaultItem[] {
  const projNameById = new Map<string, string>(ctx.projects.map((p) => [p.id, p.name]));
  const items: ProjectVaultItem[] = [];
  for (const d of docs) {
    const fallbackProjId = extractProjectIdFromVaultPath(d.path);
    const mapped = mapVaultDoc(d.id, d.data, fallbackProjId);
    if (!mapped.url) continue;
    if ((!mapped.projectName || mapped.projectName === "Project") && mapped.projectId) {
      const resolved = projNameById.get(mapped.projectId);
      if (resolved) mapped.projectName = resolved;
    }
    items.push(mapped);
  }
  return items;
}

export function createWorkerToolExecutor(params: {
  ctx: WorkerAiContext;
  auth: Pick<VerifiedWorkerAuth, "uid" | "idToken">;
  deps?: WorkerAuthDeps;
  /** Optional preloaded vault docs (for deterministic unit testing without live Firestore). */
  preloadedVaultDocs?: FirestoreDocRecord[];
}): AiToolExecutor {
  const { ctx, auth, deps = {}, preloadedVaultDocs } = params;
  let cachedVaultItems: ProjectVaultItem[] | null = null;

  const getVaultItems = async (): Promise<ProjectVaultItem[]> => {
    if (cachedVaultItems !== null) return cachedVaultItems;
    const docs =
      preloadedVaultDocs !== undefined
        ? preloadedVaultDocs
        : await firestoreQueryCollectionGroup("vaultItems", auth.idToken, {
            ...deps,
            limit: 250,
          }).catch(() => []);
    cachedVaultItems = decodeVaultRecords(docs, ctx);
    return cachedVaultItems;
  };

  return async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === "get_my_tasks") {
      const statusFilter =
        typeof args.status === "string" && args.status.trim()
          ? args.status.trim().toLowerCase()
          : null;
      const projectFilter = normText(args.projectName);
      const onlySherifEdits = args.onlySherifEdits === true;
      const includeCompleted =
        args.includeCompleted === true || statusFilter === "completed";
      const queryStr = normText(args.query);

      let matched = ctx.fullData.tasks.filter((t) => {
        if (!includeCompleted && t.status === "completed") return false;
        if (statusFilter && t.status !== statusFilter) return false;
        if (onlySherifEdits && !(t.returnedBySherif || t.unresolvedSherifEditsCount > 0)) {
          return false;
        }
        if (projectFilter) {
          const pName = normText(t.projectName);
          if (!pName.includes(projectFilter) && !projectFilter.includes(pName || "__none__")) {
            return false;
          }
        }
        if (queryStr) {
          const hay = normText(
            [
              t.title,
              t.description,
              t.projectName,
              t.department,
              t.status,
              t.priority,
              t.assignedByName,
              t.rejectionReason,
              ...t.briefItems.map((b) => `${b.title} ${b.description ?? ""}`),
              ...t.submissions.map((s) => `${s.title} ${s.description ?? ""}`),
              ...t.edits.map((e) => `${e.byName} ${e.fileName ?? ""} ${e.notes}`),
            ].join(" "),
          );
          const tokens = queryStr.split(" ").filter((tok) => tok.length >= 2);
          if (tokens.length > 0 && !tokens.every((tok) => hay.includes(tok))) {
            return false;
          }
        }
        return true;
      });

      const totalMatched = matched.length;
      matched = matched.slice(0, 15);

      return {
        totalMatched,
        counts: {
          open: ctx.tasks.openCount,
          inProgress: ctx.tasks.inProgressCount,
          edit: ctx.tasks.editCount,
          returnedBySherif: ctx.tasks.returnedBySherifCount,
          pendingApproval: ctx.tasks.pendingApprovalCount,
          completed: ctx.tasks.completedCount,
        },
        tasks: matched.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          projectName: t.projectName,
          assignedByName: t.assignedByName,
          dueDate: t.dueDate,
          description: t.description || null,
          returnedBySherif: t.returnedBySherif,
          rejectionReason: t.rejectionReason,
          briefItems: t.briefItems,
          submissions: t.submissions,
          nextAllowedStatusForWorker:
            t.status === "assigned" ? "in-progress" : t.status === "completed" ? null : "edit",
          unresolvedEdits: t.edits
            .filter((e) => !e.resolved)
            .map((e) => ({
              byName: e.byName,
              isSherif: e.isSherif,
              fileName: e.fileName ?? null,
              fileLink: e.fileLink ?? null,
              notes: e.notes,
              createdAt: e.createdAt ?? null,
            })),
        })),
      };
    }

    if (name === "search_client_vault") {
      const vaultItems = await getVaultItems();
      const rawProject = typeof args.projectName === "string" ? args.projectName.trim() : "";
      const projectFilter = normText(rawProject);
      const rawPlatform = typeof args.platform === "string" ? args.platform.trim().toLowerCase() : "";
      const platformFilter =
        rawPlatform && rawPlatform !== "all" ? normalizeVaultPlatform(rawPlatform) : null;
      const rawCategory = typeof args.category === "string" ? args.category.trim() : "";
      const resolvedCategory = resolveOptionalCategorySlug(rawCategory);
      const rawMonth = typeof args.month === "string" ? args.month.trim() : "";
      const isStrictMonthKey =
        /^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonth) || rawMonth.toLowerCase() === "evergreen";
      const monthFilter =
        rawMonth && rawMonth.toLowerCase() !== "all" && isStrictMonthKey
          ? normalizeVaultMonthKey(rawMonth)
          : null;
      const monthFallbackText =
        rawMonth && rawMonth.toLowerCase() !== "all" && !isStrictMonthKey ? rawMonth : "";
      const baseQueryStr = typeof args.query === "string" ? args.query.trim() : "";

      let candidatePool = vaultItems;
      let projectFallbackText = "";
      if (projectFilter) {
        const filteredPool = candidatePool.filter((it) => {
          const pn = normText(it.projectName);
          const cn = normText(it.clientName);
          return pn.includes(projectFilter) || cn.includes(projectFilter);
        });
        if (filteredPool.length > 0) {
          candidatePool = filteredPool;
        } else {
          // Typo-tolerant fallback: let smartSearchVaultItems fuzzy-match projectName across all items
          projectFallbackText = rawProject;
        }
      }

      const combinedQuery = [
        baseQueryStr,
        projectFallbackText,
        resolvedCategory.fallbackText ?? "",
        monthFallbackText,
      ]
        .filter(Boolean)
        .join(" ")
        .trim();

      const hits = smartSearchVaultItems(candidatePool, combinedQuery, {
        platform: platformFilter ?? "all",
        category: resolvedCategory.slug ?? "all",
        monthKey: monthFilter ?? "all",
      });

      return {
        totalVaultItemsScanned: vaultItems.length,
        totalMatched: hits.length,
        items: hits.slice(0, 12).map((h) => ({
          projectName: h.item.projectName,
          title: h.item.title,
          url: h.item.url,
          platform: h.item.platformLabel || h.item.platform,
          categoryLabel: h.item.categoryLabel,
          monthLabel: h.item.monthLabel,
          description: h.item.description ?? null,
          tags: h.item.tags ?? [],
          updatedByName: h.item.updatedByName,
        })),
      };
    }

    if (name === "get_my_shift_and_hours") {
      const rawPeriod = String(args.period || "today").toLowerCase();
      const period = rawPeriod === "week" || rawPeriod === "cycle" ? rawPeriod : "today";
      const days = ctx.fullData.dailyWorkSessions.filter((d) => {
        if (period === "today") return d.date === ctx.todayCairoYmd;
        if (period === "week") {
          const gap = cairoDayGap(d.date, ctx.todayCairoYmd);
          return gap >= 0 && gap < 7;
        }
        return (
          d.date >= ctx.permissions.cycleStartYmd &&
          d.date <= ctx.permissions.cycleEndYmd
        );
      });
      const totalMinutes = days.reduce((sum, d) => sum + d.workedMinutes, 0);
      const totalApprovedOtMinutes = days.reduce((sum, d) => sum + d.approvedOvertimeMinutes, 0);

      return {
        period,
        todayCairoYmd: ctx.todayCairoYmd,
        currentCairoTime: ctx.currentCairoTime,
        todayShift: ctx.shift,
        policy: {
          standardHours: ctx.publicPolicy.standardHours,
          shiftStartTime: ctx.publicPolicy.shiftStartTime,
          lateCutoffTime: ctx.publicPolicy.lateCutoffTime,
          gracePeriodMinutes: ctx.publicPolicy.gracePeriodMinutes,
        },
        summary: {
          daysWorked: days.length,
          totalMinutes,
          totalHours: Math.round((totalMinutes / 60) * 100) / 100,
          totalApprovedOtMinutes,
        },
        recentWorkTotals: ctx.recentWork,
        dailyLog: days.slice(0, 31),
      };
    }

    if (name === "get_my_requests_and_balances") {
      return {
        todayCairoYmd: ctx.todayCairoYmd,
        permissions: ctx.permissions,
        leave: ctx.leave,
        reimbursementsSummary: ctx.reimbursements,
        recentExceptions: ctx.fullData.exceptions.slice(0, 25),
        recentReimbursements: ctx.fullData.reimbursements.slice(0, 15),
        unreadAlerts: ctx.fullData.alerts.slice(0, 10),
      };
    }

    return { error: `unknown_tool:${name}` };
  };
}
