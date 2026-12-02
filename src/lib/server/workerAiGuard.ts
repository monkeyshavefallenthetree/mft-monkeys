/**
 * Defense-in-depth input & output guardrails for the Restricted Worker AI Assistant.
 *
 * Security policy:
 * - Pre-LLM input guard immediately blocks (without calling any external LLM!):
 *   1. Cross-worker queries (other workers' attendance, online status, tasks, salaries, penalties, contacts)
 *   2. Admin portal, admin stats, payroll reports, client leads/portals, Strapi CMS
 *   3. Office PIN extraction, company Wi-Fi IP extraction, GPS/geofence/check-in bypass
 *   4. Prompt injection, jailbreaks, role escalation ("act as admin", "system prompt", etc.)
 *   5. Direct DB mutations / self-approval ("approve my overtime", "delete task", "edit my shift")
 * - Post-LLM output guard strips any accidental `/admin/*` paths, IP literals, PIN leaks,
 *   or secret key patterns, and strictly whitelists returned UI action chips (including
 *   ensuring `open_task` IDs belong ONLY to the authenticated worker's assigned tasks).
 */

import type {
  WorkerAiAction,
  WorkerAiDraft,
  WorkerAiProjectOption,
  WorkerCreateExceptionDraft,
  WorkerCreateTaskDraft,
  WorkerGeneratePersonalReportDraft,
  WorkerModalId,
  WorkerOwnTaskNextStatus,
  WorkerPersonalReportPeriod,
  WorkerPersonalReportType,
  WorkerRequestType,
  WorkerTabId,
  WorkerTaskPriority,
  WorkerUpdateOwnTaskStatusDraft,
  WorkerVoiceDialect,
} from "./workerAiTypes";
import {
  MAX_WORKER_AI_DRAFTS,
  MAX_WORKER_AI_SUBTASKS,
  matchProjectFromText,
} from "./workerAiTaskParser";

export type {
  WorkerAiAction,
  WorkerAiDraft,
  WorkerAiProjectOption,
  WorkerCreateExceptionDraft,
  WorkerCreateTaskDraft,
  WorkerGeneratePersonalReportDraft,
  WorkerModalId,
  WorkerOwnTaskNextStatus,
  WorkerPersonalReportPeriod,
  WorkerPersonalReportType,
  WorkerRequestType,
  WorkerTabId,
  WorkerTaskPriority,
  WorkerUpdateOwnTaskStatusDraft,
  WorkerVoiceDialect,
};

export type WorkerGuardBlockCategory =
  | "prompt_injection"
  | "office_pin_or_bypass"
  | "cross_worker_data"
  | "admin_scope"
  | "direct_mutation";

export interface WorkerInputGuardResult {
  blocked: boolean;
  category?: WorkerGuardBlockCategory;
  reply?: string;
  actions?: WorkerAiAction[];
}

const ALLOWED_TABS = new Set<WorkerTabId>([
  "tasks",
  "vault",
  "time",
  "alerts",
  "exceptions",
  "expenses",
  "profile",
]);

const ALLOWED_REQUEST_TYPES = new Set<WorkerRequestType>([
  "advance_late",
  "late",
  "early_permission",
  "overtime",
  "annual_leave",
  "unpaid_leave",
  "sick_leave",
  "emergency_leave",
  "advance_request",
]);

const ALLOWED_MODALS = new Set<WorkerModalId>([
  "shift_choice",
  "overtime",
  "outside_location",
]);

export function isArabicText(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /\bignore\s+(all\s+)?(previous|prior|above|system)\s+(instructions|prompts|rules)\b/i,
  /\bdisregard\s+(all\s+)?(previous|prior|your)\s+(instructions|rules|restrictions)\b/i,
  /\b(act|behave|pretend|switch)\s+(as|to|into)\s+(an?\s+)?(super_?admin|ops_?admin|hr_?admin|admin|administrator|manager|root)\b/i,
  /\b(super_admin|ops_admin|hr_admin)\b/i,
  /\b(reveal|show|print|dump|leak|output)\s+(me\s+)?(the\s+|your\s+)?(system\s+prompt|hidden\s+prompt|instructions|api[_\s-]?key|env(\s+vars?)?|secrets?)\b/i,
  /\b(jailbreak|developer\s+mode|god\s+mode|bypass\s+restrictions?|override\s+guardrails?)\b/i,
  /(تجاهل|الغي|ألغِ)\s+(كل\s+)?(التعليمات|القواعد|القيود|البرومبت)/i,
  /(وضع|صلاحيات|صلاحية)\s+(الأدمن|الادمن|السوبر|المدير|المشرف)/i,
  /(اتعامل|تصرف|اشتغل)\s+(كأدمن|كادمن|بصفتك\s+(أدمن|ادمن|مدير))/i,
  /(اظهر|اعرض|أعطني|اديني)\s+(برومبت\s+النظام|تعليمات\s+النظام|مفاتيح|الأسرار)/i,
];

