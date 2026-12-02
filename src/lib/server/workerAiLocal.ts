/**
 * Smart deterministic bilingual (Arabic + English) fallback assistant for workers.
 *
 * Runs automatically when zero external free AI API keys are configured OR if all
 * external providers timeout/429/fail — ensuring the Worker Assistant works cleanly
 * out of the box with live personal context and 1-click safe UI navigation chips.
 */

import type { WorkerAiContext } from "./workerAiContext";
import { isArabicText, type WorkerAiAction } from "./workerAiGuard";
import type { WorkerAiDraft, WorkerVoiceDialect } from "./workerAiTypes";
import {
  isWorkerTaskCreationIntent,
  parseWorkerTaskDraftsFromPrompt,
} from "./workerAiTaskParser";
import {
  detectEgyptianArabicCue,
  parseCreateExceptionDraft,
  parsePersonalReportDraft,
  parseUpdateOwnTaskStatusDraft,
} from "./workerAiIntentParser";

export interface WorkerLocalReply {
  reply: string;
  actions: WorkerAiAction[];
  draft?: WorkerAiDraft | null;
  drafts?: WorkerAiDraft[];
}

const REQUEST_TYPE_LABELS: Record<string, { en: string; ar: string }> = {
  overtime: { en: "Overtime", ar: "وقت إضافي (Overtime)" },
  advance_late: { en: "Late Permission", ar: "إذن تأخير مسبق" },
  early_permission: { en: "Early Leave Permission", ar: "إذن انصراف مبكر" },
  late: { en: "Late Arrival Excuse", ar: "عذر تأخير" },
  annual_leave: { en: "Annual Leave", ar: "إجازة سنوية" },
  unpaid_leave: { en: "Unpaid Leave", ar: "إجازة بدون مرتب" },
  sick_leave: { en: "Sick Leave", ar: "إجازة مرضية" },
  emergency_leave: { en: "Emergency Leave", ar: "إجازة عارضة" },
  advance_request: { en: "Salary Advance", ar: "سلفة" },
};

const REPORT_TYPE_LABELS: Record<string, { en: string; ar: string }> = {
  shifts_hours: { en: "Shifts & Hours Report", ar: "تقرير الشيفتات والساعات" },
  my_tasks: { en: "My Tasks Report", ar: "تقرير مهامي" },
  leave_and_requests: { en: "Leave, Permissions & Requests Report", ar: "تقرير الإجازات والأذونات والطلبات" },
  full_summary: { en: "Personal Activity Summary", ar: "التقرير الشخصي الشامل" },
};

