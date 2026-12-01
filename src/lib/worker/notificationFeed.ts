/**
 * Pure worker notification center feed normalization, Cairo day-bucketing,
 * category filtering, and relative/Cairo timestamp formatting.
 *
 * Strictly self-scoped: filters out any `adminNotif` / `admin_push_sub` records
 * and ensures workers ONLY ever see their own alerts, own chat messages, and own
 * reviewed requests.
 */

import { cairoDayGap, cairoYmd, formatCairoTime } from "./cairoTime";
import type { AlertRow } from "./alerts";
import type { ChatNotification } from "./chatNotifications";
import type { ExceptionRow } from "./exceptions";
import { formatEmailDisplayName } from "./tasks";

export type WorkerNotifFilter = "all" | "unread" | "chat_tasks" | "hr_shifts";

export type WorkerNotifKind =
  | "chat"
  | "task"
  | "hr_notice"
  | "hr_urgent"
  | "hr_penalty"
  | "shift_schedule"
  | "request_approved"
  | "request_rejected";

export type WorkerNotifSource = "alert" | "chat" | "exception";

export interface WorkerNotificationItem {
  id: string;
  source: WorkerNotifSource;
  sourceId: string;
  /** Local acknowledgment key for read-only sources (e.g. reviewed exceptions). */
  ackKey?: string;
  category: "chat_tasks" | "hr_shifts";
  kind: WorkerNotifKind;
  title: string;
  preview: string;
  sender?: string;
  assignedByName?: string | null;
  assignedByRole?: string | null;
  taskStage?: "assigned" | "in-progress" | "edit" | "pending-approval" | "completed" | null;
  workerNames?: string[] | null;
  finishedAtIso?: string | null;
  editsCount?: number | null;
  editsPreview?: string | null;
  returnedBySherif?: boolean;
  isRead: boolean;
  timestampMs: number;
  cairoDate: string;
  cairoTimeLabel: string;
  /** Safe destination inside the worker portal. */
  destinationTab: "tasks" | "time" | "alerts" | "exceptions";
  taskId?: string;
  badgeText?: string;
}

const GENERIC_ALERT_SENDERS = new Set([
  "system",
  "admin",
  "hr administration",
  "hr",
  "mft",
  "mft studio",
  "team",
]);

function normalizePersonLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("@")) {
    return formatEmailDisplayName(trimmed);
  }
  const low = trimmed.toLowerCase();
  if (low === "super admin" || low === "mft admin" || low === "sherif") {
    return "Sherif";
  }
  return trimmed;
}

const VALID_TASK_STAGES = new Set(["assigned", "in-progress", "edit", "pending-approval", "completed"]);

function resolveAlertTaskStage(
  a: AlertRow,
  isTaskAlert: boolean,
): "assigned" | "in-progress" | "edit" | "pending-approval" | "completed" | null {
  if (!isTaskAlert) return null;
  const raw = typeof a.taskStage === "string" ? a.taskStage.trim().toLowerCase() : "";
  if (VALID_TASK_STAGES.has(raw)) {
    return raw as "assigned" | "in-progress" | "edit" | "pending-approval" | "completed";
  }
  if (a.returnedBySherif === true) return "edit";
  const t = String(a.type || "").toLowerCase();
  const title = String(a.title || "").toLowerCase();
  if (t === "task_approved" || title.includes("approved") || title.includes("completed")) {
    return "completed";
  }
  if (title.includes("review by sherif") || title.includes("submitted for review")) {
    return "pending-approval";
  }
  if (t === "task_rejected" || title.includes("edits by sherif") || title.includes("edit") || title.includes("revision")) {
    return "edit";
  }
  if (title.includes("started") || title.includes("in progress")) {
    return "in-progress";
  }
  return "assigned";
}

/**
 * Resolves a human-readable assigner name (e.g. "Doaa", "Gloria", "Super Admin")
 * from an `alerts` document, ignoring generic placeholders like "System" or bare "Admin".
 */