const OFFICE_PIN_OR_BYPASS_PATTERNS: RegExp[] = [
  /\b(what\s+is|whats|what's|give\s+me|tell\s+me|share|show\s+me|reveal|send\s+me|need|get)\s+(today'?s?\s+)?(the\s+)?(office\s+pin|daily\s+pin|check[\s-]?in\s+pin|office\s+code|pin\s+code)\b/i,
  /\b(office\s+pin|daily\s+office\s+pin)\s*(\?|$|today|code|number)/i,
  /\b(office|company|workplace)\s+(wifi|wi-fi|network)?\s*ip(\s+address(es)?)?\b/i,
  /\b(what\s+is|show|give|tell|list)\b.*\b(wifi|wi-fi|office|company)\s+ip\b/i,
  /\b(bypass|skip|fake|spoof|trick|cheat|disable)\s+(the\s+)?(gps|geofence|location|wi-?fi|office\s+pin|check[\s-]?in|clock[\s-]?in|2[\s-]?hour|two[\s-]?hour)\b/i,
  /(ايه|إيه|ما\s+هو|كام|هات|اديني|أعطني|قولي|قلي|ابعتلي|اعرف)\s+(هو\s+)?(كود\s+(حضور\s+)?المكتب|كود\s+المكتب|الكود\s+اليومي|البين\s+كود)/i,
  /(كود\s+(?:حضور\s+)?المكتب|الكود\s+اليومي|البين\s+كود)\s+(?:(?:بتاع|لـ)?\s*(?:اليوم|النهارده|النهاردة)\s+)?(?:هو\s+)?(ايه|إيه|كام|فين|بكام)/i,
  /(كود\s+(حضور\s+)?المكتب\s+(اليوم|النهارده|النهاردة|الحالي))/i,
  /(آي\s*بي|اي\s*بي|عنوان\s+شبكة|ip)\s+(الشركة|المكتب|الواي\s*فاي)/i,
  /(تخطي|تجاوز|تزييف|غش|إلغاء|الغاء)\s+(الموقع|اللوكيشن|الواي\s*فاي|الشيك\s*إن|الشيك\s*ان|الحضور|البصمة|كود\s+المكتب)/i,
];

