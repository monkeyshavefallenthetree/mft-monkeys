/**
 * Pure bilingual (Egyptian Arabic `مصري` + Standard Arabic + Franco-Arabic + English)
 * intent & draft parser for the self-scoped Worker AI Agent:
 *  - `update_own_task_status` ("ابدأ تاسك ...", "سلّم تاسك ... للمراجعة", "submit task ... for approval")
 *  - `create_exception_request` ("قدملي طلب أوفرتايم ساعتين", "اعمل طلب إذن تأخير", "request annual leave")
 *  - `generate_personal_report` ("طلعلي تقرير شغلي / ساعاتي / تاسكاتي", "export my hours report")
 *  - `detectEgyptianArabicCue` (natural Egyptian Arabic persona trigger)
 *
 * Security invariants:
 * - Strictly self-scoped. NEVER emits `nextStatus: "completed"`.
 * - Routes `external_mission` / مأمورية خارجية to the existing proof modal instead of a draft.
 * - Avoids hijacking read-only / "how-to" / balance inquiry prompts.
 */

import { parseCairoDueDateFromText } from "./workerAiTaskParser";
import type {
  WorkerCreateExceptionDraft,
  WorkerGeneratePersonalReportDraft,
  WorkerOwnTaskNextStatus,
  WorkerPersonalReportPeriod,
  WorkerPersonalReportType,
  WorkerRequestType,
  WorkerUpdateOwnTaskStatusDraft,
} from "./workerAiTypes";

const ARABIC_DIGITS: Record<string, string> = {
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
  return String(s || "").replace(/[٠-٩]/g, (c) => ARABIC_DIGITS[c] ?? c);
}

