/**
 * Browser- & Node-safe shared helpers and types for the Canva Connect Vault Importer.
 * Contains ZERO `node:*` imports so client components can safely import canonical URL,
 * design ID extraction, and bilingual metadata inference helpers.
 */

import { cairoYmd } from "./cairoTime";
import {
  formatVaultMonthLabel,
  normalizeVaultCategorySlug,
  normalizeVaultMonthKey,
  normalizeVaultSearchText,
  resolveVaultCategoryLabel,
  VAULT_CATEGORY_PRESETS,
} from "./projectVault";
import { sanitizeHttpUrl } from "./tasks";

export const CANVA_SCOPES = [
  "design:meta:read",
  "folder:read",
  "profile:read",
] as const;

export type CanvaApiErrorCode =
  | "api_inactive_or_credits"
  | "unauthorized"
  | "not_connected"
  | "not_configured"
  | "rate_limited"
  | "not_found"
  | "invalid_request"
  | "canva_error";

export interface CanvaDesignItem {
  id: string;
  title: string;
  url: string;
  thumbnailUrl: string | null;
  updatedAtMs: number | null;
  createdAtMs: number | null;
  pageCount: number | null;
  suggestedCategory: string;
  suggestedCategoryLabel: string;
  suggestedMonthKey: string;
  suggestedMonthLabel: string;
  description?: string | null;
  tags?: string[];
}

export interface CanvaFolderItem {
  id: string;
  name: string;
  thumbnailUrl: string | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
}

export interface CanvaStatusResponse {
  ok: true;
  configured: boolean;
  connected: boolean;
  displayName?: string | null;
  expiresAtMs?: number | null;
  redirectUri: string;
  scopes: string[];
}

export interface CanvaSearchResponse {
  ok: true;
  mode: "designs" | "folder";
  folderId?: string;
  items: CanvaDesignItem[];
  folders: CanvaFolderItem[];
  continuation: string | null;
  displayName?: string | null;
}

const CANVA_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

/**
 * Returns the best working Canva URL for a design. ALWAYS prefers the real `edit_url` /
 * `view_url` (or a user-pasted link) VERBATIM — Canva returns "cannot open" for bare
 * `/design/{id}/edit` links that lack the share/edit token or `canva.com/d/<short>` form.
 * Only when neither URL exists is a bare `https://www.canva.com/design/{id}/edit` built.
 */
export function toCanonicalCanvaDesignUrl(
  id: unknown,
  fallbackUrls?: { edit_url?: unknown; view_url?: unknown } | null,
): string {
  const verbatimEdit = sanitizeHttpUrl(fallbackUrls?.edit_url);
  if (verbatimEdit) return verbatimEdit;
  const verbatimView = sanitizeHttpUrl(fallbackUrls?.view_url);
  if (verbatimView) return verbatimView;
  const cleanId = typeof id === "string" ? id.trim() : "";
  if (CANVA_ID_RE.test(cleanId)) {
    return `https://www.canva.com/design/${cleanId}/edit`;
  }
  return "";
}

/**
 * Extracts a stable Canva identity from any Canva URL for exact duplicate detection:
 * `<id>` from `/design/{id}(/token)/edit|view`, or `d:<shortcode>` from `canva.com/d/<shortcode>`.
 */
export function extractCanvaDesignIdFromUrl(rawUrl: unknown): string | null {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== "canva.com" && !host.endsWith(".canva.com")) return null;
    const match = /\/design\/([A-Za-z0-9_-]{6,64})(?:\/|$)/i.exec(parsed.pathname);
    if (match) return match[1]!;
    const short = /^\/d\/([A-Za-z0-9_-]{6,64})\/?$/i.exec(parsed.pathname);
    return short ? `d:${short[1]!}` : null;
  } catch {
    return null;
  }
}

