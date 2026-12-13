"use client";

import { useEffect, useState } from "react";
import { collection, doc, getDoc, getDocs, query, where, type Firestore } from "firebase/firestore";
import type {
  WorkerGeneratePersonalReportDraft,
  WorkerPersonalReportPeriod,
  WorkerPersonalReportType,
} from "@/lib/server/workerAiTypes";
import { cairoDayGap, cairoYmd, formatCairoTime } from "@/lib/worker/cairoTime";
import { getPayrollCycleRange } from "@/lib/worker/hrShared";
import { computeAllowedShiftMs, resolveTodayOvertimeMinutes } from "@/lib/worker/shiftLifecycle";
import { getTaskAssigneeIds, loadTasksForWorker } from "@/lib/worker/tasks";
import { taskDateToCairoYmd } from "@/lib/worker/taskFilters";
import { toast } from "@/lib/worker/feedback";

export interface WorkerAiReportCardProps {
  db: Firestore;
  uid: string;
  workerName: string;
  draft: WorkerGeneratePersonalReportDraft;
}

interface ReportKpi {
  label: string;
  value: string;
}

interface BuiltPersonalReport {
  title: string;
  subtitle: string;
  kpis: ReportKpi[];
  headers: string[];
  rows: string[][];
}

function csvEscape(cell: string): string {
  let s = String(cell ?? "");
  // Neutralize CSV formula injection (=, +, -, @, tab, CR) while keeping plain negative numbers
  if (/^[=+\-@\t\r]/.test(s) && !/^-\d+(?:\.\d+)?$/.test(s.trim())) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function htmlEscape(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtHm(mins: number): string {
  const safe = Math.max(0, Math.round(mins));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

function toDateSafe(val: unknown): Date | null {
  if (!val) return null;
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val;
  if (typeof val === "object" && val !== null) {
    if ("toDate" in val && typeof (val as { toDate: unknown }).toDate === "function") {
      const d = (val as { toDate: () => Date }).toDate();
      return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
    }
    if ("seconds" in val && typeof (val as { seconds: unknown }).seconds === "number") {
      return new Date(Number((val as { seconds: number }).seconds) * 1000);
    }
  }
  if (typeof val === "string" || typeof val === "number") {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Interactive strictly self-scoped Personal Report Card with live Firestore summary,
 * preview table, 1-click UTF-8 BOM CSV export (Arabic Excel ready), and Print / Save PDF.
 */
export function WorkerAiReportCard({
  db,
  uid,
  workerName,
  draft,
}: WorkerAiReportCardProps) {
  const [reportType, setReportType] = useState<WorkerPersonalReportType>(draft.reportType);
  const [period, setPeriod] = useState<WorkerPersonalReportPeriod>(draft.period);
  const [loading, setLoading] = useState(true);
  const [report, setReport] = useState<BuiltPersonalReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const now = new Date();
        const todayYmd = cairoYmd(now);

        const [hrSnap, sessionsSnap, exceptionsSnap, tasksList] = await Promise.all([
          getDoc(doc(db, "settings", "hr")).catch(() => null),
          getDocs(query(collection(db, "workSessions"), where("workerId", "==", uid))).catch(
            () => null,
          ),
          getDocs(query(collection(db, "exceptionRequests"), where("workerId", "==", uid))).catch(
            () => null,
          ),
          loadTasksForWorker(db, uid).catch(() => []),
        ]);

        if (cancelled) return;

        const hrData = hrSnap?.exists() ? (hrSnap.data() as Record<string, unknown>) : {};
        const standardHours =
          typeof hrData.standardHours === "number" && hrData.standardHours > 0
            ? Math.min(hrData.standardHours, 16)
            : 8;
        const monthStartDay =
          typeof hrData.monthStartDay === "number" && hrData.monthStartDay >= 1
            ? hrData.monthStartDay
            : 1;
        const cycleRange = getPayrollCycleRange(now, monthStartDay);

        const inPeriod = (ymd: string): boolean => {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
          if (period === "cycle") return ymd >= cycleRange.startYmd && ymd <= cycleRange.endYmd;
          const gap = cairoDayGap(ymd, todayYmd);
          if (period === "month") return gap >= 0 && gap < 30;
          return gap >= 0 && gap < 7;
        };

        const periodLabel =
          period === "cycle"
            ? `Cycle ${cycleRange.startYmd} → ${cycleRange.endYmd}`
            : period === "month"
              ? `Last 30 Cairo days (to ${todayYmd})`
              : `Last 7 Cairo days (to ${todayYmd})`;

        const rawExceptions = (exceptionsSnap?.docs ?? [])
          .map((d): Record<string, unknown> & { id: string } => ({
            id: d.id,
            ...(d.data() as Record<string, unknown>),
          }))
          .filter((ex) => String(ex.workerId || "") === uid);

        // Strictly own regular non-mission workSessions
        const ownSessions = (sessionsSnap?.docs ?? [])
          .map((d): Record<string, unknown> & { id: string } => ({
            id: d.id,
            ...(d.data() as Record<string, unknown>),
          }))
          .filter(
            (s) =>
              String(s.workerId || "") === uid &&
              !s.id.startsWith("mission_") &&
              s.isExternalMission !== true &&
              inPeriod(String(s.date || "").slice(0, 10)),
          )
          .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

        const ownTasks = tasksList.filter((t) => getTaskAssigneeIds(t).includes(uid));

        let built: BuiltPersonalReport;

        if (reportType === "shifts_hours") {
          let totalMins = 0;
          let totalApprovedOt = 0;
          const rows: string[][] = [];
          for (const s of ownSessions) {
            const dt = String(s.date || "").slice(0, 10);
            const approvedOt = resolveTodayOvertimeMinutes(dt, rawExceptions);
            const capMs = computeAllowedShiftMs(standardHours, approvedOt);
            const startD = toDateSafe(s.startTime);
            const endD = toDateSafe(s.endTime);
            const rawMs =
              typeof s.totalWorkTime === "number" && s.totalWorkTime > 0
                ? s.totalWorkTime
                : typeof s.bankedWorkTime === "number"
                  ? s.bankedWorkTime
                  : 0;
            const cappedMs = Math.min(Math.max(0, rawMs), capMs);
            const workedM = Math.round(cappedMs / 60_000);
            totalMins += workedM;
            totalApprovedOt += approvedOt;
            rows.push([
              dt,
              startD ? formatCairoTime(startD) : "—",
              s.isActive === true ? "Active" : endD ? formatCairoTime(endD) : "—",
              fmtHm(workedM),
              approvedOt > 0 ? `+${approvedOt}m` : "0m",
              s.isActive === true ? "In Progress" : "Completed",
            ]);
          }
          built = {
            title: "My Shifts & Hours Report",
            subtitle: `${workerName} · ${periodLabel}`,
            kpis: [
              { label: "Shifts Logged", value: String(ownSessions.length) },
              { label: "Total Hours", value: fmtHm(totalMins) },
              { label: "Approved OT", value: `+${totalApprovedOt}m` },
            ],
            headers: ["Date (Cairo)", "Clock In", "Clock Out", "Worked", "Approved OT", "Status"],
            rows,
          };
        } else if (reportType === "my_tasks") {
          const open = ownTasks.filter((t) => t.status !== "completed");
          const done = ownTasks.filter((t) => t.status === "completed");
          const pending = ownTasks.filter(
            (t) => t.status === "edit" || t.status === "pending-approval",
          );
          const rows = ownTasks.slice(0, 50).map((t) => [
            String(t.title || "Untitled"),
            String(t.projectName || "General"),
            String(t.status || "assigned"),
            String(t.priority || "medium"),
            taskDateToCairoYmd(t.dueDate) || "—",
          ]);
          built = {
            title: "My Tasks & Deliverables Report",
            subtitle: `${workerName} · As of ${todayYmd} (Cairo)`,
            kpis: [
              { label: "Open Tasks", value: String(open.length) },
              { label: "AM Edit / Sherif", value: String(pending.length) },
              { label: "Completed", value: String(done.length) },
            ],
            headers: ["Task", "Project", "Status", "Priority", "Due Date"],
            rows,
          };
        } else if (reportType === "leave_and_requests") {
          const filteredEx = rawExceptions
            .filter((e) => inPeriod(String(e.exceptionDate || e.date || "").slice(0, 10)))
            .sort((a, b) =>
              String(b.exceptionDate || "").localeCompare(String(a.exceptionDate || "")),
            );
          const approved = filteredEx.filter((e) => String(e.status) === "approved").length;
          const pending = filteredEx.filter((e) => String(e.status) === "pending").length;
          const rows = filteredEx.map((e) => [
            String(e.exceptionDate || e.date || "—").slice(0, 10),
            String(e.type || "request").replace(/_/g, " "),
            String(e.status || "pending"),
            typeof e.lateMinutes === "number"
              ? `${e.lateMinutes}m`
              : typeof e.leaveDays === "number"
                ? `${e.leaveDays}d`
                : "—",
            String(e.reason || "").slice(0, 80),
          ]);
          built = {
            title: "My Leave, Permissions & Requests",
            subtitle: `${workerName} · ${periodLabel}`,
            kpis: [
              { label: "Total Requests", value: String(filteredEx.length) },
              { label: "Approved", value: String(approved) },
              { label: "Pending", value: String(pending) },
            ],
            headers: ["Date", "Type", "Status", "Duration", "Reason"],
            rows,
          };
        } else {
          // full_summary
          let totalMins = 0;
          for (const s of ownSessions) {
            const dt = String(s.date || "").slice(0, 10);
            const approvedOt = resolveTodayOvertimeMinutes(dt, rawExceptions);
            const capMs = computeAllowedShiftMs(standardHours, approvedOt);
            const rawMs =
              typeof s.totalWorkTime === "number" && s.totalWorkTime > 0
                ? s.totalWorkTime
                : typeof s.bankedWorkTime === "number"
                  ? s.bankedWorkTime
                  : 0;
            totalMins += Math.round(Math.min(Math.max(0, rawMs), capMs) / 60_000);
          }
          const openTasks = ownTasks.filter((t) => t.status !== "completed").length;
          const completedTasks = ownTasks.filter((t) => t.status === "completed").length;
          const pendingReq = rawExceptions.filter((e) => String(e.status) === "pending").length;
          built = {
            title: "Personal Activity Summary",
            subtitle: `${workerName} · ${periodLabel}`,
            kpis: [
              { label: "Hours Logged", value: fmtHm(totalMins) },
              { label: "Open / Done Tasks", value: `${openTasks} / ${completedTasks}` },
              { label: "Pending Requests", value: String(pendingReq) },
            ],
            headers: ["Category", "Metric", "Value"],
            rows: [
              ["Attendance", "Regular shifts logged", String(ownSessions.length)],
              ["Attendance", "Total worked hours (approved-OT capped)", fmtHm(totalMins)],
              ["Tasks", "Open assigned tasks", String(openTasks)],
              ["Tasks", "Completed assigned tasks", String(completedTasks)],
              ["Requests", "Pending HR requests", String(pendingReq)],
              ["Requests", "Total recorded requests", String(rawExceptions.length)],
            ],
          };
        }

        setReport(built);
        setError(null);
      } catch {
        if (!cancelled) {
          setError("Could not build personal report right now.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [db, uid, workerName, reportType, period]);

  const handleExportCsv = () => {
    if (!report) return;
    const lines = [
      report.headers.map(csvEscape).join(","),
      ...report.rows.map((r) => r.map(csvEscape).join(",")),
    ];
    // Prepend UTF-8 BOM (\uFEFF) so Arabic renders cleanly in Microsoft Excel!
    const csvContent = `\uFEFF${lines.join("\r\n")}`;
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `mft-personal-${reportType}-${period}-${cairoYmd(new Date())}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast.success("CSV exported");
  };

  const handlePrintPdf = () => {
    if (!report) return;
    const win = window.open("", "_blank", "noopener,noreferrer,width=900,height=700");
    if (!win) {
      toast.warning("Popup blocked — allow popups to print / save PDF.");
      return;
    }
    const kpiHtml = report.kpis
      .map(
        (k) =>
          `<div class="kpi"><div class="kl">${htmlEscape(k.label)}</div><div class="kv">${htmlEscape(k.value)}</div></div>`,
      )
      .join("");
    const thHtml = report.headers.map((h) => `<th>${htmlEscape(h)}</th>`).join("");
    const trHtml =
      report.rows.length > 0
        ? report.rows
            .map(
              (row) =>
                `<tr>${row.map((cell) => `<td>${htmlEscape(cell)}</td>`).join("")}</tr>`,
            )
            .join("")
        : `<tr><td colspan="${report.headers.length}" style="text-align:center;color:#71717a;">No records in this period</td></tr>`;

    win.document.write(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${htmlEscape(report.title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; color: #18181b; padding: 28px; max-width: 860px; margin: 0 auto; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .sub { color: #71717a; font-size: 12px; margin-bottom: 18px; }
    .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 18px; }
    .kpi { border: 1px solid #e4e4e7; border-radius: 10px; padding: 10px 12px; background: #fafafa; }
    .kl { font-size: 11px; color: #71717a; text-transform: uppercase; letter-spacing: 0.04em; }
    .kv { font-size: 18px; font-weight: 700; margin-top: 2px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { border: 1px solid #e4e4e7; padding: 7px 9px; text-align: left; }
    th { background: #f4f4f5; font-weight: 700; }
    @media print { body { padding: 12px; } }
  </style>
</head>
<body>
  <h1>${htmlEscape(report.title)}</h1>
  <div class="sub">${htmlEscape(report.subtitle)} · Strictly Personal Export</div>
  <div class="kpis">${kpiHtml}</div>
  <table><thead><tr>${thHtml}</tr></thead><tbody>${trHtml}</tbody></table>
  <script>window.onload = function () { window.print(); };</script>
</body>
</html>`);
    win.document.close();
  };

  return (
    <div className="rounded-2xl border border-zinc-200/90 bg-white p-3.5 shadow-xs space-y-3 dark:border-zinc-800 dark:bg-zinc-900/90">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-zinc-900 dark:text-zinc-100">
          <svg className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
          </svg>
          <span>Personal Report</span>
        </span>
        <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
          Your Data Only
        </span>
      </div>

      {/* Interactive Report Type & Period Selectors */}
      <div className="grid grid-cols-2 gap-1.5">
        <select
          aria-label="Report type"
          value={reportType}
          onChange={(e) => {
            setLoading(true);
            setReportType(e.target.value as WorkerPersonalReportType);
          }}
          className="rounded-xl border border-zinc-200 bg-zinc-50/70 px-2 py-1.5 text-[11px] font-semibold text-zinc-800 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
        >
          <option value="shifts_hours">Shifts &amp; Hours</option>
          <option value="my_tasks">My Tasks</option>
          <option value="leave_and_requests">Leave &amp; Requests</option>
          <option value="full_summary">Full Summary</option>
        </select>

        <select
          aria-label="Report period"
          value={period}
          onChange={(e) => {
            setLoading(true);
            setPeriod(e.target.value as WorkerPersonalReportPeriod);
          }}
          className="rounded-xl border border-zinc-200 bg-zinc-50/70 px-2 py-1.5 text-[11px] font-semibold text-zinc-800 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
        >
          <option value="week">Last 7 Days</option>
          <option value="cycle">Payroll Cycle</option>
          <option value="month">Last 30 Days</option>
        </select>
      </div>

      {loading ? (
        <div className="py-4 text-center text-[11px] text-zinc-500 dark:text-zinc-400">
          Building your personal report…
        </div>
      ) : error || !report ? (
        <p className="text-[11px] font-semibold text-red-600 dark:text-red-400">
          {error || "Report unavailable."}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-1.5">
            {report.kpis.map((k) => (
              <div
                key={k.label}
                className="rounded-xl border border-zinc-200/80 bg-zinc-50/80 px-2 py-1.5 dark:border-zinc-800 dark:bg-zinc-950/70"
              >
                <p className="truncate text-[9px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  {k.label}
                </p>
                <p className="mt-0.5 text-xs font-extrabold text-zinc-900 dark:text-white tabular-nums">
                  {k.value}
                </p>
              </div>
            ))}
          </div>

          <div className="max-h-40 overflow-auto rounded-xl border border-zinc-200/80 dark:border-zinc-800">
            <table className="w-full border-collapse text-[10px]">
              <thead className="sticky top-0 bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                <tr>
                  {report.headers.map((h) => (
                    <th key={h} className="px-2 py-1.5 text-left font-bold whitespace-nowrap">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                {report.rows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={report.headers.length}
                      className="px-2 py-3 text-center text-zinc-400"
                    >
                      No records in this period
                    </td>
                  </tr>
                ) : (
                  report.rows.slice(0, 8).map((row, ri) => (
                    <tr key={ri} className="text-zinc-700 dark:text-zinc-300">
                      {row.map((cell, ci) => (
                        <td key={ci} dir="auto" className="px-2 py-1 whitespace-nowrap max-w-[130px] truncate">
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {report.rows.length > 8 && (
            <p className="text-[10px] text-zinc-400">
              Showing 8 of {report.rows.length} rows — export CSV or PDF for the full table.
            </p>
          )}

          <div className="grid grid-cols-2 gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-zinc-900 px-3 py-2 text-[11px] font-bold text-white shadow-xs transition hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-700 cursor-pointer"
            >
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              onClick={handlePrintPdf}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 py-2 text-[11px] font-bold text-zinc-800 transition hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200 dark:hover:bg-zinc-800 cursor-pointer"
            >
              <span>Print / PDF</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
