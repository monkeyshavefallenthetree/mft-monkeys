/**
 * Pure bilingual (English + Arabic + Franco-Arabic) prompt-to-task parser for Worker AI.
 *
 * Used BOTH by the deterministic local assistant AND as an automatic structured fallback
 * when an external LLM answers a task-creation prompt in plain text without emitting a valid
 * `mft-actions` draft block.
 *
 * Security invariants:
 * - Strictly outputs `kind: "create_task"` with `status: "assigned"` (assigned to self only).
 * - Uses Africa/Cairo calendar dates (DST-safe UTC-noon arithmetic) for relative due dates.
 * - Matches projects ONLY against the worker-visible project list passed in context.
 */

import { cairoDayOfWeek } from "@/lib/worker/cairoTime";
import type {
  WorkerAiProjectOption,
  WorkerCreateTaskDraft,
  WorkerTaskPriority,
} from "./workerAiTypes";

export const MAX_WORKER_AI_DRAFTS = 6;
export const MAX_WORKER_AI_SUBTASKS = 8;

function addCairoDays(baseYmd: string, deltaDays: number): string {
  const [y, m, d] = baseYmd.split("-").map(Number);
  if (!y || !m || !d) return baseYmd;
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function normalizeArabic(s: string): string {
  return s
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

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

function toWesternDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (ch) => ARABIC_DIGITS_MAP[ch] ?? ch);
}

/**
 * Detects whether the user is asking the Worker AI to create one or more tasks
 * (English, Arabic, or Franco-Arabic), while avoiding read/list queries and pure "how-to" questions.
 */
export function isWorkerTaskCreationIntent(rawMessage: string): boolean {
  const text = toWesternDigits(String(rawMessage || "").trim());
  if (!text) return false;

  // Exclude pure "how do I create a task?" instructional questions with no task payload
  // NOTE: Do NOT use \b on Arabic characters (JS \b only recognizes ASCII \w).
  if (
    (/^(?:how\s+(?:do|can|to)\s+(?:i\s+)?(?:create|make|add)\s+(?:a\s+)?tasks?)\b/i.test(text) ||
      /^(?:ازاي|إزاي|كيف)(?:\s|$)/.test(text)) &&
    !/[:\n-]|(\bto\s+\w{3,}\b.*\b(for|due|tomorrow|today|urgent|high)\b)/i.test(text)
  ) {
    return false;
  }

  // Exclude read/list queries ("What are my open tasks?", "Show my open tasks", "Do I have any new tasks?")
  if (
    /^(what\s+(are|is)|show\s+(me\s+)?|list\s+|view\s+|check\s+|do\s+i\s+have|are\s+there|any\s+|how\s+many|where\s+are)\b/i.test(
      text,
    ) &&
    !/\b(create|make|add|draft|log|schedule|set\s*up)\b/i.test(text)
  ) {
    return false;
  }

  // English task-creation verbs + nouns (NOTE: never match adjective "open tasks" or bare "new tasks" in questions)
  if (
    /\b(create|make|add|draft|log|schedule|set\s*up)\s+(?:me\s+)?(?:a\s+|an\s+|the\s+|\d+\s+|new\s+|quick\s+|urgent\s+|high[\s-]priority\s+|low[\s-]priority\s+)*(?:task|tasks|to-?do|to-?dos)\b/i.test(
      text,
    ) ||
    /\bopen\s+(?:me\s+)?(?:a\s+)?new\s+(?:task|tasks|to-?do)\b/i.test(text) ||
    /^(?:please\s+)?new\s+(?:urgent\s+|high[\s-]priority\s+|low[\s-]priority\s+)?(?:task|tasks|to-?do)\s*(?::|-|\b(?:to|for)\b)/i.test(
      text,
    )
  ) {
    return true;
  }

  // Arabic task-creation verbs + nouns (Egyptian + MSA)
  const normAr = normalizeArabic(text);
  if (
    /(اعمل|اعملي|اعمللي|سوي|انشئ|انشاء|ضيف|ضف|اضف|سجل|حط|عايز|عاوز|محتاج|ابغي|جهز)\s+(لي\s+)?(\d+\s+)?(تاسك|تاسكات|مهمه|مهام|تودو)/i.test(
      normAr,
    ) ||
    /^(تاسك\s+جديد|مهمه\s+جديده|مهام\s+جديده|اضافه\s+تاسك|اضافه\s+مهمه)/i.test(normAr)
  ) {
    return true;
  }

  // Franco-Arabic task-creation intent
  if (
    /\b(e3mel|e3mely|a3mel|a3ml|3ayz|3ayez|3awez|deef|def|hot|7ot|sagel|sa7el)\b[\s\S]{0,30}\b(task|tasks|todo|mohema|maham)\b/i.test(
      text,
    ) ||
    /^(?:task\s+(?:gedid|gded|gdeed|gadid)|new\s+task\s*:)/i.test(text)
  ) {
    return true;
  }

  return false;
}

