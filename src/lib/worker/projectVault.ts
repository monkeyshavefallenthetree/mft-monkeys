import {
  addDoc,
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  updateDoc,
  type Firestore,
  type Timestamp,
} from "firebase/firestore";
import {
  formatEmailDisplayName,
  isWorkerAdminOrAccountManager,
  resolveTaskActorRole,
  sanitizeHttpUrl,
} from "./tasks";

/* ───────────────────────── Shared Contract Types ───────────────────────── */

export type VaultPlatform =
  | "canva"
  | "drive"
  | "figma"
  | "notion"
  | "loom"
  | "social"
  | "other";

export interface VaultEditHistoryEntry {
  action: "created" | "edited";
  byUid: string;
  byEmail: string;
  byName: string;
  byRole: string;
  /** ISO-8601 timestamp string (NEVER serverTimestamp() inside arrays). */
  at: string;
  summary: string;
}

export interface ProjectVaultItem {
  id: string;
  projectId: string;
  projectName: string;
  clientName?: string | null;
  platform: VaultPlatform;
  platformLabel?: string | null;
  category: string;
  categoryLabel: string;
  /** `"YYYY-MM"` (e.g. `"2026-11"`) or `"evergreen"`. */
  monthKey: string;
  monthLabel: string;
  title: string;
  url: string;
  description?: string | null;
  tags?: string[];
  createdByUid: string;
  createdByEmail: string;
  createdByName: string;
  createdByRole: string;
  createdAt?: Timestamp | Date | string | null;
  updatedByUid: string;
  updatedByEmail: string;
  updatedByName: string;
  updatedByRole: string;
  updatedAt?: Timestamp | Date | string | null;
  editHistory: VaultEditHistoryEntry[];
}

export interface VaultActorInput {
  uid: string;
  email: string;
  name?: string | null;
  role?: string | null;
}

export interface VaultSearchFilters {
  projectId?: string | null;
  platform?: VaultPlatform | "all" | null;
  category?: string | null;
  monthKey?: string | null;
}

export interface VaultSearchHit {
  item: ProjectVaultItem;
  score: number;
  matchedFields: string[];
}

export const VAULT_EDIT_HISTORY_LIMIT = 15;

export interface VaultCategoryPreset {
  slug: string;
  label: string;
  labelAr: string;
  icon: string;
}

export const VAULT_CATEGORY_PRESETS: readonly VaultCategoryPreset[] = [
  { slug: "strategy", label: "Strategy", labelAr: "الاستراتيجية", icon: "🧭" },
  { slug: "calendar", label: "Calendar", labelAr: "الكالندر", icon: "📅" },
  { slug: "references", label: "References", labelAr: "المراجع", icon: "📌" },
  { slug: "mood-boards", label: "Mood Boards", labelAr: "المود بورد", icon: "🎨" },
  { slug: "brand-kit", label: "Brand Kit", labelAr: "الهوية البصرية", icon: "✨" },
  { slug: "scripts", label: "Scripts & Copy", labelAr: "السكريبتات", icon: "✍️" },
  { slug: "assets", label: "Assets & Media", labelAr: "الملفات والميديا", icon: "🗂️" },
  { slug: "reports", label: "Reports", labelAr: "التقارير", icon: "📊" },
] as const;

export interface VaultPlatformMeta {
  id: VaultPlatform;
  label: string;
  shortLabel: string;
  dot: string;
  badgeCls: string;
  activeCls: string;
}

export const VAULT_PLATFORM_LIST: readonly VaultPlatformMeta[] = [
  {
    id: "canva",
    label: "Canva",
    shortLabel: "Canva",
    dot: "bg-cyan-500",
    badgeCls:
      "border-cyan-200/90 bg-cyan-50/90 text-cyan-800 dark:border-cyan-900/60 dark:bg-cyan-950/50 dark:text-cyan-300",
    activeCls:
      "border-cyan-500 bg-cyan-600 text-white shadow-xs dark:border-cyan-500 dark:bg-cyan-600",
  },
  {
    id: "drive",
    label: "Google Drive",
    shortLabel: "Drive",
    dot: "bg-emerald-500",
    badgeCls:
      "border-emerald-200/90 bg-emerald-50/90 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300",
    activeCls:
      "border-emerald-500 bg-emerald-600 text-white shadow-xs dark:border-emerald-500 dark:bg-emerald-600",
  },
  {
    id: "figma",
    label: "Figma",
    shortLabel: "Figma",
    dot: "bg-violet-500",
    badgeCls:
      "border-violet-200/90 bg-violet-50/90 text-violet-800 dark:border-violet-900/60 dark:bg-violet-950/50 dark:text-violet-300",
    activeCls:
      "border-violet-500 bg-violet-600 text-white shadow-xs dark:border-violet-500 dark:bg-violet-600",
  },
  {
    id: "notion",
    label: "Notion",
    shortLabel: "Notion",
    dot: "bg-zinc-700 dark:bg-zinc-300",
    badgeCls:
      "border-zinc-300/90 bg-zinc-100/90 text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200",
    activeCls:
      "border-zinc-900 bg-zinc-900 text-white shadow-xs dark:border-white dark:bg-white dark:text-zinc-900",
  },
  {
    id: "loom",
    label: "Loom",
    shortLabel: "Loom",
    dot: "bg-indigo-500",
    badgeCls:
      "border-indigo-200/90 bg-indigo-50/90 text-indigo-800 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300",
    activeCls:
      "border-indigo-500 bg-indigo-600 text-white shadow-xs dark:border-indigo-500 dark:bg-indigo-600",
  },
  {
    id: "social",
    label: "Social",
    shortLabel: "Social",
    dot: "bg-pink-500",
    badgeCls:
      "border-pink-200/90 bg-pink-50/90 text-pink-800 dark:border-pink-900/60 dark:bg-pink-950/50 dark:text-pink-300",
    activeCls:
      "border-pink-500 bg-pink-600 text-white shadow-xs dark:border-pink-500 dark:bg-pink-600",
  },
  {
    id: "other",
    label: "Other Link",
    shortLabel: "Other",
    dot: "bg-amber-500",
    badgeCls:
      "border-amber-200/90 bg-amber-50/90 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300",
    activeCls:
      "border-amber-500 bg-amber-600 text-white shadow-xs dark:border-amber-500 dark:bg-amber-600",
  },
] as const;