const CATEGORY_KEYWORD_RULES: Array<{ slug: string; patterns: RegExp[] }> = [
  {
    slug: "calendar",
    patterns: [
      /\b(calendar|calender|calnedar|cal|content\s*plan|posting\s*schedule|schedule)\b/i,
      /(كالندر|كاليندر|جدول\s*المحتوى|جدول\s*النشر|خطة\s*المحتوى)/i,
    ],
  },
  {
    slug: "mood-boards",
    patterns: [
      /\b(mood\s*boards?|moad\s*boards?|mood\s*boadrs?|moodboards?|visual\s*direction)\b/i,
      /(مود\s*بورد|مودبورد|توجه\s*بصري)/i,
    ],
  },
  {
    slug: "brand-kit",
    patterns: [
      /\b(brand\s*kit|branding|identity|guidelines?|logo\s*pack|typography|color\s*palette)\b/i,
      /(براند\s*كيت|الهوية\s*البصرية|هوية|لوجو|شعار)/i,
    ],
  },
  {
    slug: "scripts",
    patterns: [
      /\b(scripts?|copywriting|ad\s*copy|social\s*copy|copy\s*deck|captions?|voiceover|reels?\s*script)\b/i,
      /(سكريبت|سكريبتات|كابشن|محتوى\s*نصي)/i,
    ],
  },
  {
    slug: "strategy",
    patterns: [
      /\b(strategy|stratgey|strategies|roadmap|pillars|deck|campaign\s*plan)\b/i,
      /(استراتيجي|استراتيجية|خطة\s*العمل|رؤية)/i,
    ],
  },
  {
    slug: "references",
    patterns: [
      /\b(references?|refrnces?|refs?|inspo|inspiration|benchmarks?)\b/i,
      /(ريفرنس|مراجع|مرجع|إلهام|امثلة)/i,
    ],
  },
  {
    slug: "reports",
    patterns: [
      /\b(reports?|analytics|recap|kpi|monthly\s*review|performance)\b/i,
      /(تقرير|تقارير|تحليلات|ملخص\s*الأداء)/i,
    ],
  },
];

const MONTH_NAME_MAP: ReadonlyArray<{ num: string; tokens: readonly string[] }> = [
  { num: "01", tokens: ["jan", "january", "يناير"] },
  { num: "02", tokens: ["feb", "february", "فبراير"] },
  { num: "03", tokens: ["mar", "march", "مارس"] },
  { num: "04", tokens: ["apr", "april", "ابريل", "أبريل"] },
  { num: "05", tokens: ["may", "مايو"] },
  { num: "06", tokens: ["jun", "june", "يونيو"] },
  { num: "07", tokens: ["jul", "july", "يوليو"] },
  { num: "08", tokens: ["aug", "august", "اغسطس", "أغسطس"] },
  { num: "09", tokens: ["sep", "sept", "september", "سبتمبر"] },
  { num: "10", tokens: ["oct", "october", "اكتوبر", "أكتوبر"] },
  { num: "11", tokens: ["nov", "november", "نوفمبر"] },
  { num: "12", tokens: ["dec", "december", "ديسمبر"] },
];

export interface InferredCanvaVaultMetadata {
  category: string;
  categoryLabel: string;
  monthKey: string;
  monthLabel: string;
}

/**
 * Predicts Client Vault `category` and `monthKey` (`YYYY-MM` or `"evergreen"`) from a Canva
 * design's title, folder path, and update timestamp — supporting English typos (`calender`,
 * `moad boards`, `stratgey`) and Arabic keywords/months (`كالندر نوفمبر`, `استراتيجي`, etc.).
 */
