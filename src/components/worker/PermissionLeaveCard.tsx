"use client";

import { useState } from "react";
import {
  computeLeaveAccrual,
  formatHm,
  leavePhaseLabelAr,
  leavePhaseLabelEn,
  minutesOfDay,
  toArabicDigits,
  validatePermissionRequest,
  ymd,
  type CycleUsage,
  type LeaveAccrualResult,
  type LeaveLawType,
  type Policy2026Config,
} from "@/lib/worker/hrPolicy2026";
import type { WorkerLedgerDoc } from "@/lib/worker/permissions";

function SvgIcon({ d, className = "h-3.5 w-3.5 shrink-0" }: { d: string; className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.85} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

const ICONS = {
  globe: "M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9",
  clock: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
  lock: "M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z",
  logout: "M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1",
  calendar: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z",
  sun: "M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z",
  bolt: "M13 10V3L4 14h7v7l9-11h-7z",
  receipt: "M9 14l6-6m-5.5.5h.01m4.99 5h.01M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16l3.5-2 3.5 2 3.5-2 3.5 2z",
  alert: "M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z",
  check: "M5 13l4 4L19 7",
  shield: "M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z",
};

function Meter({
  label,
  used,
  max,
  isAr,
  unit = "",
}: {
  label: string;
  used: number;
  max: number;
  isAr: boolean;
  unit?: string;
}) {
  const pct = max > 0 ? Math.min(100, (used / max) * 100) : 0;
  const tone =
    pct >= 100
      ? "from-red-600 to-rose-500"
      : pct >= 75
        ? "from-amber-500 to-orange-500"
        : "from-emerald-500 to-teal-500";
  const fmt = (v: number) => (isAr ? toArabicDigits(v) : String(v));
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between gap-2 text-xs">
        <span className="font-semibold text-zinc-700 dark:text-zinc-300">{label}</span>
        <span className="font-mono tabular-nums text-zinc-500 dark:text-zinc-400">
          <b className="text-zinc-950 dark:text-white">{fmt(used)}</b> / {fmt(max)}
          {unit ? ` ${unit}` : ""}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
        <div
          className={`h-full rounded-full ${isAr ? "bg-gradient-to-l" : "bg-gradient-to-r"} ${tone} transition-[width] duration-700 ease-out`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

/** Time tab card: monthly permission quota, today's required shift end, cycle ledger, leave balance, and 1-click HR actions. */
export default function PermissionLeaveCard({
  cfg,
  policyActive,
  effectiveFrom,
  usage,
  ledger,
  requiredEnd,
  now,
  hireDate,
  hireDateIsFallback,
  leaveLawType,
  usedLeave,
  priorUsedLeaveDays = 0,
  priorUsedAsOf,
  carriedOver,
  cycleLabel,
  onRequestLeave,
  onRequestUnpaidLeave,
  onRequestAdvanceLate,
  onRequestEarlyPermission,
  onRequestOvertime,
  onOpenExpenses,
}: {
  cfg: Policy2026Config;
  policyActive: boolean;
  effectiveFrom: string;
  usage: CycleUsage;
  ledger: WorkerLedgerDoc[];
  requiredEnd: Date | null;
  now: Date;
  hireDate: string | null;
  hireDateIsFallback: boolean;
  leaveLawType?: LeaveLawType;
  usedLeave: { date: string; days: number }[];
  priorUsedLeaveDays?: number;
  /** Date the prior-used figure refers to (see priorUsedRecordedOn). */
  priorUsedAsOf?: string;
  carriedOver: number;
  cycleLabel: string;
  onRequestLeave?: () => void;
  onRequestUnpaidLeave?: () => void;
  onRequestAdvanceLate?: () => void;
  onRequestEarlyPermission?: () => void;
  onRequestOvertime?: () => void;
  onOpenExpenses?: () => void;
}) {
  const [lang, setLang] = useState<"ar" | "en">("ar");
  const isAr = lang === "ar";
  const t = (arText: string, enText: string) => (isAr ? arText : enText);
  const fmt = (v: string | number) => (isAr ? toArabicDigits(v) : String(v));

  const remainingCount = Math.max(0, cfg.permissionMaxCount - usage.count);
  const remainingMinutes = Math.max(0, cfg.permissionMaxMinutes - usage.minutes);
  const minPermCheck = validatePermissionRequest(cfg.permissionMinMinutes, usage, cfg);
  const canBookPermission = minPermCheck.ok;
  const effectiveHireDate = hireDate || ymd(now);
  const acc: LeaveAccrualResult = computeLeaveAccrual(
    effectiveHireDate,
    now,
    { leaveLawType, usedLeave, carriedOverApproved: carriedOver, priorUsedLeaveDays, priorUsedAsOf },
    cfg,
  );
  const canBookPaidLeave = acc.phase !== "probation" && acc.requestableDays > 0;
  const leftMin = requiredEnd ? Math.ceil((requiredEnd.getTime() - now.getTime()) / 60000) : null;
  const totalLeavePool = Math.max(0, Math.round((acc.accruedDays + acc.totalCarryOverDays) * 10) / 10);

  return (
    <div
      className="ui-card overflow-hidden"
      dir={isAr ? "rtl" : "ltr"}
      lang={lang}
      id="worker-permission-card"
    >
      {/* Header + AR/EN Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200/80 px-5 py-4 dark:border-zinc-800/90">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-red-200/80 bg-red-50 text-red-600 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-400">
            <SvgIcon d={ICONS.shield} className="h-[18px] w-[18px]" />
          </span>
          <div>
            <h3 className="text-sm font-bold tracking-tight text-zinc-950 dark:text-white">
              {t("الأذونات الشهرية ورصيد الإجازات", "Monthly Permissions & Annual Leave")}
            </h3>
            <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
              {t(
                `لائحة HR-POL-2026 · الدورة ${cycleLabel}`,
                `Policy HR-POL-2026 · Cycle ${cycleLabel}`,
              )}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setLang(isAr ? "en" : "ar")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
          >
            <SvgIcon d={ICONS.globe} className="h-3.5 w-3.5 text-zinc-500" />
            <span>{isAr ? "English" : "العربية"}</span>
          </button>
          <span
            className={`shrink-0 rounded-full px-2.5 py-1 text-[10px] font-bold ${
              policyActive
                ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300"
                : "bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300"
            }`}
          >
            {policyActive
              ? t("مفعّلة", "Active")
              : t(`تبدأ ${fmt(effectiveFrom)}`, `Starts ${effectiveFrom}`)}
          </span>
        </div>
      </div>

      {/* 1-Click Quick HR Actions Bar */}
      {(onRequestLeave || onRequestUnpaidLeave || onRequestAdvanceLate || onRequestEarlyPermission || onRequestOvertime || onOpenExpenses) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200/80 bg-zinc-50/75 px-5 py-3 dark:border-zinc-800/90 dark:bg-zinc-950/40">
          <span className="text-[11px] font-bold text-zinc-500 dark:text-zinc-400 me-1">
            {t("إجراءات سريعة:", "Quick Actions:")}
          </span>
          {onRequestAdvanceLate && (
            <button
              type="button"
              disabled={!canBookPermission}
              onClick={() => {
                if (canBookPermission) onRequestAdvanceLate();
              }}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all ${
                canBookPermission
                  ? "border-violet-200 bg-violet-50/90 text-violet-800 hover:bg-violet-100 dark:border-violet-800/70 dark:bg-violet-950/40 dark:text-violet-300 cursor-pointer"
                  : "border-zinc-200 bg-zinc-100 text-zinc-400 opacity-75 cursor-not-allowed dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-500"
              }`}
            >
              <SvgIcon d={canBookPermission ? ICONS.clock : ICONS.lock} />
              <span>
                {canBookPermission
                  ? t(
                      `إذن تأخير (${fmt(remainingCount)} / ${fmt(remainingMinutes)} د)`,
                      `Late Permission (${remainingCount} left / ${remainingMinutes}m)`,
                    )
                  : t("إذن تأخير غير متاح (نفد الرصيد)", "Late Permission Unavailable (0 quota)")}
              </span>
            </button>
          )}
          {onRequestEarlyPermission && (
            <button
              type="button"
              disabled={!canBookPermission}
              onClick={() => {
                if (canBookPermission) onRequestEarlyPermission();
              }}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all ${
                canBookPermission
                  ? "border-indigo-200 bg-indigo-50/90 text-indigo-800 hover:bg-indigo-100 dark:border-indigo-800/70 dark:bg-indigo-950/40 dark:text-indigo-300 cursor-pointer"
                  : "border-zinc-200 bg-zinc-100 text-zinc-400 opacity-75 cursor-not-allowed dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-500"
              }`}
            >
              <SvgIcon d={canBookPermission ? ICONS.logout : ICONS.lock} />
              <span>
                {canBookPermission
                  ? t(
                      `انصراف مبكر (${fmt(remainingCount)} / ${fmt(remainingMinutes)} د)`,
                      `Early Leave (${remainingCount} left / ${remainingMinutes}m)`,
                    )
                  : t("انصراف مبكر غير متاح (نفد الرصيد)", "Early Leave Unavailable (0 quota)")}
              </span>
            </button>
          )}
          {onRequestUnpaidLeave && (
            <button
              type="button"
              onClick={onRequestUnpaidLeave}
              className="inline-flex items-center gap-1.5 rounded-xl border border-teal-200 bg-teal-50/90 px-3 py-1.5 text-xs font-semibold text-teal-800 transition-colors hover:bg-teal-100 dark:border-teal-800/70 dark:bg-teal-950/40 dark:text-teal-300 cursor-pointer"
            >
              <SvgIcon d={ICONS.calendar} />
              <span>{t("إجازة بدون مرتب", "Unpaid Leave")}</span>
            </button>
          )}
          {onRequestLeave && (
            <button
              type="button"
              disabled={!canBookPaidLeave}
              onClick={() => {
                if (canBookPaidLeave) onRequestLeave();
              }}
              title={
                canBookPaidLeave
                  ? t(`رصيد إجازاتك المتاح: ${fmt(acc.requestableDays)} يوم`, `Available leave balance: ${acc.requestableDays}d`)
                  : t("لا يمكنك طلب إجازة سنوية مدفوعة لعدم وجود رصيد متاح", "Cannot request paid annual leave with 0 available balance")
              }
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all ${
                canBookPaidLeave
                  ? "border-emerald-200 bg-emerald-50/90 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800/70 dark:bg-emerald-950/40 dark:text-emerald-300 cursor-pointer"
                  : "border-zinc-200 bg-zinc-100 text-zinc-400 opacity-75 cursor-not-allowed dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-500"
              }`}
            >
              <SvgIcon d={canBookPaidLeave ? ICONS.sun : ICONS.lock} />
              <span>
                {canBookPaidLeave
                  ? t(`إجازة سنوية (${fmt(acc.requestableDays)} يوم)`, `Annual Leave (${acc.requestableDays}d left)`)
                  : t(`إجازة سنوية (${fmt(acc.requestableDays)} يوم)`, `Annual Leave (${acc.requestableDays}d)`)}
              </span>
            </button>
          )}
          {onRequestOvertime && (
            <button
              type="button"
              onClick={onRequestOvertime}
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-1.5 text-xs font-semibold text-amber-800 transition-colors hover:bg-amber-100 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-300 cursor-pointer"
            >
              <SvgIcon d={ICONS.bolt} />
              <span>
                {t(
                  `عمل إضافي (${fmt(cfg.dayOtMultiplier)}x / ${fmt(cfg.nightOtMultiplier)}x)`,
                  `Overtime (${cfg.dayOtMultiplier}x / ${cfg.nightOtMultiplier}x)`,
                )}
              </span>
            </button>
          )}
          {onOpenExpenses && (
            <button
              type="button"
              onClick={onOpenExpenses}
              className="inline-flex items-center gap-1.5 rounded-xl border border-sky-200 bg-sky-50/90 px-3 py-1.5 text-xs font-semibold text-sky-800 transition-colors hover:bg-sky-100 dark:border-sky-800/70 dark:bg-sky-950/40 dark:text-sky-300 cursor-pointer"
            >
              <SvgIcon d={ICONS.receipt} />
              <span>{t("مصروف / مأمورية", "Expense / Ride")}</span>
            </button>
          )}
        </div>
      )}

      <div className="grid gap-5 p-5 md:grid-cols-2">
        {/* Left: Permissions Quota & Ledger */}
        <div className="space-y-4">
          <div className="space-y-3.5 rounded-2xl border border-zinc-200/80 bg-zinc-50/60 p-4 dark:border-zinc-800 dark:bg-zinc-950/50">
            <Meter
              label={t("عدد الأذونات المستخدمة / المحجوزة", "Permissions Used / Booked (Count)")}
              used={usage.count}
              max={cfg.permissionMaxCount}
              isAr={isAr}
            />
            <Meter
              label={t("دقائق الأذونات المستخدمة / المحجوزة", "Permission Minutes Used / Booked")}
              used={usage.minutes}
              max={cfg.permissionMaxMinutes}
              isAr={isAr}
              unit={t("د", "m")}
            />
            <p className="text-[11px] leading-5 text-zinc-500 dark:text-zinc-400">
              {t("المتبقي ", "Remaining: ")}
              <b className="text-zinc-800 dark:text-zinc-200">
                {t(
                  `${fmt(remainingCount)} أذونات / ${fmt(remainingMinutes)} دقيقة`,
                  `${remainingCount} permissions / ${remainingMinutes} mins`,
                )}
              </b>
              {t(
                `. الحد الأقصى ${fmt(cfg.permissionMaxCount)} أذونات و${fmt(cfg.permissionMaxMinutes)} دقيقة شهرياً (${fmt(cfg.permissionMinMinutes)}–${fmt(cfg.permissionMaxSingleMinutes)} دقيقة للإذن الواحد؛ قاعدة الدقيقة الأولى: أقل خصم ٣٠ دقيقة).`,
                `. Max ${cfg.permissionMaxCount} permissions / ${cfg.permissionMaxMinutes} mins per month (${cfg.permissionMinMinutes}–${cfg.permissionMaxSingleMinutes} mins each).`,
              )}
            </p>
          </div>

          {!minPermCheck.ok && (
            <div className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50/90 p-3 text-xs leading-5 text-red-900 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200">
              <SvgIcon d={ICONS.alert} className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
              <div>
                <b className="block text-red-800 dark:text-red-300">
                  {t("سبب عدم إمكانية أخذ إذن جديد هذا الشهر:", "Why you cannot take a new permission:")}
                </b>
                <span>{minPermCheck.reasonAr}</span>
              </div>
            </div>
          )}

          {requiredEnd && (
            <div className="flex items-center justify-between rounded-xl border border-zinc-200/90 bg-zinc-50 px-3.5 py-2.5 dark:border-zinc-800 dark:bg-zinc-900/70">
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                {t("نهاية شيفت اليوم المطلوبة (٨ ساعات)", "Today's Required Shift End (8h)")}
              </span>
              <span className="font-mono text-sm font-bold tabular-nums text-zinc-950 dark:text-white">
                {fmt(formatHm(minutesOfDay(requiredEnd)))}
                {leftMin != null && leftMin > 0 && (
                  <span className="ms-2 text-[11px] font-medium text-zinc-500">
                    ({t(`متبقي ${fmt(leftMin)} د`, `${leftMin}m left`)})
                  </span>
                )}
              </span>
            </div>
          )}

          <div>
            <p className="mb-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300">
              {t("سجل أذونات هذه الدورة (تأخير وانصراف مبكر)", "Current Cycle Permission Log")}
            </p>
            {ledger.length === 0 ? (
              <p className="rounded-xl border border-dashed border-zinc-200 py-4 text-center text-[11px] text-zinc-400 dark:border-zinc-800">
                {t("لا توجد أذونات مسجلة في هذه الدورة.", "No permissions recorded in this cycle.")}
              </p>
            ) : (
              <ul className="max-h-44 space-y-1.5 overflow-y-auto">
                {ledger.map((e) => (
                  <li
                    key={e.id}
                    className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11px] ${
                      e.status === "reversed"
                        ? "border-zinc-100 opacity-50 dark:border-zinc-800"
                        : "border-zinc-200/90 bg-white dark:border-zinc-800 dark:bg-zinc-950/60"
                    }`}
                  >
                    <span className="font-mono text-zinc-500 tabular-nums" dir="ltr">
                      {e.date.slice(5)}
                    </span>
                    <span className="flex flex-1 items-center gap-1.5 text-zinc-800 dark:text-zinc-200 min-w-0">
                      <SvgIcon
                        d={e.kind === "early_leave" ? ICONS.logout : ICONS.clock}
                        className="h-3.5 w-3.5 shrink-0 text-zinc-400"
                      />
                      <span className="truncate">
                        {e.kind === "late"
                          ? t("إذن تأخير صباحي", "Late Permission")
                          : e.kind === "early_leave"
                            ? t("إذن انصراف مبكر", "Early Leave")
                            : t("إذن شهري", "Permission")}{" "}
                        · {fmt(e.actualMinutes)} {t("د", "m")}
                      </span>
                    </span>
                    {e.status === "reversed" ? (
                      <span className="rounded-full bg-zinc-100 px-2 py-0.5 font-bold text-zinc-500 dark:bg-zinc-800">
                        {t("ملغى", "Reversed")}
                      </span>
                    ) : e.covered ? (
                      (e.chargedMinutes || 0) === 0 ? (
                        <span className="rounded-full bg-emerald-100 px-2 py-0.5 font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                          {t("استثناء معتمد (0 د)", "Excused (0m)")}
                        </span>
                      ) : e.requestStatus === "pending" ? (
                        <span className="rounded-full bg-indigo-100 px-2 py-0.5 font-bold text-indigo-800 dark:bg-indigo-950/70 dark:text-indigo-300">
                          −{fmt(e.chargedMinutes)} {t("د · قيد المراجعة", "m · Pending")}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 font-bold text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                          <SvgIcon d={ICONS.check} className="h-3 w-3" />
                          −{fmt(e.chargedMinutes)} {t("د · معتمد", "m · Approved")}
                        </span>
                      )
                    ) : (
                      <span className="rounded-full bg-red-100 px-2 py-0.5 font-bold text-red-700 dark:bg-red-950/70 dark:text-red-300">
                        {t("خصم غير مغطى", "Uncovered")}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Right: Annual Leave Balance & Joining Date */}
        <div className="space-y-3.5 rounded-2xl border border-zinc-200/90 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-950/50">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-bold text-zinc-800 dark:text-zinc-200">
              {t("رصيد الإجازة السنوية", "Annual Leave Balance")}
            </p>
            {acc && (
              <span className="rounded-full bg-sky-100 px-2.5 py-0.5 text-[10px] font-bold text-sky-800 dark:bg-sky-950/70 dark:text-sky-300">
                {isAr ? leavePhaseLabelAr(acc) : leavePhaseLabelEn(acc)}
              </span>
            )}
          </div>

          {hireDate && (
            <div className="flex items-center justify-between rounded-xl border border-zinc-200/80 bg-white px-3 py-2 text-[11px] dark:border-zinc-800 dark:bg-zinc-900/70">
              <span className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
                <SvgIcon d={ICONS.calendar} className="h-3.5 w-3.5" />
                {t("تاريخ التعيين المسجل:", "Recorded Joining Date:")}
              </span>
              <span className="font-mono font-bold tabular-nums text-zinc-800 dark:text-zinc-200" dir="ltr">
                {hireDate}
              </span>
            </div>
          )}

          {acc ? (
            <>
              <div className="flex flex-wrap items-end justify-between gap-2">
                <div className="flex items-end gap-2">
                  <span className="font-mono text-4xl font-black tabular-nums text-zinc-950 dark:text-white">
                    {fmt(acc.requestableDays)}
                  </span>
                  <span className="pb-1 text-xs text-zinc-500 dark:text-zinc-400">
                    {t("يوم متاح للطلب", "days available")}
                    {acc.balance !== acc.requestableDays ? ` (${t("الرصيد الصافي:", "net:")} ${fmt(acc.balance)})` : ""}
                  </span>
                </div>
                {onRequestLeave && canBookPaidLeave && (
                  <button
                    type="button"
                    onClick={onRequestLeave}
                    className="rounded-xl bg-emerald-600 px-3 py-1.5 text-[11px] font-bold text-white shadow-xs transition hover:bg-emerald-500 cursor-pointer"
                  >
                    + {t(`طلب إجازة (${fmt(acc.requestableDays)} يوم)`, `Book Leave (${acc.requestableDays}d)`)}
                  </button>
                )}
                {!canBookPaidLeave && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded-xl border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-bold text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                      <SvgIcon d={ICONS.lock} className="h-3 w-3" />
                      {t("لا يوجد رصيد متاح", "0d Annual Leave")}
                    </span>
                    {onRequestUnpaidLeave && (
                      <button
                        type="button"
                        onClick={onRequestUnpaidLeave}
                        className="rounded-xl bg-teal-600 px-3 py-1.5 text-[11px] font-bold text-white transition hover:bg-teal-500 cursor-pointer"
                      >
                        + {t("إجازة بدون مرتب", "Unpaid Leave")}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Annual Leave Consumption Progress Meter */}
              <Meter
                label={t("المستخدم من إجمالي الاستحقاق السنوي", "Used of Annual Leave Pool")}
                used={Math.round(acc.usedDays * 10) / 10}
                max={Math.max(totalLeavePool, acc.usedDays, 1)}
                isAr={isAr}
                unit={t("يوم", "d")}
              />

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-[11px]">
                <div className="rounded-xl border border-zinc-200/70 bg-white p-2.5 dark:border-zinc-800 dark:bg-zinc-900/70">
                  <div className="font-mono font-bold tabular-nums text-zinc-900 dark:text-white">
                    {fmt(acc.accruedDays)}
                  </div>
                  <div className="text-zinc-500 dark:text-zinc-400">{t("مستحق", "Accrued")}</div>
                </div>
                <div className="rounded-xl border border-emerald-200/70 bg-emerald-50/70 p-2.5 dark:border-emerald-900/50 dark:bg-emerald-950/30">
                  <div className="font-mono font-bold tabular-nums text-emerald-800 dark:text-emerald-300">
                    +{fmt(acc.totalCarryOverDays)}
                  </div>
                  <div className="text-emerald-700 dark:text-emerald-400">{t("مُرحّل", "Carried")}</div>
                </div>
                <div className="rounded-xl border border-zinc-200/70 bg-white p-2.5 dark:border-zinc-800 dark:bg-zinc-900/70">
                  <div className="font-mono font-bold tabular-nums text-zinc-900 dark:text-white">
                    {fmt(acc.usedDays)}
                  </div>
                  <div className="text-zinc-500 dark:text-zinc-400">{t("مستخدم", "Used")}</div>
                </div>
                <div className="rounded-xl border border-zinc-200/70 bg-white p-2.5 dark:border-zinc-800 dark:bg-zinc-900/70">
                  <div className="font-mono font-bold tabular-nums text-zinc-900 dark:text-white">
                    {fmt(acc.monthlyRate)}
                  </div>
                  <div className="text-zinc-500 dark:text-zinc-400">{t("يوم/شهر", "Days/mo")}</div>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-200/70 bg-white/80 p-3 text-[11px] leading-5 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-300 space-y-1">
                {acc.phase === "probation" ? (
                  <p>
                    {acc.leaveLawType === "legacy_21"
                      ? t(
                          `فترة الاختبار تنتهي ${fmt(acc.probationEndsOn)} (قانون عمل قديم — ٢١ يوم أول سنة) — بمجرد إتمام أول ٦ شهور ينزل في رصيدك ١٠٫٥ يوم، ثم يزيد بمعدل ${fmt(cfg.leaveRateYear2)} يوم/شهر ليكتمل ٢١ يوماً بنهاية السنة الأولى. (خلال أول ٦ شهور يمكنك طلب إجازة بدون مرتب).`,
                          `Probation ends on ${acc.probationEndsOn} (Old Labor Law — 21d in Year 1) — upon completing 6 months, 10.5 days drop into your balance, then +${cfg.leaveRateYear2} days/month to reach 21 days at the end of Year 1. (Unpaid Leave is available during the first 6 months).`,
                        )
                      : t(
                          `فترة الاختبار تنتهي ${fmt(acc.probationEndsOn)} — بمجرد إتمام أول ٦ شهور ينزل في رصيدك ٧٫٥ يوم، ثم يزيد بمعدل ${fmt(cfg.leaveRateYear1)} يوم/شهر ليكتمل ١٥ يوماً بنهاية السنة الأولى. (خلال أول ٦ شهور يمكنك طلب إجازة بدون مرتب).`,
                          `Probation ends on ${acc.probationEndsOn} — upon completing 6 months, 7.5 days drop into your balance, then +${cfg.leaveRateYear1} days/month to reach 15 days at the end of Year 1. (Unpaid Leave is available during the first 6 months).`,
                        )}
                  </p>
                ) : acc.phase === "year1" ? (
                  <>
                    <p>
                      {acc.leaveLawType === "legacy_21"
                        ? t(
                            `استحقاق السنة الأولى (قانون عمل قديم — ٢١ يوم): بعد أول ٦ شهور نزل لك ١٠٫٥ يوم، ويزيد الرصيد بمعدل ${fmt(cfg.leaveRateYear2)} يوم/شهر ليكتمل ٢١ يوماً بنهاية السنة الأولى (${fmt(acc.tier2StartsOn)})${acc.totalCarryOverDays > 0 ? ` + رصيد مُرحّل ومعتمد (${fmt(acc.totalCarryOverDays)} يوم)` : ""}.`,
                            `First Year Entitlement (Old Labor Law — 21d): 10.5 days after 6 months + ${cfg.leaveRateYear2} days/month to reach 21 days at the end of Year 1 (${acc.tier2StartsOn})${acc.totalCarryOverDays > 0 ? ` + carried-over & approved (${acc.totalCarryOverDays}d)` : ""}.`,
                          )
                        : t(
                            `استحقاق السنة الأولى: بعد أول ٦ شهور نزل لك ٧٫٥ يوم، ويزيد الرصيد بمعدل ${fmt(cfg.leaveRateYear1)} يوم/شهر ليكتمل ١٥ يوماً بنهاية السنة الأولى (${fmt(acc.tier2StartsOn)})${acc.totalCarryOverDays > 0 ? ` + رصيد مُرحّل ومعتمد (${fmt(acc.totalCarryOverDays)} يوم)` : ""}.`,
                            `First Year Entitlement: 7.5 days after 6 months + ${cfg.leaveRateYear1} days/month to reach 15 days at the end of Year 1 (${acc.tier2StartsOn})${acc.totalCarryOverDays > 0 ? ` + carried-over & approved (${acc.totalCarryOverDays}d)` : ""}.`,
                          )}
                    </p>
                    <p className="text-zinc-500 dark:text-zinc-400">
                      {t(
                        `استحقاق ما بعد السنة الأولى: يرتفع الرصيد إلى ٢١ يوماً في السنة (بواقع ${fmt(cfg.leaveRateYear2)} يوم شهرياً)، ويُضاف إليه الرصيد المُرحّل قانونياً والمُعتمد من الإدارة.`,
                        `Entitlement after the First Year: Balance rises to 21 days/year (at ${cfg.leaveRateYear2} days/month), plus legally carried-over and management-approved balance.`,
                      )}
                    </p>
                  </>
                ) : (
                  <p>
                    {t(
                      `استحقاق ما بعد السنة الأولى: يرتفع الرصيد إلى ٢١ يوماً في السنة (بواقع ${fmt(cfg.leaveRateYear2)} يوم شهرياً)، ويُضاف إليه الرصيد المُرحّل قانونياً (${fmt(acc.legalCarryOverDays)} يوم) والمُعتمد من الإدارة (${fmt(acc.carriedOverApproved)} يوم) — إجمالي المرحّل المضاف: ${fmt(acc.totalCarryOverDays)} يوم.`,
                      `Entitlement after the First Year: Balance rises to 21 days/year (at ${cfg.leaveRateYear2} days/month), plus legally carried-over (${acc.legalCarryOverDays}d) and management-approved (${acc.carriedOverApproved}d) balance — total carried over: ${acc.totalCarryOverDays}d.`,
                    )}
                  </p>
                )}
              </div>
              {hireDateIsFallback && (
                <p className="text-[10px] text-amber-600 dark:text-amber-400">
                  {t(
                    "* محسوب مؤقتًا من تاريخ التسجيل — تواصل مع HR لتأكيد تاريخ تعيينك الفعلي في الشركة.",
                    "* Calculated from registration date — contact HR to set your official company joining date.",
                  )}
                </p>
              )}
            </>
          ) : (
            <p className="text-xs text-zinc-500">
              {t("لم يتم تسجيل تاريخ التعيين بعد.", "Company joining date not set yet.")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