export const VAULT_PLATFORM_MAP: Record<VaultPlatform, VaultPlatformMeta> = Object.fromEntries(
  VAULT_PLATFORM_LIST.map((p) => [p.id, p]),
) as Record<VaultPlatform, VaultPlatformMeta>;

/* ───────────────────────── Pure Normalization Helpers ───────────────────────── */

const VALID_PLATFORMS = new Set<VaultPlatform>([
  "canva",
  "drive",
  "figma",
  "notion",
  "loom",
  "social",
  "other",
]);

export function normalizeVaultPlatform(raw: unknown): VaultPlatform {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_PLATFORMS.has(s as VaultPlatform)) return s as VaultPlatform;
  if (s === "google-drive" || s === "google drive" || s === "gdrive") return "drive";
  return "other";
}

/**
 * Automatically detects the most likely platform from any pasted http/https URL.
 */
export function detectVaultPlatformFromUrl(rawUrl: string): VaultPlatform {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return "other";
  let host = "";
  try {
    host = new URL(safe).hostname.toLowerCase();
  } catch {
    return "other";
  }
  const cleanHost = host.replace(/^www\./, "");
  if (cleanHost === "canva.com" || cleanHost.endsWith(".canva.com")) return "canva";
  if (
    cleanHost === "drive.google.com" ||
    cleanHost === "docs.google.com" ||
    cleanHost === "sheets.google.com" ||
    cleanHost === "slides.google.com" ||
    cleanHost === "forms.google.com" ||
    cleanHost.endsWith(".drive.google.com")
  ) {
    return "drive";
  }
  if (cleanHost === "figma.com" || cleanHost.endsWith(".figma.com")) return "figma";
  if (
    cleanHost === "notion.so" ||
    cleanHost.endsWith(".notion.so") ||
    cleanHost === "notion.site" ||
    cleanHost.endsWith(".notion.site")
  ) {
    return "notion";
  }
  if (cleanHost === "loom.com" || cleanHost.endsWith(".loom.com")) return "loom";
  if (
    cleanHost === "instagram.com" ||
    cleanHost.endsWith(".instagram.com") ||
    cleanHost === "tiktok.com" ||
    cleanHost.endsWith(".tiktok.com") ||
    cleanHost === "facebook.com" ||
    cleanHost.endsWith(".facebook.com") ||
    cleanHost === "fb.com" ||
    cleanHost === "linkedin.com" ||
    cleanHost.endsWith(".linkedin.com") ||
    cleanHost === "x.com" ||
    cleanHost === "twitter.com" ||
    cleanHost === "youtube.com" ||
    cleanHost === "youtu.be" ||
    cleanHost === "behance.net" ||
    cleanHost === "pinterest.com"
  ) {
    return "social";
  }
  return "other";
}

export function normalizeVaultCategorySlug(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "assets";
}

export function resolveVaultCategoryLabel(slug: string, customLabel?: string | null): string {
  const trimmedCustom = typeof customLabel === "string" ? customLabel.trim() : "";
  if (trimmedCustom) return trimmedCustom.slice(0, 60);
  const norm = normalizeVaultCategorySlug(slug);
  const preset = VAULT_CATEGORY_PRESETS.find((c) => c.slug === norm);
  if (preset) return preset.label;
  return norm
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

const MONTH_SHORT_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function normalizeVaultMonthKey(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!s || s === "evergreen" || s === "always") return "evergreen";
  const m = /^(\d{4})-(\d{2})$/.exec(s);
  if (!m) return "evergreen";
  const monthNum = Number(m[2]);
  if (monthNum < 1 || monthNum > 12) return "evergreen";
  return `${m[1]}-${m[2]}`;
}

export function formatVaultMonthLabel(monthKey: string): string {
  const norm = normalizeVaultMonthKey(monthKey);
  if (norm === "evergreen") return "Evergreen";
  const [yearStr, monthStr] = norm.split("-");
  const idx = Number(monthStr) - 1;
  const mon = MONTH_SHORT_NAMES[idx] ?? monthStr;
  return `${mon} ${yearStr}`;
}