const WEEKDAY_EN: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const WEEKDAY_AR: Record<string, number> = {
  الاحد: 0,
  حد: 0,
  الاثنين: 1,
  التنين: 1,
  الثلاثاء: 2,
  التلات: 2,
  الاربعاء: 3,
  الاربع: 3,
  الخميس: 4,
  الجمعه: 5,
  السبت: 6,
};

/**
 * Extracts a Cairo calendar due date (`YYYY-MM-DD`) from English, Arabic, or Franco-Arabic text.
 */
export function parseCairoDueDateFromText(
  rawText: string,
  todayCairoYmd: string,
): { dueDate: string | null; matchedText: string | null } {
  const text = toWesternDigits(String(rawText || ""));

  // 1. Explicit YYYY-MM-DD
  const isoMatch = /\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/.exec(text);
  if (isoMatch) {
    return { dueDate: isoMatch[0], matchedText: isoMatch[0] };
  }

  // 2. Explicit DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = /\b(0?[1-9]|[12]\d|3[01])[/.-](0?[1-9]|1[0-2])[/.-](20\d{2})\b/.exec(text);
  if (dmyMatch) {
    const dd = dmyMatch[1]!.padStart(2, "0");
    const mm = dmyMatch[2]!.padStart(2, "0");
    const yy = dmyMatch[3]!;
    return { dueDate: `${yy}-${mm}-${dd}`, matchedText: dmyMatch[0] };
  }

  // 3. Relative EN / Franco-Arabic
  const dayAfterEn = /\b(day\s+after\s+tomorrow|ba3d\s+bokra|ba3d\s+bukra)\b/i.exec(text);
  if (dayAfterEn) {
    return { dueDate: addCairoDays(todayCairoYmd, 2), matchedText: dayAfterEn[0] };
  }

  const inDaysEn = /\bin\s+(\d{1,2})\s+days?\b/i.exec(text);
  if (inDaysEn) {
    const n = Math.min(60, Math.max(0, Number(inDaysEn[1])));
    return { dueDate: addCairoDays(todayCairoYmd, n), matchedText: inDaysEn[0] };
  }

  const tomorrowEn = /\b(tomorrow|tmrw|tmr|bokra|bukra)\b/i.exec(text);
  if (tomorrowEn) {
    return { dueDate: addCairoDays(todayCairoYmd, 1), matchedText: tomorrowEn[0] };
  }

  const todayEn = /\b(today|eod|end\s+of\s+day|elnaharda|elnharda|naharda)\b/i.exec(text);
  if (todayEn) {
    return { dueDate: todayCairoYmd, matchedText: todayEn[0] };
  }

  const nextWeekEn = /\b(next\s+week)\b/i.exec(text);
  if (nextWeekEn) {
    return { dueDate: addCairoDays(todayCairoYmd, 7), matchedText: nextWeekEn[0] };
  }

  // 4. Relative Arabic
  const normAr = normalizeArabic(text);
  if (/بعد\s+(بكره|غد|غدا)/.test(normAr)) {
    return { dueDate: addCairoDays(todayCairoYmd, 2), matchedText: "بعد بكرة" };
  }
  const inDaysAr = /بعد\s+(\d{1,2})\s+(ايام|يوم)/.exec(normAr);
  if (inDaysAr) {
    const n = Math.min(60, Math.max(0, Number(inDaysAr[1])));
    return { dueDate: addCairoDays(todayCairoYmd, n), matchedText: inDaysAr[0] };
  }
  if (/(^|\s)(بكره|غدا|غد)(\s|$)/.test(normAr)) {
    return { dueDate: addCairoDays(todayCairoYmd, 1), matchedText: "بكرة" };
  }
  if (/(^|\s)(النهارده|اليوم)(\s|$)/.test(normAr)) {
    return { dueDate: todayCairoYmd, matchedText: "اليوم" };
  }
  if (/الاسبوع\s+(الجاي|القادم)/.test(normAr)) {
    return { dueDate: addCairoDays(todayCairoYmd, 7), matchedText: "الأسبوع القادم" };
  }

  // 5. Next weekday (EN)
  const weekdayEn = /\b(?:by|on|next|due)?\s*(sunday|sun|monday|mon|tuesday|tues?|wednesday|wed|thursday|thurs?|friday|fri|saturday|sat)\b/i.exec(
    text,
  );
  if (weekdayEn) {
    const targetDow = WEEKDAY_EN[weekdayEn[1]!.toLowerCase()];
    if (targetDow !== undefined) {
      const todayDow = cairoDayOfWeek(todayCairoYmd);
      let delta = (targetDow - todayDow + 7) % 7;
      if (delta === 0) delta = 7;
      return { dueDate: addCairoDays(todayCairoYmd, delta), matchedText: weekdayEn[0] };
    }
  }

  // 6. Next weekday (AR)
  const weekdayAr = /(?:يوم\s+)?(الاحد|الاثنين|التنين|الثلاثاء|التلات|الاربعاء|الاربع|الخميس|الجمعه|السبت)/.exec(
    normAr,
  );
  if (weekdayAr) {
    const targetDow = WEEKDAY_AR[weekdayAr[1]!];
    if (targetDow !== undefined) {
      const todayDow = cairoDayOfWeek(todayCairoYmd);
      let delta = (targetDow - todayDow + 7) % 7;
      if (delta === 0) delta = 7;
      return { dueDate: addCairoDays(todayCairoYmd, delta), matchedText: weekdayAr[0] };
    }
  }

  return { dueDate: null, matchedText: null };
}

