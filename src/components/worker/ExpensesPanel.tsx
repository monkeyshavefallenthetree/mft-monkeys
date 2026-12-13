"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Firestore } from "firebase/firestore";
import { compressImage, type CompressedImage } from "@/lib/worker/imageCompress";
import {
  createReimbursement,
  submitPurchaseInvoice,
  subscribeMyReimbursements,
  type AttachmentKind,
  type WorkerReimbursement,
} from "@/lib/worker/reimbursements";
import {
  POLICY_2026_DEFAULTS,
  REIMBURSEMENT_STAGE_AR,
  toArabicDigits,
  validateReimbursement,
  type ReimbursementType,
} from "@/lib/worker/hrPolicy2026";
import { cairoYmd } from "@/lib/worker/cairoTime";
import { toast } from "@/lib/worker/feedback";

const ar = toArabicDigits;
const egp = (n?: number | null) =>
  n == null
    ? "—"
    : `${ar(Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 }))} ج.م`;

const STAGE_TONE: Record<string, string> = {
  pre_approval: "bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300",
  pending_invoice: "bg-sky-100 text-sky-800 dark:bg-sky-950/70 dark:text-sky-300",
  review: "bg-orange-100 text-orange-800 dark:bg-orange-950/70 dark:text-orange-300",
  approved: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300",
  rejected: "bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300",
};

type StageFilter = "all" | "active" | "pending_invoice" | "approved" | "rejected";

function ExpenseTypeIcon({ type, className = "h-4 w-4 shrink-0" }: { type: ReimbursementType; className?: string }) {
  if (type === "outdoor") {
    return (
      <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.85} aria-hidden>
        <path strokeLinecap="round" strokeLinejoin="round" d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
        <path strokeLinecap="round" strokeLinejoin="round" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
      </svg>
    );
  }
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.85} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" />
    </svg>
  );
}