export function sanitizeVaultTags(raw: unknown): string[] {
  const parts: string[] = Array.isArray(raw)
    ? raw.map((x) => (typeof x === "string" ? x : ""))
    : typeof raw === "string"
      ? raw.split(/[,،]+/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    const clean = p.trim().replace(/\s+/g, " ").slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

export function sanitizeVaultEditHistory(raw: unknown): VaultEditHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: VaultEditHistoryEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const action = e.action === "created" ? "created" : "edited";
    const byUid = typeof e.byUid === "string" ? e.byUid.trim() : "";
    const byEmail = typeof e.byEmail === "string" ? e.byEmail.trim().toLowerCase() : "";
    const byName =
      (typeof e.byName === "string" && e.byName.trim()) ||
      formatEmailDisplayName(byEmail) ||
      "Team Member";
    const byRole = typeof e.byRole === "string" && e.byRole.trim() ? e.byRole.trim() : "worker";
    const at =
      typeof e.at === "string" && e.at.trim() ? e.at.trim() : new Date().toISOString();
    const summary = typeof e.summary === "string" ? e.summary.trim().slice(0, 240) : "";
    out.push({ action, byUid, byEmail, byName, byRole, at, summary });
  }
  return out.slice(-VAULT_EDIT_HISTORY_LIMIT);
}

/**
 * Builds a concise human-readable diff summary when a vault item is edited (for Sherif's audit log).
 */
export function buildVaultEditSummary(
  prev: Partial<ProjectVaultItem>,
  next: Partial<ProjectVaultItem>,
): string {
  const changes: string[] = [];
  const prevTitle = (prev.title || "").trim();
  const nextTitle = (next.title || "").trim();
  if (nextTitle && nextTitle !== prevTitle) {
    changes.push(`title ("${prevTitle}" → "${nextTitle}")`);
  }
  const prevUrl = (prev.url || "").trim();
  const nextUrl = (next.url || "").trim();
  if (nextUrl && nextUrl !== prevUrl) {
    changes.push("link");
  }
  const prevPlat = prev.platform || "other";
  const nextPlat = next.platform || prevPlat;
  const prevPlatLbl = (prev.platformLabel || "").trim();
  const nextPlatLbl = (next.platformLabel || "").trim();
  if (nextPlat !== prevPlat || (nextPlat === "other" && nextPlatLbl !== prevPlatLbl)) {
    const fromLabel =
      prevPlat === "other" && prevPlatLbl ? prevPlatLbl : VAULT_PLATFORM_MAP[prevPlat]?.label || prevPlat;
    const toLabel =
      nextPlat === "other" && nextPlatLbl ? nextPlatLbl : VAULT_PLATFORM_MAP[nextPlat]?.label || nextPlat;
    changes.push(`platform (${fromLabel} → ${toLabel})`);
  }
  const prevCat = prev.categoryLabel || resolveVaultCategoryLabel(prev.category || "assets");
  const nextCat =
    next.categoryLabel || (next.category ? resolveVaultCategoryLabel(next.category) : prevCat);
  if (nextCat !== prevCat) {
    changes.push(`category (${prevCat} → ${nextCat})`);
  }
  const prevMonthKey = normalizeVaultMonthKey(prev.monthKey);
  const nextMonthKey =
    next.monthKey !== undefined ? normalizeVaultMonthKey(next.monthKey) : prevMonthKey;
  if (nextMonthKey !== prevMonthKey) {
    changes.push(`month (${formatVaultMonthLabel(prevMonthKey)} → ${formatVaultMonthLabel(nextMonthKey)})`);
  }
  const prevDesc = (prev.description || "").trim();
  const nextDesc = next.description !== undefined ? (next.description || "").trim() : prevDesc;
  if (nextDesc !== prevDesc) {
    changes.push("description");
  }
  const prevTags = sanitizeVaultTags(prev.tags).join(",");
  const nextTags = next.tags !== undefined ? sanitizeVaultTags(next.tags).join(",") : prevTags;
  if (nextTags !== prevTags) {
    changes.push("tags");
  }

  if (changes.length === 0) return "Updated vault item details";
  return `Updated ${changes.join(", ")}`;
}

/* ───────────────────────── Typo-Tolerant EN + Arabic Smart Search ───────────────────────── */

const ARABIC_DIGITS_MAP: Record<string, string> = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
};