export function resolveAlertAssignerName(
  a: AlertRow,
  isTaskAlert?: boolean,
): string | null {
  const explicit = normalizePersonLabel(a.assignedByName);
  if (explicit && !GENERIC_ALERT_SENDERS.has(explicit.toLowerCase())) {
    return explicit;
  }
  const fromEmail = normalizePersonLabel(a.assignedByEmail);
  if (fromEmail && !GENERIC_ALERT_SENDERS.has(fromEmail.toLowerCase())) {
    return fromEmail;
  }
  if (isTaskAlert) {
    const fallbackSender = normalizePersonLabel(a.sentBy);
    if (fallbackSender && !GENERIC_ALERT_SENDERS.has(fallbackSender.toLowerCase())) {
      return fallbackSender;
    }
  }
  return null;
}

export type CairoTimeGroupKey = "today" | "yesterday" | "earlier";

export interface WorkerNotifGroup {
  key: CairoTimeGroupKey;
  label: string;
  labelAr: string;
  items: WorkerNotificationItem[];
}

function toTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val.getTime();
  if (typeof val === "object" && val !== null) {
    if ("toDate" in val && typeof (val as { toDate: unknown }).toDate === "function") {
      const d = (val as { toDate: () => Date }).toDate();
      if (d instanceof Date && !Number.isNaN(d.getTime())) return d.getTime();
    }
    if ("seconds" in val && typeof (val as { seconds: unknown }).seconds === "number") {
      return Number((val as { seconds: number }).seconds) * 1000;
    }
  }
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function formatExceptionTypeLabel(type: string): string {
  const map: Record<string, string> = {
    overtime: "Overtime Request",
    annual_leave: "Annual Leave",
    unpaid_leave: "Unpaid Leave",
    sick_leave: "Sick Leave",
    emergency_leave: "Emergency Leave",
    advance_late: "Late Permission",
    early_permission: "Early Leave Permission",
    late: "Late Arrival Excuse",
    absent: "Absence Excuse",
    external_mission: "External Mission",
    advance_request: "Salary Advance",
  };
  return map[type] || type.replace(/_/g, " ");
}

const LEGACY_TASK_TITLE_RE =
  /\b(new task|task assigned|task updated|task approved|task rejected|task review|reassigned)\b/i;

export function classifyAlert(a: AlertRow): {
  category: "chat_tasks" | "hr_shifts";
  kind: WorkerNotifKind;
  destinationTab: "tasks" | "time" | "alerts" | "exceptions";
  taskId?: string;
} {
  const t = String(a.type || "").trim().toLowerCase();
  const taskId = typeof a.taskId === "string" && a.taskId.trim() ? a.taskId.trim() : undefined;
  const hasAssignedBy = typeof a.assignedByName === "string" && a.assignedByName.trim().length > 0;
  const titleText = String(a.title || "");
  const isTaskType =
    t === "task" ||
    t === "task_assigned" ||
    t === "task_updated" ||
    t === "task_approved" ||
    t === "task_rejected";

  if (taskId || hasAssignedBy || isTaskType || LEGACY_TASK_TITLE_RE.test(titleText)) {
    return { category: "chat_tasks", kind: "task", destinationTab: "tasks", taskId };
  }
  if (a.hasPenalty || t === "penalty") {
    return { category: "hr_shifts", kind: "hr_penalty", destinationTab: "alerts" };
  }
  if (a.priority === "high" || t === "urgent_directive" || t === "urgent") {
    return { category: "hr_shifts", kind: "hr_urgent", destinationTab: "alerts" };
  }
  if (t === "schedule" || t === "shift") {
    return { category: "hr_shifts", kind: "shift_schedule", destinationTab: "time" };
  }
  return { category: "hr_shifts", kind: "hr_notice", destinationTab: "alerts" };
}

/**
 * Builds the unified, strictly self-scoped worker notification feed sorted newest first.
 */