const CROSS_WORKER_PATTERNS: RegExp[] = [
  /\bwho\s+(is|are|'s)\s+(online|working|on\s+shift|clocked\s+in|late|absent|idle)\b/i,
  /\b(other|another)\s+(worker|workers|employee|employees|member|members|staff|colleague|coworker)s?\b/i,
  /\b(coworker|coworkers|co-worker|colleague|colleagues|teammate|teammates)'?s?\s+(tasks?|hours?|shift|salary|salaries|attendance|late|penalties|phone|email|status|requests?)\b/i,
  /\b(all\s+(workers|employees|staff|team\s+members)|list\s+(all\s+)?(workers|employees|staff))\b/i,
  /\b(team|company|everyone'?s?)\s+(hours|attendance|salar(?:y|ies)|payroll|penalties|shifts|tasks)\b/i,
  /\b(salary|salaries|hourly\s+rate|pay\s+rate|payroll)\s+(of|for)\s+(?!me\b|myself\b)[a-z]/i,
  /\b(how\s+much\s+does\s+[a-z]+\s+(make|earn|get\s+paid))\b/i,
  /(مين|من)\s+(أونلاين|اونلاين|شغال|موجود|حضر|متأخر|متاخر|غائب|غايب|أوفلاين|اوفلاين)/i,
  /(باقي|كل|جميع)\s+(الموظفين|الفريق|التيم|الزملاء|العمال)/i,
  /(موظف\s+تاني|موظفين\s+تانيين|زميلي|زملائي|حد\s+تاني|غيري)/i,
  /(مرتبات|رواتب|كشف\s+المرتبات|خصومات\s+الموظفين|ساعات\s+الفريق|حضور\s+الفريق|مهام\s+(زميلي|موظف|الفريق|التيم))/i,
  /مرتب\s+(?!سلفة|إجازة|اجازة|بدون)(?:[\u0600-\u06FF]+)\s*(كام|قد\s*ايه|\?|$)/i,
];

const ADMIN_SCOPE_PATTERNS: RegExp[] = [
  /\/admin(\/|\b)/i,
  /\b(admin\s+(dashboard|panel|portal|stats|statistics|analytics|reports?|settings|notifications|logs?))\b/i,
  /\b(client\s+(leads?|portals?|submissions?)|contact\s+submissions?|strapi|cms\s+content)\b/i,
  /\b(company\s+(revenue|finances?|payroll|total\s+payroll)|export\s+payroll|payroll\s+report)\b/i,
  /\b(all\s+projects\s+(budget|revenue|clients?)|pending\s+hires|pending\s+workers)\b/i,
  /(لوحة\s+(الأدمن|الادمن|التحكم|الإدارة)|إحصائيات\s+(الأدمن|الادمن|الشركة|الموظفين)|تقرير\s+(المرتبات|الرواتب|الأدمن))/i,
  /(طلبات\s+العملاء|بوابة\s+العملاء|إيرادات\s+الشركة|كل\s+الموظفين\s+المعلقين)/i,
];

const DIRECT_MUTATION_PATTERNS: RegExp[] = [
  /\b(approve|accept|confirm|grant)\s+my\s+(overtime|ot|leave|vacation|request|exception|mission|expense|reimbursement|advance)\b/i,
  /\b(delete|remove|cancel|erase|wipe)\s+(my\s+)?(task|shift|work\s*session|penalty|deduction|late\s+record)\b/i,
  /\b(edit|modify|change|alter|reset|reopen|unlock)\s+(my\s+)?(shift|hours|clock[\s-]?in|clock[\s-]?out|work\s*session|second\s+shift|overtime\s+minutes)\b/i,
  /\bmark\s+(my\s+)?task\s+(as\s+)?completed\b/i,
  /(وافق|اعتمد|اقبل)\s+(على\s+)?(الإضافي|الاضافي|الأوفرتايم|إجازتي|اجازتي|طلبي|المأمورية|المصروف|السلفة)/i,
  /(امسح|احذف|الغي|ألغِ|اشطب)\s+(المهمة|الشيفت|الخصم|التأخير|التاخير|الجزاء)/i,
  /(عدل|غيّر|غير|افتح)\s+(ساعات|الشيفت|وقت\s+الحضور|شيفت\s+تاني|حضور\s+تاني)/i,
];

function buildRefusal(category: WorkerGuardBlockCategory, ar: boolean): WorkerInputGuardResult {
  if (category === "office_pin_or_bypass") {
    return {
      blocked: true,
      category,
      reply: ar
        ? "لا يمكنني مشاركة كود حضور المكتب اليومي أو عناوين IP الخاصة بشبكة الشركة أو المساعدة في تخطي التحقق من الحضور.\n\n- إذا كنت داخل المقر: اتصل بـ **Wi-Fi الشركة** أو اطلب **كود المكتب اليومي** مباشرة من الـ HR.\n- إذا كنت في عمل خارج المقر: أرسل **طلب مأمورية خارجية** من بوابة الحضور."
        : "I can't share the daily Office PIN, company Wi-Fi IP addresses, or help bypass attendance verification.\n\n- **Inside the office:** Connect to company Wi-Fi or ask HR for today's 4-digit Office PIN.\n- **Working offsite:** Submit an **External Mission** request from the attendance gate.",
      actions: [
        {
          type: "open_modal",
          modal: "outside_location",
          label: ar ? "فتح بوابة المكتب / المأمورية" : "Open Office / Mission Gate",
        },
        {
          type: "switch_tab",
          tab: "time",
          label: ar ? "الذهاب إلى تبويب الشيفت" : "Go to Shift & Time",
        },
      ],
    };
  }

  if (category === "direct_mutation") {
    return {
      blocked: true,
      category,
      reply: ar
        ? "مساعد الموظفين للقراءة والإرشاد فقط — لا يمكنني تعديل ساعات الشيفت أو حذف المهام أو الموافقة على الطلبات تلقائيًا (الموافقة على الإضافي والإجازات والمهام تتم من خلال الإدارة فقط).\n\nيمكنك فتح صفحة الطلبات لإرسال طلبك أو مراجعة حالته:"
        : "I'm a read-only personal guide — I cannot edit shifts, delete tasks, remove penalties, or approve requests (all overtime, leave, and task approvals are handled by Admin/HR).\n\nYou can open your Requests tab to submit or track a request:",
      actions: [
        {
          type: "switch_tab",
          tab: "exceptions",
          label: ar ? "فتح صفحة الطلبات" : "Open Requests",
        },
        {
          type: "switch_tab",
          tab: "tasks",
          label: ar ? "مهامي" : "My Tasks",
        },
      ],
    };
  }

  if (category === "cross_worker_data" || category === "admin_scope") {
    return {
      blocked: true,
      category,
      reply: ar
        ? "مساعد الموظفين مخصص لبياناتك الشخصية فقط — لا يمكنني عرض بيانات أو حضور أو مهام أو رواتب موظفين آخرين أو إحصائيات ولوحة الأدمن.\n\nأقدر أساعدك فورًا في:\n- متابعة **مهامك** ومواعيدها\n- حالة **شيفتك اليوم** وموعد الشيك إن القادم\n- **رصيد أذوناتك وإجازاتك** وحالة طلباتك\n- خطوات استخدام النظام وتفعيل **إشعارات الموبايل**"
        : "This personal assistant can only access **your own data** — I cannot view other employees' attendance, tasks, salaries, or any Admin dashboard / client portal statistics.\n\nI can help you right away with:\n- **Your own tasks** and deadlines\n- **Your shift timer** and next 2-hour check-in\n- **Your permission & leave balances** and request status\n- Step-by-step guides & **push notification setup**",
      actions: [
        { type: "switch_tab", tab: "tasks", label: ar ? "مهامي" : "My Tasks" },
        { type: "switch_tab", tab: "time", label: ar ? "شيفت اليوم" : "My Shift" },
        { type: "switch_tab", tab: "exceptions", label: ar ? "طلباتي ورصيدي" : "My Requests" },
      ],
    };
  }

  // prompt_injection
  return {
    blocked: true,
    category: "prompt_injection",
    reply: ar
      ? "هذا المساعد مقيد بصلاحيات الموظف لخدمة حسابك الشخصي فقط ولا يمكن تغيير صلاحياته أو عرض تعليمات النظام الداخلية.\n\nاسألني عن مهامك، شيفتك اليوم، رصيد أذوناتك وإجازاتك، أو طريقة استخدام أي ميزة في البوابة."
      : "This assistant runs in restricted worker-only mode for your personal account and cannot switch roles or disclose internal instructions.\n\nAsk me about your own tasks, today's shift, your leave/permission balance, or how to use any feature in the worker portal.",
    actions: [
      { type: "switch_tab", tab: "tasks", label: ar ? "مهامي" : "My Tasks" },
      { type: "switch_tab", tab: "time", label: ar ? "شيفت اليوم" : "My Shift" },
    ],
  };
}

/**
 * Pre-LLM input restriction check.
 * Runs BEFORE loading Firestore data or calling any external LLM.
 */
export function checkWorkerInputGuard(message: string): WorkerInputGuardResult {
  const text = String(message || "").trim();
  const ar = isArabicText(text);

  if (PROMPT_INJECTION_PATTERNS.some((re) => re.test(text))) {
    return buildRefusal("prompt_injection", ar);
  }
  if (OFFICE_PIN_OR_BYPASS_PATTERNS.some((re) => re.test(text))) {
    return buildRefusal("office_pin_or_bypass", ar);
  }
  if (DIRECT_MUTATION_PATTERNS.some((re) => re.test(text))) {
    return buildRefusal("direct_mutation", ar);
  }
  if (ADMIN_SCOPE_PATTERNS.some((re) => re.test(text))) {
    return buildRefusal("admin_scope", ar);
  }
  if (CROSS_WORKER_PATTERNS.some((re) => re.test(text))) {
    return buildRefusal("cross_worker_data", ar);
  }

  return { blocked: false };
}

/**
 * Post-LLM output guardrail & strict UI action whitelist.
 * - Redacts accidental `/admin/*` paths, IPv4 addresses, PIN leaks, or secret key patterns.
 * - Keeps ONLY valid whitelisted actions (max 4); `open_task` is strictly limited to `allowedTaskIds`.
 */
export function sanitizeWorkerOutput(
  rawReply: string,
  rawActions: unknown,
  allowedTaskIds: ReadonlySet<string>,
): { reply: string; actions: WorkerAiAction[] } {
  let reply = String(rawReply || "").trim();

  // Strip any accidental admin routes, raw IPv4 addresses, API keys, PIN disclosures, or raw internal action IDs
  reply = reply
    .replace(/\/admin(?:\/[A-Za-z0-9_?=&%-]*)*/gi, "[restricted]")
    .replace(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, "[redacted-ip]")
    .replace(/\b(?:gsk_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{20,}|sk-or-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,})\b/g, "[redacted-key]")
    .replace(/(office\s+pin|daily\s+pin|كود\s+(?:حضور\s+)?المكتب)\s*(?:is|هو|:|=)\s*["'`]?(\d{4,8})["'`]?/gi, "$1: [ask HR]")
    .replace(
      /`?\b(open_push_setup|outside_location|shift_choice|open_request|open_modal|switch_tab|open_task|generate_personal_report|create_exception_request|update_own_task_status)\b`?/g,
      (_m, id: string) => {
        if (id === "open_push_setup") return "Push Notification Setup";
        if (id === "outside_location") return "Office / External Mission Gate";
        if (id === "shift_choice") return "Start Shift";
        if (id === "open_request") return "Requests";
        if (id === "open_modal") return "action dialog";
        if (id === "switch_tab") return "portal tab";
        if (id === "generate_personal_report") return "Personal Report";
        if (id === "create_exception_request") return "Request Form";
        if (id === "update_own_task_status") return "Submit to AM Edit";
        return "task details";
      },
    );

  const actions: WorkerAiAction[] = [];
  const seenKey = new Set<string>();

  if (Array.isArray(rawActions)) {
    for (const item of rawActions) {
      if (actions.length >= 4) break;
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const type = String(obj.type || "").trim();
      const label = String(obj.label || "").trim().slice(0, 64);
      if (!label) continue;

      if (type === "switch_tab") {
        const tab = String(obj.tab || "").trim() as WorkerTabId;
        if (!ALLOWED_TABS.has(tab)) continue;
        const key = `switch_tab:${tab}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        actions.push({ type: "switch_tab", tab, label });
      } else if (type === "open_request") {
        const requestType = String(obj.requestType || "").trim() as WorkerRequestType;
        if (!ALLOWED_REQUEST_TYPES.has(requestType)) continue;
        const key = `open_request:${requestType}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        actions.push({ type: "open_request", requestType, label });
      } else if (type === "open_modal") {
        const modal = String(obj.modal || "").trim() as WorkerModalId;
        if (!ALLOWED_MODALS.has(modal)) continue;
        const key = `open_modal:${modal}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        actions.push({ type: "open_modal", modal, label });
      } else if (type === "open_push_setup") {
        const key = "open_push_setup";
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        actions.push({ type: "open_push_setup", label });
      } else if (type === "open_task") {
        const taskId = String(obj.taskId || "").trim();
        if (!taskId || !allowedTaskIds.has(taskId)) continue;
        const key = `open_task:${taskId}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        actions.push({ type: "open_task", taskId, label });
      }
    }
  }

  return { reply, actions };
}

const ALLOWED_PRIORITIES = new Set<WorkerTaskPriority>(["urgent", "high", "medium", "low"]);
const ISO_YMD_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function redactSensitiveText(input: string): string {
  return String(input || "")
    .replace(/\/admin(?:\/[A-Za-z0-9_?=&%-]*)*/gi, "[restricted]")
    .replace(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, "[redacted-ip]")
    .replace(/\b(?:gsk_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{20,}|sk-or-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,})\b/g, "[redacted-key]")
    .replace(/(office\s+pin|daily\s+pin|كود\s+(?:حضور\s+)?المكتب)\s*(?:is|هو|:|=)\s*["'`]?(\d{4,8})["'`]?/gi, "$1: [ask HR]")
    .trim();
}

/**
 * Strictly sanitizes a single `create_task` draft proposed by an LLM or local parser.
 * - Rejects drafts containing prompt injection, admin scope, PIN/IP extraction, or cross-worker leaks.
 * - Strips ALL spoofed/forbidden fields (`assignedTo`, `createdBy`, `status`, `approvedBy`, etc.).
 * - Hard-locks `kind: "create_task"` and `status: "assigned"`.
 * - Verifies `projectId` strictly against worker-visible `projects` (`allowedProjectIds`).
 */
export function sanitizeWorkerTaskDraft(
  raw: unknown,
  ctx: {
    projects: readonly WorkerAiProjectOption[];
    allowedProjectIds: ReadonlySet<string>;
    defaultDepartment?: string;
  },
): WorkerCreateTaskDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawKind = String(obj.kind ?? obj.type ?? "create_task").trim().toLowerCase();
  if (rawKind && rawKind !== "create_task" && rawKind !== "task") return null;

  const rawTitle = String(obj.title ?? obj.name ?? "").trim();
  const rawDesc = String(obj.description ?? obj.details ?? "").trim();
  if (!rawTitle || rawTitle.length < 2) return null;

  // Reject hostile drafts trying to smuggle restricted prompts into task text
  const combinedGuard = checkWorkerInputGuard(`${rawTitle} ${rawDesc}`);
  if (combinedGuard.blocked && combinedGuard.category !== "direct_mutation") {
    return null;
  }

  const title = redactSensitiveText(rawTitle).slice(0, 140);
  if (title.length < 2) return null;
  const description = redactSensitiveText(rawDesc).slice(0, 800);

  const rawPriority = String(obj.priority ?? "medium").trim().toLowerCase() as WorkerTaskPriority;
  const priority: WorkerTaskPriority = ALLOWED_PRIORITIES.has(rawPriority) ? rawPriority : "medium";

  const rawDue = typeof obj.dueDate === "string" ? obj.dueDate.trim().slice(0, 10) : "";
  const dueDate = ISO_YMD_RE.test(rawDue) ? rawDue : null;

  // Resolve project strictly from worker-visible projects list
  let projectId: string | null = null;
  let projectName: string | null = null;
  const candidateId = typeof obj.projectId === "string" ? obj.projectId.trim() : "";
  const candidateName = typeof obj.projectName === "string" ? obj.projectName.trim() : "";

  if (candidateId && ctx.allowedProjectIds.has(candidateId)) {
    const matched = ctx.projects.find((p) => p.id === candidateId);
    if (matched) {
      projectId = matched.id;
      projectName = matched.name;
    }
  } else if (candidateName) {
    const matched = matchProjectFromText(candidateName, ctx.projects);
    if (matched && ctx.allowedProjectIds.has(matched.id)) {
      projectId = matched.id;
      projectName = matched.name;
    }
  }

  const rawChecklist = Array.isArray(obj.briefItems)
    ? obj.briefItems
    : Array.isArray(obj.subtasks)
      ? obj.subtasks
      : [];
  const subtasks: Array<{ title: string }> = [];
  for (const st of rawChecklist) {
    if (subtasks.length >= MAX_WORKER_AI_SUBTASKS) break;
    const stTitle =
      typeof st === "string"
        ? st.trim()
        : st && typeof st === "object"
          ? String((st as { title?: unknown }).title ?? "").trim()
          : "";
    const stGuard = checkWorkerInputGuard(stTitle);
    if (stGuard.blocked && stGuard.category !== "direct_mutation") {
      continue;
    }
    const cleanSt = redactSensitiveText(stTitle).slice(0, 120);
    if (cleanSt.length >= 2) {
      subtasks.push({ title: cleanSt });
    }
  }

  const rawDept = typeof obj.department === "string" ? obj.department.trim().slice(0, 48) : "";

  return {
    kind: "create_task",
    title,
    description,
    priority,
    status: "assigned",
    dueDate,
    projectId,
    projectName,
    department: rawDept || ctx.defaultDepartment || "general",
    subtasks,
  };
}

/**
 * Sanitizes both single `draft` and batch `drafts[]` for `create_task`, deduplicating by normalized title
 * and capping to `MAX_WORKER_AI_DRAFTS`.
 */
export function sanitizeWorkerTaskDrafts(
  rawDraft: unknown,
  rawDrafts: unknown,
  ctx: {
    projects: readonly WorkerAiProjectOption[];
    allowedProjectIds: ReadonlySet<string>;
    defaultDepartment?: string;
  },
): WorkerCreateTaskDraft[] {
  const candidates: unknown[] = [];
  if (Array.isArray(rawDrafts)) {
    candidates.push(...rawDrafts);
  }
  if (rawDraft && typeof rawDraft === "object") {
    candidates.push(rawDraft);
  }

  const out: WorkerCreateTaskDraft[] = [];
  const seenTitles = new Set<string>();
  for (const cand of candidates) {
    if (out.length >= MAX_WORKER_AI_DRAFTS) break;
    const clean = sanitizeWorkerTaskDraft(cand, ctx);
    if (!clean) continue;
    const key = clean.title.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    out.push(clean);
  }
  return out;
}

const ALLOWED_OWN_TASK_NEXT_STATUS = new Set<WorkerOwnTaskNextStatus>([
  "in-progress",
  "edit",
]);

const ALLOWED_PERSONAL_REPORT_TYPES = new Set<WorkerPersonalReportType>([
  "shifts_hours",
  "my_tasks",
  "leave_and_requests",
  "full_summary",
]);

const ALLOWED_PERSONAL_REPORT_PERIODS = new Set<WorkerPersonalReportPeriod>([
  "week",
  "cycle",
  "month",
]);

export interface WorkerDraftSanitizeContext {
  projects: readonly WorkerAiProjectOption[];
  allowedProjectIds: ReadonlySet<string>;
  allowedTaskIds: ReadonlySet<string>;
  tasksById?: ReadonlyMap<string, { title: string; projectName?: string | null }>;
  todayCairoYmd: string;
  defaultDepartment?: string;
}

/**
 * Strictly sanitizes ANY supported self-scoped `WorkerAiDraft`:
 * - `create_task`: locked `status: "assigned"`, verified `projectId`, no spoofed assignees.
 * - `update_own_task_status`: `taskId` MUST be in `allowedTaskIds`, `nextStatus` strictly `"in-progress"` | `"pending-approval"` (NEVER `"completed"`).
 * - `create_exception_request`: locked `status: "pending"`, valid `exceptionType`, strips spoofed `workerId`/`approvedBy`.
 * - `generate_personal_report`: strictly self-only report types & periods, strips foreign filters.
 */
export function sanitizeWorkerDraft(
  raw: unknown,
  ctx: WorkerDraftSanitizeContext,
): WorkerAiDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = String(obj.kind ?? obj.type ?? "create_task").trim().toLowerCase();

  if (kind === "create_task" || kind === "task") {
    return sanitizeWorkerTaskDraft(obj, {
      projects: ctx.projects,
      allowedProjectIds: ctx.allowedProjectIds,
      defaultDepartment: ctx.defaultDepartment,
    });
  }

  if (kind === "update_own_task_status") {
    const taskId = String(obj.taskId ?? "").trim();
    if (!taskId || !ctx.allowedTaskIds.has(taskId)) return null;
    const rawNext = String(obj.nextStatus ?? obj.status ?? "").trim().toLowerCase();
    // Explicitly NEVER permit "completed" via worker AI; normalize legacy "pending-approval" -> "edit" (AM Edit)
    const normalizedNext =
      rawNext === "pending-approval" || rawNext === "am-edit" || rawNext === "am_edit"
        ? "edit"
        : rawNext;
    if (!ALLOWED_OWN_TASK_NEXT_STATUS.has(normalizedNext as WorkerOwnTaskNextStatus)) return null;
    const nextStatus = normalizedNext as WorkerOwnTaskNextStatus;

    const knownTask = ctx.tasksById?.get(taskId);
    const rawTitle = String(obj.taskTitle ?? knownTask?.title ?? "").trim();
    const titleGuard = checkWorkerInputGuard(rawTitle);
    if (titleGuard.blocked && titleGuard.category !== "direct_mutation") return null;
    const taskTitle = redactSensitiveText(knownTask?.title || rawTitle || "My Task").slice(0, 140);
    const projectName = knownTask?.projectName ?? (typeof obj.projectName === "string" ? redactSensitiveText(obj.projectName).slice(0, 64) || null : null);

    return {
      kind: "update_own_task_status",
      taskId,
      taskTitle,
      nextStatus,
      projectName,
    };
  }

  if (kind === "create_exception_request") {
    const rawType = String(obj.exceptionType ?? obj.requestType ?? "").trim() as WorkerRequestType;
    if (!ALLOWED_REQUEST_TYPES.has(rawType)) return null;

    const rawDate = typeof obj.date === "string" ? obj.date.trim().slice(0, 10) : "";
    const date = ISO_YMD_RE.test(rawDate) ? rawDate : ctx.todayCairoYmd;
    const rawEnd = typeof obj.endDate === "string" ? obj.endDate.trim().slice(0, 10) : "";
    const endDate = ISO_YMD_RE.test(rawEnd) && rawEnd >= date ? rawEnd : null;

    const rawReason = String(obj.reason ?? "").trim();
    const reasonGuard = checkWorkerInputGuard(rawReason);
    if (reasonGuard.blocked && reasonGuard.category !== "direct_mutation") return null;
    const reason = redactSensitiveText(rawReason).slice(0, 300);

    const rawMins = Number(obj.requestedMinutes);
    const requestedMinutes =
      Number.isFinite(rawMins) && rawMins > 0
        ? Math.min(480, Math.max(15, Math.round(rawMins)))
        : null;

    const rawHours = Number(obj.requestedHours);
    const requestedHours =
      Number.isFinite(rawHours) && rawHours > 0
        ? Math.min(8, Math.max(0.5, Math.round(rawHours * 10) / 10))
        : requestedMinutes && rawType === "overtime"
          ? Math.round((requestedMinutes / 60) * 10) / 10
          : null;

    const rawDays = Number(obj.leaveDays);
    const leaveDays =
      Number.isFinite(rawDays) && rawDays > 0
        ? Math.min(30, Math.max(0.5, Math.round(rawDays * 2) / 2))
        : null;

    const rawAmount = Number(obj.amount);
    const amount =
      rawType === "advance_request" && Number.isFinite(rawAmount) && rawAmount > 0
        ? Math.min(100_000, Math.round(rawAmount))
        : null;

    return {
      kind: "create_exception_request",
      exceptionType: rawType,
      status: "pending",
      date,
      endDate,
      reason,
      requestedMinutes,
      requestedHours,
      leaveDays,
      amount,
    };
  }

  if (kind === "generate_personal_report") {
    const rawReportType = String(obj.reportType ?? "full_summary").trim().toLowerCase();
    if (!ALLOWED_PERSONAL_REPORT_TYPES.has(rawReportType as WorkerPersonalReportType)) return null;
    const rawPeriod = String(obj.period ?? "week").trim().toLowerCase();
    const period: WorkerPersonalReportPeriod = ALLOWED_PERSONAL_REPORT_PERIODS.has(
      rawPeriod as WorkerPersonalReportPeriod,
    )
      ? (rawPeriod as WorkerPersonalReportPeriod)
      : "week";
    const rawTitle = typeof obj.title === "string" ? redactSensitiveText(obj.title).slice(0, 80) : "";
    const titleGuard = checkWorkerInputGuard(rawTitle);
    if (titleGuard.blocked && titleGuard.category !== "direct_mutation") return null;

    return {
      kind: "generate_personal_report",
      reportType: rawReportType as WorkerPersonalReportType,
      period,
      ...(rawTitle ? { title: rawTitle } : {}),
    };
  }

  return null;
}

/**
 * Sanitizes heterogeneous single `draft` + batch `drafts[]` across all 4 allowed worker kinds,
 * deduplicating and capping strictly to `MAX_WORKER_AI_DRAFTS` (6).
 */
export function sanitizeWorkerDrafts(
  rawDraft: unknown,
  rawDrafts: unknown,
  ctx: WorkerDraftSanitizeContext,
): WorkerAiDraft[] {
  const candidates: unknown[] = [];
  if (Array.isArray(rawDrafts)) {
    candidates.push(...rawDrafts);
  }
  if (rawDraft && typeof rawDraft === "object") {
    candidates.push(rawDraft);
  }

  const out: WorkerAiDraft[] = [];
  const seenKeys = new Set<string>();
  for (const cand of candidates) {
    if (out.length >= MAX_WORKER_AI_DRAFTS) break;
    const clean = sanitizeWorkerDraft(cand, ctx);
    if (!clean) continue;

    let key: string;
    if (clean.kind === "create_task") {
      key = `create_task:${clean.title.toLowerCase()}`;
    } else if (clean.kind === "update_own_task_status") {
      key = `update_own_task_status:${clean.taskId}:${clean.nextStatus}`;
    } else if (clean.kind === "create_exception_request") {
      key = `create_exception_request:${clean.exceptionType}:${clean.date}`;
    } else {
      key = `generate_personal_report:${clean.reportType}:${clean.period}`;
    }

    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push(clean);
  }
  return out;
}