export function normalizeVaultSearchText(raw: string): string {
  return String(raw || "")
    .replace(/[٠-٩]/g, (c) => ARABIC_DIGITS_MAP[c] ?? c)
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  // Months
  ["jan", "january", "يناير", "01"],
  ["feb", "february", "فبراير", "02"],
  ["mar", "march", "مارس", "03"],
  ["apr", "april", "ابريل", "04"],
  ["may", "مايو", "05"],
  ["jun", "june", "يونيو", "06"],
  ["jul", "july", "يوليو", "07"],
  ["aug", "august", "اغسطس", "08"],
  ["sep", "sept", "september", "سبتمبر", "09"],
  ["oct", "october", "اكتوبر", "10"],
  ["nov", "november", "نوفمبر", "11"],
  ["dec", "december", "ديسمبر", "12"],
  ["evergreen", "always", "ثابت", "دايم", "اساسي"],
  // Categories
  ["strategy", "stratgey", "strat", "استراتيجي", "استراتيجيه", "خطه"],
  ["calendar", "calender", "cal", "كالندر", "كاليندر", "جدول", "محتوي"],
  ["references", "reference", "refrnces", "ref", "refs", "ريفرنس", "مراجع", "مرجع"],
  ["mood", "moad", "moodboard", "moodboards", "boards", "boadrs", "مود", "مودبورد", "بورد"],
  ["brand", "branding", "kit", "identity", "براند", "هويه", "لوجو"],
  ["scripts", "script", "copy", "copywriting", "سكريبت", "سكريبتات", "كابشن"],
  ["assets", "asset", "media", "files", "ملفات", "ميديا", "صور", "فيديو"],
  ["reports", "report", "analytics", "تقرير", "تقارير"],
  // Platforms
  ["canva", "كانفا", "كنافا"],
  ["drive", "gdrive", "google", "docs", "sheets", "slides", "درايف", "جوجل"],
  ["figma", "فيجما"],
  ["notion", "نوشن"],
  ["loom", "لوم"],
  ["social", "instagram", "tiktok", "facebook", "linkedin", "سوشيال"],
];

const SYNONYM_LOOKUP = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  const normGroup = group.map((w) => normalizeVaultSearchText(w)).filter(Boolean);
  for (const term of normGroup) {
    const existing = SYNONYM_LOOKUP.get(term) ?? [];
    for (const candidate of normGroup) {
      if (!existing.includes(candidate)) existing.push(candidate);
    }
    SYNONYM_LOOKUP.set(term, existing);
  }
}

/**
 * Optimal String Alignment (Damerau-Levenshtein) distance where adjacent transpositions
 * (like `stratgey` <-> `strategy` or `boadrs` <-> `boards`) have distance 1.
 */
export function damerauLevenshtein(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  if (a === b) return 0;

  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i]![0] = i;
  for (let j = 0; j <= lb; j++) dp[0]![j] = j;

  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2]![j - 2]! + 1);
      }
      dp[i]![j] = best;
    }
  }
  return dp[la]![lb]!;
}

function maxFuzzyDistance(tokenLen: number): number {
  if (tokenLen <= 3) return 0;
  if (tokenLen <= 6) return 1;
  return 2;
}

function expandSearchToken(token: string): string[] {
  const direct = SYNONYM_LOOKUP.get(token);
  if (direct) return direct;
  // Also try fuzzy match against synonym keys for 4+ char typos (e.g. "calnedar" -> calendar)
  if (token.length >= 4) {
    const limit = maxFuzzyDistance(token.length);
    for (const [key, group] of SYNONYM_LOOKUP.entries()) {
      if (key.length < 4 || Math.abs(key.length - token.length) > limit) continue;
      if (damerauLevenshtein(token, key) <= limit) {
        return Array.from(new Set([token, ...group]));
      }
    }
  }
  return [token];
}

function scoreTokenAgainstField(
  variants: readonly string[],
  fieldText: string,
  fieldWords: readonly string[],
  weight: number,
): number {
  if (!fieldText) return 0;
  let best = 0;

  for (const v of variants) {
    if (!v) continue;
    // Exact word match
    for (const w of fieldWords) {
      if (w === v) {
        return weight * 1.0;
      }
    }
    // Prefix or substring match (for 2+ chars)
    if (v.length >= 2) {
      for (const w of fieldWords) {
        if (w.startsWith(v) || (v.length >= 4 && v.startsWith(w) && w.length >= 3)) {
          best = Math.max(best, weight * 0.88);
        }
      }
      if (fieldText.includes(v)) {
        best = Math.max(best, weight * 0.82);
      }
    }
    // Typo-tolerant Damerau-Levenshtein match on field words
    const limit = maxFuzzyDistance(v.length);
    if (limit > 0) {
      for (const w of fieldWords) {
        if (w.length < 3 || Math.abs(w.length - v.length) > limit) continue;
        const dist = damerauLevenshtein(v, w);
        if (dist <= limit) {
          const factor = dist === 1 ? 0.74 : 0.6;
          best = Math.max(best, weight * factor);
        }
      }
    }
  }
  return best;
}

function itemTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? 0 : val.getTime();
  if (typeof val === "object" && val !== null) {
    const obj = val as { toDate?: () => Date; seconds?: number };
    if (typeof obj.toDate === "function") {
      const d = obj.toDate();
      return d instanceof Date && !Number.isNaN(d.getTime()) ? d.getTime() : 0;
    }
    if (typeof obj.seconds === "number") return obj.seconds * 1000;
  }
  if (typeof val === "string") {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? 0 : d.getTime();
  }
  return 0;
}