export function parseTaskPriorityFromText(rawText: string): WorkerTaskPriority {
  const text = String(rawText || "");
  const normAr = normalizeArabic(text);

  if (
    /\b(urgent|asap|critical|emergency|p0|p1|3agel|mosta3gel)\b/i.test(text) ||
    /(عاجل|طارئ|مستعجل|فوري|ضروري\s*جدا)/.test(normAr)
  ) {
    return "urgent";
  }
  if (
    /\b(high(\s+priority)?|important|p2|mohem)\b/i.test(text) ||
    /(اولويه\s*عاليه|مهم\s*جدا|عالي|مهم)(\s|$)/.test(normAr)
  ) {
    return "high";
  }
  if (
    /\b(low(\s+priority)?|minor|whenever|p3|low-priority)\b/i.test(text) ||
    /(اولويه\s*منخفضه|منخفض|مش\s*مستعجل)/.test(normAr)
  ) {
    return "low";
  }
  return "medium";
}

const GENERIC_PROJECT_TOKENS = new Set([
  "project",
  "client",
  "website",
  "web",
  "app",
  "mobile",
  "portal",
  "system",
  "design",
  "redesign",
  "marketing",
  "social",
  "media",
  "campaign",
  "dashboard",
  "store",
  "shop",
  "team",
  "internal",
  "general",
  "مشروع",
  "موقع",
  "تطبيق",
  "تصميم",
  "تسويق",
  "حمله",
  "بوابه",
]);

/**
 * Matches a worker-visible project by exact substring (longest first), fuzzy token overlap,
 * or unambiguous distinctive primary token (e.g. "for Alpha" -> "Alpha Redesign").
 */