function ImageSlot({
  id,
  label,
  hint,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  value: CompressedImage | null;
  onChange: (v: CompressedImage | null) => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (file?: File | null) => {
    if (!file) return;
    setBusy(true);
    try {
      onChange(await compressImage(file));
    } catch (e) {
      toast.error("تعذر تجهيز الصورة", { description: e instanceof Error ? e.message : undefined });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <p className="mb-1.5 text-xs font-semibold text-zinc-700 dark:text-zinc-300">{label}</p>
      <input
        ref={ref}
        id={id}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {value ? (
        <div className="group relative overflow-hidden rounded-xl border border-zinc-200 dark:border-zinc-700">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={value.dataUrl} alt={label} className="h-40 w-full bg-zinc-950 object-contain" />
          <div className="flex items-center justify-between bg-zinc-50 px-2.5 py-1.5 text-[10px] text-zinc-500 dark:bg-zinc-800">
            <span className="font-mono tabular-nums" dir="ltr">
              {Math.round(value.originalBytes / 1024)}KB → {Math.round(value.bytes / 1024)}KB
            </span>
            <button
              type="button"
              onClick={() => onChange(null)}
              className="font-bold text-red-600 hover:underline cursor-pointer"
            >
              إزالة
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => ref.current?.click()}
          className={`flex h-36 w-full flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed text-xs transition cursor-pointer ${
            busy
              ? "border-red-400 bg-red-50 text-red-700 dark:bg-red-950/30"
              : "border-zinc-200 bg-zinc-50/50 text-zinc-500 hover:border-red-400 hover:bg-red-50/40 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-950/40 dark:hover:bg-red-950/20"
          }`}
        >
          <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
          </svg>
          <span className="font-semibold">{busy ? "جارٍ الضغط…" : hint}</span>
          <span className="text-[10px] text-zinc-400">ضغط تلقائي ≤ ٣٠٠ كيلوبايت</span>
        </button>
      )}
    </div>
  );
}

export default function ExpensesPanel({
  db,
  worker,
  invoiceTolerancePct = 0,
}: {
  db: Firestore;
  worker: { uid: string; name: string; email?: string };
  invoiceTolerancePct?: number;
}) {
  const [rows, setRows] = useState<WorkerReimbursement[]>([]);
  const [loading, setLoading] = useState(true);
  const [type, setType] = useState<ReimbursementType>("outdoor");
  const [purpose, setPurpose] = useState("");
  const [date, setDate] = useState(() => cairoYmd());
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [quoteLink, setQuoteLink] = useState("");
  const [shot, setShot] = useState<CompressedImage | null>(null);
  const [busy, setBusy] = useState(false);
  const [invoiceFor, setInvoiceFor] = useState<WorkerReimbursement | null>(null);
  const [stageFilter, setStageFilter] = useState<StageFilter>("all");
  const filterTabRefs = useRef<Record<StageFilter, HTMLButtonElement | null>>({
    all: null,
    active: null,
    pending_invoice: null,
    approved: null,
    rejected: null,
  });

  useEffect(() => {
    return subscribeMyReimbursements(db, worker.uid, (r) => {
      setRows(r);
      setLoading(false);
    });
  }, [db, worker.uid]);

  const summary = useMemo(() => {
    let approvedTotal = 0;
    let pendingTotal = 0;
    let pendingCount = 0;
    let awaitingInvoiceCount = 0;
    for (const r of rows) {
      const val = Number(r.approvedAmount ?? r.invoiceAmount ?? r.amount ?? 0) || 0;
      if (r.stage === "approved") {
        approvedTotal += Number(r.paidAmount ?? r.approvedAmount ?? val) || 0;
      } else if (r.stage !== "rejected") {
        pendingTotal += val;
        pendingCount++;
        if (r.stage === "pending_invoice") awaitingInvoiceCount++;
      }
    }
    return {
      totalCount: rows.length,
      approvedTotal,
      pendingTotal,
      pendingCount,
      awaitingInvoiceCount,
    };
  }, [rows]);

  const filteredRows = useMemo(() => {
    if (stageFilter === "all") return rows;
    if (stageFilter === "active") {
      return rows.filter((r) => r.stage === "pre_approval" || r.stage === "review");
    }
    return rows.filter((r) => r.stage === stageFilter);
  }, [rows, stageFilter]);

  const reset = () => {
    setPurpose("");
    setFrom("");
    setTo("");
    setAmount("");
    setQuoteLink("");
    setShot(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const amt = Number(amount);
    const kind: AttachmentKind = type === "outdoor" ? "ride_screenshot" : "quote";
    const flags = validateReimbursement(
      {
        type,
        stage: type === "outdoor" ? "review" : "pre_approval",
        amount: amt,
        routeFrom: from,
        routeTo: to,
        quoteLink,
        attachmentKinds: shot ? [kind] : [],
        imageHashes: shot ? [shot.sha256] : [],
      },
      {
        knownHashes: rows.flatMap((r) => r.imageHashes ?? []),
        cfg: { ...POLICY_2026_DEFAULTS, invoiceTolerancePct: invoiceTolerancePct ?? 0 },
      },
    );
    const blocking = flags.filter((f) => f.severity === "error");
    if (!purpose.trim()) return toast.warning("اكتب الغرض من المصروف");
    if (blocking.length) {
      return toast.warning("الطلب غير مكتمل", {
        description: blocking.map((f) => f.messageAr).join("\n"),
      });
    }
    setBusy(true);
    try {
      await createReimbursement(
        db,
        worker,
        { type, purpose, date, amount: amt, routeFrom: from, routeTo: to, quoteLink },
        shot ? [{ kind, image: shot }] : [],
      );
      toast.success(
        type === "outdoor" ? "تم إرسال طلب المأمورية للمراجعة" : "تم إرسال طلب الموافقة المسبقة",
        {
          description:
            type === "purchase"
              ? "لا تقم بالشراء قبل وصول الموافقة."
              : "سيضاف المبلغ لراتبك بعد الاعتماد.",
        },
      );
      reset();
    } catch (err) {
      console.error(err);
      toast.error("تعذر إرسال الطلب", { description: "تحقق من الاتصال وحاول مرة أخرى." });
    } finally {
      setBusy(false);
    }
  };

  const FILTER_PILLS: Array<{ id: StageFilter; label: string; count?: number }> = [
    { id: "all", label: "الكل", count: rows.length },
    { id: "active", label: "قيد المراجعة", count: rows.filter((r) => r.stage === "pre_approval" || r.stage === "review").length },
    { id: "pending_invoice", label: "بانتظار الفاتورة", count: summary.awaitingInvoiceCount },
    { id: "approved", label: "معتمد", count: rows.filter((r) => r.stage === "approved").length },
    { id: "rejected", label: "مرفوض", count: rows.filter((r) => r.stage === "rejected").length },
  ];

  return (
    <section className="space-y-4 animate-fade-in" aria-labelledby="expenses-heading" dir="rtl" lang="ar">
      {/* Header + Totals Summary */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="expenses-heading" className="text-xl font-extrabold tracking-tight text-zinc-950 dark:text-white">
            المصروفات والمأموريات
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
            البند ٥ من لائحة HR-POL-2026 — المأموريات بلقطة من تطبيق النقل، والمشتريات بموافقة مسبقة ثم فاتورة مطابقة.
          </p>
        </div>

        <div className="grid grid-cols-3 gap-2">
          <div className="rounded-2xl border border-zinc-200/80 bg-white px-3 py-2 dark:border-zinc-800/80 dark:bg-zinc-900">
            <span className="block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">المعتمد</span>
            <span className="font-mono text-sm font-extrabold tabular-nums text-emerald-700 dark:text-emerald-400">
              {egp(summary.approvedTotal)}
            </span>
          </div>
          <div className="rounded-2xl border border-zinc-200/80 bg-white px-3 py-2 dark:border-zinc-800/80 dark:bg-zinc-900">
            <span className="block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">قيد الانتظار</span>
            <span className="font-mono text-sm font-extrabold tabular-nums text-amber-700 dark:text-amber-400">
              {egp(summary.pendingTotal)}
            </span>
          </div>
          <div className="rounded-2xl border border-zinc-200/80 bg-white px-3 py-2 dark:border-zinc-800/80 dark:bg-zinc-900">
            <span className="block text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">الطلبات</span>
            <span className="font-mono text-sm font-extrabold tabular-nums text-zinc-900 dark:text-white">
              {ar(summary.totalCount)}
            </span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left: New Expense Form */}
        <form onSubmit={(e) => void submit(e)} className="ui-card space-y-4 p-5 sm:p-6 lg:col-span-5" id="worker-expense-form">
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="نوع الطلب">
            {(
              [
                ["outdoor", "مأمورية خارجية"],
                ["purchase", "مشتريات"],
              ] as const
            ).map(([v, l]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={type === v}
                id={`worker-expense-type-${v}`}
                onClick={() => {
                  setType(v);
                  setShot(null);
                }}
                className={`inline-flex items-center justify-center gap-2 rounded-xl border p-3 text-xs font-bold transition cursor-pointer ${
                  type === v
                    ? "border-red-500 bg-red-50 text-red-700 ring-2 ring-red-500/15 dark:bg-red-950/40 dark:text-red-300"
                    : "border-zinc-200 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                }`}
              >
                <ExpenseTypeIcon type={v} />
                <span>{l}</span>
              </button>
            ))}
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300" htmlFor="worker-expense-purpose">
              الغرض *
            </label>
            <input
              id="worker-expense-purpose"
              className="brutal-input"
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder={
                type === "outdoor"
                  ? "مثال: اجتماع مع العميل لتسليم التصميمات"
                  : "مثال: شراء هارد ديسك خارجي للأرشيف"
              }
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300" htmlFor="worker-expense-date">
                التاريخ
              </label>
              <input
                id="worker-expense-date"
                type="date"
                className="brutal-input"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300" htmlFor="worker-expense-amount">
                {type === "outdoor" ? "سعر الرحلة *" : "المبلغ التقديري *"}
              </label>
              <input
                id="worker-expense-amount"
                type="number"
                min={0}
                step="0.01"
                className="brutal-input font-mono tabular-nums"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
          </div>

          {type === "outdoor" ? (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300" htmlFor="worker-expense-from">
                  من *
                </label>
                <input
                  id="worker-expense-from"
                  className="brutal-input"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300" htmlFor="worker-expense-to">
                  إلى *
                </label>
                <input
                  id="worker-expense-to"
                  className="brutal-input"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                />
              </div>
            </div>
          ) : (
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300" htmlFor="worker-expense-link">
                رابط عرض السعر (أو ارفع صورة)
              </label>
              <input
                id="worker-expense-link"
                type="url"
                dir="ltr"
                className="brutal-input"
                placeholder="https://…"
                value={quoteLink}
                onChange={(e) => setQuoteLink(e.target.value)}
              />
            </div>
          )}

          <ImageSlot
            id="worker-expense-image"
            label={type === "outdoor" ? "لقطة شاشة تطبيق النقل *" : "صورة عرض السعر"}
            hint={type === "outdoor" ? "يجب أن تظهر خط السير والبداية والنهاية والسعر" : "ارفع لقطة عرض السعر"}
            value={shot}
            onChange={setShot}
          />

          <button
            type="submit"
            id="worker-expense-submit"
            disabled={busy}
            className="w-full rounded-xl bg-red-600 py-3 text-sm font-bold text-white shadow-md shadow-red-600/20 transition hover:bg-red-700 active:scale-[0.99] disabled:opacity-60 cursor-pointer"
          >
            {busy ? "جارٍ الإرسال…" : type === "outdoor" ? "إرسال للمراجعة" : "طلب موافقة مسبقة"}
          </button>
        </form>

        {/* Right: Filterable Requests List */}
        <div className="ui-card flex flex-col overflow-hidden lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200/80 px-5 py-4 dark:border-zinc-800/90">
            <h3 className="text-sm font-bold text-zinc-950 dark:text-white">طلباتي</h3>
            <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="تصفية المصروفات">
              {FILTER_PILLS.map((p, idx) => {
                const active = stageFilter === p.id;
                return (
                  <button
                    key={p.id}
                    id={`worker-expense-tab-${p.id}`}
                    ref={(el) => {
                      filterTabRefs.current[p.id] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls="worker-expense-tabpanel"
                    tabIndex={active ? 0 : -1}
                    onClick={() => setStageFilter(p.id)}
                    onKeyDown={(e) => {
                      // RTL tablist: ArrowLeft moves forward (+1), ArrowRight moves backward (-1)
                      let nextIdx: number | null = null;
                      if (e.key === "ArrowLeft") nextIdx = (idx + 1) % FILTER_PILLS.length;
                      else if (e.key === "ArrowRight") nextIdx = (idx - 1 + FILTER_PILLS.length) % FILTER_PILLS.length;
                      else if (e.key === "Home") nextIdx = 0;
                      else if (e.key === "End") nextIdx = FILTER_PILLS.length - 1;
                      if (nextIdx === null) return;
                      e.preventDefault();
                      const nextId = FILTER_PILLS[nextIdx]!.id;
                      setStageFilter(nextId);
                      filterTabRefs.current[nextId]?.focus();
                    }}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                      active
                        ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                        : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200/80 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                    }`}
                  >
                    <span>{p.label}</span>
                    {typeof p.count === "number" && p.count > 0 && (
                      <span className="font-mono text-[10px] opacity-80">{ar(p.count)}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div
            id="worker-expense-tabpanel"
            role="tabpanel"
            aria-labelledby={`worker-expense-tab-${stageFilter}`}
            className="flex-1 p-5"
          >
            {loading ? (
              <div className="space-y-2.5">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-20 animate-pulse rounded-xl bg-zinc-100 dark:bg-zinc-800/70" />
                ))}
              </div>
            ) : filteredRows.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl border border-zinc-200 bg-zinc-50 text-zinc-400 dark:border-zinc-800 dark:bg-zinc-950">
                  <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l6-6m-5.5.5h.01m4.99 5h.01M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16l3.5-2 3.5 2 3.5-2 3.5 2z" />
                  </svg>
                </span>
                <p className="mt-3 text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                  {stageFilter === "all" ? "لا توجد طلبات بعد." : "لا توجد طلبات مطابقة لهذه الحالة."}
                </p>
              </div>
            ) : (
              <ul className="space-y-3">
                {filteredRows.map((r) => (
                  <li
                    key={r.id}
                    className="rounded-xl border border-zinc-200/90 bg-zinc-50/40 p-3.5 transition-colors hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-950/50 dark:hover:border-zinc-700"
                  >
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-zinc-200/80 bg-white text-zinc-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
                          <ExpenseTypeIcon type={r.type} />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-bold text-zinc-950 dark:text-white">
                            {r.purpose}
                          </p>
                          <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                            {r.type === "outdoor" && r.routeFrom ? `${r.routeFrom} ← ${r.routeTo} · ` : ""}
                            <span className="font-mono tabular-nums" dir="ltr">
                              {r.date}
                            </span>
                          </p>
                        </div>
                      </div>
                      <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${STAGE_TONE[r.stage] ?? ""}`}>
                        {REIMBURSEMENT_STAGE_AR[r.stage]}
                      </span>
                    </div>

                    <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-zinc-600 dark:text-zinc-400">
                      <span>
                        المطلوب: <b className="font-mono tabular-nums text-zinc-900 dark:text-zinc-100">{egp(r.invoiceAmount ?? r.amount)}</b>
                      </span>
                      {r.approvedAmount != null && (
                        <span>
                          المعتمد:{" "}
                          <b className="font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                            {egp(r.approvedAmount)}
                          </b>
                        </span>
                      )}
                      {r.stage === "approved" && r.paidAmount != null && (
                        <span>
                          المصروف: <b className="font-mono tabular-nums">{egp(r.paidAmount)}</b>
                        </span>
                      )}
                      {r.stage === "approved" &&
                        (r.payoutMethod === "instant_transfer" ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-bold text-violet-800 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-300">
                            <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
                            </svg>
                            تحويل فوري (خارج المرتب)
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300">
                            <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                            </svg>
                            ينزل أول الشهر مع المرتب
                          </span>
                        ))}
                    </div>

                    {r.adminNote && (
                      <p className="mt-2.5 flex items-start gap-1.5 rounded-lg border border-zinc-200/80 bg-white px-2.5 py-1.5 text-[11px] text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300">
                        <svg className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M8 10h.01M12 10h.01M16 10h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                        </svg>
                        <span>{r.adminNote}</span>
                      </p>
                    )}

                    {r.stage === "pending_invoice" && (
                      <button
                        type="button"
                        id={`worker-expense-invoice-${r.id}`}
                        onClick={() => setInvoiceFor(r)}
                        className="mt-2.5 w-full rounded-xl border border-sky-300 bg-sky-50 py-2 text-xs font-bold text-sky-800 transition hover:bg-sky-100 dark:border-sky-800 dark:bg-sky-950/30 dark:text-sky-300 cursor-pointer"
                      >
                        ارفع الفاتورة (حد الموافقة {egp(r.approvedAmount)})
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {invoiceFor && (
        <InvoiceModal
          db={db}
          r={invoiceFor}
          invoiceTolerancePct={invoiceTolerancePct}
          onClose={() => setInvoiceFor(null)}
        />
      )}
    </section>
  );
}

function InvoiceModal({
  db,
  r,
  invoiceTolerancePct = 0,
  onClose,
}: {
  db: Firestore;
  r: WorkerReimbursement;
  invoiceTolerancePct?: number;
  onClose: () => void;
}) {
  const [img, setImg] = useState<CompressedImage | null>(null);
  const [amount, setAmount] = useState(String(r.approvedAmount ?? r.amount ?? ""));
  const [kind, setKind] = useState<"invoice" | "proforma">("invoice");
  const [busy, setBusy] = useState(false);
  const amt = Number(amount);
  const ceiling =
    Number(r.approvedAmount) > 0
      ? Number(r.approvedAmount) * (1 + Math.max(0, invoiceTolerancePct) / 100)
      : 0;
  const over = ceiling > 0 && amt > ceiling;

  const send = async () => {
    if (!img) return toast.warning("ارفع صورة الفاتورة");
    if (!(amt > 0)) return toast.warning("أدخل قيمة الفاتورة");
    setBusy(true);
    try {
      await submitPurchaseInvoice(db, r, amt, [{ kind, image: img }]);
      toast.success("تم رفع الفاتورة للمراجعة");
      onClose();
    } catch (e) {
      console.error(e);
      toast.error("تعذر رفع الفاتورة");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[200] flex items-end justify-center bg-zinc-950/60 p-3 backdrop-blur-sm animate-fade-in sm:items-center"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      dir="rtl"
    >
      <div
        className="w-full max-w-md space-y-4 rounded-3xl border border-zinc-200 bg-white p-6 shadow-2xl animate-scale-in dark:border-zinc-700 dark:bg-zinc-900"
        role="dialog"
        aria-modal="true"
        id="worker-invoice-modal"
      >
        <h3 className="text-base font-bold text-zinc-900 dark:text-white">رفع الفاتورة — {r.purpose}</h3>
        <div className="grid grid-cols-2 gap-2">
          {(
            [
              ["invoice", "فاتورة نهائية"],
              ["proforma", "فاتورة مبدئية"],
            ] as const
          ).map(([v, l]) => (
            <button
              key={v}
              type="button"
              onClick={() => setKind(v)}
              className={`rounded-xl border p-2 text-xs font-bold cursor-pointer ${
                kind === v
                  ? "border-red-500 bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"
                  : "border-zinc-200 text-zinc-600 dark:border-zinc-700 dark:text-zinc-300"
              }`}
            >
              {l}
            </button>
          ))}
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300" htmlFor="worker-invoice-amount">
            قيمة الفاتورة
          </label>
          <input
            id="worker-invoice-amount"
            type="number"
            min={0}
            step="0.01"
            className="brutal-input font-mono tabular-nums"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          {over && (
            <p className="mt-1 text-[11px] font-semibold text-red-600">
              القيمة تتجاوز المبلغ المعتمد مسبقًا ({egp(r.approvedAmount)}) — سيتم صرف المعتمد فقط ما لم توافق الإدارة على الفرق.
            </p>
          )}
        </div>
        <ImageSlot id="worker-invoice-image" label="صورة الفاتورة *" hint="ارفع الفاتورة" value={img} onChange={setImg} />
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-xl border border-zinc-200 py-2.5 text-sm font-semibold text-zinc-700 dark:border-zinc-700 dark:text-zinc-300 cursor-pointer"
          >
            إلغاء
          </button>
          <button
            type="button"
            id="worker-invoice-submit"
            disabled={busy}
            onClick={() => void send()}
            className="flex-1 rounded-xl bg-red-600 py-2.5 text-sm font-bold text-white hover:bg-red-700 disabled:opacity-60 cursor-pointer"
          >
            {busy ? "جارٍ الرفع…" : "إرسال"}
          </button>
        </div>
      </div>
    </div>
  );
}