export function sortVaultItemsDefault(items: readonly ProjectVaultItem[]): ProjectVaultItem[] {
  return [...items].sort((a, b) => {
    // Evergreen first or newest month first: put newest YYYY-MM first, then evergreen, or sort by monthKey desc
    const am = normalizeVaultMonthKey(a.monthKey);
    const bm = normalizeVaultMonthKey(b.monthKey);
    if (am !== bm) {
      if (am === "evergreen") return 1;
      if (bm === "evergreen") return -1;
      return bm.localeCompare(am);
    }
    const at = itemTimestampMs(a.updatedAt) || itemTimestampMs(a.createdAt);
    const bt = itemTimestampMs(b.updatedAt) || itemTimestampMs(b.createdAt);
    if (bt !== at) return bt - at;
    return a.title.localeCompare(b.title);
  });
}

/**
 * Typo-tolerant EN + Arabic + Month + Platform + Category Smart Search over Client Vault items.
 */
export function smartSearchVaultItems(
  items: readonly ProjectVaultItem[],
  query: string,
  filters?: VaultSearchFilters,
): VaultSearchHit[] {
  const filtered = items.filter((item) => {
    if (filters?.projectId && filters.projectId !== "all" && item.projectId !== filters.projectId) {
      return false;
    }
    if (filters?.platform && filters.platform !== "all" && item.platform !== filters.platform) {
      return false;
    }
    if (filters?.category && filters.category !== "all") {
      if (normalizeVaultCategorySlug(item.category) !== normalizeVaultCategorySlug(filters.category)) {
        return false;
      }
    }
    if (filters?.monthKey && filters.monthKey !== "all") {
      if (normalizeVaultMonthKey(item.monthKey) !== normalizeVaultMonthKey(filters.monthKey)) {
        return false;
      }
    }
    return true;
  });

  const normQuery = normalizeVaultSearchText(query);
  if (!normQuery) {
    return sortVaultItemsDefault(filtered).map((item) => ({
      item,
      score: 1,
      matchedFields: [],
    }));
  }

  const tokens = normQuery.split(" ").filter(Boolean);
  const expandedTokens = tokens.map((tok) => ({
    raw: tok,
    variants: expandSearchToken(tok),
  }));

  const hits: VaultSearchHit[] = [];

  for (const item of filtered) {
    const platMeta = VAULT_PLATFORM_MAP[item.platform] ?? VAULT_PLATFORM_MAP.other;
    const fields: Array<{ name: string; text: string; words: string[]; weight: number }> = [
      {
        name: "title",
        text: normalizeVaultSearchText(item.title),
        words: [],
        weight: 30,
      },
      {
        name: "projectName",
        text: normalizeVaultSearchText(`${item.projectName} ${item.clientName || ""}`),
        words: [],
        weight: 26,
      },
      {
        name: "categoryLabel",
        text: normalizeVaultSearchText(`${item.categoryLabel} ${item.category}`),
        words: [],
        weight: 22,
      },
      {
        name: "platform",
        text: normalizeVaultSearchText(
          `${item.platform} ${platMeta.label} ${item.platformLabel || ""}`,
        ),
        words: [],
        weight: 20,
      },
      {
        name: "month",
        text: normalizeVaultSearchText(`${item.monthLabel} ${item.monthKey}`),
        words: [],
        weight: 20,
      },
      {
        name: "tags",
        text: normalizeVaultSearchText((item.tags || []).join(" ")),
        words: [],
        weight: 16,
      },
      {
        name: "description",
        text: normalizeVaultSearchText(item.description || ""),
        words: [],
        weight: 12,
      },
      {
        name: "url",
        text: normalizeVaultSearchText(item.url),
        words: [],
        weight: 8,
      },
      {
        name: "actor",
        text: normalizeVaultSearchText(`${item.createdByName} ${item.updatedByName}`),
        words: [],
        weight: 8,
      },
    ];
    for (const f of fields) {
      f.words = f.text ? f.text.split(" ").filter(Boolean) : [];
    }

    let totalScore = 0;
    let matchedTokenCount = 0;
    const matchedFieldsSet = new Set<string>();

    for (const { variants } of expandedTokens) {
      let bestForToken = 0;
      let bestField = "";
      for (const f of fields) {
        const s = scoreTokenAgainstField(variants, f.text, f.words, f.weight);
        if (s > bestForToken) {
          bestForToken = s;
          bestField = f.name;
        }
      }
      if (bestForToken > 0) {
        matchedTokenCount++;
        totalScore += bestForToken;
        if (bestField) matchedFieldsSet.add(bestField);
      }
    }

    if (matchedTokenCount === 0) continue;
    // For multi-word queries, require at least half the tokens to match so random noise doesn't flood results
    if (tokens.length >= 2 && matchedTokenCount < Math.ceil(tokens.length * 0.5)) {
      continue;
    }

    // Strong coverage boost when EVERY query token matches
    if (matchedTokenCount === tokens.length) {
      totalScore += 50 + tokens.length * 10;
    } else {
      totalScore += (matchedTokenCount / tokens.length) * 20;
    }

    // Exact phrase bonus on title or project+title
    const combinedTitle = normalizeVaultSearchText(`${item.title} ${item.projectName}`);
    if (combinedTitle.includes(normQuery)) {
      totalScore += 35;
    }

    hits.push({
      item,
      score: Math.round(totalScore * 10) / 10,
      matchedFields: Array.from(matchedFieldsSet),
    });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const am = normalizeVaultMonthKey(a.item.monthKey);
    const bm = normalizeVaultMonthKey(b.item.monthKey);
    if (am !== bm) {
      if (am === "evergreen") return 1;
      if (bm === "evergreen") return -1;
      return bm.localeCompare(am);
    }
    return a.item.title.localeCompare(b.item.title);
  });

  return hits;
}