export function matchProjectFromText(
  rawText: string,
  projects: readonly WorkerAiProjectOption[],
): WorkerAiProjectOption | null {
  if (!projects || projects.length === 0) return null;
  const normText = normalizeArabic(rawText);
  if (!normText) return null;

  // 1. Longest exact normalized substring match
  const sorted = [...projects]
    .filter((p) => p && p.id && p.name && p.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);

  for (const p of sorted) {
    const normName = normalizeArabic(p.name);
    if (normName.length >= 2 && normText.includes(normName)) {
      return p;
    }
  }

  // 2. Fuzzy token overlap (require >= 2 matching tokens or single distinctive >= 4-char token)
  const textTokens = new Set(normText.split(" ").filter((t) => t.length >= 3));
  let best: { project: WorkerAiProjectOption; score: number } | null = null;
  const singleDistinctiveHits: WorkerAiProjectOption[] = [];

  for (const p of sorted) {
    const projTokens = normalizeArabic(p.name)
      .split(" ")
      .filter((t) => t.length >= 3);
    if (projTokens.length === 0) continue;
    let hits = 0;
    let distinctiveHits = 0;
    for (const pt of projTokens) {
      if (textTokens.has(pt)) {
        hits++;
        if (pt.length >= 4 && !GENERIC_PROJECT_TOKENS.has(pt)) {
          distinctiveHits++;
        }
      }
    }
    if (hits === 0) continue;
    const ratio = hits / projTokens.length;
    const qualifies =
      (projTokens.length === 1 && hits === 1 && projTokens[0]!.length >= 4) ||
      (projTokens.length >= 2 && hits >= 2 && ratio >= 0.5);
    if (qualifies && (!best || ratio > best.score || (ratio === best.score && hits > 1))) {
      best = { project: p, score: ratio };
    } else if (distinctiveHits >= 1) {
      singleDistinctiveHits.push(p);
    }
  }

  if (best) return best.project;

  // 3. Unambiguous distinctive project brand token (e.g., "for Alpha" matching only "Alpha Redesign")
  if (singleDistinctiveHits.length === 1) {
    return singleDistinctiveHits[0]!;
  }

  return null;
}

function extractInlineSubtasks(text: string): { cleaned: string; subtasks: Array<{ title: string }> } {
  const subRe =
    /(?:\b(?:with\s+)?(?:subtasks?|checklist|steps?)\s*[:\-]\s*|(?:مع\s+)?(?:مهام\s*فرعية|خطوات|تشك\s*ليست)\s*[:\-]\s*)([^\n]+)$/i;
  const match = subRe.exec(text);
  if (!match) return { cleaned: text, subtasks: [] };

  const rawList = match[1]!;
  const items = rawList
    .split(/[,،;+]|\s+and\s+|\s+و(?=\s)/i)
    .map((s) => s.replace(/^[-*•\d.)\s]+/, "").trim())
    .filter((s) => s.length >= 2)
    .slice(0, MAX_WORKER_AI_SUBTASKS)
    .map((title) => ({ title: title.slice(0, 120) }));

  const cleaned = text.slice(0, match.index).trim();
  return { cleaned, subtasks: items };
}

