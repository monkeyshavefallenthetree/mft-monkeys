/**
 * Pure filtering, project-rail summarization, Cairo-timezone due-date math,
 * smart sorting, grouping, unread chat aggregation, and preference persistence
 * for the Worker Tasks & Projects workspace.
 *
 * Zero Firebase runtime dependencies so all logic can be unit-tested directly
 * under Node across Africa/Cairo and UTC timezones.
 */

import { cairoDayGap, cairoYmd } from "./cairoTime";
import type { ChatNotification } from "./chatNotifications";
import type { ProjectRow, TaskRow } from "./tasks";

export const ALL_PROJECTS_ID = "all";
export const GENERAL_PROJECT_ID = "__general__";
export const GENERAL_PROJECT_LABEL = "General";

export type TaskViewMode = "list" | "board" | "calendar";
export type TaskScopeFilter = "all" | "assigned-me" | "created-me";
export type TaskStatusFilter =
  | "all"
  | "assigned"
  | "in-progress"
  | "edit"
  | "pending-approval"
  | "completed";
export type TaskPriorityFilter = "all" | "urgent" | "high" | "medium" | "low";
export type TaskDueFilter = "all" | "overdue" | "today" | "week" | "none";
export type TaskSortOption = "smart" | "due" | "updated" | "project";

/**
 * Optional external filter trigger passed from DashboardApp (e.g. Today Hero KPI
 * strip or Cmd+K command palette) into TasksPanel.
 */
export type TasksExternalFilter = {
  seq: number;
  projectId?: string | null;
  status?: TaskStatusFilter | null;
  priority?: TaskPriorityFilter | null;
  due?: TaskDueFilter | null;
  scope?: TaskScopeFilter | null;
  groupByProject?: boolean | null;
  resetOthers?: boolean;
};

export interface TaskFilterState {
  projectId: string;
  scope: TaskScopeFilter;
  status: TaskStatusFilter;
  priority: TaskPriorityFilter;
  due: TaskDueFilter;
  department: string;
  search: string;
  sortBy: TaskSortOption;
  selectedDateYmd?: string | null;
}

export const DEFAULT_TASK_FILTERS: TaskFilterState = {
  projectId: ALL_PROJECTS_ID,
  scope: "all",
  status: "all",
  priority: "all",
  due: "all",
  department: "all",
  search: "",
  sortBy: "smart",
  selectedDateYmd: null,
};

export interface ProjectAccent {
  id: string;
  dot: string;
  bar: string;
  pill: string;
  softBg: string;
  ring: string;
}

const PROJECT_ACCENTS: ProjectAccent[] = [
  {
    id: "crimson",
    dot: "bg-rose-500",
    bar: "bg-rose-500",
    pill: "border-rose-200/80 bg-rose-50/80 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300",
    softBg: "bg-rose-500/10 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400",
    ring: "ring-rose-500/20",
  },
  {
    id: "indigo",
    dot: "bg-indigo-500",
    bar: "bg-indigo-500",
    pill: "border-indigo-200/80 bg-indigo-50/80 text-indigo-700 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-300",
    softBg: "bg-indigo-500/10 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400",
    ring: "ring-indigo-500/20",
  },
  {
    id: "emerald",
    dot: "bg-emerald-500",
    bar: "bg-emerald-500",
    pill: "border-emerald-200/80 bg-emerald-50/80 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300",
    softBg: "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400",
    ring: "ring-emerald-500/20",
  },
  {
    id: "sky",
    dot: "bg-sky-500",
    bar: "bg-sky-500",
    pill: "border-sky-200/80 bg-sky-50/80 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300",
    softBg: "bg-sky-500/10 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400",
    ring: "ring-sky-500/20",
  },
  {
    id: "amber",
    dot: "bg-amber-500",
    bar: "bg-amber-500",
    pill: "border-amber-200/80 bg-amber-50/80 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300",
    softBg: "bg-amber-500/10 text-amber-700 dark:bg-amber-500/15 dark:text-amber-400",
    ring: "ring-amber-500/20",
  },
  {
    id: "violet",
    dot: "bg-violet-500",
    bar: "bg-violet-500",
    pill: "border-violet-200/80 bg-violet-50/80 text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/40 dark:text-violet-300",
    softBg: "bg-violet-500/10 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400",
    ring: "ring-violet-500/20",
  },
  {
    id: "teal",
    dot: "bg-teal-500",
    bar: "bg-teal-500",
    pill: "border-teal-200/80 bg-teal-50/80 text-teal-700 dark:border-teal-900/60 dark:bg-teal-950/40 dark:text-teal-300",
    softBg: "bg-teal-500/10 text-teal-600 dark:bg-teal-500/15 dark:text-teal-400",
    ring: "ring-teal-500/20",
  },
  {
    id: "orange",
    dot: "bg-orange-500",
    bar: "bg-orange-500",
    pill: "border-orange-200/80 bg-orange-50/80 text-orange-700 dark:border-orange-900/60 dark:bg-orange-950/40 dark:text-orange-300",
    softBg: "bg-orange-500/10 text-orange-600 dark:bg-orange-500/15 dark:text-orange-400",
    ring: "ring-orange-500/20",
  },
];