/* ───────────────────────── Firestore Mapping & Live Subscriptions ───────────────────────── */

export function mapVaultDoc(
  id: string,
  data: Record<string, unknown>,
  fallbackProjectId = "",
): ProjectVaultItem {
  const projectId =
    (typeof data.projectId === "string" && data.projectId.trim()) || fallbackProjectId;
  const projectName =
    (typeof data.projectName === "string" && data.projectName.trim()) || "Project";
  const clientName =
    typeof data.clientName === "string" && data.clientName.trim() ? data.clientName.trim() : null;
  const platform = normalizeVaultPlatform(data.platform);
  const platformLabel =
    typeof data.platformLabel === "string" && data.platformLabel.trim()
      ? data.platformLabel.trim()
      : null;
  const rawCategory = typeof data.category === "string" ? data.category : "assets";
  const category = normalizeVaultCategorySlug(rawCategory);
  const categoryLabel = resolveVaultCategoryLabel(
    category,
    typeof data.categoryLabel === "string" ? data.categoryLabel : null,
  );
  const monthKey = normalizeVaultMonthKey(data.monthKey);
  const monthLabel =
    (typeof data.monthLabel === "string" && data.monthLabel.trim()) ||
    formatVaultMonthLabel(monthKey);
  const title = (typeof data.title === "string" && data.title.trim()) || "Untitled Link";
  const url = sanitizeHttpUrl(data.url) || "";
  const description =
    typeof data.description === "string" && data.description.trim()
      ? data.description.trim()
      : null;
  const tags = sanitizeVaultTags(data.tags);

  const createdByUid = typeof data.createdByUid === "string" ? data.createdByUid.trim() : "";
  const createdByEmail =
    typeof data.createdByEmail === "string" ? data.createdByEmail.trim().toLowerCase() : "";
  const createdByName =
    (typeof data.createdByName === "string" && data.createdByName.trim()) ||
    formatEmailDisplayName(createdByEmail) ||
    "Team Member";
  const createdByRole =
    typeof data.createdByRole === "string" && data.createdByRole.trim()
      ? data.createdByRole.trim()
      : "worker";

  const updatedByUid =
    (typeof data.updatedByUid === "string" && data.updatedByUid.trim()) || createdByUid;
  const updatedByEmail =
    (typeof data.updatedByEmail === "string" && data.updatedByEmail.trim().toLowerCase()) ||
    createdByEmail;
  const updatedByName =
    (typeof data.updatedByName === "string" && data.updatedByName.trim()) ||
    formatEmailDisplayName(updatedByEmail) ||
    createdByName;
  const updatedByRole =
    typeof data.updatedByRole === "string" && data.updatedByRole.trim()
      ? data.updatedByRole.trim()
      : createdByRole;

  return {
    id,
    projectId,
    projectName,
    clientName,
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    monthLabel,
    title,
    url,
    description,
    tags,
    createdByUid,
    createdByEmail,
    createdByName,
    createdByRole,
    createdAt: (data.createdAt as Timestamp | Date | string | null | undefined) ?? null,
    updatedByUid,
    updatedByEmail,
    updatedByName,
    updatedByRole,
    updatedAt: (data.updatedAt as Timestamp | Date | string | null | undefined) ?? null,
    editHistory: sanitizeVaultEditHistory(data.editHistory),
  };
}

/**
 * Real-time subscription across ALL project vault items via `collectionGroup(db, "vaultItems")`.
 * Zero composite indexes needed — sorted client-side.
 */
export function subscribeAllWorkerVaultItems(
  db: Firestore,
  onData: (items: ProjectVaultItem[]) => void,
  onError?: (err: Error) => void,
): () => void {
  return onSnapshot(
    collectionGroup(db, "vaultItems"),
    (snap) => {
      const items: ProjectVaultItem[] = [];
      for (const d of snap.docs) {
        const parentProjectId = d.ref.parent?.parent?.id || "";
        const mapped = mapVaultDoc(d.id, d.data() as Record<string, unknown>, parentProjectId);
        if (mapped.url) items.push(mapped);
      }
      onData(sortVaultItemsDefault(items));
    },
    (err) => {
      onError?.(err);
    },
  );
}

/* ───────────────────────── Firestore CRUD (Anti-Spoofing Aligned) ───────────────────────── */

export function canWorkerDeleteVaultItem(
  item: Pick<ProjectVaultItem, "createdByUid">,
  uid: string,
  user?: { email?: string | null; role?: string | null },
): boolean {
  if (!uid) return false;
  if (item.createdByUid && item.createdByUid === uid) return true;
  return isWorkerAdminOrAccountManager(user);
}

export interface CreateWorkerVaultItemInput {
  projectId: string;
  projectName: string;
  clientName?: string | null;
  platform: VaultPlatform;
  platformLabel?: string | null;
  category: string;
  categoryLabel?: string | null;
  monthKey: string;
  title: string;
  url: string;
  description?: string | null;
  tags?: string[] | string;
}