function cleanSingleTaskTitle(raw: string, matchedProject: WorkerAiProjectOption | null): string {
  let s = toWesternDigits(String(raw || "")).trim();

  // Strip leading intent boilerplate (EN, AR, Franco-Arabic)
  s = s
    .replace(
      /^(?:please\s+)?(?:create|make|add|draft|log|schedule|open|set\s*up|new)\s+(?:me\s+)?(?:a\s+|an\s+|the\s+|new\s+|quick\s+|urgent\s+|high[\s-]priority\s+|low[\s-]priority\s+)*(?:task|tasks|to-?do|to-?dos)\s*(?:to|for|about|called|named|titled|:|-)?\s*/i,
      "",
    )
    .replace(
      /^(?:لو\s+سمحت\s+)?(?:اعمل|اعملي|اعملّي|اعمللي|سوي|أنشئ|انشئ|إنشاء|انشاء|ضيف|ضف|أضف|اضف|سجل|سجّل|حط|عايز|عاوز|محتاج|ابغى|جهز)\s*(?:لي\s+|لـي\s+)?(?:تاسك|تاسكات|مهمة|مهمه|مهام|تودو)?\s*(?:جديد|جديدة|جديده)?\s*(?:باسم|بعنوان|عن|لـ|ل)?\s*[:\-]?\s*/i,
      "",
    )
    .replace(
      /^(?:e3mel|e3mely|a3mel|a3ml|3ayz|3ayez|3awez|deef|def|hot|7ot|sagel)\s*(?:ly|li|le)?\s*(?:new\s+|urgent\s+)?(?:task|tasks|todo|mohema|maham)\s*(?:gedid|gded|to|for|3an|be|b|:|-)?\s*/i,
      "",
    );

  // Strip trailing/inline metadata phrases (due dates, priority labels, project preposition)
  s = s
    .replace(/\b(?:due\s+(?:on|by)?\s*)?(20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/gi, " ")
    .replace(/\b(?:due\s+(?:on|by)?\s*)?(0?[1-9]|[12]\d|3[01])[/.-](0?[1-9]|1[0-2])[/.-](20\d{2})\b/gi, " ")
    .replace(/\b(?:due\s+)?(?:day\s+after\s+tomorrow|in\s+\d{1,2}\s+days?|tomorrow|tmrw|tmr|today|next\s+week|bokra|bukra|ba3d\s+bokra|elnaharda|elnharda)\b/gi, " ")
    .replace(/(?:التسليم|الموعد|قبل|بكرة|بكره|بعد\s+بكرة|بعد\s+بكره|النهارده|النهاردة|اليوم|غداً|غدا|الأسبوع\s+القادم|الاسبوع\s+الجاي)/gi, " ")
    .replace(/\b(?:priority\s*[:\-]?\s*)?(?:urgent|high\s+priority|low\s+priority|medium\s+priority|asap|critical|3agel|mosta3gel)\b/gi, " ")
    .replace(/(?:أولوية\s*(?:عالية|منخفضة|متوسطة)|اولوية\s*(?:عالية|منخفضة|متوسطة)|عاجل|مستعجل|طارئ|فوري|مهم\s*جداً|مهم\s*جدا)/gi, " ");

  if (matchedProject) {
    const escaped = matchedProject.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(
      new RegExp(
        `(?:\\b(?:for|in|on|under)\\s+(?:project\\s+)?|مشروع\\s+|بروجكت\\s+|في\\s+مشروع\\s+|لـ?\\s*)${escaped}`,
        "gi",
      ),
      " ",
    );
  }

  s = s
    .replace(/^[\s,.:;\-–—•*]+|[\s,.:;\-–—]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (s.length > 0 && /^[a-z]/.test(s)) {
    s = s.charAt(0).toUpperCase() + s.slice(1);
  }
  return s.slice(0, 140);
}

/**
 * Splits a multi-task user prompt into individual raw task items when multiple tasks are requested.
 */
function splitCandidateTasks(message: string): string[] {
  const normalized = toWesternDigits(String(message || "").trim());
  const lines = normalized
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Case 1: Multiline list (bulleted or numbered items)
  const listItems = lines.filter((l) => /^(?:[-*•]|\d+[.)])\s+/.test(l));
  if (listItems.length >= 2) {
    // Check if line 0 is a header carrying shared context (e.g. "Create 3 tasks for Alpha tomorrow:")
    const firstLine = lines[0]!;
    const headerContext = !/^(?:[-*•]|\d+[.)])\s+/.test(firstLine) ? firstLine : "";
    return listItems
      .slice(0, MAX_WORKER_AI_DRAFTS)
      .map((item) => {
        const cleanItem = item.replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim();
        return headerContext ? `${cleanItem} ||CTX|| ${headerContext}` : cleanItem;
      });
  }

  // Case 2: Single-line explicit batch after colon, e.g. "Create 3 tasks for Alpha: Design banner, Fix nav, Write copy"
  const colonIdx = normalized.indexOf(":");
  if (colonIdx > 0 && colonIdx < normalized.length - 3) {
    const before = normalized.slice(0, colonIdx).trim();
    const after = normalized.slice(colonIdx + 1).trim();
    const hasSubtaskHeader = /(?:subtasks?|checklist|steps?|مهام\s*فرعية|خطوات)\s*$/i.test(before);
    const hasPluralOrCount =
      /\b(\d+|two|three|four|five|several|multiple|tasks|todos)\b/i.test(before) ||
      /(تاسكات|مهام|\d+)/.test(before);

    if (!hasSubtaskHeader && hasPluralOrCount) {
      const parts = after
        .split(/\s*(?:;|,|،|\band\b|\s+و(?=\s))\s*/i)
        .map((p) => p.replace(/^(?:\d+[.)]|[-*•])\s*/, "").trim())
        .filter((p) => p.length >= 3);
      if (parts.length >= 2) {
        return parts
          .slice(0, MAX_WORKER_AI_DRAFTS)
          .map((p) => `${p} ||CTX|| ${before}`);
      }
    }
  }

  // Case 3: Inline numbered items on one line: "Create tasks 1) Fix bug 2) Write tests"
  const inlineNumbered = normalized.split(/(?=\b\d+[.)]\s+)/).filter((p) => /^\d+[.)]\s+/.test(p));
  if (inlineNumbered.length >= 2) {
    const prefixEnd = normalized.indexOf(inlineNumbered[0]!);
    const headerContext = prefixEnd > 0 ? normalized.slice(0, prefixEnd).trim() : "";
    return inlineNumbered.slice(0, MAX_WORKER_AI_DRAFTS).map((p) => {
      const cleanItem = p.replace(/^\d+[.)]\s+/, "").trim();
      return headerContext ? `${cleanItem} ||CTX|| ${headerContext}` : cleanItem;
    });
  }

  return [normalized];
}