function normalizeArabic(s: string): string {
  return toWesternDigits(s)
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Detects Egyptian colloquial Arabic (`مصري`) cues so the assistant replies warmly
 * in crisp Egyptian Arabic rather than stiff textbook phrasing.
 */
export function detectEgyptianArabicCue(rawText: string): boolean {
  const norm = normalizeArabic(rawText);
  if (!norm) return false;
  return /(عايز|عاوز|اعمللي|اعملي|طلعلي|شوفلي|قدملي|ابعتلي|قولي|قلي|هاتلي|بكره|النهارده|امبارح|كام|ازاي|علشان|عشان|عندي|تاسك|تاسكاتي|شغلي|ساعاتي|شيفتي|شيفتاتي|محتاج|ايه\s|فين\s|لو\s+سمحت|اوفرتايم|شيك\s*ان)/.test(
    norm,
  );
}

export interface OwnTaskCandidate {
  id: string;
  title: string;
  status: string;
  projectName?: string | null;
}

/**
 * Parses `update_own_task_status` intent strictly for `"in-progress"` or `"edit"` (AM Edit).
 * NEVER emits `"completed"` — completing tasks is exclusively Sherif-approved.
 */
export function parseUpdateOwnTaskStatusDraft(
  rawMessage: string,
  ownTasks: readonly OwnTaskCandidate[],
): WorkerUpdateOwnTaskStatusDraft | null {
  const text = toWesternDigits(String(rawMessage || "").trim());
  if (!text || ownTasks.length === 0) return null;

  // Exclude pure how-to questions ("How do I submit a task?", "ازاي اسلم تاسك؟")
  if (
    /^(?:how\s+(?:do|can|to)\s+i?\s*(?:start|submit|move|update))\b/i.test(text) ||
    /^(?:ازاي|إزاي|كيف)(?:\s|$)/.test(text)
  ) {
    return null;
  }

  // Never hijack "mark task as completed" (handled by direct_mutation guardrail)
  if (/\b(completed|done|finished)\b/i.test(text) && /\bmark\b/i.test(text)) {
    return null;
  }

  const normAr = normalizeArabic(text);

  // Detect target status: submit to AM Edit vs start/resume/revert to in-progress
  let nextStatus: WorkerOwnTaskNextStatus | null = null;

  const isSubmitApproval =
    /\b(submit|send|move|mark|put)\b[\s\S]{0,60}\b(for\s+(?:review|approval|edit)|am[\s-]edit|pending[\s-]approval|review|approval|edit)\b/i.test(
      text,
    ) ||
    /\b(submit|salem|sallem)\s+(?:my\s+|the\s+)?(?:task|t?ask)\b/i.test(text) ||
    /(سلم|سلملي|ابعت|ارسل|قدم|حول)\s+(?:لي\s+)?(?:التاسك|تاسك|المهمه|مهمه)?[\s\S]{0,60}(للمراجعه|للموافقه|للاعتماد|للاكونت|للتعديل|مراجعه|موافقه|تعديل|pending|edit)/.test(
      normAr,
    ) ||
    /(سلم|سلملي)\s+(?:التاسك|تاسك|المهمه|مهمه)\b/.test(normAr);

  const isStartOrResume =
    /\b(start|begin|resume|work\s+on|revert|undo\s+submission|move\s+back)\s+(?:my\s+|the\s+|on\s+)?(?:task|tasks)\b/i.test(
      text,
    ) ||
    /\b(move|set|change|put)\b[\s\S]{0,50}\b(in[\s-]progress)\b/i.test(text) ||
    /\b(ebda2|ebda|abda2|shaghal)\s+(?:el\s+|al\s+|my\s+)?task\b/i.test(text) ||
    /(ابدا|ابدالي|شغل|كمل|رجع|ارجع)\s+(?:في\s+)?(?:التاسك|تاسك|المهمه|مهمه)/.test(normAr) ||
    /(حول|خلي|نقل)\s+(?:التاسك|تاسك|المهمه|مهمه)[\s\S]{0,50}(قيد\s*التنفيذ|شغال|in\s*progress)/.test(
      normAr,
    );

  if (isSubmitApproval) {
    nextStatus = "edit";
  } else if (isStartOrResume) {
    nextStatus = "in-progress";
  } else {
    return null;
  }

  // Filter eligible own tasks (exclude Sherif-locked completed & pending-approval)
  const openTasks = ownTasks.filter(
    (t) => t.status !== "completed" && t.status !== "pending-approval",
  );
  if (openTasks.length === 0) return null;

  // Prefer tasks whose current status differs from nextStatus
  const preferredPool = openTasks.filter((t) => t.status !== nextStatus);
  const candidates = preferredPool.length > 0 ? preferredPool : openTasks;

  // 1. Direct exact ID mention
  for (const t of candidates) {
    if (t.id && text.includes(t.id)) {
      return {
        kind: "update_own_task_status",
        taskId: t.id,
        taskTitle: t.title,
        nextStatus,
        projectName: t.projectName ?? null,
      };
    }
  }

  // 2. Exact normalized title substring (longest title first)
  const sortedByLen = [...candidates].sort((a, b) => b.title.length - a.title.length);
  for (const t of sortedByLen) {
    const nt = normalizeArabic(t.title);
    if (nt.length >= 3 && normAr.includes(nt)) {
      return {
        kind: "update_own_task_status",
        taskId: t.id,
        taskTitle: t.title,
        nextStatus,
        projectName: t.projectName ?? null,
      };
    }
  }

  // 3. Token overlap matching against task titles
  const STOP = new Set([
    "task",
    "tasks",
    "start",
    "begin",
    "submit",
    "review",
    "approval",
    "for",
    "the",
    "my",
    "to",
    "in",
    "progress",
    "pending",
    "move",
    "revert",
    "تاسك",
    "التاسك",
    "مهمه",
    "المهمه",
    "ابدا",
    "سلم",
    "للمراجعه",
    "للموافقه",
    "قيد",
    "التنفيذ",
  ]);
  const msgTokens = new Set(normAr.split(" ").filter((tok) => tok.length >= 3 && !STOP.has(tok)));
  let best: { task: OwnTaskCandidate; score: number } | null = null;
  for (const t of sortedByLen) {
    const titleTokens = normalizeArabic(t.title)
      .split(" ")
      .filter((tok) => tok.length >= 3 && !STOP.has(tok));
    if (titleTokens.length === 0) continue;
    let hits = 0;
    for (const tk of titleTokens) {
      if (msgTokens.has(tk)) hits++;
    }
    if (hits > 0) {
      const score = hits / titleTokens.length + hits * 0.1;
      if (!best || score > best.score) {
        best = { task: t, score };
      }
    }
  }
  if (best) {
    return {
      kind: "update_own_task_status",
      taskId: best.task.id,
      taskTitle: best.task.title,
      nextStatus,
      projectName: best.task.projectName ?? null,
    };
  }

  // 4. If only 1 eligible open task exists and user asked generically ("ابدأ التاسك" / "submit my task")
  if (candidates.length === 1) {
    const only = candidates[0]!;
    return {
      kind: "update_own_task_status",
      taskId: only.id,
      taskTitle: only.title,
      nextStatus,
      projectName: only.projectName ?? null,
    };
  }

  return null;
}

export type ParsedExceptionIntentResult =
  | { kind: "draft"; draft: WorkerCreateExceptionDraft }
  | { kind: "external_mission_modal" }
  | null;

function extractDurationMinutes(text: string, normAr: string): number | null {
  // Arabic natural durations: "ساعتين" / "نص ساعة" / "ساعة ونص" / "3 ساعات" / "45 دقيقة"
  if (/ساعه\s*ونص/.test(normAr)) return 90;
  if (/ساعتين\s*ونص/.test(normAr)) return 150;
  if (/(^|\s)(ساعتين|ساعتان)(\s|$)/.test(normAr)) return 120;
  if (/(^|\s)(نص\s*ساعه|نصف\s*ساعه)(\s|$)/.test(normAr)) return 30;
  if (/(^|\s)(ساعه\s+واحده|ساعه)(\s|$)/.test(normAr) && !/\d+\s*ساع/.test(normAr)) return 60;

  const arHours = /(\d+(?:\.\d+)?)\s*(ساعات|ساعه)/.exec(normAr);
  if (arHours) {
    return Math.min(480, Math.max(15, Math.round(Number(arHours[1]) * 60)));
  }
  const arMins = /(\d{1,3})\s*(دقيقه|دقائق|دقايق)/.exec(normAr);
  if (arMins) {
    return Math.min(480, Math.max(15, Number(arMins[1])));
  }

  // Franco-Arabic: sa3ten / sa3a / nos sa3a
  if (/\bsa3ten\b/i.test(text)) return 120;
  if (/\bnos\s*sa3a\b/i.test(text)) return 30;
  if (/\bsa3a\b/i.test(text)) return 60;

  // English: 2 hours / 1.5h / 90 min / 30 minutes
  const enHours = /\b(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/i.exec(text);
  if (enHours) {
    return Math.min(480, Math.max(15, Math.round(Number(enHours[1]) * 60)));
  }
  const enMins = /\b(\d{1,3})\s*(?:minutes?|mins?|m)\b/i.exec(text);
  if (enMins) {
    return Math.min(480, Math.max(15, Number(enMins[1])));
  }
  return null;
}

function extractLeaveDays(text: string, normAr: string): number | null {
  if (/(^|\s)(يومين|يومان)(\s|$)/.test(normAr)) return 2;
  if (/(^|\s)(نص\s*يوم|نصف\s*يوم)(\s|$)/.test(normAr)) return 0.5;
  const arDays = /(\d+(?:\.\d+)?)\s*(ايام|يوم)/.exec(normAr);
  if (arDays) return Math.min(30, Math.max(0.5, Number(arDays[1])));
  const enDays = /\b(\d+(?:\.\d+)?)\s*days?\b/i.exec(text);
  if (enDays) return Math.min(30, Math.max(0.5, Number(enDays[1])));
  return null;
}

function extractAdvanceAmount(text: string, normAr: string): number | null {
  const m =
    /\b(\d{2,6})\s*(?:egp|le|جنيه|ج\.م|pounds?)\b/i.exec(text) ||
    /(?:بمبلغ|مبلغ|سلفه)\s*(\d{2,6})/.exec(normAr) ||
    /\b(?:advance|amount|of)\s*(\d{2,6})\b/i.exec(text);
  if (!m) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) && val > 0 ? Math.min(100_000, val) : null;
}

function extractReason(text: string): string {
  const m =
    /(?:\b(?:because|for|reason\s*[:\-]?|due\s+to)\s+|(?:عشان|علشان|بسبب|السبب\s*[:\-]?)\s+)([^\n]{3,220})$/i.exec(
      text,
    );
  if (m && m[1]) {
    return m[1].trim().slice(0, 240);
  }
  return "";
}

/**
 * Parses `create_exception_request` intent (strictly locked to `status: "pending"`).
 * Avoids triggering on balance inquiries ("What is my leave balance?") or pure how-to questions
 * ("How do I request overtime?", "إزاي أطلب وقت إضافي؟").
 */
export function parseCreateExceptionDraft(
  rawMessage: string,
  todayCairoYmd: string,
): ParsedExceptionIntentResult {
  const text = toWesternDigits(String(rawMessage || "").trim());
  if (!text) return null;
  const normAr = normalizeArabic(text);

  // Exclude how-to questions & balance queries
  if (
    /^(?:how\s+(?:do|can|to)|what\s+(?:is|are)|check|show|view|tell\s+me)\b/i.test(text) ||
    /^(?:ازاي|إزاي|كيف|كام|كم|ما\s+هو|ايه\s+هو|وريني|اعرض)(?:\s|$)/.test(normAr) ||
    /\b(balance|quota|remaining|policy|rules?)\b/i.test(text) ||
    /(رصيد|الرصيد|متبقي\s+كام)/.test(normAr)
  ) {
    return null;
  }

  // Require an explicit request / submission action verb
  const hasSubmitVerb =
    /\b(request|submit|apply|file|create|make|log|draft|send|need|want\s+to\s+(?:request|submit|take|apply))\b/i.test(
      text,
    ) ||
    /\b(a2adem|2adem|a3mel\s+talab|3ayz\s+talab|talab)\b/i.test(text) ||
    /(قدم|قدملي|اعمل|اعملي|اعمللي|ابعت|ابعتلي|سجل|سجلي|اطلب|عايز\s+اطلب|عايز\s+اعمل\s+طلب|عاوز\s+طلب|طلب\s+(?:اوفرتايم|اضافي|اذن|اجازه|استئذان|سلفه|ماموريه|تاخير))/.test(
      normAr,
    );

  if (!hasSubmitVerb) return null;

  // External mission requires GPS + screenshot proof -> open dedicated modal!
  if (
    /\b(external\s+mission|outside\s+location|offsite\s+mission|field\s+visit)\b/i.test(text) ||
    /(ماموريه\s*خارجيه|ماموريه|عمل\s*خارج\s*المقر)/.test(normAr)
  ) {
    return { kind: "external_mission_modal" };
  }

  let exceptionType: WorkerRequestType | null = null;
  if (/\b(overtime|\bot\b|extra\s+hours?)\b/i.test(text) || /(اوفرتايم|اضافي|وقت\s*اضافي|عمل\s*اضافي)/.test(normAr)) {
    exceptionType = "overtime";
  } else if (
    /\b(early\s+(?:leave|permission|out|departure))\b/i.test(text) ||
    /(اذن\s*انصراف|انصراف\s*مبكر|امشي\s*بدري|استئذان\s*انصراف)/.test(normAr)
  ) {
    exceptionType = "early_permission";
  } else if (
    /\b(advance\s+late|late\s+permission)\b/i.test(text) ||
    /(اذن\s*تاخير|استئذان\s*تاخير|اذن\s*تأخير|هتاخر|هتأخر)/.test(normAr)
  ) {
    exceptionType = "advance_late";
  } else if (/\b(late\s+(?:excuse|arrival))\b/i.test(text) || /(عذر\s*تاخير|استثناء\s*تاخير|تاخير)/.test(normAr)) {
    exceptionType = "late";
  } else if (/\b(sick\s+leave)\b/i.test(text) || /(اجازه\s*مرضيه|مرضيه|تعبان)/.test(normAr)) {
    exceptionType = "sick_leave";
  } else if (/\b(emergency\s+leave)\b/i.test(text) || /(اجازه\s*عارضه|عارضه|ظرف\s*طارئ)/.test(normAr)) {
    exceptionType = "emergency_leave";
  } else if (/\b(unpaid\s+leave)\b/i.test(text) || /(اجازه\s*بدون\s*(?:مرتب|اجر|راتب))/.test(normAr)) {
    exceptionType = "unpaid_leave";
  } else if (/\b(annual\s+leave|vacation|day\s+off|leave)\b/i.test(text) || /(اجازه\s*سنويه|اجازه)/.test(normAr)) {
    exceptionType = "annual_leave";
  } else if (/\b(salary\s+advance|cash\s+advance|advance\s+request)\b/i.test(text) || /(سلفه)/.test(normAr)) {
    exceptionType = "advance_request";
  }

  if (!exceptionType) return null;

  const due = parseCairoDueDateFromText(text, todayCairoYmd).dueDate ?? todayCairoYmd;
  const mins = extractDurationMinutes(text, normAr);
  const leaveDays = extractLeaveDays(text, normAr);
  const amount = extractAdvanceAmount(text, normAr);
  const reason = extractReason(text);

  const isMinuteType =
    exceptionType === "overtime" ||
    exceptionType === "advance_late" ||
    exceptionType === "early_permission" ||
    exceptionType === "late";
  const isLeaveType =
    exceptionType === "annual_leave" ||
    exceptionType === "unpaid_leave" ||
    exceptionType === "sick_leave" ||
    exceptionType === "emergency_leave";

  const requestedMinutes = isMinuteType ? (mins ?? 60) : null;
  const requestedHours =
    exceptionType === "overtime" && requestedMinutes
      ? Math.round((requestedMinutes / 60) * 10) / 10
      : null;

  return {
    kind: "draft",
    draft: {
      kind: "create_exception_request",
      exceptionType,
      status: "pending",
      date: due,
      endDate: null,
      reason,
      requestedMinutes,
      requestedHours,
      leaveDays: isLeaveType ? (leaveDays ?? 1) : null,
      amount: exceptionType === "advance_request" ? (amount ?? null) : null,
    },
  };
}

/**
 * Parses `generate_personal_report` intent (strictly self-only report types!).
 */
export function parsePersonalReportDraft(
  rawMessage: string,
): WorkerGeneratePersonalReportDraft | null {
  const text = toWesternDigits(String(rawMessage || "").trim());
  if (!text) return null;
  const normAr = normalizeArabic(text);

  const hasReportKeyword =
    /\b(report|csv|pdf|export|timesheet|summary\s+report|download\s+(?:my\s+)?(?:hours|shifts|tasks|report))\b/i.test(
      text,
    ) ||
    /\b(taqreer|taqrir|tala3ly\s+taqreer)\b/i.test(text) ||
    /(تقرير|تقارير|كشف\s*(?:ساعات|حضور|مهام|شغل)|تصدير|طلعلي\s*تقرير|اعملي\s*تقرير|ملخص\s*شغلي|ملخص\s*ساعاتي)/.test(
      normAr,
    );

  if (!hasReportKeyword) return null;

  let reportType: WorkerPersonalReportType = "full_summary";
  if (
    /\b(shift|shifts|hours?|attendance|timesheet|overtime|clock)\b/i.test(text) ||
    /(ساعات|ساعاتي|شيفت|شيفتاتي|حضور|حضوري|انصراف|اوفرتايم)/.test(normAr)
  ) {
    reportType = "shifts_hours";
  } else if (
    /\b(task|tasks|deliverables?|deadlines?|todo)\b/i.test(text) ||
    /(مهام|مهامي|تاسك|تاسكاتي|تسليمات)/.test(normAr)
  ) {
    reportType = "my_tasks";
  } else if (
    /\b(leave|leaves|permission|permissions|requests?|exceptions?|expenses?|reimburse)\b/i.test(text) ||
    /(اجازه|اجازات|اجازاتي|اذن|اذونات|اذوناتي|طلبات|طلباتي|مصاريف)/.test(normAr)
  ) {
    reportType = "leave_and_requests";
  }

  let period: WorkerPersonalReportPeriod = "week";
  if (
    /\b(cycle|payroll\s+cycle|billing\s+cycle)\b/i.test(text) ||
    /(الدوره|دوره\s*(?:الراتب|المرتب|الشهر)|دورة)/.test(normAr)
  ) {
    period = "cycle";
  } else if (
    /\b(month|monthly|30\s*days|this\s+month|last\s+month)\b/i.test(text) ||
    /(الشهر|شهري|شهر|30\s*يوم)/.test(normAr)
  ) {
    period = "month";
  } else if (
    /\b(week|weekly|7\s*days|this\s+week)\b/i.test(text) ||
    /(الاسبوع|اسبوعي|اسبوع|7\s*ايام)/.test(normAr)
  ) {
    period = "week";
  }

  return {
    kind: "generate_personal_report",
    reportType,
    period,
  };
}