export async function createWorkerVaultItem(
  db: Firestore,
  input: CreateWorkerVaultItemInput,
  actor: VaultActorInput,
): Promise<string> {
  const projectId = input.projectId.trim();
  if (!projectId) throw new Error("Please select a project.");

  const title = input.title.trim();
  if (!title) throw new Error("Title is required.");

  const safeUrl = sanitizeHttpUrl(input.url);
  if (!safeUrl) {
    throw new Error("Invalid URL — only http:// and https:// links are allowed.");
  }

  const byUid = actor.uid.trim();
  const byEmail = actor.email.trim().toLowerCase();
  if (!byUid || !byEmail) {
    throw new Error("Authenticated user identity is required.");
  }
  const byName =
    (actor.name && actor.name.trim()) || formatEmailDisplayName(byEmail) || "Team Member";
  const byRole = resolveTaskActorRole({ email: byEmail, role: actor.role });

  const platform = normalizeVaultPlatform(input.platform);
  const platformLabel =
    platform === "other" && input.platformLabel?.trim()
      ? input.platformLabel.trim().slice(0, 40)
      : null;
  const category = normalizeVaultCategorySlug(input.category);
  const categoryLabel = resolveVaultCategoryLabel(category, input.categoryLabel);
  const monthKey = normalizeVaultMonthKey(input.monthKey);
  const monthLabel = formatVaultMonthLabel(monthKey);
  const description = input.description?.trim() ? input.description.trim().slice(0, 800) : null;
  const tags = sanitizeVaultTags(input.tags);
  const nowIso = new Date().toISOString();

  const initialEntry: VaultEditHistoryEntry = {
    action: "created",
    byUid,
    byEmail,
    byName,
    byRole,
    at: nowIso,
    summary: `Added ${VAULT_PLATFORM_MAP[platform].label} · ${categoryLabel} (${monthLabel})`,
  };

  const docRef = await addDoc(collection(db, "projects", projectId, "vaultItems"), {
    projectId,
    projectName: input.projectName.trim() || "Project",
    clientName: input.clientName?.trim() || null,
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    monthLabel,
    title: title.slice(0, 140),
    url: safeUrl,
    description,
    tags,
    createdByUid: byUid,
    createdByEmail: byEmail,
    createdByName: byName,
    createdByRole: byRole,
    createdAt: serverTimestamp(),
    updatedByUid: byUid,
    updatedByEmail: byEmail,
    updatedByName: byName,
    updatedByRole: byRole,
    updatedAt: serverTimestamp(),
    editHistory: [initialEntry],
  });

  mirrorWorkerVaultToSupabase(db, {
    id: docRef.id,
    projectId,
    projectName: input.projectName.trim() || "Project",
    clientName: input.clientName?.trim() || null,
    title: title.slice(0, 140),
    url: safeUrl,
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    monthLabel,
    description,
    tags,
    createdByName: byName,
    updatedByName: byName,
  });

  void import("./adminNotifications")
    .then(({ notifyAdmins }) =>
      notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "project",
        eventType: "vault_item_created",
        title: `🗂️ Vault Link Added: ${title.slice(0, 120)}`,
        body: `${byName} added "${title.slice(0, 120)}" (${categoryLabel}) to ${input.projectName.trim() || "Project"}.`,
        href: `/admin/projects?project=${encodeURIComponent(projectId)}`,
        actorUid: byUid,
        actorName: byName,
        projectId,
        entityId: docRef.id,
      }),
    )
    .catch(() => {});

  return docRef.id;
}

export interface UpdateWorkerVaultItemPatch {
  platform?: VaultPlatform;
  platformLabel?: string | null;
  category?: string;
  categoryLabel?: string | null;
  monthKey?: string;
  title?: string;
  url?: string;
  description?: string | null;
  tags?: string[] | string;
}