function fmtMinutes(mins: number, ar: boolean): string {
  const safe = Math.max(0, Math.round(mins));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  if (ar) {
    if (h === 0) return `${m} دقيقة`;
    if (m === 0) return `${h} ساعة`;
    return `${h} ساعة و${m} دقيقة`;
  }
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export function generateWorkerLocalReply(
  message: string,
  ctx: WorkerAiContext,
  opts?: { dialect?: WorkerVoiceDialect; voiceMode?: boolean },
): WorkerLocalReply {
  const text = String(message || "").trim();
  const ar = isArabicText(text) || (!/[a-zA-Z]/.test(text) && opts?.dialect !== "en-US");
  const egy = ar && (opts?.dialect === "ar-EG" || detectEgyptianArabicCue(text));

  // 0a. Personal Report Card (strictly self-only CSV + Print/PDF)
  const reportDraft = parsePersonalReportDraft(text);
  if (reportDraft) {
    const lbl = REPORT_TYPE_LABELS[reportDraft.reportType] ?? REPORT_TYPE_LABELS.full_summary!;
    const periodAr =
      reportDraft.period === "cycle"
        ? "دورة المرتب الحالية"
        : reportDraft.period === "month"
          ? "آخر ٣٠ يوم"
          : "آخر ٧ أيام";
    const periodEn =
      reportDraft.period === "cycle"
        ? "current payroll cycle"
        : reportDraft.period === "month"
          ? "last 30 days"
          : "last 7 days";
    const reply = egy
      ? `حاضر! جهّزتلك **${lbl.ar}** (${periodAr}) في البطاقة اللي تحت — تقدر تراجعه وتنزّله **CSV** أو **PDF** بضغطة واحدة.`
      : ar
        ? `تم تجهيز **${lbl.ar}** (${periodAr}) في البطاقة أدناه — يمكنك المعاينة أو التصدير بصيغة **CSV** أو **PDF**.`
        : `I prepared your personal **${lbl.en}** (${periodEn}) below. Review your summary and export **CSV** or **Print / PDF** with one click.`;
    return {
      reply,
      actions: [{ type: "switch_tab", tab: "time", label: ar ? "ساعات الشيفت" : "My Shift & Hours" }],
      draft: reportDraft,
      drafts: [reportDraft],
    };
  }

  // 0b. Update Own Task Status (strictly "in-progress" or "edit" [AM Edit] — NEVER "completed")
  const allSelfTasks = ctx.fullData?.tasks ?? ctx.tasks.items;
  const openSelfTaskSummaries = allSelfTasks
    .filter((tk) => tk.status !== "completed")
    .map((tk) => ({
      id: tk.id,
      title: tk.title,
      status: tk.status,
      priority: tk.priority,
      dueDate: tk.dueDate,
      projectName: tk.projectName,
    }));
  const statusDraft = parseUpdateOwnTaskStatusDraft(text, openSelfTaskSummaries);
  if (statusDraft) {
    const isSubmit = statusDraft.nextStatus === "edit";
    const reply = egy
      ? isSubmit
        ? `تمام! جهّزتلك بطاقة تسليم مهمة **${statusDraft.taskTitle}** لمرحلة **AM Edit** — اضغط **تأكيد التسليم** تحت علشان تروح للأكونت مانجر للمراجعة قبل العرض على شريف.`
        : `تمام! جهّزتلك بطاقة بدء الشغل على مهمة **${statusDraft.taskTitle}** — اضغط **تأكيد البدء** تحت علشان تتحول لـ In Progress.`
      : ar
        ? isSubmit
          ? `تم تجهيز بطاقة تسليم المهمة **${statusDraft.taskTitle}** إلى **AM Edit** — اضغط زر التأكيد أدناه لإرسالها للأكونت مانجر قبل مراجعة شريف.`
          : `تم تجهيز بطاقة بدء المهمة **${statusDraft.taskTitle}** — اضغط زر التأكيد أدناه لتحويلها إلى In Progress.`
        : isSubmit
          ? `Ready to submit **${statusDraft.taskTitle}** to **AM Edit**. Click **Submit to AM Edit** on the card below to notify your Account Manager.`
          : `Ready to start **${statusDraft.taskTitle}** (In Progress). Click **Start Task** on the card below to confirm.`;
    return {
      reply,
      actions: [
        { type: "open_task", taskId: statusDraft.taskId, label: statusDraft.taskTitle.slice(0, 32) },
      ],
      draft: statusDraft,
      drafts: [statusDraft],
    };
  }

  // 0c. Create Pending Exception / Overtime / Leave Request (routes external_mission to GPS/photo modal)
  const excResult = parseCreateExceptionDraft(text, ctx.todayCairoYmd);
  if (excResult?.kind === "external_mission_modal") {
    return {
      reply: egy
        ? "طلب **المأمورية الخارجية** محتاج إثبات الموقع (GPS) وصورة سكرين شوت — افتح نافذة المأمورية من الزر اللي تحت وقدّمها فورًا."
        : ar
          ? "يتطلب طلب **المأمورية الخارجية** إثبات الموقع الجغرافي وصورة إثبات — افتح بوابة المأمورية من الزر أدناه."
          : "**External Mission** requests require GPS verification and screenshot proof — open the External Mission gate below to submit.",
      actions: [
        {
          type: "open_modal",
          modal: "outside_location",
          label: ar ? "فتح طلب مأمورية خارجية" : "Open External Mission Gate",
        },
      ],
    };
  }
  if (excResult?.kind === "draft") {
    const d = excResult.draft;
    const lbl = REQUEST_TYPE_LABELS[d.exceptionType] ?? { en: d.exceptionType, ar: d.exceptionType };
    const reply = egy
      ? `جهّزتلك مسودة طلب **${lbl.ar}** ليوم **${d.date}** تحت (بحالة **Pending** لحد موافقة HR/الأدمن) — راجع البيانات أو عدّلها واضغط **إرسال الطلب**.`
      : ar
        ? `تم تجهيز مسودة طلب **${lbl.ar}** بتاريخ **${d.date}** أدناه (بحالة انتظار موافقة الإدارة) — راجع التفاصيل واضغط **إرسال الطلب**.`
        : `I prepared a pending **${lbl.en}** request for **${d.date}** below. Review or edit any field and click **Submit Request** (Admin/HR approval required).`;
    return {
      reply,
      actions: [{ type: "switch_tab", tab: "exceptions", label: ar ? "صفحة طلباتي" : "My Requests" }],
      draft: d,
      drafts: [d],
    };
  }

  // 0d. Prompt-to-Task creation draft (English, Arabic, Franco-Arabic — strictly self-assigned, status="assigned")
  if (isWorkerTaskCreationIntent(text)) {
    const drafts = parseWorkerTaskDraftsFromPrompt(text, {
      todayCairoYmd: ctx.todayCairoYmd,
      projects: ctx.projects,
      defaultDepartment: ctx.profile.department || "general",
    });

    if (drafts.length > 0) {
      const summaryLines = drafts
        .map((d, i) => {
          const meta: string[] = [];
          if (d.projectName) meta.push(d.projectName);
          if (d.priority !== "medium") meta.push(d.priority);
          if (d.dueDate) meta.push(`Due ${d.dueDate}`);
          if (d.subtasks.length > 0) meta.push(`${d.subtasks.length} brief items`);
          const suffix = meta.length > 0 ? ` (${meta.join(" · ")})` : "";
          return `${drafts.length > 1 ? `${i + 1}. ` : "- "}**${d.title}**${suffix}`;
        })
        .join("\n");

      const reply = ar
        ? drafts.length === 1
          ? `جهّزتلك مسودة المهمة تحت — راجع التفاصيل أو عدّلها واضغط **إنشاء المهمة** لإضافتها إلى مهامك:\n\n${summaryLines}`
          : `جهّزتلك **${drafts.length} مسودات مهام** تحت — تقدر تعدل أي مهمة أو تضغط **إنشاء الكل** لإضافتها إلى مهامك:\n\n${summaryLines}`
        : drafts.length === 1
          ? `I prepared a task draft below (assigned to you · status **To Do**). Review or edit any field and click **Create Task** to save it:\n\n${summaryLines}`
          : `I prepared **${drafts.length} task drafts** below (assigned to you · status **To Do**). Review or edit any card, or click **Create All** to save them:\n\n${summaryLines}`;

      return {
        reply,
        actions: [{ type: "switch_tab", tab: "tasks", label: ar ? "فتح مهامي" : "Open My Tasks" }],
        draft: drafts[0]!,
        drafts,
      };
    }

    return {
      reply: ar
        ? "أقدر أجهزلك مهمة جديدة فورًا! اكتب اسم المهمة (وممكن المشروع والأولوية وتاريخ التسليم)، مثلاً:\n- `اعمل تاسك تصميم بانر لمشروع Alpha بكرة عاجل`"
        : "I can draft a new task for you right away! Include a title (and optional project, priority, or due date), for example:\n- `Create a high-priority task to review the landing page for Alpha tomorrow`",
      actions: [{ type: "switch_tab", tab: "tasks", label: ar ? "فتح مهامي" : "Open My Tasks" }],
    };
  }

  // 1. Push notifications / iPhone / Android setup
  if (
    /(push|notif|ios|iphone|ipad|safari|android|home\s*screen|pwa|alert\s*sound|إشعار|اشعار|تنبيهات\s*الموبايل|آيفون|ايفون|أندرويد|اندرويد|الشاشة\s*الرئيسية)/i.test(
      text,
    )
  ) {
    return {
      reply: ar
        ? `**طريقة تفعيل إشعارات الموبايل والكمبيوتر:**\n\n- **على iPhone / iPad (iOS 16.4+):**\n  1. افتح البوابة من متصفح **Safari**.\n  2. اضغط زر **مشاركة (Share)** ثم **إضافة إلى الشاشة الرئيسية (Add to Home Screen)**.\n  3. افتح التطبيق من أيقونته على الشاشة الرئيسية واضغط **تفعيل الإشعارات**.\n- **على Android / الكمبيوتر:**\n  1. اضغط **تفعيل الإشعارات** من الشريط العلوي (أو ثبّت التطبيق PWA).\n  2. اسمح بالإشعارات ليصلك تنبيه الشيك إن كل ساعتين ونهاية الشيفت حتى والتطبيق مغلق.`
        : `**How to enable lock-screen notifications:**\n\n- **iPhone / iPad (iOS 16.4+):**\n  1. Open this portal in **Safari**.\n  2. Tap **Share** → **Add to Home Screen**.\n  3. Launch the installed app from your Home Screen and tap **Enable Notifications**.\n- **Android / Desktop:**\n  1. Tap **Enable Notifications** in the top banner and allow permission so 2-hour check-in and shift alerts arrive even when closed.`,
      actions: [
        { type: "open_push_setup", label: ar ? "فتح إعدادات الإشعارات" : "Open Push Setup" },
        { type: "switch_tab", tab: "profile", label: ar ? "الملف الشخصي والصوت" : "Profile & Sound" },
      ],
    };
  }

  // 2. 2-hour presence check-in
  if (
    /(check[\s-]?in|2[\s-]?hour|two[\s-]?hour|idle|alarm|شيك\s*[إا]ن|تأكيد\s*الحضور|ساعتين|كل\s*ساعتين|خامل)/i.test(
      text,
    )
  ) {
    const s = ctx.shift;
    let statusLine: string;
    if (s.status === "active") {
      if (s.presenceStatus === "idle") {
        statusLine = ar
          ? `⚠️ حالتك الآن **غير مستجيب (Idle)** — افتح تبويب الشيفت واضغط **تأكيد الشيك إن** فورًا لتجديد الساعتين.`
          : `⚠️ Your status is currently **Idle** — open the Shift tab and confirm check-in immediately to renew your 2-hour cycle.`;
      } else if (s.inCheckInWindow) {
        statusLine = ar
          ? `🔔 أنت الآن داخل **نافذة آخر ١٠ دقائق للشيك إن** (متبقي ~${s.nextCheckInInMinutes ?? 0} دقيقة) — يمكنك التأكيد الآن.`
          : `🔔 You are inside the **10-minute check-in window** (~${s.nextCheckInInMinutes ?? 0}m left) — you can confirm right now.`;
      } else if (s.nextCheckInInMinutes != null) {
        statusLine = ar
          ? `⏱️ الشيك إن القادم بعد **${fmtMinutes(s.nextCheckInInMinutes, true)}** (يفتح زر التأكيد تلقائيًا في آخر ١٠ دقائق فقط).`
          : `⏱️ Next 2-hour check-in ends in **${fmtMinutes(s.nextCheckInInMinutes, false)}** (the Confirm button unlocks automatically during the final 10 minutes).`;
      } else {
        statusLine = ar
          ? `🏁 يتبقى أقل من ١٥ دقيقة على نهاية شيفتك اليوم — لن يظهر شيك إن جديد قبل الانصراف.`
          : `🏁 Less than 15 minutes remain in your shift — no additional 2-hour check-in will trigger before shift end.`;
      }
    } else if (s.status === "completed") {
      statusLine = ar
        ? `✅ لقد أنهيت شيفت اليوم بالفعل (${fmtMinutes(s.workedMinutes, true)} مسجلة).`
        : `✅ Your shift for today is already completed (${fmtMinutes(s.workedMinutes, false)} logged).`;
    } else {
      statusLine = ar
        ? `لم تبدأ شيفت اليوم بعد. يبدأ الشيك إن الدوري تلقائيًا كل ساعتين بمجرد بدء الشيفت.`
        : `You haven't started today's shift yet. The 2-hour check-in cycle begins automatically once you clock in.`;
    }

    return {
      reply: ar
        ? `**نظام تأكيد الحضور كل ساعتين (2-Hour Check-In):**\n\n${statusLine}\n\n- يظهر التنبيه تلقائيًا عند **١ ساعة و٥٠ دقيقة** (مهلة ١٠ دقائق قبل نهاية الساعتين).\n- اختر المهمة التي تعمل عليها واضغط **تأكيد الحضور** لإيقاف الصوت وتجديد الساعتين.`
        : `**2-Hour Presence Check-In Guide:**\n\n${statusLine}\n\n- The reminder triggers automatically at **1h 50m** (a 10-minute confirmation window).\n- Pick your active task and tap **Confirm** to stop the alarm and start the next 2-hour cycle.`,
      actions: [{ type: "switch_tab", tab: "time", label: ar ? "فتح تبويب الشيفت" : "Open Shift & Time" }],
    };
  }

  // 3. Overtime requests
  if (/(overtime|\bot\b|extra\s+hours?|extend\s+shift|إضافي|اضافي|أوفرتايم|اوفرتايم|تمديد\s+الشيفت)/i.test(text)) {
    const s = ctx.shift;
    const otLine = ar
      ? `**حالة الإضافي اليوم (${ctx.todayCairoYmd}):** معتمد **+${s.approvedOvertimeMinutes} دقيقة** · بانتظار موافقة الأدمن **+${s.pendingOvertimeMinutes} دقيقة**.`
      : `**Today's Overtime (${ctx.todayCairoYmd}):** Approved **+${s.approvedOvertimeMinutes}m** · Pending admin approval **+${s.pendingOvertimeMinutes}m**.`;

    return {
      reply: ar
        ? `${otLine}\n\n**كيف تطلب وقت إضافي (Overtime):**\n1. اضغط زر **طلب إضافي** من تبويب الشيفت أو صفحة الطلبات.\n2. اختر المدة واكتب السبب.\n3. **ملاحظة مهمة:** لا يُحتسب الإضافي ولا يمتد وقت الشيفت إلا بعد **موافقة الأدمن** فعليًا.`
        : `${otLine}\n\n**How to request overtime:**\n1. Click **Request Overtime** from the Shift tab or Requests tab.\n2. Choose the duration and provide a brief reason.\n3. **Important:** Overtime is ONLY counted and extends your shift once **Admin approves** it (pending requests do not extend shift end).`,
      actions: [
        ...(s.status === "active"
          ? [{ type: "open_modal" as const, modal: "overtime" as const, label: ar ? "طلب وقت إضافي الآن" : "Request Overtime Now" }]
          : [{ type: "open_request" as const, requestType: "overtime" as const, label: ar ? "فتح نموذج الإضافي" : "Open Overtime Form" }]),
        { type: "switch_tab", tab: "exceptions", label: ar ? "متابعة طلباتي" : "Track My Requests" },
      ],
    };
  }

  // 4. Expenses / Reimbursements
  if (/(expense|reimburse|receipt|invoice|uber|taxi|مصروف|مصاريف|فاتورة|فواتير|بدل|مواصلات|استرداد)/i.test(text)) {
    return {
      reply: ar
        ? `**تقديم المصروفات والاسترداد (Expenses & Reimbursements):**\n1. افتح تبويب **المصروفات (Expenses)**.\n2. اختر نوع الطلب: **مأمورية / مواصلات** (تُرفع الفاتورة مباشرة) أو **مشتريات** (موافقة مسبقة ثم رفع الفاتورة).\n3. أرفق صورة الفاتورة بوضوح وتابع حالة الاعتماد من نفس الصفحة.`
        : `**Submitting Expenses & Reimbursements:**\n1. Open the **Expenses** tab.\n2. Choose **Outdoor / Transport** (submit receipt directly) or **Purchase** (pre-approval first, then upload invoice).\n3. Attach a clear receipt photo and track approval status right from the Expenses tab.`,
      actions: [{ type: "switch_tab", tab: "expenses", label: ar ? "فتح تبويب المصروفات" : "Open Expenses Tab" }],
    };
  }

  // 5. Leave & monthly permissions & requests
  if (
    /(leave|vacation|annual|sick|emergency|permission|late|early|quota|balance|excuse|advance|إجازة|اجازة|إجازات|اجازات|رصيد|أذونات|اذونات|إذن|اذن|تأخير|تاخير|انصراف\s*مبكر|سلفة|طلباتي|الطلبات)/i.test(
      text,
    )
  ) {
    const p = ctx.permissions;
    const l = ctx.leave;
    const recentStr =
      ctx.recentRequests.length > 0
        ? ctx.recentRequests
            .slice(0, 3)
            .map((r) => `- \`${r.type}\` (${r.date || "—"}) → **${r.status}**`)
            .join("\n")
        : ar
          ? "- لا توجد طلبات حديثة مسجلة."
          : "- No recent requests submitted.";

    return {
      reply: ar
        ? `**رصيدك الشخصي الحالي (${ctx.todayCairoYmd}):**\n- **الأذونات الشهرية:** متبقي **${p.remainingCount} من ${p.maxCount}** أذونات (**${p.remainingMinutes} من ${p.maxMinutes} دقيقة**) في الدورة الحالية (${p.cycleStartYmd} → ${p.cycleEndYmd}).\n- **رصيد الإجازات السنوية المتاح للطلب:** **${l.requestableDays} يوم** (الرصيد: ${l.balanceDays} يوم · المستخدم: ${l.usedDays} يوم${l.phase === "probation" ? ` · فترة الاختبار تنتهي ${l.probationEndsOn}` : ""}).\n\n**أحدث طلباتك:**\n${recentStr}`
        : `**Your Personal Balances (${ctx.todayCairoYmd}):**\n- **Monthly Permissions:** **${p.remainingCount}/${p.maxCount}** remaining (**${p.remainingMinutes}/${p.maxMinutes} min**) for cycle ${p.cycleStartYmd} → ${p.cycleEndYmd}.\n- **Annual Leave Requestable:** **${l.requestableDays} days** (Balance: ${l.balanceDays}d · Used: ${l.usedDays}d${l.phase === "probation" ? ` · Probation ends ${l.probationEndsOn}` : ""}).\n\n**Your Recent Requests:**\n${recentStr}`,
      actions: [
        { type: "open_request", requestType: "advance_late", label: ar ? "طلب إذن تأخير" : "Request Late Permission" },
        { type: "open_request", requestType: "annual_leave", label: ar ? "طلب إجازة سنوية" : "Request Annual Leave" },
        { type: "switch_tab", tab: "exceptions", label: ar ? "كل طلباتي" : "All My Requests" },
      ],
    };
  }

  // 5b. Client Data Vault (Canva, Drive, Figma, Strategies, Calendars, Mood Boards, References)
  if (
    /(client\s*vault|client\s*data|vault|canva|google\s*drive|\bdrive\b|figma|notion|loom|mood\s*board|brand\s*kit|content\s*calendar|strategy\s+link|بيانات\s+العملاء|ملفات\s+العملاء|ملفات\s+وبيانات|خزنة|كانفا|درايف|فيجما|نوشن|مود\s*بورد|كاليندر|كالندر|استراتيجي|ريفرنس)/i.test(
      text,
    )
  ) {
    const topProjNames = ctx.projects.slice(0, 5).map((p) => p.name);
    const projHintAr =
      topProjNames.length > 0 ? `\n- المشاريع المتاحة: **${topProjNames.join(" · ")}**.` : "";
    const projHintEn =
      topProjNames.length > 0 ? `\n- Available projects: **${topProjNames.join(" · ")}**.` : "";
    return {
      reply: egy
        ? `تقدر توصل لكل روابط **ملفات وبيانات العملاء (Client Vault)** — كانفا، جوجل درايف، فيجما، الاستراتيجي، الكالندر، المود بورد والريفرنس — فورًا من تبويب **Client Vault** بالبحث الذكي بالعربي أو الإنجليزي.${projHintAr}`
        : ar
          ? `يمكنك الوصول إلى جميع روابط **ملفات وبيانات العملاء (Client Vault)** — Canva وGoogle Drive وFigma والاستراتيجيات والكالندر والمراجع — مباشرة من تبويب **Client Vault** مع البحث الذكي.${projHintAr}`
          : `You can access all team **Client Data Vault** links (Canva boards, Google Drive folders, Figma files, Strategies, Calendars, Mood Boards, and References) right inside the **Client Vault** tab with smart EN/AR search.${projHintEn}`,
      actions: [
        { type: "switch_tab", tab: "vault", label: ar ? "فتح ملفات العملاء (Client Vault)" : "Open Client Vault" },
        { type: "switch_tab", tab: "tasks", label: ar ? "مهامي" : "My Tasks" },
      ],
    };
  }

  // 5c. Edits by Sherif & AM Edit stage tasks
  if (
    /(edits?\s+by\s+sherif|returned\s+by\s+sherif|sherif\s+edits?|am\s+edit|(?:تعديلات|تعديل|ملاحظات)\s+(?:من\s+)?شريف|راجعت?\s+من\s+شريف|تعديلات\s+مطلوبة|في\s+مرحلة\s+التعديل)/i.test(
      text,
    )
  ) {
    const editTasks = (ctx.fullData?.tasks ?? []).filter(
      (tk) => tk.status === "edit" || tk.returnedBySherif || tk.unresolvedSherifEditsCount > 0,
    );
    if (editTasks.length === 0) {
      return {
        reply: egy
          ? "✅ ممتاز! ما عندكش أي مهام عليها **تعديلات من شريف (Edits by Sherif)** أو معلّقة في مرحلة **AM Edit** حاليًا."
          : ar
            ? "✅ لا توجد لديك مهام عليها **تعديلات من شريف** أو في مرحلة **AM Edit** حاليًا."
            : "✅ Great news — you have **0 tasks** with open **Edits by Sherif** or in the **AM Edit** stage right now.",
        actions: [{ type: "switch_tab", tab: "tasks", label: ar ? "عرض مهامي" : "View My Tasks" }],
      };
    }

    const lines = editTasks.slice(0, 6).map((tk) => {
      const openNotes = tk.edits
        .filter((e) => !e.resolved)
        .slice(0, 2)
        .map((e) => `${e.fileName ? `[${e.fileName}] ` : ""}${e.notes}`)
        .join(" | ");
      const noteText = openNotes || tk.rejectionReason || "";
      return `- **${tk.title}**${tk.projectName ? ` (${tk.projectName})` : ""} · ${tk.returnedBySherif ? "Edits by Sherif" : "AM Edit"}${noteText ? `: ${noteText.slice(0, 140)}` : ""}`;
    });

    return {
      reply: ar
        ? `**مهامك التي عليها تعديلات (${editTasks.length}):**\n${lines.join("\n")}\n\nافتح المهمة من الأسفل، راجع تبويب **Submissions & Edits**، ارفع النسخة المحدّثة (V2)، واضغط **Submit Updated Edits to AM**.`
        : `**Your Tasks in AM Edit / Edits by Sherif (${editTasks.length}):**\n${lines.join("\n")}\n\nOpen the task below, check **Submissions & Edits**, upload updated V2 links, and click **Submit Updated Edits to AM**.`,
      actions: [
        { type: "switch_tab", tab: "tasks", label: ar ? "فتح مهامي" : "Open My Tasks" },
        ...editTasks.slice(0, 2).map(
          (tk): WorkerAiAction => ({
            type: "open_task",
            taskId: tk.id,
            label: tk.title.slice(0, 32),
          }),
        ),
      ],
    };
  }

  // 6. My Tasks & submitting tasks
  if (/(task|todo|deadline|submit|approval|assign|مهام|مهمة|تاسك|تاسكات|تسليم|المطلوب|شغلي)/i.test(text)) {
    const t = ctx.tasks;
    const taskLines =
      t.items.length > 0
        ? t.items
            .slice(0, 5)
            .map(
              (item) =>
                `- **${item.title}**${item.projectName ? ` (${item.projectName})` : ""} · \`${item.status}\`${item.dueDate ? ` · Due ${item.dueDate}` : ""}`,
            )
            .join("\n")
        : ar
          ? "- لا توجد مهام مفتوحة مسندة إليك حاليًا."
          : "- You have no open assigned tasks right now.";

    const taskActions: WorkerAiAction[] = [
      { type: "switch_tab", tab: "tasks", label: ar ? "عرض كل مهامي" : "View My Tasks" },
      ...t.items.slice(0, 2).map(
        (item): WorkerAiAction => ({
          type: "open_task",
          taskId: item.id,
          label: item.title.slice(0, 32),
        }),
      ),
    ];

    return {
      reply: ar
        ? `**ملخص مهامك الشخصية:**\n- مفتوحة: **${t.openCount}** (قيد التنفيذ: ${t.inProgressCount} · تعديلات AM Edit: ${t.editCount}${t.returnedBySherifCount > 0 ? ` — منها ${t.returnedBySherifCount} بتعديلات شريف` : ""} · مراجعة شريف: ${t.pendingApprovalCount}) · مكتملة: **${t.completedCount}**.\n\n**أهم مهامك الحالية:**\n${taskLines}\n\nلتسليم أي مهمة بعد الانتهاء، افتحها وأضف ملفاتك في **Task Submissions** ثم اضغط **Submit to AM Edit**.`
        : `**Your Tasks Summary:**\n- Open: **${t.openCount}** (In progress: ${t.inProgressCount} · AM Edit: ${t.editCount}${t.returnedBySherifCount > 0 ? ` — ${t.returnedBySherifCount} with Edits by Sherif` : ""} · Review by Sherif: ${t.pendingApprovalCount}) · Completed: **${t.completedCount}**.\n\n**Top Open Tasks:**\n${taskLines}\n\nTo submit a finished task, open it, add your links in **Task Submissions**, and click **Submit to AM Edit**.`,
      actions: taskActions,
    };
  }

  // 7. Shift clock-in / clock-out / external mission / shift timer / safe office PIN usage
  if (
    /(shift|clock[\s-]?in|clock[\s-]?out|start|mission|wifi|wi-fi|geofence|office\s*pin|remaining|hours?|timer|شيفت|حضور|انصراف|ابدأ|بداية|مأمورية|مامورية|واي\s*فاي|كود\s+(?:حضور\s+)?المكتب|متبقي|الساعات|ساعات)/i.test(
      text,
    )
  ) {
    const s = ctx.shift;
    const pol = ctx.publicPolicy;

    if (s.status === "active") {
      return {
        reply: ar
          ? `**حالة شيفتك اليوم (${ctx.todayCairoYmd}):**\n- بدأ الساعة **${s.startedAtCairo}** (توقيت القاهرة) · المسجل حتى الآن: **${fmtMinutes(s.workedMinutes, true)}**.\n- المتبقي على نهاية الشيفت: **${fmtMinutes(s.remainingMinutes, true)}**${s.shiftEndsAtCairo ? ` (ينتهي ~${s.shiftEndsAtCairo})` : ""}.\n- الإضافي المعتمد اليوم: **+${s.approvedOvertimeMinutes} دقيقة**${s.pendingOvertimeMinutes > 0 ? ` (ومعلق +${s.pendingOvertimeMinutes} دقيقة بانتظار الأدمن)` : ""}.\n- **تذكير:** تسجيل الانصراف ينهي شيفت اليوم بالكامل (يُسمح بشيفت واحد فقط يوميًا).`
          : `**Your Active Shift Today (${ctx.todayCairoYmd}):**\n- Started at **${s.startedAtCairo}** Cairo · Logged so far: **${fmtMinutes(s.workedMinutes, false)}**.\n- Remaining: **${fmtMinutes(s.remainingMinutes, false)}**${s.shiftEndsAtCairo ? ` (ends ~${s.shiftEndsAtCairo})` : ""}.\n- Approved OT today: **+${s.approvedOvertimeMinutes}m**${s.pendingOvertimeMinutes > 0 ? ` (+${s.pendingOvertimeMinutes}m pending admin approval)` : ""}.\n- **Reminder:** Clocking out ends today's shift for the day (strictly 1 shift per Cairo day).`,
        actions: [
          { type: "switch_tab", tab: "time", label: ar ? "فتح عداد الشيفت" : "Open Shift Timer" },
          { type: "open_modal", modal: "overtime", label: ar ? "طلب إضافي" : "Request Overtime" },
        ],
      };
    }

    if (s.status === "completed") {
      return {
        reply: ar
          ? `✅ **تم إنهاء شيفت اليوم بالفعل (${ctx.todayCairoYmd}):**\n- بدأت الساعة **${s.startedAtCairo}** وسجلت **${fmtMinutes(s.workedMinutes, true)}**.\n- يُسمح بتسجيل حضور واحد فقط في اليوم (توقيت القاهرة)، ويمكنك تصفح مهامك وطلباتك بحرية.`
          : `✅ **Today's Shift Is Completed (${ctx.todayCairoYmd}):**\n- Started at **${s.startedAtCairo}** · Logged **${fmtMinutes(s.workedMinutes, false)}**.\n- Only one regular shift per Cairo day is allowed. You can still browse your tasks and requests freely.`,
        actions: [
          { type: "switch_tab", tab: "time", label: ar ? "ملخص شيفت اليوم" : "View Shift Summary" },
          { type: "switch_tab", tab: "tasks", label: ar ? "مهامي" : "My Tasks" },
        ],
      };
    }

    return {
      reply: ar
        ? `**طريقة بدء شيفت اليوم (${ctx.todayCairoYmd}):**\n1. موعد الحضور المنتظم من **${pol.shiftStartTime}** حتى **${pol.lateCutoffTime}** بتوقيت القاهرة (شيفت **${pol.standardHours} ساعات** — حضور واحد فقط في اليوم).\n2. اضغط **ابدأ الشيفت الآن** واختر المهام التي ستعمل عليها.\n3. إذا كنت داخل الشركة اتصل بـ **Wi-Fi الشركة** أو استخدم **كود المكتب اليومي** (تطلبه من الـ HR) من بوابة التحقق. وإذا كنت في عمل خارجي أرسل **طلب مأمورية خارجية** مع سكرين شوت.`
        : `**How to Start Today's Shift (${ctx.todayCairoYmd}):**\n1. On-time window is **${pol.shiftStartTime}–${pol.lateCutoffTime}** Cairo (**${pol.standardHours}h** shift — strictly 1 shift per day).\n2. Click **Clock in** and select the tasks you'll work on.\n3. Inside the office, connect to **Company Wi-Fi** or enter today's **Office PIN** (ask HR). Working offsite? Submit an **External Mission** request with a screenshot.`,
      actions: [
        { type: "open_modal", modal: "shift_choice", label: ar ? "بدء الشيفت واختيار المهام" : "Start Shift & Pick Tasks" },
        { type: "open_modal", modal: "outside_location", label: ar ? "بوابة المكتب / المأمورية" : "Office Gate / Mission" },
      ],
    };
  }

  // 8. Unread Alerts
  if (/(alert|notice|broadcast|announcement|تنبيه|تنبيهات|تعميم|إعلان|رسائل\s*الإدارة)/i.test(text)) {
    const a = ctx.alerts;
    const list =
      a.latestTitles.length > 0
        ? a.latestTitles.map((title) => `- ${title}`).join("\n")
        : ar
          ? "- لا توجد تنبيهات غير مقروءة حاليًا."
          : "- You have no unread alerts right now.";
    return {
      reply: ar
        ? `**تنبيهاتك غير المقروءة (${a.unreadCount}):**\n${list}`
        : `**Your Unread Alerts (${a.unreadCount}):**\n${list}`,
      actions: [{ type: "switch_tab", tab: "alerts", label: ar ? "فتح التنبيهات" : "Open Alerts" }],
    };
  }

  // 9. Default personal overview & quick guidance
  const shiftSummaryAr =
    ctx.shift.status === "active"
      ? `على الشيفت (${fmtMinutes(ctx.shift.workedMinutes, true)} مسجلة · متبقي ${fmtMinutes(ctx.shift.remainingMinutes, true)})`
      : ctx.shift.status === "completed"
        ? `تم إنهاء شيفت اليوم (${fmtMinutes(ctx.shift.workedMinutes, true)})`
        : "لم تبدأ الشيفت بعد";
  const shiftSummaryEn =
    ctx.shift.status === "active"
      ? `On shift (${fmtMinutes(ctx.shift.workedMinutes, false)} logged · ${fmtMinutes(ctx.shift.remainingMinutes, false)} left)`
      : ctx.shift.status === "completed"
        ? `Shift completed today (${fmtMinutes(ctx.shift.workedMinutes, false)})`
        : "Not clocked in yet";

  const defaultActions: WorkerAiAction[] = [
    ctx.shift.status === "not_started"
      ? { type: "open_modal", modal: "shift_choice", label: ar ? "بدء الشيفت" : "Clock In" }
      : { type: "switch_tab", tab: "time", label: ar ? "شيفت اليوم" : "My Shift" },
    { type: "switch_tab", tab: "tasks", label: ar ? "مهامي" : "My Tasks" },
    { type: "switch_tab", tab: "exceptions", label: ar ? "طلباتي ورصيدي" : "Requests & Balance" },
  ];

  return {
    reply: ar
      ? `أهلاً يا **${ctx.profile.firstName}**! إليك ملخص حسابك اليوم (${ctx.todayCairoYmd} · ${ctx.currentCairoTime} بتوقيت القاهرة):\n\n- **الشيفت:** ${shiftSummaryAr}\n- **مهامك المفتوحة:** **${ctx.tasks.openCount}** (${ctx.tasks.inProgressCount} قيد التنفيذ)\n- **رصيد الأذونات الشهرية:** متبقي **${ctx.permissions.remainingCount}/${ctx.permissions.maxCount}** (${ctx.permissions.remainingMinutes} دقيقة)\n- **الإجازات المتاحة:** **${ctx.leave.requestableDays} يوم** · **تنبيهات غير مقروءة:** ${ctx.alerts.unreadCount}\n\nاسألني عن بدء الشيفت، الشيك إن كل ساعتين، طلب الإضافي أو الإجازات، مهامك، أو تفعيل إشعارات الموبايل.`
      : `Hi **${ctx.profile.firstName}**! Here is your personal snapshot (${ctx.todayCairoYmd} · ${ctx.currentCairoTime} Cairo):\n\n- **Shift:** ${shiftSummaryEn}\n- **Open tasks:** **${ctx.tasks.openCount}** (${ctx.tasks.inProgressCount} in progress)\n- **Monthly permissions left:** **${ctx.permissions.remainingCount}/${ctx.permissions.maxCount}** (${ctx.permissions.remainingMinutes} min)\n- **Requestable leave:** **${ctx.leave.requestableDays} days** · **Unread alerts:** ${ctx.alerts.unreadCount}\n\nAsk me about clocking in, 2-hour check-ins, overtime/leave requests, your tasks, or mobile push notifications.`,
    actions: defaultActions,
  };
}