export function inferCanvaVaultMetadata(params: {
  title: string;
  folderPath?: string | readonly string[] | null;
  updatedAtMs?: number | null;
  nowMs?: number;
}): InferredCanvaVaultMetadata {
  const folderJoined = Array.isArray(params.folderPath)
    ? params.folderPath.join(" ")
    : typeof params.folderPath === "string"
      ? params.folderPath
      : "";
  // Canva "Copy of X" / Arabic "نسخة من X" duplicates must classify by X, not by the word "copy".
  const stripDuplicatePrefix = (text: string): string =>
    text.replace(/^\s*(?:(?:copy\s+of|نسخة\s+من|نسخه\s+من)\s+)+/i, "").trim();
  const combinedRaw = `${stripDuplicatePrefix(params.title || "")} ${stripDuplicatePrefix(folderJoined)}`.trim();
  const norm = normalizeVaultSearchText(combinedRaw);

  let category = "assets";
  for (const rule of CATEGORY_KEYWORD_RULES) {
    if (rule.patterns.some((re) => re.test(combinedRaw) || re.test(norm))) {
      category = rule.slug;
      break;
    }
  }
  const categoryLabel = resolveVaultCategoryLabel(category);

  const fallbackDate = new Date(
    typeof params.updatedAtMs === "number" && Number.isFinite(params.updatedAtMs) && params.updatedAtMs > 0
      ? params.updatedAtMs
      : params.nowMs ?? Date.now(),
  );
  const fallbackYmd = cairoYmd(fallbackDate);
  const fallbackYear = fallbackYmd.slice(0, 4);

  let monthKey: string | null = null;

  // 1) Explicit YYYY-MM / YYYY/MM or MM/YYYY
  const isoYm = /\b(20\d{2})[-/._](0?[1-9]|1[0-2])\b/.exec(combinedRaw);
  const slashMy = /\b(0?[1-9]|1[0-2])[-/._](20\d{2})\b/.exec(combinedRaw);
  if (isoYm) {
    monthKey = `${isoYm[1]}-${String(Number(isoYm[2])).padStart(2, "0")}`;
  } else if (slashMy) {
    monthKey = `${slashMy[2]}-${String(Number(slashMy[1])).padStart(2, "0")}`;
  }

  // 2) English/Arabic month token + optional year in title/folder path
  if (!monthKey && norm) {
    const words = norm.split(" ").filter(Boolean);
    const yearMatch = /\b(20\d{2})\b/.exec(norm);
    const shortYearMatch = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)['\s-]?(2[4-9]|3[0-5])\b/i.exec(combinedRaw);
    const resolvedYear = yearMatch
      ? yearMatch[1]!
      : shortYearMatch
        ? `20${shortYearMatch[1]!}`
        : fallbackYear;

    for (const mEntry of MONTH_NAME_MAP) {
      const hit = mEntry.tokens.some((tok) => {
        const cleanTok = normalizeVaultSearchText(tok);
        return words.includes(cleanTok);
      });
      if (hit) {
        monthKey = `${resolvedYear}-${mEntry.num}`;
        break;
      }
    }
  }

  // 3) Explicit Evergreen or Brand Kit without month -> "evergreen"
  if (!monthKey) {
    if (
      /\b(evergreen|always\s*on)\b/i.test(combinedRaw) ||
      /(ثابت|اساسي|أساسي|دائم|دايم)/i.test(combinedRaw) ||
      category === "brand-kit"
    ) {
      monthKey = "evergreen";
    } else {
      monthKey = fallbackYmd.slice(0, 7);
    }
  }

  const normalizedMonth = normalizeVaultMonthKey(monthKey);
  return {
    category,
    categoryLabel,
    monthKey: normalizedMonth,
    monthLabel: formatVaultMonthLabel(normalizedMonth),
  };
}

function normalizeExplicitBulkCategory(rawCategory: unknown, fallbackSlug: string): string {
  if (typeof rawCategory !== "string" || !rawCategory.trim()) return fallbackSlug;
  const trimmed = rawCategory.trim();
  const slug = normalizeVaultCategorySlug(trimmed);
  if (VAULT_CATEGORY_PRESETS.some((p) => p.slug === slug)) return slug;

  const byKeyword = inferCanvaVaultMetadata({ title: trimmed });
  if (byKeyword.category !== "assets" || /\bassets?\b/i.test(trimmed)) {
    return byKeyword.category;
  }
  return slug || fallbackSlug;
}

function normalizeExplicitBulkMonth(
  rawMonth: unknown,
  fallbackMonth: string,
  nowMs?: number,
): string {
  if (typeof rawMonth !== "string" || !rawMonth.trim()) return fallbackMonth;
  const trimmed = rawMonth.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "evergreen" || lower === "always" || lower === "always-on") {
    return "evergreen";
  }
  if (/^\d{4}-(?:0[1-9]|1[0-2])$/.test(trimmed)) {
    return normalizeVaultMonthKey(trimmed);
  }
  const isoLoose = /^(\d{4})[-/.](\d{1,2})$/.exec(trimmed);
  if (isoLoose) {
    const mNum = Number(isoLoose[2]);
    if (mNum >= 1 && mNum <= 12) {
      return `${isoLoose[1]}-${String(mNum).padStart(2, "0")}`;
    }
  }
  return inferCanvaVaultMetadata({ title: trimmed, nowMs }).monthKey;
}