export async function updateWorkerVaultItem(
  db: Firestore,
  existing: ProjectVaultItem,
  patch: UpdateWorkerVaultItemPatch,
  actor: VaultActorInput,
): Promise<void> {
  const title = (patch.title !== undefined ? patch.title : existing.title).trim();
  if (!title) throw new Error("Title is required.");

  const rawUrl = patch.url !== undefined ? patch.url : existing.url;
  const safeUrl = sanitizeHttpUrl(rawUrl);
  if (!safeUrl) {
    throw new Error("Invalid URL — only http:// and https:// links are allowed.");
  }

  const byUid = actor.uid.trim();
  const byEmail = actor.email.trim().toLowerCase();
  if (!byUid || !byEmail) {
    throw new Error("Authenticated user identity is required.");
  }
  const byName =
    (actor.name && actor.name.trim()) || formatEmailDisplayName(byEmail) || "Team Member";
  const byRole = resolveTaskActorRole({ email: byEmail, role: actor.role });

  const platform =
    patch.platform !== undefined ? normalizeVaultPlatform(patch.platform) : existing.platform;
  const platformLabel =
    platform === "other"
      ? (patch.platformLabel !== undefined ? patch.platformLabel : existing.platformLabel)
          ?.trim()
          .slice(0, 40) || null
      : null;
  const category =
    patch.category !== undefined ? normalizeVaultCategorySlug(patch.category) : existing.category;
  const categoryLabel = resolveVaultCategoryLabel(
    category,
    patch.categoryLabel !== undefined ? patch.categoryLabel : existing.categoryLabel,
  );
  const monthKey =
    patch.monthKey !== undefined ? normalizeVaultMonthKey(patch.monthKey) : existing.monthKey;
  const monthLabel = formatVaultMonthLabel(monthKey);
  const description =
    patch.description !== undefined
      ? patch.description?.trim().slice(0, 800) || null
      : existing.description || null;
  const tags =
    patch.tags !== undefined ? sanitizeVaultTags(patch.tags) : sanitizeVaultTags(existing.tags);

  const summary = buildVaultEditSummary(existing, {
    title,
    url: safeUrl,
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    description,
    tags,
  });

  const nextEntry: VaultEditHistoryEntry = {
    action: "edited",
    byUid,
    byEmail,
    byName,
    byRole,
    at: new Date().toISOString(),
    summary,
  };
  const nextHistory = [...sanitizeVaultEditHistory(existing.editHistory), nextEntry].slice(
    -VAULT_EDIT_HISTORY_LIMIT,
  );

  // Preserve immutable projectId & createdBy* (never overwrite them on update!)
  await updateDoc(doc(db, "projects", existing.projectId, "vaultItems", existing.id), {
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    monthLabel,
    title: title.slice(0, 140),
    url: safeUrl,
    description,
    tags,
    updatedByUid: byUid,
    updatedByEmail: byEmail,
    updatedByName: byName,
    updatedByRole: byRole,
    updatedAt: serverTimestamp(),
    editHistory: nextHistory,
  });

  mirrorWorkerVaultToSupabase(db, {
    id: existing.id,
    projectId: existing.projectId,
    projectName: existing.projectName,
    clientName: existing.clientName ?? null,
    title: title.slice(0, 140),
    url: safeUrl,
    platform,
    platformLabel,
    category,
    categoryLabel,
    monthKey,
    monthLabel,
    description,
    tags,
    createdByName: existing.createdByName || byName,
    updatedByName: byName,
  });

  void import("./adminNotifications")
    .then(({ notifyAdmins }) =>
      notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "project",
        eventType: "vault_item_updated",
        title: `✏️ Vault Link Updated: ${title.slice(0, 120)}`,
        body: `${byName} updated "${title.slice(0, 120)}" in ${existing.projectName || "Project"}: ${summary}.`,
        href: `/admin/projects?project=${encodeURIComponent(existing.projectId)}`,
        actorUid: byUid,
        actorName: byName,
        projectId: existing.projectId,
        entityId: existing.id,
      }),
    )
    .catch(() => {});
}

function mirrorWorkerVaultToSupabase(
  db: Firestore,
  payload: {
    id: string;
    projectId: string;
    projectName?: string;
    clientName?: string | null;
    title: string;
    url: string;
    platform: VaultPlatform;
    platformLabel?: string | null;
    category: string;
    categoryLabel: string;
    monthKey: string;
    monthLabel: string;
    description?: string | null;
    tags: string[];
    createdByName?: string;
    updatedByName?: string;
  },
) {
  if (typeof window === "undefined") return;
  if (!db || typeof db !== "object" || !("app" in db) || !db.app) return;
  void (async () => {
    const { getAuth } = await import("firebase/auth");
    const token = await getAuth(db.app).currentUser?.getIdToken().catch(() => null);
    if (!token) return;
    await fetch("/api/worker/vault-sync", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...payload,
        updatedAt: new Date().toISOString(),
      }),
    });
  })().catch(() => {});
}

function mirrorWorkerVaultDeleteToSupabase(
  db: Firestore,
  id: string,
  projectId: string,
) {
  if (typeof window === "undefined") return;
  if (!db || typeof db !== "object" || !("app" in db) || !db.app) return;
  void (async () => {
    const { getAuth } = await import("firebase/auth");
    const token = await getAuth(db.app).currentUser?.getIdToken().catch(() => null);
    if (!token) return;
    const qs = new URLSearchParams({ id, projectId });
    await fetch(`/api/worker/vault-sync?${qs.toString()}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
  })().catch(() => {});
}

export async function deleteWorkerVaultItem(
  db: Firestore,
  projectId: string,
  itemId: string,
  meta?: { title?: string; actorUid?: string; actorName?: string },
): Promise<void> {
  await deleteDoc(doc(db, "projects", projectId, "vaultItems", itemId));
  mirrorWorkerVaultDeleteToSupabase(db, itemId, projectId);
  void import("./adminNotifications")
    .then(({ notifyAdmins }) =>
      notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "project",
        eventType: "vault_item_deleted",
        title: `🗑️ Vault Link Deleted${meta?.title ? `: ${meta.title}` : ""}`,
        body: `${meta?.actorName || "Team member"} deleted a Client Data Vault item.`,
        href: `/admin/projects?project=${encodeURIComponent(projectId)}`,
        actorUid: meta?.actorUid,
        actorName: meta?.actorName,
        projectId,
        entityId: itemId,
      }),
    )
    .catch(() => {});
}
