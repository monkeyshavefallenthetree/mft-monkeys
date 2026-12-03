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

import type { SupabaseClient } from "@supabase/supabase-js";
import { cairoDayGap } from "@/lib/worker/cairoTime";
import {
  VAULT_CATEGORY_PRESETS,
  formatVaultMonthLabel,
  mapVaultDoc,
  normalizeVaultCategorySlug,
  normalizeVaultMonthKey,
  normalizeVaultPlatform,
  resolveVaultCategoryLabel,
  smartSearchVaultItems,
  type ProjectVaultItem,
} from "@/lib/worker/projectVault";
import { queryClientVaultIndex, type ClientVaultIndexRow } from "./supabaseServer";
import type { AiToolDefinition, AiToolExecutor } from "./aiGateway";
import {
  firestoreQueryCollectionGroup,
  type FirestoreDocRecord,
  type VerifiedWorkerAuth,
  type WorkerAuthDeps,
} from "./workerAiAuth";
import type { WorkerAiContext } from "./workerAiContext";
import {
  bilingualFuzzyMatch,
  normalizeBilingualText,
  parseDateRangeFromText,
  shiftYmd,
} from "@/lib/worker/bilingualMatch";

export const WORKER_AI_TOOLS: AiToolDefinition[] = [
  {
    name: "get_my_tasks",
    description:
      "Search and read full details of ONLY the authenticated worker's own assigned tasks, including timestamps (createdAt, updatedAt, completedAt, activityDate), Brief & Strategy items, Task Submissions, unresolved Edits by Sherif, assignedByName, dueDate, priority, and completed archive.",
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
          description: "Optional project name filter (partial or bilingual Arabic/English match).",
        },
        onlySherifEdits: {
          type: "boolean",
          description: "Set true to list only tasks returned by Sherif or with unresolved Edits by Sherif.",
        },
        includeCompleted: {
          type: "boolean",
          description: "Include completed/archived tasks (default false unless status is 'completed' or date filter set).",
        },
        lastDays: {
          type: "number",
          description: "Filter to tasks active/created/updated/completed in the last N Cairo days (e.g. 10 for 'آخر 10 أيام' / 'last 10 days').",
        },
        fromDate: {
          type: "string",
          description: "Optional start date YYYY-MM-DD (inclusive).",
        },
        toDate: {
          type: "string",
          description: "Optional end date YYYY-MM-DD (inclusive).",
        },
        dateField: {
          type: "string",
          description: "Which timestamp to filter against (default: any_activity).",
          enum: ["any_activity", "created", "updated", "completed", "due"],
        },
        query: {
          type: "string",
          description: "Optional bilingual keyword search across task title, description, project, briefs, submissions, or Sherif edit notes.",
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
  return normalizeBilingualText(String(raw ?? ""));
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

function mapSupabaseWorkerVaultRow(
  row: ClientVaultIndexRow,
  projNameById: Map<string, string>,
): ProjectVaultItem {
  const platform = normalizeVaultPlatform(row.platform);
  const category = normalizeVaultCategorySlug(row.category || "assets");
  const monthKey = normalizeVaultMonthKey(row.month_key || "evergreen");
  const resolvedName = row.project_name?.trim() || projNameById.get(row.project_id) || "Project";
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: resolvedName,
    clientName: row.client_name ?? null,
    platform,
    platformLabel: row.platform_label ?? null,
    category,
    categoryLabel: resolveVaultCategoryLabel(category, row.category_label),
    monthKey,
    monthLabel: row.month_label || formatVaultMonthLabel(monthKey),
    title: row.title,
    url: row.url,
    description: row.description ?? null,
    tags: Array.isArray(row.tags) ? row.tags : [],
    createdByUid: "",
    createdByEmail: "",
    createdByName: row.created_by_name || "Team Member",
    createdByRole: "worker",
    createdAt: row.updated_at || null,
    updatedByUid: "",
    updatedByEmail: "",
    updatedByName: row.updated_by_name || row.created_by_name || "Team Member",
    updatedByRole: "worker",
    updatedAt: row.updated_at || null,
    editHistory: [],
  };
}

export function createWorkerToolExecutor(params: {
  ctx: WorkerAiContext;
  auth: Pick<VerifiedWorkerAuth, "uid" | "idToken">;
  deps?: WorkerAuthDeps;
  supabase?: SupabaseClient | null;
  /** Optional preloaded vault docs (for deterministic unit testing without live Firestore). */
  preloadedVaultDocs?: FirestoreDocRecord[];
}): AiToolExecutor {
  const { ctx, auth, deps = {}, supabase, preloadedVaultDocs } = params;
  const projNameById = new Map<string, string>(ctx.projects.map((p) => [p.id, p.name]));
  let cachedVaultItems: ProjectVaultItem[] | null = null;

  const getVaultItems = async (): Promise<ProjectVaultItem[]> => {
    if (cachedVaultItems !== null) return cachedVaultItems;

    if (preloadedVaultDocs === undefined || supabase !== undefined) {
      const sbRes = await queryClientVaultIndex({
        supabase,
        env: deps.env,
        fetchImpl: deps.fetchImpl,
        limit: 300,
      }).catch(() => ({ configured: false, rows: null }));
      if (sbRes.rows && sbRes.rows.length > 0) {
        cachedVaultItems = sbRes.rows.map((r) => mapSupabaseWorkerVaultRow(r, projNameById));
        return cachedVaultItems;
      }
    }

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
      const projectFilterRaw = typeof args.projectName === "string" ? args.projectName.trim() : "";
      const onlySherifEdits = args.onlySherifEdits === true;
      const queryRaw = typeof args.query === "string" ? args.query.trim() : "";
      const lastDaysRaw = Number(args.lastDays);
      let fromDate =
        typeof args.fromDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(args.fromDate.trim())
          ? args.fromDate.trim().slice(0, 10)
          : null;
      let toDate =
        typeof args.toDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(args.toDate.trim())
          ? args.toDate.trim().slice(0, 10)
          : null;
      const dateField = typeof args.dateField === "string" ? args.dateField.trim() : "any_activity";
      if (Number.isFinite(lastDaysRaw) && lastDaysRaw >= 1) {
        const clamped = Math.min(365, Math.floor(lastDaysRaw));
        toDate = toDate ?? ctx.todayCairoYmd;
        fromDate = fromDate ?? shiftYmd(toDate, -(clamped - 1));
      } else if (!fromDate && !toDate && queryRaw) {
        const parsedRange = parseDateRangeFromText(queryRaw, ctx.todayCairoYmd);
        if (parsedRange) {
          fromDate = parsedRange.fromDate;
          toDate = parsedRange.toDate;
        }
      }
      if (fromDate && !toDate) toDate = ctx.todayCairoYmd;

      const hasDateFilter = Boolean(fromDate || toDate);
      const includeCompleted =
        args.includeCompleted === true || statusFilter === "completed" || hasDateFilter;

      let matched = ctx.fullData.tasks
        .filter((t) => {
          if (!includeCompleted && t.status === "completed") return false;
          if (statusFilter && t.status !== statusFilter) return false;
          if (onlySherifEdits && !(t.returnedBySherif || t.unresolvedSherifEditsCount > 0)) {
            return false;
          }
          if (projectFilterRaw && !bilingualFuzzyMatch(t.projectName ?? "", projectFilterRaw)) {
            return false;
          }
          if (hasDateFilter) {
            const subDates = t.submissions
              .map((s) => (typeof s.submittedAt === "string" ? s.submittedAt.slice(0, 10) : ""))
              .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
            const editDates = t.edits
              .map((e) => (typeof e.createdAt === "string" ? e.createdAt.slice(0, 10) : ""))
              .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
            const candidates =
              dateField === "due"
                ? t.dueDate
                  ? [t.dueDate]
                  : []
                : dateField === "created"
                  ? t.createdAtYmd
                    ? [t.createdAtYmd]
                    : []
                  : dateField === "completed"
                    ? t.completedAtYmd
                      ? [t.completedAtYmd]
                      : []
                    : [
                        t.completedAtYmd,
                        t.updatedAtYmd,
                        ...subDates,
                        ...editDates,
                        t.createdAtYmd,
                        t.assignedAtYmd,
                      ].filter((d): d is string => Boolean(d));
            const effective = candidates.length > 0 ? candidates : t.activityYmd ? [t.activityYmd] : t.dueDate ? [t.dueDate] : [];
            if (!effective.some((d) => (!fromDate || d >= fromDate) && (!toDate || d <= toDate))) {
              return false;
            }
          }
          if (queryRaw) {
            const parsedDate = parseDateRangeFromText(queryRaw, ctx.todayCairoYmd);
            const nonDateWords = queryRaw
              .replace(/\b(?:last|past|within|recent|this|month|week|today|yesterday|days?)\b/gi, " ")
              .replace(/(?:آخر|اخر|خلال|النهارده|امبارح|اسبوع|اسبوعين|شهر|أيام|ايام|يوم|تيم|\d+|[٠-٩]+)/g, " ")
              .trim();
            if (!parsedDate || nonDateWords.length >= 2) {
              const effQ = parsedDate ? nonDateWords : queryRaw;
              const hay = [
                t.title,
                t.description,
                t.projectName ?? "",
                t.department ?? "",
                t.status,
                t.priority,
                t.assignedByName ?? "",
                t.rejectionReason ?? "",
                ...t.briefItems.map((b) => `${b.title} ${b.description ?? ""}`),
                ...t.submissions.map((s) => `${s.title} ${s.description ?? ""}`),
                ...t.edits.map((e) => `${e.byName} ${e.fileName ?? ""} ${e.notes}`),
              ].join(" ");
              if (effQ && !bilingualFuzzyMatch(hay, effQ)) return false;
            }
          }
          return true;
        })
        .sort((a, b) => {
          const da = a.activityYmd ?? a.dueDate ?? "0000-00-00";
          const db = b.activityYmd ?? b.dueDate ?? "0000-00-00";
          return db.localeCompare(da);
        });

      const totalMatched = matched.length;
      matched = matched.slice(0, 20);

      return {
        dateRange: hasDateFilter ? { fromDate, toDate, dateField } : null,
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
          activityDate: t.activityYmd ?? t.dueDate ?? null,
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