const GENERAL_ACCENT: ProjectAccent = {
  id: "zinc",
  dot: "bg-zinc-400 dark:bg-zinc-500",
  bar: "bg-zinc-500",
  pill: "border-zinc-200/80 bg-zinc-100/80 text-zinc-700 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-300",
  softBg: "bg-zinc-500/10 text-zinc-600 dark:bg-zinc-500/15 dark:text-zinc-400",
  ring: "ring-zinc-500/20",
};

/** Deterministic, refined Studio color tag for a project ID. */
export function getProjectAccent(projectId?: string | null): ProjectAccent {
  if (!projectId || projectId === GENERAL_PROJECT_ID || projectId === ALL_PROJECTS_ID) {
    return GENERAL_ACCENT;
  }
  let hash = 0;
  for (let i = 0; i < projectId.length; i++) {
    hash = (hash * 31 + projectId.charCodeAt(i)) >>> 0;
  }
  return PROJECT_ACCENTS[hash % PROJECT_ACCENTS.length]!;
}

/** Pure HTML tag & entity stripper for search indexing without browser DOM APIs. */
export function stripHtmlForSearch(raw?: string | null): string {
  if (!raw) return "";
  return String(raw)
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Pure mirror of `getTaskAssigneeIds` from `tasks.ts` (zero Firebase runtime import).
 */
export function extractTaskAssigneeIds(task: TaskRow | null | undefined): string[] {
  if (!task) return [];
  const raw = task.assignedTo;
  let fromAssignedTo: string[] = [];
  if (Array.isArray(raw)) {
    fromAssignedTo = raw.filter(
      (x) => Boolean(x) && String(x).toLowerCase() !== "unassigned",
    );
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed && trimmed.toLowerCase() !== "unassigned") {
      fromAssignedTo = [trimmed];
    }
  }
  if (fromAssignedTo.length > 0) {
    return Array.from(new Set(fromAssignedTo));
  }
  if (Array.isArray(task.assignedWorkerIds) && task.assignedWorkerIds.length > 0) {
    const rawAssignedTo = task.assignedTo;
    if (
      rawAssignedTo === undefined ||
      (rawAssignedTo !== "" && !(Array.isArray(rawAssignedTo) && rawAssignedTo.length === 0))
    ) {
      return Array.from(new Set(task.assignedWorkerIds.map(String).filter(Boolean)));
    }
  }
  if (
    task.workerId &&
    typeof task.workerId === "string" &&
    task.workerId.toLowerCase() !== "unassigned" &&
    !task.assignedTo
  ) {
    return [task.workerId];
  }
  return [];
}

/** Normalizes task status into one of the five canonical workflow stages. */
export function normalizeTaskStatus(
  status?: string | null,
): "assigned" | "in-progress" | "edit" | "pending-approval" | "completed" {
  switch ((status || "").toLowerCase()) {
    case "in-progress":
      return "in-progress";
    case "edit":
      return "edit";
    case "pending-approval":
      return "pending-approval";
    case "completed":
      return "completed";
    default:
      return "assigned";
  }
}

/** Normalizes task priority into urgent | high | medium | low. */
export function normalizeTaskPriority(
  priority?: string | null,
): "urgent" | "high" | "medium" | "low" {
  switch ((priority || "").toLowerCase()) {
    case "urgent":
      return "urgent";
    case "high":
      return "high";
    case "low":
      return "low";
    default:
      return "medium";
  }
}

/**
 * Parses Firestore Timestamp, `{ seconds }`, Date, YYYY-MM-DD, or ISO string.
 * Date-only `"YYYY-MM-DD"` strings are anchored at 12:00 UTC so Cairo/UTC calendar
 * dates never drift backward or forward by a day.
 */
