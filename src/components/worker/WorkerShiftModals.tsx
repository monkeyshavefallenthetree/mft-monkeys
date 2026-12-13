"use client";

import type { TaskRow } from "@/lib/worker/tasks";
import type { WorkSessionState } from "@/lib/worker/session";
import { formatCairoTime } from "@/lib/worker/cairoTime";
import ShiftTimerClock from "./ShiftTimerClock";

const MODAL_ICON = {
  play: "M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664zM21 12a9 9 0 11-18 0 9 9 0 0118 0z",
  eye: "M15 12a3 3 0 11-6 0 3 3 0 016 0zM2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z",
  time: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
  check: "M5 13l4 4L19 7",
  bolt: "M13 10V3L4 14h7v7l9-11h-7z",
  close: "M6 18L18 6M6 6l12 12",
};

function ModalIcon({ d, className = "h-4 w-4" }: { d: string; className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

export interface ShiftChoiceModalProps {
  open: boolean;
  firstName: string;
  myActiveTasks: TaskRow[];
  selectedShiftTaskIds: string[];
  onSetSelectedShiftTaskIds: (ids: string[]) => void;
  onToggleShiftTaskSelection: (taskId: string) => void;
  shiftTaskNote: string;
  onChangeShiftTaskNote: (note: string) => void;
  shiftBusy: boolean;
  hasActiveWorkLocations: boolean;
  onStartActiveShift: () => void;
  onChooseBrowseMode: () => void;
  onOpenOutsideLocationModal: () => void;
}

export function ShiftChoiceModal({
  open,
  firstName,
  myActiveTasks,
  selectedShiftTaskIds,
  onSetSelectedShiftTaskIds,
  onToggleShiftTaskSelection,
  shiftTaskNote,
  onChangeShiftTaskNote,
  shiftBusy,
  hasActiveWorkLocations,
  onStartActiveShift,
  onChooseBrowseMode,
  onOpenOutsideLocationModal,
}: ShiftChoiceModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shift-choice-title"
    >
      <div
        dir="rtl"
        className="w-full max-w-xl overflow-hidden rounded-2xl border-2 border-zinc-900 bg-white p-6 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900 animate-scale-in text-right"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
              🟢 بدء يوم العمل وتحديد المهام
            </span>
            <h2 id="shift-choice-title" className="mt-1.5 text-xl font-extrabold tracking-tight text-zinc-900 dark:text-white">
              أهلاً بك يا {firstName}! اختر المهام التي ستعمل عليها اليوم
            </h2>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
              حدد المهام التي ستشتغل عليها في هذا الشيفت، وبمجرد الضغط على (ابدأ الشيفت الآن) سيتم إرسال إشعار فوري للإدارة (يُسمح بتسجيل حضور واحد فقط في اليوم).
            </p>
          </div>
        </div>

        {/* Task Selection List */}
        <div className="mt-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <label className="text-xs font-extrabold text-zinc-800 dark:text-zinc-200">
              📋 المهام المسندة إليك ({myActiveTasks.length}):
            </label>
            {myActiveTasks.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  if (selectedShiftTaskIds.length === myActiveTasks.length) {
                    onSetSelectedShiftTaskIds([]);
                  } else {
                    onSetSelectedShiftTaskIds(myActiveTasks.map((t) => t.id));
                  }
                }}
                className="text-[11px] font-bold text-emerald-600 hover:underline cursor-pointer"
              >
                {selectedShiftTaskIds.length === myActiveTasks.length ? "إلغاء تحديد الكل" : "تحديد كل المهام"}
              </button>
            )}
          </div>

          {myActiveTasks.length > 0 ? (
            <div className="max-h-52 space-y-1.5 overflow-y-auto rounded-xl border border-zinc-200 bg-zinc-50/70 p-2.5 dark:border-zinc-800 dark:bg-zinc-950/50">
              {myActiveTasks.map((t) => {
                const checked = selectedShiftTaskIds.includes(t.id);
                return (
                  <label
                    key={t.id}
                    className={`flex items-start gap-2.5 rounded-xl border p-2.5 text-xs transition cursor-pointer ${
                      checked
                        ? "border-emerald-500 bg-emerald-50/90 dark:border-emerald-600 dark:bg-emerald-950/40"
                        : "border-zinc-200 bg-white hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleShiftTaskSelection(t.id)}
                      className="mt-0.5 h-4 w-4 rounded accent-emerald-600 cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {t.projectName && (
                          <span className="rounded bg-zinc-900 px-1.5 py-0.5 text-[10px] font-bold text-white dark:bg-zinc-700">
                            {t.projectName}
                          </span>
                        )}
                        <span className="font-bold text-zinc-900 dark:text-white">{t.title}</span>
                      </div>
                      <span className="text-[10px] text-zinc-500">
                        الحالة: {t.status === "in-progress" ? "قيد التنفيذ" : "مسندة"} · الأولوية: {t.priority || "medium"}
                      </span>
                    </div>
                  </label>
                );
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-zinc-300 bg-zinc-50 p-3 text-xs text-zinc-500 dark:border-zinc-700 dark:bg-zinc-800/40">
              لا توجد مهام مسندة في القائمة حالياً — يمكنك كتابة المهمة التي ستعمل عليها في الحقل بالأسفل والبدء فوراً.
            </div>
          )}

          <div>
            <label className="block text-[11px] font-bold text-zinc-600 dark:text-zinc-400 mb-1">
              مهمة إضافية أو ملاحظة للأدمن والأكونت مانجر (اختياري):
            </label>
            <input
              type="text"
              value={shiftTaskNote}
              onChange={(e) => onChangeShiftTaskNote(e.target.value)}
              placeholder="مثال: سأبدأ بتعديلات العميل ثم تسليم التصميم..."
              className="w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-emerald-600 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
            />
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={onStartActiveShift}
            disabled={shiftBusy}
            autoFocus
            className="group flex flex-col items-start rounded-xl border-2 border-emerald-500 bg-emerald-50/70 p-4 text-right transition-all hover:-translate-y-0.5 hover:bg-emerald-50 hover:shadow-lg hover:shadow-emerald-600/10 disabled:opacity-60 dark:border-emerald-600 dark:bg-emerald-950/30 dark:hover:bg-emerald-950/50 cursor-pointer"
          >
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-md shadow-emerald-700/20 transition-transform group-hover:scale-105">
              <ModalIcon d={MODAL_ICON.play} className="h-5 w-5" />
            </span>
            <span className="mt-2.5 text-sm font-extrabold text-zinc-900 dark:text-white">
              {shiftBusy ? "جاري بدء الشيفت..." : "ابدأ الشيفت الآن وإبلاغ الإدارة"}
            </span>
            <span className="mt-1 text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-300">
              يبدأ عداد الـ ٨ ساعات + إشعار فوري بالمهام المختارة + شيك إن كل ساعتين.
            </span>
          </button>

          <button
            type="button"
            onClick={onChooseBrowseMode}
            className="group flex flex-col items-start rounded-xl border border-zinc-200 bg-zinc-50/60 p-4 text-right transition-all hover:-translate-y-0.5 hover:border-zinc-300 hover:bg-zinc-100/70 dark:border-zinc-700 dark:bg-zinc-800/40 dark:hover:border-zinc-600 dark:hover:bg-zinc-800/70 cursor-pointer"
          >
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-200 text-zinc-700 transition-transform group-hover:scale-105 dark:bg-zinc-700 dark:text-zinc-200">
              <ModalIcon d={MODAL_ICON.eye} className="h-5 w-5" />
            </span>
            <span className="mt-2.5 text-sm font-bold text-zinc-900 dark:text-white">
              تصفح فقط بدون بدء الشيفت (Just Browsing)
            </span>
            <span className="mt-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              الاطلاع على المهام والتنبيهات بدون تشغيل عداد الشيفت حالياً.
            </span>
          </button>
        </div>

        {hasActiveWorkLocations && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-purple-200 bg-purple-50/70 px-3.5 py-2.5 text-xs text-purple-900 dark:border-purple-900/60 dark:bg-purple-950/30 dark:text-purple-200">
            <span>📍 جهازك بدون GPS داخل الشركة أو في مأمورية خارجية؟</span>
            <button
              type="button"
              onClick={onOpenOutsideLocationModal}
              className="rounded-lg bg-purple-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-purple-700 cursor-pointer"
            >
              🏢 كود المكتب (بدون GPS) / 🚗 طلب مأمورية
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export interface ShiftCompletionOvertimeModalProps {
  open: boolean;
  firstName: string;
  session: WorkSessionState | null;
  allowedMs: number;
  getServerNowMs: () => number;
  firstClockIn: Date | null;
  autoLogoutSeconds: number;
  shiftBusy: boolean;
  showOvertimeForm: boolean;
  onSetShowOvertimeForm: (show: boolean) => void;
  overtimeRequestedMins: number;
  onSetOvertimeRequestedMins: (mins: number) => void;
  overtimeReason: string;
  onSetOvertimeReason: (reason: string) => void;
  overtimeSubmitting: boolean;
  onClockOutFinish: () => void;
  onSubmitOvertime: (mins: number, reason: string) => void;
}

export function ShiftCompletionOvertimeModal({
  open,
  firstName,
  session,
  allowedMs,
  getServerNowMs,
  firstClockIn,
  autoLogoutSeconds,
  shiftBusy,
  showOvertimeForm,
  onSetShowOvertimeForm,
  overtimeRequestedMins,
  onSetOvertimeRequestedMins,
  overtimeReason,
  onSetOvertimeReason,
  overtimeSubmitting,
  onClockOutFinish,
  onSubmitOvertime,
}: ShiftCompletionOvertimeModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shift-end-title"
    >
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-zinc-200 bg-white p-6 shadow-2xl dark:border-zinc-800 dark:bg-zinc-900 animate-scale-in">
        <div className="flex items-center justify-between mb-3">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
            <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
            Shift complete
          </span>
          {!showOvertimeForm && (
            <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-mono font-bold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-300">
              Auto clock-out {Math.floor(autoLogoutSeconds / 60)}:{String(autoLogoutSeconds % 60).padStart(2, "0")}
            </span>
          )}
        </div>

        <h2 id="shift-end-title" className="text-xl font-bold tracking-tight text-zinc-900 dark:text-white">
          {showOvertimeForm ? "Request overtime" : `Great work today, ${firstName}!`}
        </h2>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">
          {showOvertimeForm
            ? "Pick how much extra time you need and tell HR why. Overtime is only counted and extends your shift once an admin approves it."
            : "You've completed today's scheduled hours. Clock out now, or submit an overtime request (takes effect only after admin approval)."}
        </p>

        {!showOvertimeForm ? (
          <div className="mt-6 space-y-4">
            <div className="rounded-xl border border-zinc-100 bg-zinc-50/80 p-4 dark:border-zinc-800 dark:bg-zinc-800/40 text-xs text-zinc-600 dark:text-zinc-300 space-y-1.5">
              <div className="flex justify-between">
                <span className="text-zinc-400">Logged today</span>
                <ShiftTimerClock
                  mode="elapsed"
                  session={session}
                  allowedMs={allowedMs}
                  getServerNowMs={getServerNowMs}
                  className="font-mono font-bold text-zinc-900 dark:text-white"
                />
              </div>
              <div className="flex justify-between">
                <span className="text-zinc-400">First clock-in</span>
                <span>{firstClockIn ? formatCairoTime(firstClockIn) : "—"}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-zinc-400">Status</span>
                <span className="font-semibold text-emerald-600 dark:text-emerald-400">Hours fulfilled</span>
              </div>
            </div>

            <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/80 p-3 text-[11px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
              <ModalIcon d={MODAL_ICON.time} className="mt-px h-3.5 w-3.5 shrink-0" />
              <span>
                To keep your timesheet accurate, you&apos;ll be clocked out automatically in{" "}
                <strong>
                  {Math.floor(autoLogoutSeconds / 60)}:{String(autoLogoutSeconds % 60).padStart(2, "0")}
                </strong>{" "}
                unless an admin approves overtime. You&apos;ll stay signed in.
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 pt-2">
              <button
                type="button"
                autoFocus
                onClick={onClockOutFinish}
                disabled={shiftBusy}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-zinc-900 py-3 text-xs font-bold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 active:scale-95 disabled:opacity-60 transition-all cursor-pointer"
              >
                <ModalIcon d={MODAL_ICON.check} /> Clock out &amp; finish
              </button>

              <button
                type="button"
                onClick={() => {
                  onSetShowOvertimeForm(true);
                  onSetOvertimeRequestedMins(60);
                }}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-amber-300 bg-amber-50 py-3 text-xs font-bold text-amber-800 hover:bg-amber-100 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-900/60 active:scale-95 transition-all cursor-pointer"
              >
                <ModalIcon d={MODAL_ICON.bolt} /> Request overtime
              </button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSubmitOvertime(overtimeRequestedMins, overtimeReason);
            }}
            className="mt-6 space-y-4"
          >
            <div>
              <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1.5">
                Select Overtime Duration *
              </label>
              <div className="grid grid-cols-4 gap-2">
                {[
                  { mins: 30, label: "+30m" },
                  { mins: 60, label: "+1 hr" },
                  { mins: 90, label: "+1.5 hr" },
                  { mins: 120, label: "+2 hr" },
                ].map((opt) => (
                  <button
                    key={opt.mins}
                    type="button"
                    onClick={() => onSetOvertimeRequestedMins(opt.mins)}
                    className={`rounded-lg py-2 text-xs font-bold transition-all cursor-pointer ${
                      overtimeRequestedMins === opt.mins
                        ? "bg-amber-500 text-white shadow-md shadow-amber-500/20"
                        : "border border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="ot-reason">
                Reason for Overtime *
              </label>
              <textarea
                id="ot-reason"
                required
                rows={3}
                value={overtimeReason}
                onChange={(e) => onSetOvertimeReason(e.target.value)}
                placeholder="Describe pending directives or urgent deliverables needing extra time..."
                className="brutal-input resize-none"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => onSetShowOvertimeForm(false)}
                className="rounded-xl border border-zinc-200 px-4 py-2.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              >
                Back
              </button>
              <button
                type="submit"
                disabled={overtimeSubmitting || !overtimeReason.trim()}
                className="rounded-xl bg-amber-600 px-5 py-2.5 text-xs font-bold text-white shadow-md shadow-amber-600/20 hover:bg-amber-500 disabled:opacity-50 active:scale-95 transition-all cursor-pointer"
              >
                {overtimeSubmitting
                  ? "Submitting…"
                  : `Submit Request (+${overtimeRequestedMins}m · Pending Admin Approval)`}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

export interface ProactiveOvertimeModalProps {
  open: boolean;
  overtimeRequestedMins: number;
  onSetOvertimeRequestedMins: (mins: number) => void;
  overtimeReason: string;
  onSetOvertimeReason: (reason: string) => void;
  overtimeSubmitting: boolean;
  onClose: () => void;
  onSubmitOvertime: (mins: number, reason: string) => void;
}

export function ProactiveOvertimeModal({
  open,
  overtimeRequestedMins,
  onSetOvertimeRequestedMins,
  overtimeReason,
  onSetOvertimeReason,
  overtimeSubmitting,
  onClose,
  onSubmitOvertime,
}: ProactiveOvertimeModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="proactive-ot-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-zinc-200 bg-white p-6 shadow-2xl dark:border-zinc-800 dark:bg-zinc-900 animate-scale-in">
        <div className="flex items-center justify-between mb-3">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
            <ModalIcon d={MODAL_ICON.bolt} className="h-3.5 w-3.5" /> Overtime
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
          >
            <ModalIcon d={MODAL_ICON.close} />
          </button>
        </div>

        <h2 id="proactive-ot-title" className="text-xl font-bold tracking-tight text-zinc-900 dark:text-white">
          Request overtime
        </h2>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">
          Need to stay longer than your scheduled shift? Submit a request for admin review — overtime is only counted and extends your shift once an admin approves it.
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSubmitOvertime(overtimeRequestedMins, overtimeReason);
          }}
          className="mt-6 space-y-4"
        >
          <div>
            <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1.5">
              Select Extra Time Needed *
            </label>
            <div className="grid grid-cols-4 gap-2">
              {[
                { mins: 30, label: "+30m" },
                { mins: 60, label: "+1 hr" },
                { mins: 90, label: "+1.5 hr" },
                { mins: 120, label: "+2 hr" },
              ].map((opt) => (
                <button
                  key={opt.mins}
                  type="button"
                  onClick={() => onSetOvertimeRequestedMins(opt.mins)}
                  className={`rounded-lg py-2 text-xs font-bold transition-all cursor-pointer ${
                    overtimeRequestedMins === opt.mins
                      ? "bg-amber-500 text-white shadow-md shadow-amber-500/20"
                      : "border border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1" htmlFor="proactive-ot-reason">
              Reason / Task Reference *
            </label>
            <textarea
              id="proactive-ot-reason"
              required
              rows={3}
              value={overtimeReason}
              onChange={(e) => onSetOvertimeReason(e.target.value)}
              placeholder="Detail why extra time is needed (e.g. resolving priority bug, urgent client directive)..."
              className="brutal-input resize-none"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-zinc-200 px-4 py-2.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={overtimeSubmitting || !overtimeReason.trim()}
              className="rounded-xl bg-amber-600 px-5 py-2.5 text-xs font-bold text-white shadow-md shadow-amber-600/20 hover:bg-amber-500 disabled:opacity-50 active:scale-95 transition-all cursor-pointer"
            >
              {overtimeSubmitting ? "Submitting…" : `Submit Request (+${overtimeRequestedMins}m · Pending Approval)`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