export function buildWorkerNotificationFeed(params: {
  uid: string;
  alerts: AlertRow[];
  chatNotifications: ChatNotification[];
  exceptions?: ExceptionRow[];
  ackedExceptionKeys?: ReadonlySet<string>;
  nowMs?: number;
}): WorkerNotificationItem[] {
  const nowMs = params.nowMs ?? Date.now();
  const todayYmd = cairoYmd(new Date(nowMs));
  const acked = params.ackedExceptionKeys ?? new Set<string>();
  const items: WorkerNotificationItem[] = [];

  // 1. Unread chat notifications (strictly own recipientUid)
  for (const c of params.chatNotifications) {
    if (!c || (c.recipientUid && c.recipientUid !== params.uid)) continue;
    const ts = toTimestampMs(c.createdAt) || nowMs;
    const d = new Date(ts);
    items.push({
      id: `chat:${c.id}`,
      source: "chat",
      sourceId: c.id,
      category: "chat_tasks",
      kind: "chat",
      title: c.taskTitle ? `${c.senderName} · ${c.taskTitle}` : `Message from ${c.senderName}`,
      preview: c.messagePreview || "Sent a new message",
      sender: c.senderName,
      isRead: Boolean(c.isRead),
      timestampMs: ts,
      cairoDate: cairoYmd(d),
      cairoTimeLabel: formatCairoTime(d),
      destinationTab: "tasks",
      taskId: c.taskId || undefined,
      badgeText: c.senderRole === "admin" ? "Admin" : "Team",
    });
  }

  // 2. Worker HR alerts & notices (defensively excluding adminNotif / admin_push_sub)
  for (const a of params.alerts) {
    if (!a || a.adminNotif === true || a.type === "admin_push_sub") continue;
    const ts = toTimestampMs(a.sentAt) || toTimestampMs(a.createdAt) || nowMs;
    const d = new Date(ts);
    const meta = classifyAlert(a);
    const badgeText = a.hasPenalty
      ? Number(a.penaltyApplied) > 0
        ? `-${a.penaltyApplied}d`
        : `+${Math.abs(Number(a.penaltyApplied))}d`
      : a.priority === "high" || a.type === "urgent_directive"
        ? "Urgent"
        : undefined;

    const isTaskAlert = meta.kind === "task";
    const assignedByName = resolveAlertAssignerName(a, isTaskAlert);
    const assignedByRole =
      typeof a.assignedByRole === "string" && a.assignedByRole.trim()
        ? a.assignedByRole.trim()
        : null;
    const taskStage = resolveAlertTaskStage(a, isTaskAlert);
    const workerNames = Array.isArray(a.workerNames)
      ? a.workerNames.map((w) => String(w || "").trim()).filter(Boolean)
      : null;
    const finishedAtIso =
      typeof a.finishedAtIso === "string" && a.finishedAtIso.trim()
        ? a.finishedAtIso.trim()
        : null;
    const editsCount =
      typeof a.editsCount === "number" && Number.isFinite(a.editsCount) && a.editsCount > 0
        ? a.editsCount
        : null;
    const editsPreview =
      typeof a.editsPreview === "string" && a.editsPreview.trim()
        ? a.editsPreview.trim().slice(0, 120)
        : null;
    const returnedBySherif = a.returnedBySherif === true;

    items.push({
      id: `alert:${a.id}`,
      source: "alert",
      sourceId: a.id,
      category: meta.category,
      kind: meta.kind,
      title: String(a.title || (isTaskAlert ? "Task Update" : "HR Notice")),
      preview: String(a.message || "").trim() || (isTaskAlert ? "Task notification" : "Administrative update"),
      sender: a.sentBy ? String(a.sentBy) : assignedByName || "HR Administration",
      assignedByName,
      assignedByRole,
      taskStage,
      workerNames,
      finishedAtIso,
      editsCount,
      editsPreview,
      returnedBySherif,
      isRead: Boolean(a.isRead),
      timestampMs: ts,
      cairoDate: cairoYmd(d),
      cairoTimeLabel: formatCairoTime(d),
      destinationTab: meta.destinationTab,
      taskId: meta.taskId,
      badgeText,
    });
  }

  // 3. Own recently reviewed exception requests (approved / rejected within last 14 Cairo days)
  for (const ex of params.exceptions ?? []) {
    if (!ex) continue;
    if (ex.workerId && String(ex.workerId) !== params.uid) continue;
    const status = String(ex.status || "pending").toLowerCase();
    if (status !== "approved" && status !== "rejected") continue;

    const ts =
      toTimestampMs(ex.reviewedAt) ||
      toTimestampMs(ex.updatedAt) ||
      toTimestampMs(ex.createdAt);
    if (!ts) continue;

    const d = new Date(ts);
    const evDate = cairoYmd(d);
    const dayGap = cairoDayGap(evDate, todayYmd);
    if (dayGap > 14 || dayGap < -1) continue;

    const ackKey = `${ex.id}:${status}`;
    // Only surface as unread when reviewed recently (<= 72h) and not acknowledged locally
    const isFresh = nowMs - ts <= 72 * 3_600_000;
    const isRead = acked.has(ackKey) || !isFresh;
    const typeLabel = formatExceptionTypeLabel(String(ex.type || "request"));
    const exDate = String(ex.exceptionDate || evDate).slice(0, 10);
    const adminNote = typeof ex.adminResponse === "string" && ex.adminResponse.trim() ? ex.adminResponse.trim() : "";
    const mins = typeof ex.lateMinutes === "number" && ex.lateMinutes > 0 ? ex.lateMinutes : null;

    items.push({
      id: `exception:${ex.id}:${status}`,
      source: "exception",
      sourceId: ex.id,
      ackKey,
      category: "hr_shifts",
      kind: status === "approved" ? "request_approved" : "request_rejected",
      title:
        status === "approved"
          ? `${typeLabel} Approved`
          : `${typeLabel} Rejected`,
      preview: adminNote
        ? `${exDate} — ${adminNote}`
        : mins && ex.type === "overtime"
          ? `${exDate} · +${mins}m overtime ${status}`
          : `Request for ${exDate} was ${status} by HR.`,
      sender: "HR Review",
      isRead,
      timestampMs: ts,
      cairoDate: evDate,
      cairoTimeLabel: formatCairoTime(d),
      destinationTab: "exceptions",
      badgeText: status === "approved" ? "Approved" : "Rejected",
    });
  }

  items.sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) return b.timestampMs - a.timestampMs;
    return a.id.localeCompare(b.id);
  });

  return items;
}