function cleanBulkTitleFragment(raw: string): string {
  return raw
    .replace(/^\s*(?:\d+[.)]\s+|[-*•]+\s+)?/, "")
    .replace(/^[\s\-—–|:)[\]]+|[\s\-—–|:(\[\]]+$/g, "")
    .replace(/^\[([^\]]+)\]\(?$/, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTagsList(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const list = raw
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean)
      .slice(0, 12);
    return list.length > 0 ? list : undefined;
  }
  if (typeof raw === "string" && raw.trim()) {
    const list = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
    return list.length > 0 ? list : undefined;
  }
  return undefined;
}

/**
 * Parses bulk Canva input pasted from Canva MCP / Slack / sheets — supporting BOTH:
 * 1. JSON arrays (`[{ title?, url?, id?, category?, monthKey?, description?, tags? }]`)
 * 2. Line-by-line links (`Title | https://www.canva.com/...`, `url - Title`, `- [Title](url)`, or bare URLs)
 *
 * Automatically normalizes canonical `https://www.canva.com/design/{id}/edit` URLs,
 * deduplicates repeated design IDs/URLs, and runs bilingual `inferCanvaVaultMetadata`.
 */
export function parseCanvaBulkInput(
  raw: string,
  opts?: { folderHint?: string | null; nowMs?: number },
): CanvaDesignItem[] {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (!input) return [];

  const results: CanvaDesignItem[] = [];
  const seenKeys = new Set<string>();
  const nowMs = opts?.nowMs;
  const folderHint = opts?.folderHint ?? null;

  const pushUnique = (item: {
    id: string;
    dedupKey: string;
    title: string;
    url: string;
    thumbnailUrl?: string | null;
    category: string;
    monthKey: string;
    description?: string | null;
    tags?: string[];
  }) => {
    if (!item.url || seenKeys.has(item.dedupKey)) return;
    seenKeys.add(item.dedupKey);
    const normalizedMonth = normalizeVaultMonthKey(item.monthKey);
    results.push({
      id: item.id,
      title: item.title.slice(0, 180),
      url: item.url,
      thumbnailUrl: item.thumbnailUrl ?? null,
      updatedAtMs: null,
      createdAtMs: null,
      pageCount: null,
      suggestedCategory: item.category,
      suggestedCategoryLabel: resolveVaultCategoryLabel(item.category),
      suggestedMonthKey: normalizedMonth,
      suggestedMonthLabel: formatVaultMonthLabel(normalizedMonth),
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.tags !== undefined ? { tags: item.tags } : {}),
    });
  };

  // Attempt JSON array / object wrapper parsing first when input looks like JSON
  if (input.startsWith("[") || input.startsWith("{")) {
    try {
      const parsed = JSON.parse(input) as unknown;
      const rows = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object"
          ? Array.isArray((parsed as { items?: unknown }).items)
            ? ((parsed as { items: unknown[] }).items)
            : Array.isArray((parsed as { designs?: unknown }).designs)
              ? ((parsed as { designs: unknown[] }).designs)
              : [parsed]
          : null;

      if (rows) {
        let idx = 0;
        for (const rawRow of rows) {
          idx += 1;
          if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) continue;
          const row = rawRow as Record<string, unknown>;
          const rawIdVal = row.id ?? row.designId ?? row.design_id;
          const rawId = typeof rawIdVal === "string" && CANVA_ID_RE.test(rawIdVal.trim())
            ? rawIdVal.trim()
            : null;
          const rawUrlVal = row.url ?? row.edit_url ?? row.view_url ?? row.link ?? row.href;
          const rawUrlStr =
            typeof rawUrlVal === "string"
              ? rawUrlVal.trim().replace(/^(?:www\.)?canva\.com\//i, "https://www.canva.com/")
              : "";
          const extractedFromUrl = extractCanvaDesignIdFromUrl(rawUrlStr);
          const resolvedId = rawId ?? extractedFromUrl;
          // KEEP user-pasted / API URLs VERBATIM (tokens & /d/ shortlinks are required to open the design).
          const canonicalUrl = sanitizeHttpUrl(rawUrlStr) || (rawId ? toCanonicalCanvaDesignUrl(rawId, null) : "");

          if (!canonicalUrl) continue;

          const rawTitle =
            typeof row.title === "string" && row.title.trim()
              ? row.title.trim()
              : typeof row.name === "string" && row.name.trim()
                ? row.name.trim()
                : resolvedId
                  ? `Canva Design ${resolvedId.replace(/^d:/, "")}`
                  : canonicalUrl;

          const inferred = inferCanvaVaultMetadata({
            title: rawTitle,
            folderPath: folderHint,
            nowMs,
          });
          const category = normalizeExplicitBulkCategory(row.category, inferred.category);
          const monthKey = normalizeExplicitBulkMonth(
            row.monthKey ?? row.month,
            inferred.monthKey,
            nowMs,
          );
          const description =
            typeof row.description === "string" && row.description.trim()
              ? row.description.trim().slice(0, 500)
              : null;
          const tags = extractTagsList(row.tags);
          const thumbnailUrl =
            typeof row.thumbnailUrl === "string"
              ? sanitizeHttpUrl(row.thumbnailUrl)
              : row.thumbnail &&
                  typeof row.thumbnail === "object" &&
                  typeof (row.thumbnail as { url?: unknown }).url === "string"
                ? sanitizeHttpUrl((row.thumbnail as { url: string }).url)
                : null;

          const dedupKey = resolvedId
            ? `id:${resolvedId}`
            : `url:${canonicalUrl.toLowerCase()}`;
          pushUnique({
            id: resolvedId ?? `bulk-${idx}-${canonicalUrl.slice(-16).replace(/[^A-Za-z0-9_-]/g, "")}`,
            dedupKey,
            title: rawTitle,
            url: canonicalUrl,
            thumbnailUrl,
            category,
            monthKey,
            description,
            tags,
          });
        }
        return results;
      }
    } catch {
      /* Not valid JSON — fall through to line-by-line parser */
    }
  }

  // Line-by-line text parser (`Title | url`, `url - Title`, `- [Title](url)`, bare URLs)
  const lines = input.split(/\r?\n/);
  const urlRe = /((?:https?:\/\/|www\.canva\.com\/|canva\.com\/)[^\s"'<>)\]]+)/i;

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line) return;

    const match = urlRe.exec(line);
    if (!match || match.index === undefined) return;

    const matchedRaw = match[1]!.replace(/[.,;]+$/, "");
    const withProto = /^(?:www\.)?canva\.com\//i.test(matchedRaw)
      ? `https://${matchedRaw.replace(/^www\./i, "www.")}`
      : matchedRaw;
    const safeUrl = sanitizeHttpUrl(withProto);
    if (!safeUrl) return;

    const extractedId = extractCanvaDesignIdFromUrl(safeUrl);
    // KEEP the pasted URL VERBATIM (share tokens & canva.com/d/<short> links are required to open).
    const canonicalUrl = safeUrl;

    const beforeRaw = line.slice(0, match.index);
    const afterRaw = line.slice(match.index + match[0]!.length);
    const beforeClean = cleanBulkTitleFragment(beforeRaw);
    const afterClean = cleanBulkTitleFragment(afterRaw);

    let title = "";
    if (beforeClean && afterClean) {
      title = `${beforeClean} - ${afterClean}`;
    } else if (beforeClean) {
      title = beforeClean;
    } else if (afterClean) {
      title = afterClean;
    } else {
      title = extractedId ? `Canva Design ${extractedId.replace(/^d:/, "")}` : canonicalUrl;
    }

    const inferred = inferCanvaVaultMetadata({
      title,
      folderPath: folderHint,
      nowMs,
    });
    const dedupKey = extractedId
      ? `id:${extractedId}`
      : `url:${canonicalUrl.toLowerCase()}`;

    pushUnique({
      id: extractedId ?? `bulk-line-${idx + 1}`,
      dedupKey,
      title,
      url: canonicalUrl,
      category: inferred.category,
      monthKey: inferred.monthKey,
    });
  });

  return results;
}