export function parseTaskDueDate(val: unknown): Date | null {
  if (!val) return null;
  if (typeof val === "object" && val !== null) {
    const maybeTs = val as { toDate?: () => Date; seconds?: number };
    if (typeof maybeTs.toDate === "function") {
      const d = maybeTs.toDate();
      return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
    }
    if (val instanceof Date) {
      return Number.isNaN(val.getTime()) ? null : val;
    }
    if (typeof maybeTs.seconds === "number" && Number.isFinite(maybeTs.seconds)) {
      const d = new Date(maybeTs.seconds * 1000);
      return Number.isNaN(d.getTime()) ? null : d;
    }
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const str = String(val).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const d = new Date(`${str}T12:00:00Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Returns the Africa/Cairo calendar date (`YYYY-MM-DD`) of a task date field. */
export function taskDateToCairoYmd(val: unknown): string | null {
  if (typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
    return val.trim();
  }
  const d = parseTaskDueDate(val);
  if (!d) return null;
  return cairoYmd(d);
}

/**
 * Converts a `YYYY-MM-DD` date-picker value into a UTC-noon Date so the calendar
 * day never shifts backward or forward in negative-UTC or Africa/Cairo timezones.
 */
export function ymdToNoonUtcDate(ymd: string | null | undefined): Date | null {
  const trimmed = (ymd || "").trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const d = new Date(`${trimmed}T12:00:00Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return parseTaskDueDate(trimmed);
}

/** Adds `offsetDays` calendar days to `baseNow`'s Africa/Cairo date and returns `YYYY-MM-DD`. */
export function addCairoDaysYmd(offsetDays: number, baseNow: Date = new Date()): string {
  const baseYmd = cairoYmd(baseNow);
  const d = new Date(`${baseYmd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return cairoYmd(d);
}

export interface TaskDueStatus {
  hasDue: boolean;
  dueDate: Date | null;
  dueYmd: string | null;
  /** Positive = days until due, 0 = due today, negative = days overdue (Cairo calendar days). */
  dayDiff: number | null;
  isCompleted: boolean;
  isOverdue: boolean;
  isDueToday: boolean;
  isDueThisWeek: boolean;
  shortDate: string;
  badgeLabel: string;
  tone: "overdue" | "today" | "soon" | "upcoming" | "completed" | "none";
}

/** Computes Cairo-timezone due-date status and human-readable countdown label. */
export function getTaskDueStatus(
  task: Pick<TaskRow, "dueDate" | "status">,
  now: Date = new Date(),
): TaskDueStatus {
  const isCompleted = normalizeTaskStatus(task.status) === "completed";
  const dueDate = parseTaskDueDate(task.dueDate);
  const dueYmd = taskDateToCairoYmd(task.dueDate);

  if (!dueDate || !dueYmd) {
    return {
      hasDue: false,
      dueDate: null,
      dueYmd: null,
      dayDiff: null,
      isCompleted,
      isOverdue: false,
      isDueToday: false,
      isDueThisWeek: false,
      shortDate: "",
      badgeLabel: "No due date",
      tone: "none",
    };
  }

  const todayYmd = cairoYmd(now);
  const dayDiff = cairoDayGap(todayYmd, dueYmd);
  const shortDate = dueDate.toLocaleDateString("en-US", {
    timeZone: "Africa/Cairo",
    month: "short",
    day: "numeric",
  });

  if (isCompleted) {
    return {
      hasDue: true,
      dueDate,
      dueYmd,
      dayDiff,
      isCompleted: true,
      isOverdue: false,
      isDueToday: false,
      isDueThisWeek: false,
      shortDate,
      badgeLabel: shortDate,
      tone: "completed",
    };
  }

  const isOverdue = dayDiff < 0;
  const isDueToday = dayDiff === 0;
  const isDueThisWeek = dayDiff >= 0 && dayDiff <= 7;

  let badgeLabel = shortDate;
  let tone: TaskDueStatus["tone"] = "upcoming";

  if (isOverdue) {
    badgeLabel = `Overdue ${Math.abs(dayDiff)}d`;
    tone = "overdue";
  } else if (isDueToday) {
    badgeLabel = "Due today";
    tone = "today";
  } else if (dayDiff === 1) {
    badgeLabel = "Tomorrow";
    tone = "soon";
  } else if (dayDiff <= 7) {
    badgeLabel = `In ${dayDiff}d`;
    tone = dayDiff <= 3 ? "soon" : "upcoming";
  }

  return {
    hasDue: true,
    dueDate,
    dueYmd,
    dayDiff,
    isCompleted: false,
    isOverdue,
    isDueToday,
    isDueThisWeek,
    shortDate,
    badgeLabel,
    tone,
  };
}

export function isTaskOverdue(
  task: Pick<TaskRow, "dueDate" | "status">,
  now: Date = new Date(),
): boolean {
  return getTaskDueStatus(task, now).isOverdue;
}

export function isTaskDueToday(
  task: Pick<TaskRow, "dueDate" | "status">,
  now: Date = new Date(),
): boolean {
  return getTaskDueStatus(task, now).isDueToday;
}

export function isTaskDueThisWeek(
  task: Pick<TaskRow, "dueDate" | "status">,
  now: Date = new Date(),
): boolean {
  return getTaskDueStatus(task, now).isDueThisWeek;
}

export function isTaskUrgent(task: Pick<TaskRow, "priority" | "status">): boolean {
  if (normalizeTaskStatus(task.status) === "completed") return false;
  const p = normalizeTaskPriority(task.priority);
  return p === "urgent" || p === "high";
}

export interface UnreadChatCounts {
  byTaskId: Record<string, number>;
  byProjectChatId: Record<string, number>;
  byProjectTotal: Record<string, number>;
  totalUnread: number;
}

/**
 * Aggregates unread task chat and project group chat counts from live
 * `chatNotifications` (already subscribed in DashboardApp).
 */
export function buildUnreadChatCounts(
  chatNotifications?: ChatNotification[] | null,
  tasks?: TaskRow[],
): UnreadChatCounts {
  const byTaskId: Record<string, number> = {};
  const byProjectChatId: Record<string, number> = {};
  const byProjectTotal: Record<string, number> = {};

  if (!Array.isArray(chatNotifications) || chatNotifications.length === 0) {
    return { byTaskId, byProjectChatId, byProjectTotal, totalUnread: 0 };
  }

  const taskProjectMap = new Map<string, string>();
  if (Array.isArray(tasks)) {
    for (const t of tasks) {
      if (t.id && t.projectId) taskProjectMap.set(t.id, t.projectId);
    }
  }

  let totalUnread = 0;
  for (const n of chatNotifications) {
    if (!n || n.isRead) continue;
    totalUnread++;
    const rawTaskId = typeof n.taskId === "string" ? n.taskId.trim() : "";
    const extraProjectId = (n as { projectId?: string; chatType?: string }).projectId;
    const chatType = (n as { chatType?: string }).chatType;

    if (rawTaskId.startsWith("project:")) {
      const pid = rawTaskId.slice("project:".length).trim();
      if (pid) {
        byProjectChatId[pid] = (byProjectChatId[pid] ?? 0) + 1;
        byProjectTotal[pid] = (byProjectTotal[pid] ?? 0) + 1;
      }
    } else if (chatType === "project" && typeof extraProjectId === "string" && extraProjectId.trim()) {
      const pid = extraProjectId.trim();
      byProjectChatId[pid] = (byProjectChatId[pid] ?? 0) + 1;
      byProjectTotal[pid] = (byProjectTotal[pid] ?? 0) + 1;
    } else if (rawTaskId) {
      byTaskId[rawTaskId] = (byTaskId[rawTaskId] ?? 0) + 1;
      const pid = taskProjectMap.get(rawTaskId) || (typeof extraProjectId === "string" ? extraProjectId : "");
      if (pid) {
        byProjectTotal[pid] = (byProjectTotal[pid] ?? 0) + 1;
      }
    }
  }

  return { byTaskId, byProjectChatId, byProjectTotal, totalUnread };
}

/** Resolves a human-friendly project title from the projects list or task fallback. */
export function resolveProjectName(
  projectId: string | undefined | null,
  projects: ProjectRow[],
  fallbackTaskProjectName?: string,
): string {
  if (!projectId || projectId === GENERAL_PROJECT_ID) return GENERAL_PROJECT_LABEL;
  const found = projects.find((p) => p.id === projectId);
  if (found) {
    const label = (found.name || (found.title as string) || "").trim();
    if (label) return label;
  }
  if (fallbackTaskProjectName && fallbackTaskProjectName.trim()) {
    return fallbackTaskProjectName.trim();
  }
  return projectId;
}

export interface ProjectFilterSummary {
  id: string;
  name: string;
  isGeneral: boolean;
  totalCount: number;
  openCount: number;
  todoCount: number;
  inProgressCount: number;
  inReviewCount: number;
  completedCount: number;
  overdueCount: number;
  dueTodayCount: number;
  completionRate: number;
  unreadChatCount: number;
  projectChatUnreadCount: number;
  accent: ProjectAccent;
  project: ProjectRow | null;
}

/**
 * Builds per-project rail pills derived from visible projects + tasks,
 * sorted by active (open) task count descending, then total tasks descending,
 * then unread chats descending, then alphabetical name (with General at the end).
 */
export function buildProjectFilterSummaries(params: {
  projects: ProjectRow[];
  tasks: TaskRow[];
  scope?: TaskScopeFilter;
  uid?: string;
  chatNotifications?: ChatNotification[] | null;
  now?: Date;
}): ProjectFilterSummary[] {
  const { projects, tasks, scope = "all", uid = "", chatNotifications, now = new Date() } = params;
  const unread = buildUnreadChatCounts(chatNotifications, tasks);

  // Scope tasks first so per-project counters reflect "My Tasks" vs "All Tasks"
  const scopedTasks = tasks.filter((t) => {
    if (scope === "assigned-me") return extractTaskAssigneeIds(t).includes(uid);
    if (scope === "created-me") return t.createdBy === uid;
    return true;
  });

  const projectById = new Map<string, ProjectRow>();
  for (const p of projects) {
    if (p?.id) projectById.set(p.id, p);
  }

  const bucketMap = new Map<
    string,
    {
      id: string;
      name: string;
      isGeneral: boolean;
      tasks: TaskRow[];
      project: ProjectRow | null;
    }
  >();

  // Seed all visible projects so workers can jump into any project workspace / chat
  for (const p of projects) {
    if (!p?.id) continue;
    bucketMap.set(p.id, {
      id: p.id,
      name: resolveProjectName(p.id, projects),
      isGeneral: false,
      tasks: [],
      project: p,
    });
  }

  // Fold in tasks (including any referenced project not in `projects` or General tasks)
  for (const t of scopedTasks) {
    const pid = t.projectId?.trim() || GENERAL_PROJECT_ID;
    const isGeneral = pid === GENERAL_PROJECT_ID;
    if (!bucketMap.has(pid)) {
      bucketMap.set(pid, {
        id: pid,
        name: resolveProjectName(pid, projects, t.projectName),
        isGeneral,
        tasks: [],
        project: isGeneral ? null : projectById.get(pid) ?? null,
      });
    }
    bucketMap.get(pid)!.tasks.push(t);
  }

  const summaries: ProjectFilterSummary[] = [];
  for (const entry of bucketMap.values()) {
    let todoCount = 0;
    let inProgressCount = 0;
    let inReviewCount = 0;
    let completedCount = 0;
    let overdueCount = 0;
    let dueTodayCount = 0;

    for (const t of entry.tasks) {
      const st = normalizeTaskStatus(t.status);
      if (st === "assigned") todoCount++;
      else if (st === "in-progress") inProgressCount++;
      else if (st === "pending-approval") inReviewCount++;
      else if (st === "completed") completedCount++;

      const due = getTaskDueStatus(t, now);
      if (due.isOverdue) overdueCount++;
      if (due.isDueToday) dueTodayCount++;
    }

    const totalCount = entry.tasks.length;
    const openCount = totalCount - completedCount;
    const completionRate = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
    const unreadChatCount = entry.isGeneral ? 0 : unread.byProjectTotal[entry.id] ?? 0;
    const projectChatUnreadCount = entry.isGeneral ? 0 : unread.byProjectChatId[entry.id] ?? 0;

    summaries.push({
      id: entry.id,
      name: entry.name,
      isGeneral: entry.isGeneral,
      totalCount,
      openCount,
      todoCount,
      inProgressCount,
      inReviewCount,
      completedCount,
      overdueCount,
      dueTodayCount,
      completionRate,
      unreadChatCount,
      projectChatUnreadCount,
      accent: getProjectAccent(entry.id),
      project: entry.project,
    });
  }

  // Sort: real projects before General, then openCount desc, overdueCount desc,
  // totalCount desc, unreadChatCount desc, alphabetical name
  summaries.sort((a, b) => {
    if (a.isGeneral !== b.isGeneral) return a.isGeneral ? 1 : -1;
    if (b.openCount !== a.openCount) return b.openCount - a.openCount;
    if (b.overdueCount !== a.overdueCount) return b.overdueCount - a.overdueCount;
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
    if (b.unreadChatCount !== a.unreadChatCount) return b.unreadChatCount - a.unreadChatCount;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return summaries;
}

/** Evaluates whether a single task matches all active multi-dimensional filters. */
export function matchesTaskFilters(
  task: TaskRow,
  filters: TaskFilterState,
  opts: {
    uid: string;
    projects?: ProjectRow[];
    now?: Date;
    resolveAssigneeText?: (t: TaskRow) => string;
  },
): boolean {
  const { uid, projects = [], now = new Date(), resolveAssigneeText } = opts;

  // 1. Project filter
  if (filters.projectId && filters.projectId !== ALL_PROJECTS_ID) {
    const taskPid = task.projectId?.trim() || GENERAL_PROJECT_ID;
    if (taskPid !== filters.projectId) return false;
  }

  // 2. Scope filter
  if (filters.scope === "assigned-me") {
    if (!extractTaskAssigneeIds(task).includes(uid)) return false;
  } else if (filters.scope === "created-me") {
    if (task.createdBy !== uid) return false;
  }

  // 3. Status filter
  if (filters.status && filters.status !== "all") {
    if (normalizeTaskStatus(task.status) !== filters.status) return false;
  }

  // 4. Priority filter
  if (filters.priority && filters.priority !== "all") {
    if (normalizeTaskPriority(task.priority) !== filters.priority) return false;
  }

  // 5. Due date filter (Africa/Cairo calendar aware)
  if (filters.due && filters.due !== "all") {
    const due = getTaskDueStatus(task, now);
    if (filters.due === "overdue" && !due.isOverdue) return false;
    if (filters.due === "today" && !due.isDueToday) return false;
    if (filters.due === "week" && !due.isDueThisWeek) return false;
    if (filters.due === "none" && due.hasDue) return false;
  }

  // 6. Department filter
  if (filters.department && filters.department !== "all") {
    if ((task.department || "general") !== filters.department) return false;
  }

  // 7. Calendar selected date filter (matches startDate or dueDate in Cairo time)
  if (filters.selectedDateYmd) {
    const startYmd = taskDateToCairoYmd(task.startDate);
    const dueYmd = taskDateToCairoYmd(task.dueDate);
    if (startYmd !== filters.selectedDateYmd && dueYmd !== filters.selectedDateYmd) {
      return false;
    }
  }

  // 8. Instant search query across title, project name, description, assignee, department
  const q = filters.search.trim().toLowerCase();
  if (q) {
    const title = (task.title || "").toLowerCase();
    const projectLabel = resolveProjectName(
      task.projectId,
      projects,
      task.projectName,
    ).toLowerCase();
    const rawProjectName = (task.projectName || "").toLowerCase();
    const desc = stripHtmlForSearch(task.description).toLowerCase();
    const dept = (task.department || "").toLowerCase();
    const assignee = (
      resolveAssigneeText ? resolveAssigneeText(task) : task.assignedWorkerName || ""
    ).toLowerCase();

    if (
      !title.includes(q) &&
      !projectLabel.includes(q) &&
      !rawProjectName.includes(q) &&
      !desc.includes(q) &&
      !dept.includes(q) &&
      !assignee.includes(q)
    ) {
      return false;
    }
  }

  return true;
}

const PRIORITY_WEIGHT: Record<string, number> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
};

function taskLastActivityMs(task: TaskRow): number {
  const candidates = [
    task.updatedAt,
    task.sentToSherifReviewAt,
    task.submittedForApprovalAt,
    task.submittedForEditAt,
    task.finishedAt,
    task.startedAt,
    task.createdAt,
  ];
  let best = 0;
  for (const c of candidates) {
    const d = parseTaskDueDate(c);
    if (d && d.getTime() > best) best = d.getTime();
  }
  return best;
}

function compareSmart(a: TaskRow, b: TaskRow, now: Date): number {
  const stA = normalizeTaskStatus(a.status);
  const stB = normalizeTaskStatus(b.status);
  const doneA = stA === "completed";
  const doneB = stB === "completed";
  if (doneA !== doneB) return doneA ? 1 : -1;

  const dueA = getTaskDueStatus(a, now);
  const dueB = getTaskDueStatus(b, now);

  // Overdue open tasks bubble to the top, most overdue first
  if (dueA.isOverdue !== dueB.isOverdue) return dueA.isOverdue ? -1 : 1;
  if (dueA.isOverdue && dueB.isOverdue && dueA.dayDiff !== dueB.dayDiff) {
    return (dueA.dayDiff ?? 0) - (dueB.dayDiff ?? 0);
  }

  // Due today comes right after overdue
  if (dueA.isDueToday !== dueB.isDueToday) return dueA.isDueToday ? -1 : 1;

  // Priority weight descending
  const pA = PRIORITY_WEIGHT[normalizeTaskPriority(a.priority)] ?? 2;
  const pB = PRIORITY_WEIGHT[normalizeTaskPriority(b.priority)] ?? 2;
  if (pB !== pA) return pB - pA;

  // Soonest due date next
  if (dueA.hasDue !== dueB.hasDue) return dueA.hasDue ? -1 : 1;
  if (dueA.dayDiff !== null && dueB.dayDiff !== null && dueA.dayDiff !== dueB.dayDiff) {
    return dueA.dayDiff - dueB.dayDiff;
  }

  // Most recently updated / created
  return taskLastActivityMs(b) - taskLastActivityMs(a);
}

/** Sorts a task array according to the chosen studio sort mode (non-mutating). */
export function sortTasks(
  tasks: TaskRow[],
  sortBy: TaskSortOption,
  opts: { projects?: ProjectRow[]; now?: Date } = {},
): TaskRow[] {
  const { projects = [], now = new Date() } = opts;
  return [...tasks].sort((a, b) => {
    if (sortBy === "smart") {
      return compareSmart(a, b, now);
    }

    if (sortBy === "due") {
      const doneA = normalizeTaskStatus(a.status) === "completed";
      const doneB = normalizeTaskStatus(b.status) === "completed";
      if (doneA !== doneB) return doneA ? 1 : -1;
      const dueA = getTaskDueStatus(a, now);
      const dueB = getTaskDueStatus(b, now);
      if (dueA.hasDue && dueB.hasDue) {
        if (dueA.dayDiff !== dueB.dayDiff) {
          return (dueA.dayDiff ?? 0) - (dueB.dayDiff ?? 0);
        }
        const tA = dueA.dueDate?.getTime() ?? 0;
        const tB = dueB.dueDate?.getTime() ?? 0;
        if (tA !== tB) return tA - tB;
      } else if (dueA.hasDue !== dueB.hasDue) {
        return dueA.hasDue ? -1 : 1;
      }
      const pA = PRIORITY_WEIGHT[normalizeTaskPriority(a.priority)] ?? 2;
      const pB = PRIORITY_WEIGHT[normalizeTaskPriority(b.priority)] ?? 2;
      if (pB !== pA) return pB - pA;
      return taskLastActivityMs(b) - taskLastActivityMs(a);
    }

    if (sortBy === "updated") {
      const diff = taskLastActivityMs(b) - taskLastActivityMs(a);
      if (diff !== 0) return diff;
      return (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base" });
    }

    if (sortBy === "project") {
      const aGen = !a.projectId?.trim();
      const bGen = !b.projectId?.trim();
      if (aGen !== bGen) return aGen ? 1 : -1;
      const nameA = resolveProjectName(a.projectId, projects, a.projectName);
      const nameB = resolveProjectName(b.projectId, projects, b.projectName);
      const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: "base" });
      if (cmp !== 0) return cmp;
      return compareSmart(a, b, now);
    }

    return compareSmart(a, b, now);
  });
}

/** Combined filter + sort pipeline. */
export function filterAndSortTasks(
  tasks: TaskRow[],
  filters: TaskFilterState,
  opts: {
    uid: string;
    projects?: ProjectRow[];
    now?: Date;
    resolveAssigneeText?: (t: TaskRow) => string;
  },
): TaskRow[] {
  const filtered = tasks.filter((t) => matchesTaskFilters(t, filters, opts));
  return sortTasks(filtered, filters.sortBy, {
    projects: opts.projects,
    now: opts.now,
  });
}

export interface ProjectTaskGroup {
  projectId: string;
  projectName: string;
  isGeneral: boolean;
  tasks: TaskRow[];
  totalCount: number;
  openCount: number;
  completedCount: number;
  overdueCount: number;
  inReviewCount: number;
  completionRate: number;
  unreadChatCount: number;
  projectChatUnreadCount: number;
  accent: ProjectAccent;
  project: ProjectRow | null;
}

/** Groups a list of (already-filtered & sorted) tasks by project with per-project progress stats. */
export function groupTasksByProject(
  tasks: TaskRow[],
  projects: ProjectRow[],
  opts: {
    sortBy?: TaskSortOption;
    chatNotifications?: ChatNotification[] | null;
    allTasks?: TaskRow[];
    now?: Date;
  } = {},
): ProjectTaskGroup[] {
  const { sortBy = "smart", chatNotifications, allTasks = tasks, now = new Date() } = opts;
  const unread = buildUnreadChatCounts(chatNotifications, allTasks);
  const projectMap = new Map<string, ProjectRow>();
  for (const p of projects) {
    if (p?.id) projectMap.set(p.id, p);
  }

  const map = new Map<string, TaskRow[]>();
  for (const t of tasks) {
    const pid = t.projectId?.trim() || GENERAL_PROJECT_ID;
    const arr = map.get(pid);
    if (arr) arr.push(t);
    else map.set(pid, [t]);
  }

  const groups: ProjectTaskGroup[] = [];
  for (const [pid, list] of map.entries()) {
    const isGeneral = pid === GENERAL_PROJECT_ID;
    const completedCount = list.filter((t) => normalizeTaskStatus(t.status) === "completed").length;
    const inReviewCount = list.filter(
      (t) => normalizeTaskStatus(t.status) === "pending-approval",
    ).length;
    const overdueCount = list.filter((t) => isTaskOverdue(t, now)).length;
    const totalCount = list.length;
    const openCount = totalCount - completedCount;
    const completionRate = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

    groups.push({
      projectId: pid,
      projectName: resolveProjectName(pid, projects, list[0]?.projectName),
      isGeneral,
      tasks: list,
      totalCount,
      openCount,
      completedCount,
      overdueCount,
      inReviewCount,
      completionRate,
      unreadChatCount: isGeneral ? 0 : unread.byProjectTotal[pid] ?? 0,
      projectChatUnreadCount: isGeneral ? 0 : unread.byProjectChatId[pid] ?? 0,
      accent: getProjectAccent(pid),
      project: isGeneral ? null : projectMap.get(pid) ?? null,
    });
  }

  groups.sort((a, b) => {
    if (a.isGeneral !== b.isGeneral) return a.isGeneral ? 1 : -1;
    if (sortBy === "project") {
      return a.projectName.localeCompare(b.projectName, undefined, { sensitivity: "base" });
    }
    if (b.overdueCount !== a.overdueCount) return b.overdueCount - a.overdueCount;
    if (b.openCount !== a.openCount) return b.openCount - a.openCount;
    return a.projectName.localeCompare(b.projectName, undefined, { sensitivity: "base" });
  });

  return groups;
}

/** Counts how many non-default filter dimensions are currently active. */
export function countActiveTaskFilters(filters: TaskFilterState): number {
  let count = 0;
  if (filters.projectId && filters.projectId !== ALL_PROJECTS_ID) count++;
  if (filters.scope !== "all") count++;
  if (filters.status !== "all") count++;
  if (filters.priority !== "all") count++;
  if (filters.due !== "all") count++;
  if (filters.department !== "all") count++;
  if (filters.search.trim().length > 0) count++;
  if (filters.selectedDateYmd) count++;
  return count;
}

/** Computes aggregate counters for filter badges based on a contextual task slice. */
export function computeFilterCounts(
  tasks: TaskRow[],
  opts: { uid: string; now?: Date },
): {
  total: number;
  assignedMe: number;
  createdMe: number;
  todo: number;
  inProgress: number;
  amEdit: number;
  inReview: number;
  completed: number;
  overdue: number;
  today: number;
  week: number;
  noDue: number;
  urgent: number;
  high: number;
  medium: number;
  low: number;
  completionRate: number;
} {
  const { uid, now = new Date() } = opts;
  let assignedMe = 0;
  let createdMe = 0;
  let todo = 0;
  let inProgress = 0;
  let amEdit = 0;
  let inReview = 0;
  let completed = 0;
  let overdue = 0;
  let today = 0;
  let week = 0;
  let noDue = 0;
  let urgent = 0;
  let high = 0;
  let medium = 0;
  let low = 0;

  for (const t of tasks) {
    if (extractTaskAssigneeIds(t).includes(uid)) assignedMe++;
    if (t.createdBy === uid) createdMe++;

    const st = normalizeTaskStatus(t.status);
    if (st === "assigned") todo++;
    else if (st === "in-progress") inProgress++;
    else if (st === "edit") amEdit++;
    else if (st === "pending-approval") inReview++;
    else if (st === "completed") completed++;

    const pr = normalizeTaskPriority(t.priority);
    if (pr === "urgent") urgent++;
    else if (pr === "high") high++;
    else if (pr === "medium") medium++;
    else low++;

    const due = getTaskDueStatus(t, now);
    if (!due.hasDue) noDue++;
    if (due.isOverdue) overdue++;
    if (due.isDueToday) today++;
    if (due.isDueThisWeek) week++;
  }

  const total = tasks.length;
  const completionRate = total > 0 ? Math.round((completed / total) * 100) : 0;

  return {
    total,
    assignedMe,
    createdMe,
    todo,
    inProgress,
    amEdit,
    inReview,
    completed,
    overdue,
    today,
    week,
    noDue,
    urgent,
    high,
    medium,
    low,
    completionRate,
  };
}

// ── SSR-safe LocalStorage Workspace Preferences ───────────────────────────────

export const TASK_PREFS_STORAGE_KEY = "mft_worker_tasks_prefs_v1";

export interface TaskWorkspacePrefs {
  viewMode: TaskViewMode;
  sortBy: TaskSortOption;
  groupByProject: boolean;
}

export const DEFAULT_TASK_PREFS: TaskWorkspacePrefs = {
  viewMode: "list",
  sortBy: "smart",
  groupByProject: true,
};

const VALID_VIEWS = new Set<TaskViewMode>(["list", "board", "calendar"]);
const VALID_SORTS = new Set<TaskSortOption>(["smart", "due", "updated", "project"]);

export function parseTaskWorkspacePrefs(raw: string | null | undefined): TaskWorkspacePrefs {
  if (!raw) return { ...DEFAULT_TASK_PREFS };
  try {
    const parsed = JSON.parse(raw) as Partial<TaskWorkspacePrefs>;
    return {
      viewMode:
        parsed.viewMode && VALID_VIEWS.has(parsed.viewMode)
          ? parsed.viewMode
          : DEFAULT_TASK_PREFS.viewMode,
      sortBy:
        parsed.sortBy && VALID_SORTS.has(parsed.sortBy)
          ? parsed.sortBy
          : DEFAULT_TASK_PREFS.sortBy,
      groupByProject:
        typeof parsed.groupByProject === "boolean"
          ? parsed.groupByProject
          : DEFAULT_TASK_PREFS.groupByProject,
    };
  } catch {
    return { ...DEFAULT_TASK_PREFS };
  }
}

export function loadTaskWorkspacePrefs(): TaskWorkspacePrefs {
  if (typeof window === "undefined") return { ...DEFAULT_TASK_PREFS };
  try {
    return parseTaskWorkspacePrefs(window.localStorage.getItem(TASK_PREFS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_TASK_PREFS };
  }
}

export function saveTaskWorkspacePrefs(prefs: TaskWorkspacePrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TASK_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

/**
 * Purely partitions a list of tasks into active work vs. completed archive
 * without modifying input ordering or mutating existing filter/group helpers.
 */
export function partitionActiveAndArchivedTasks(tasks: readonly TaskRow[]): {
  active: TaskRow[];
  archived: TaskRow[];
} {
  const active: TaskRow[] = [];
  const archived: TaskRow[] = [];
  for (const t of tasks) {
    if (normalizeTaskStatus(t.status) === "completed") {
      archived.push(t);
    } else {
      active.push(t);
    }
  }
  return { active, archived };
}