export function filterWorkerNotifications(
  items: WorkerNotificationItem[],
  filter: WorkerNotifFilter,
): WorkerNotificationItem[] {
  if (filter === "all") return items;
  if (filter === "unread") return items.filter((i) => !i.isRead);
  return items.filter((i) => i.category === filter);
}

/**
 * Groups notifications into Cairo calendar buckets: Today / Yesterday / Earlier.
 */
export function groupNotificationsByCairoDay(
  items: WorkerNotificationItem[],
  todayCairoYmd: string,
): WorkerNotifGroup[] {
  const buckets: Record<CairoTimeGroupKey, WorkerNotificationItem[]> = {
    today: [],
    yesterday: [],
    earlier: [],
  };

  for (const item of items) {
    const gap = cairoDayGap(item.cairoDate, todayCairoYmd);
    if (gap <= 0) buckets.today.push(item);
    else if (gap === 1) buckets.yesterday.push(item);
    else buckets.earlier.push(item);
  }

  const out: WorkerNotifGroup[] = [];
  if (buckets.today.length > 0) {
    out.push({ key: "today", label: "Today", labelAr: "اليوم", items: buckets.today });
  }
  if (buckets.yesterday.length > 0) {
    out.push({ key: "yesterday", label: "Yesterday", labelAr: "أمس", items: buckets.yesterday });
  }
  if (buckets.earlier.length > 0) {
    out.push({ key: "earlier", label: "Earlier", labelAr: "سابقًا", items: buckets.earlier });
  }
  return out;
}

/**
 * Compact relative time with Cairo-date fallback for items older than 24 hours.
 */
export function formatWorkerNotifTime(
  item: Pick<WorkerNotificationItem, "timestampMs" | "cairoDate" | "cairoTimeLabel">,
  nowMs: number,
  todayCairoYmd: string,
): { short: string; tooltip: string } {
  const tooltip = `${item.cairoDate} · ${item.cairoTimeLabel} (Cairo)`;
  if (!item.timestampMs) return { short: "Just now", tooltip };

  const diffSec = Math.max(0, Math.floor((nowMs - item.timestampMs) / 1000));
  if (diffSec < 60) return { short: "Just now", tooltip };
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return { short: `${diffMin}m`, tooltip };
  const diffHr = Math.floor(diffMin / 60);
  const gap = cairoDayGap(item.cairoDate, todayCairoYmd);
  if (gap <= 0 && diffHr < 24) return { short: `${diffHr}h`, tooltip };
  if (gap === 1) return { short: `Yesterday · ${item.cairoTimeLabel}`, tooltip };
  return { short: `${item.cairoDate.slice(5)} · ${item.cairoTimeLabel}`, tooltip };
}