/**
 * Parses one or more self-scoped `WorkerCreateTaskDraft` objects from a worker's prompt.
 */
export function parseWorkerTaskDraftsFromPrompt(
  rawMessage: string,
  opts: {
    todayCairoYmd: string;
    projects: readonly WorkerAiProjectOption[];
    defaultDepartment?: string;
  },
): WorkerCreateTaskDraft[] {
  const message = String(rawMessage || "").trim();
  if (!message) return [];

  const candidates = splitCandidateTasks(message);
  const drafts: WorkerCreateTaskDraft[] = [];

  for (const rawCandidate of candidates) {
    if (drafts.length >= MAX_WORKER_AI_DRAFTS) break;

    const [itemPart, sharedCtx = ""] = rawCandidate.split(" ||CTX|| ");
    const combinedForMeta = `${itemPart} ${sharedCtx}`.trim();

    const { cleaned: withoutSubtasks, subtasks } = extractInlineSubtasks(itemPart!);
    const matchedProject =
      matchProjectFromText(itemPart!, opts.projects) ??
      (sharedCtx ? matchProjectFromText(sharedCtx, opts.projects) : null);

    const priority =
      parseTaskPriorityFromText(itemPart!) !== "medium"
        ? parseTaskPriorityFromText(itemPart!)
        : parseTaskPriorityFromText(sharedCtx);

    const dueParsed =
      parseCairoDueDateFromText(itemPart!, opts.todayCairoYmd).dueDate ??
      (sharedCtx ? parseCairoDueDateFromText(sharedCtx, opts.todayCairoYmd).dueDate : null);

    const title = cleanSingleTaskTitle(withoutSubtasks, matchedProject);
    if (!title || title.length < 2) continue;

    // Build concise clean description preserving original intent without boilerplate noise
    const description =
      subtasks.length > 0
        ? `${title} (${subtasks.length} checklist steps)`
        : combinedForMeta.length > title.length + 12
          ? itemPart!.trim().slice(0, 400)
          : "";

    drafts.push({
      kind: "create_task",
      title,
      description,
      priority,
      status: "assigned",
      dueDate: dueParsed,
      projectId: matchedProject?.id ?? null,
      projectName: matchedProject?.name ?? null,
      department: opts.defaultDepartment || "general",
      subtasks,
    });
  }

  return drafts;
}
