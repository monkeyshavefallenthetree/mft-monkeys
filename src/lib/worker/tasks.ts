import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import type { Firestore, Timestamp } from "firebase/firestore";

export type ProjectRow = {
  id: string;
  name?: string;
  clientName?: string | null;
  accountId?: string | null;
  accountName?: string | null;
  accountManagerEmail?: string | null;
  accountManagerName?: string | null;
  createdAt?: Timestamp;
  [k: string]: unknown;
};
export type WorkerRow = {
  id: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  role?: string;
  department?: string;
  status?: string;
  [k: string]: unknown;
};

export type TaskWorkflowStage =
  | "assigned"
  | "in-progress"
  | "edit"
  | "pending-approval"
  | "completed";

export type Subtask = {
  id: string;
  title: string;
  description?: string;
  link?: string;
  completed: boolean;
};

/** Brief & Strategy item replacing legacy Subtasks (backward-compatible via getTaskBriefItems). */
export type BriefStrategyItem = {
  id: string;
  title: string;
  link?: string;
  description?: string;
  completed?: boolean;
  createdByName?: string;
  createdAt?: string;
};

/** Deliverable file/link submitted by a worker or Account Manager (ISO timestamps only — never serverTimestamp inside arrays). */
export type TaskSubmissionItem = {
  id: string;
  title: string;
  link?: string;
  description?: string;
  submittedByUid?: string;
  submittedByName?: string;
  submittedAt: string;
};

/** File-specific edit note logged by Sherif ("Edits by Sherif") or an Account Manager. */
export type TaskEditItem = {
  id: string;
  submissionId?: string;
  fileName: string;
  fileLink?: string;
  notes: string;
  byUid?: string;
  byEmail?: string;
  byName: string;
  byRole: string;
  createdAt: string;
  resolved?: boolean;
  resolvedAt?: string;
  resolvedByName?: string;
};

export type TaskActorRole = "super_admin" | "ops_admin" | "hr_admin" | "worker";

export type TaskAssignmentHistoryEntry = {
  assignedBy?: string | null;
  assignedByEmail?: string | null;
  assignedByName?: string | null;
  assignedByRole?: string | null;
  assignedWorkerIds: string[];
  assignedWorkerName: string;
  assignedAt: string;
};

export type TaskAttributionActor = {
  uid: string;
  email?: string | null;
  name?: string | null;
  role?: string | null;
};

export const ASSIGNMENT_HISTORY_LIMIT = 10;

/**
 * XSS-safe external URL validator allowing ONLY `http://` or `https://` links
 * (explicitly rejecting `javascript:`, `data:`, `vbscript:`, `file:`, etc.).
 */
export function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(?:javascript|data|vbscript|file|blob):/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.href;
      }
    } catch {
      return null;
    }
    return null;
  }
  // Allow bare host/path (e.g. "figma.com/file/abc") only when there is no scheme colon before first slash
  const firstSlash = trimmed.indexOf("/");
  const head = firstSlash === -1 ? trimmed : trimmed.slice(0, firstSlash);
  if (head.includes(":")) return null;
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(head)) {
    try {
      const parsed = new URL(`https://${trimmed}`);
      if (parsed.protocol === "https:") return parsed.href;
    } catch {
      return null;
    }
  }
  return null;
}

export function sanitizeSubtask(st: Partial<Subtask>): Subtask {
  const item: Subtask = {
    id:
      (typeof st.id === "string" && st.id.trim()) ||
      "st_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7),
    title: typeof st.title === "string" ? st.title.trim() : "",
    completed: Boolean(st.completed),
  };
  const desc = typeof st.description === "string" ? st.description.trim() : "";
  if (desc) item.description = desc;
  const safeLink = sanitizeHttpUrl(st.link);
  if (safeLink) item.link = safeLink;
  return item;
}

export function sanitizeSubtasks(list?: Subtask[] | null): Subtask[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((s) => s && typeof s === "object")
    .map(sanitizeSubtask)
    .filter((s) => s.title.length > 0);
}

export function sanitizeBriefItem(raw: Partial<BriefStrategyItem>): BriefStrategyItem {
  const item: BriefStrategyItem = {
    id:
      (typeof raw.id === "string" && raw.id.trim()) ||
      "br_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7),
    title: typeof raw.title === "string" ? raw.title.trim().slice(0, 200) : "",
  };
  const desc = typeof raw.description === "string" ? raw.description.trim().slice(0, 1200) : "";
  if (desc) item.description = desc;
  const safeLink = sanitizeHttpUrl(raw.link);
  if (safeLink) item.link = safeLink;
  if (typeof raw.completed === "boolean") item.completed = raw.completed;
  const byName = typeof raw.createdByName === "string" ? raw.createdByName.trim().slice(0, 80) : "";
  if (byName) item.createdByName = byName;
  const createdAt = typeof raw.createdAt === "string" && raw.createdAt.trim() ? raw.createdAt.trim() : "";
  if (createdAt) item.createdAt = createdAt;
  return item;
}

export function sanitizeBriefItems(list?: Partial<BriefStrategyItem>[] | null): BriefStrategyItem[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x === "object")
    .map(sanitizeBriefItem)
    .filter((x) => x.title.length > 0);
}

/**
 * Reads `task.briefItems` with automatic backward-compatible fallback to legacy `task.subtasks`.
 */
export function getTaskBriefItems(task: Partial<TaskRow> | null | undefined): BriefStrategyItem[] {
  if (!task) return [];
  if (Array.isArray(task.briefItems) && task.briefItems.length > 0) {
    return sanitizeBriefItems(task.briefItems);
  }
  if (Array.isArray(task.subtasks) && task.subtasks.length > 0) {
    return sanitizeBriefItems(task.subtasks);
  }
  return [];
}

export function sanitizeSubmission(raw: Partial<TaskSubmissionItem>): TaskSubmissionItem {
  const item: TaskSubmissionItem = {
    id:
      (typeof raw.id === "string" && raw.id.trim()) ||
      "sub_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7),
    title: typeof raw.title === "string" ? raw.title.trim().slice(0, 200) : "",
    submittedAt:
      typeof raw.submittedAt === "string" && raw.submittedAt.trim()
        ? raw.submittedAt.trim()
        : new Date().toISOString(),
  };
  const safeLink = sanitizeHttpUrl(raw.link);
  if (safeLink) item.link = safeLink;
  const desc = typeof raw.description === "string" ? raw.description.trim().slice(0, 1200) : "";
  if (desc) item.description = desc;
  if (typeof raw.submittedByUid === "string" && raw.submittedByUid.trim()) {
    item.submittedByUid = raw.submittedByUid.trim();
  }
  if (typeof raw.submittedByName === "string" && raw.submittedByName.trim()) {
    item.submittedByName = raw.submittedByName.trim().slice(0, 80);
  }
  return item;
}

export function sanitizeSubmissions(list?: Partial<TaskSubmissionItem>[] | null): TaskSubmissionItem[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x === "object")
    .map(sanitizeSubmission)
    .filter((x) => x.title.length > 0);
}

export function sanitizeTaskEdit(raw: Partial<TaskEditItem>): TaskEditItem {
  const byEmail = typeof raw.byEmail === "string" ? raw.byEmail.trim().toLowerCase() : "";
  const byRole = typeof raw.byRole === "string" && raw.byRole.trim() ? raw.byRole.trim() : "ops_admin";
  const rawName = typeof raw.byName === "string" ? raw.byName.trim() : "";
  const byName =
    byRole === "super_admin" || byEmail === "admin@mft.com"
      ? "Sherif"
      : rawName || formatEmailDisplayName(byEmail) || "Account Manager";

  const item: TaskEditItem = {
    id:
      (typeof raw.id === "string" && raw.id.trim()) ||
      "ed_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7),
    fileName: typeof raw.fileName === "string" ? raw.fileName.trim().slice(0, 180) : "",
    notes: typeof raw.notes === "string" ? raw.notes.trim().slice(0, 1200) : "",
    byName,
    byRole,
    createdAt:
      typeof raw.createdAt === "string" && raw.createdAt.trim()
        ? raw.createdAt.trim()
        : new Date().toISOString(),
    resolved: Boolean(raw.resolved),
  };
  if (typeof raw.submissionId === "string" && raw.submissionId.trim()) {
    item.submissionId = raw.submissionId.trim();
  }
  const safeFileLink = sanitizeHttpUrl(raw.fileLink);
  if (safeFileLink) item.fileLink = safeFileLink;
  if (typeof raw.byUid === "string" && raw.byUid.trim()) item.byUid = raw.byUid.trim();
  if (byEmail) item.byEmail = byEmail;
  if (typeof raw.resolvedAt === "string" && raw.resolvedAt.trim()) item.resolvedAt = raw.resolvedAt.trim();
  if (typeof raw.resolvedByName === "string" && raw.resolvedByName.trim()) {
    item.resolvedByName = raw.resolvedByName.trim().slice(0, 80);
  }
  return item;
}

export function sanitizeTaskEdits(list?: Partial<TaskEditItem>[] | null): TaskEditItem[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x === "object")
    .map(sanitizeTaskEdit)
    .filter((x) => x.fileName.length > 0 && x.notes.length > 0);
}

export function isSherifEdit(edit: Partial<TaskEditItem> | null | undefined): boolean {
  if (!edit) return false;
  const role = String(edit.byRole || "").toLowerCase();
  const email = String(edit.byEmail || "").toLowerCase();
  const name = String(edit.byName || "").toLowerCase();
  return role === "super_admin" || email === "admin@mft.com" || name === "sherif" || name === "super admin";
}

export function getUnresolvedSherifEdits(task: Partial<TaskRow> | null | undefined): TaskEditItem[] {
  if (!task || !Array.isArray(task.edits)) return [];
  return sanitizeTaskEdits(task.edits).filter((e) => !e.resolved && isSherifEdit(e));
}

export function getTaskEditsForSubmission(
  task: Partial<TaskRow> | null | undefined,
  submission: Partial<TaskSubmissionItem>,
): TaskEditItem[] {
  if (!task || !Array.isArray(task.edits)) return [];
  const all = sanitizeTaskEdits(task.edits);
  const subId = (submission.id || "").trim();
  const subTitle = (submission.title || "").trim().toLowerCase();
  return all.filter((e) => {
    if (subId && e.submissionId && e.submissionId === subId) return true;
    if (subTitle && e.fileName.trim().toLowerCase() === subTitle) return true;
    return false;
  });
}

export type TaskRow = {
  id: string;
  title?: string;
  description?: string;
  projectId?: string;
  projectName?: string;
  department?: string;
  priority?: string;
  assignedTo?: string | string[];
  assignedWorkerIds?: string[];
  assignedWorkerName?: string;
  startDate?: Timestamp | Date | null;
  dueDate?: Timestamp | Date | null;
  photo?: string | null;
  status?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
  assignedAt?: Timestamp | Date | string | null;
  startedAt?: Timestamp;
  submittedForApprovalAt?: Timestamp;
  submittedForEditAt?: Timestamp;
  sentToSherifReviewAt?: Timestamp;
  sentToSherifByName?: string | null;
  lastSherifReminderAt?: Timestamp;
  finishedAt?: Timestamp;
  finishedByUid?: string | null;
  finishedByName?: string | null;
  returnedBySherif?: boolean;
  sherifReviewedAt?: Timestamp;
  sherifReviewedBy?: string | null;
  rejectionReason?: string;
  /** Primary Brief & Strategy list (replaces legacy `subtasks`). */
  briefItems?: BriefStrategyItem[];
  /** Legacy subtasks array (read via `getTaskBriefItems` fallback). */
  subtasks?: Subtask[];
  /** Deliverable files/links submitted by workers/AMs. */
  submissions?: TaskSubmissionItem[];
  /** File-specific edit requests logged by Sherif or AMs. */
  edits?: TaskEditItem[];
  createdBy?: string;
  createdByEmail?: string | null;
  createdByName?: string;
  createdByRole?: string | null;
  assignedBy?: string | null;
  assignedByEmail?: string | null;
  assignedByName?: string | null;
  assignedByRole?: string | null;
  accountId?: string | null;
  accountName?: string | null;
  assignmentHistory?: TaskAssignmentHistoryEntry[];
  [k: string]: unknown;
};

/** Alias matching the cross-repo TaskItem attribution contract. */
export type TaskItem = TaskRow;

export async function loadProjects(db: Firestore): Promise<ProjectRow[]> {
  const snap = await getDocs(collection(db, "projects"));
  const list = snap.docs.map((d) => ({ id: d.id, ...d.data() })) as ProjectRow[];
  list.sort((a, b) => {
    const da = a.createdAt?.toDate?.() ?? new Date(0);
    const db_ = b.createdAt?.toDate?.() ?? new Date(0);
    return db_.getTime() - da.getTime();
  });
  return list;
}

export async function loadAllWorkers(db: Firestore): Promise<WorkerRow[]> {
  const snap = await getDocs(collection(db, "workers"));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })) as WorkerRow[];
}

export function assignedWorkerIds(assignedTo: string | string[] | undefined | null): string[] {
  if (!assignedTo) return [];
  if (Array.isArray(assignedTo)) return assignedTo.filter((x) => Boolean(x) && String(x).toLowerCase() !== "unassigned");
  if (typeof assignedTo === "string") {
    const trimmed = assignedTo.trim();
    if (!trimmed || trimmed.toLowerCase() === "unassigned") return [];
    return [trimmed];
  }
  return [];
}

/**
 * Extracts all assigned worker UIDs for a task.
 * Prefers `assignedTo` when explicitly present so removals from Admin or Worker portal are respected.
 */
export function getTaskAssigneeIds(task: TaskRow | null | undefined): string[] {
  if (!task) return [];
  const fromAssignedTo = assignedWorkerIds(task.assignedTo);
  if (fromAssignedTo.length > 0) {
    return Array.from(new Set(fromAssignedTo));
  }
  // If assignedTo was explicitly set to empty string or empty array (unassigned), respect it if assignedWorkerIds is also empty
  if (Array.isArray(task.assignedWorkerIds) && task.assignedWorkerIds.length > 0 && task.assignedTo === undefined) {
    return Array.from(new Set(task.assignedWorkerIds.map(String).filter(Boolean)));
  }
  if (Array.isArray(task.assignedWorkerIds) && task.assignedWorkerIds.length > 0 && fromAssignedTo.length === 0) {
    // Also include assignedWorkerIds if assignedTo was not an empty clear
    const rawAssignedTo = task.assignedTo;
    if (rawAssignedTo !== "" && !(Array.isArray(rawAssignedTo) && rawAssignedTo.length === 0)) {
      return Array.from(new Set(task.assignedWorkerIds.map(String).filter(Boolean)));
    }
  }
  if (task.workerId && typeof task.workerId === "string" && task.workerId.toLowerCase() !== "unassigned" && !task.assignedTo) {
    return [task.workerId];
  }
  return [];
}

const ADMIN_OR_ACCOUNT_MANAGER_EMAILS = new Set([
  "admin@mft.com",
  "doaa@mft.com",
  "gloria@mft.com",
  "hr@mft.com",
]);

const ADMIN_OR_ACCOUNT_MANAGER_ROLES = new Set([
  "super_admin",
  "ops_admin",
  "admin",
  "account_manager",
  "account-manager",
  "account manager",
]);

const ACCOUNT_MANAGER_EMAILS = new Set([
  "doaa@mft.com",
  "gloria@mft.com",
]);

const CANONICAL_EMAIL_NAMES: Record<string, string> = {
  "admin@mft.com": "Sherif",
  "doaa@mft.com": "Doaa",
  "gloria@mft.com": "Gloria",
  "hr@mft.com": "HR Admin",
};

/**
 * Resolves the canonical task actor role from email/role matching mft-admin's contract.
 */
export function resolveTaskActorRole(
  user?: { email?: string | null; role?: string | null } | null,
): TaskActorRole {
  if (!user) return "worker";
  const email = (user.email || "").trim().toLowerCase();
  const role = (user.role || "").trim().toLowerCase();
  if (email === "admin@mft.com" || role === "super_admin" || role === "admin") {
    return "super_admin";
  }
  if (
    ACCOUNT_MANAGER_EMAILS.has(email) ||
    role === "ops_admin" ||
    role.includes("account manager") ||
    role.includes("account-manager") ||
    role.includes("account_manager")
  ) {
    return "ops_admin";
  }
  if (email === "hr@mft.com" || role === "hr_admin") {
    return "hr_admin";
  }
  return "worker";
}

/**
 * Formats an email address into a clean human display label (e.g. doaa@mft.com -> "Doaa").
 */
export function formatEmailDisplayName(email?: string | null): string | null {
  const clean = (email || "").trim().toLowerCase();
  if (!clean) return null;
  if (CANONICAL_EMAIL_NAMES[clean]) return CANONICAL_EMAIL_NAMES[clean];
  const local = clean.split("@")[0] || "";
  if (!local) return null;
  const formatted = local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return formatted || null;
}

/**
 * Returns the clean display name of whoever assigned (or created) a task,
 * preferring assignedByName -> formatted assignedByEmail -> createdByName -> formatted createdByEmail,
 * or null for legacy tasks with no attribution recorded.
 */
export function getTaskAssignerLabel(
  task: Partial<TaskRow> | null | undefined,
): string | null {
  if (!task) return null;
  const normalizeCanonical = (raw: string): string => {
    const low = raw.trim().toLowerCase();
    if (low === "super admin" || low === "admin" || low === "mft admin" || low === "sherif") {
      return "Sherif";
    }
    return raw.trim();
  };
  const assignedByName = typeof task.assignedByName === "string" ? task.assignedByName.trim() : "";
  if (assignedByName) return normalizeCanonical(assignedByName);
  const fromAssignedEmail = formatEmailDisplayName(task.assignedByEmail);
  if (fromAssignedEmail) return fromAssignedEmail;
  const createdByName = typeof task.createdByName === "string" ? task.createdByName.trim() : "";
  if (createdByName) return normalizeCanonical(createdByName);
  const fromCreatedEmail = formatEmailDisplayName(task.createdByEmail);
  if (fromCreatedEmail) return fromCreatedEmail;
  return null;
}

/**
 * Compares two worker assignee ID lists as sets (order-insensitive, deduplicated).
 */
export function haveAssigneesChanged(
  prevIds: readonly string[],
  nextIds: readonly string[],
): boolean {
  const norm = (arr: readonly string[]) =>
    Array.from(
      new Set(
        arr
          .map((x) => String(x || "").trim())
          .filter((x) => x.length > 0 && x.toLowerCase() !== "unassigned"),
      ),
    ).sort();
  const a = norm(prevIds);
  const b = norm(nextIds);
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return true;
  }
  return false;
}

/**
 * Pure builder for initial task creation attribution fields (identical schema to mft-admin).
 * Uses ISO string timestamps inside `assignmentHistory` (never serverTimestamp inside arrays).
 */
export function buildTaskCreateAttribution(params: {
  actor: TaskAttributionActor;
  assignedWorkerIds: readonly string[];
  assignedWorkerName: string;
  nowIso?: string;
}): {
  createdBy: string;
  createdByEmail: string | null;
  createdByName: string;
  createdByRole: TaskActorRole;
  assignedBy: string;
  assignedByEmail: string | null;
  assignedByName: string;
  assignedByRole: TaskActorRole;
  assignmentHistory: TaskAssignmentHistoryEntry[];
} {
  const email = (params.actor.email || "").trim().toLowerCase() || null;
  const role = resolveTaskActorRole({ email, role: params.actor.role });
  const name =
    (params.actor.name || "").trim() ||
    formatEmailDisplayName(email) ||
    "Team Member";
  const workerIds = Array.from(
    new Set(
      params.assignedWorkerIds
        .map((x) => String(x || "").trim())
        .filter((x) => x.length > 0 && x.toLowerCase() !== "unassigned"),
    ),
  );
  const workerName = (params.assignedWorkerName || "").trim() || "Unassigned";
  const iso = params.nowIso || new Date().toISOString();

  return {
    createdBy: params.actor.uid,
    createdByEmail: email,
    createdByName: name,
    createdByRole: role,
    assignedBy: params.actor.uid,
    assignedByEmail: email,
    assignedByName: name,
    assignedByRole: role,
    assignmentHistory: [
      {
        assignedBy: params.actor.uid,
        assignedByEmail: email,
        assignedByName: name,
        assignedByRole: role,
        assignedWorkerIds: workerIds,
        assignedWorkerName: workerName,
        assignedAt: iso,
      },
    ],
  };
}

/**
 * Pure builder for task reassignment attribution fields.
 * Returns null if assignees did not change (unless `force` is true),
 * preserves immutable `createdBy*`, and caps `assignmentHistory` to the last 10 entries.
 */
export function buildTaskReassignAttribution(params: {
  actor: TaskAttributionActor;
  prevAssigneeIds?: readonly string[];
  nextAssigneeIds: readonly string[];
  nextAssignedWorkerName: string;
  prevHistory?: readonly TaskAssignmentHistoryEntry[] | null;
  force?: boolean;
  nowIso?: string;
}): {
  assignedBy: string;
  assignedByEmail: string | null;
  assignedByName: string;
  assignedByRole: TaskActorRole;
  assignedWorkerIds: string[];
  assignmentHistory: TaskAssignmentHistoryEntry[];
} | null {
  if (
    !params.force &&
    params.prevAssigneeIds &&
    !haveAssigneesChanged(params.prevAssigneeIds, params.nextAssigneeIds)
  ) {
    return null;
  }

  const email = (params.actor.email || "").trim().toLowerCase() || null;
  const role = resolveTaskActorRole({ email, role: params.actor.role });
  const name =
    (params.actor.name || "").trim() ||
    formatEmailDisplayName(email) ||
    "Team Member";
  const nextIds = Array.from(
    new Set(
      params.nextAssigneeIds
        .map((x) => String(x || "").trim())
        .filter((x) => x.length > 0 && x.toLowerCase() !== "unassigned"),
    ),
  );
  const nextName = (params.nextAssignedWorkerName || "").trim() || "Unassigned";
  const iso = params.nowIso || new Date().toISOString();

  const existing = Array.isArray(params.prevHistory) ? [...params.prevHistory] : [];
  const nextEntry: TaskAssignmentHistoryEntry = {
    assignedBy: params.actor.uid,
    assignedByEmail: email,
    assignedByName: name,
    assignedByRole: role,
    assignedWorkerIds: nextIds,
    assignedWorkerName: nextName,
    assignedAt: iso,
  };
  const cappedHistory = [...existing, nextEntry].slice(-ASSIGNMENT_HISTORY_LIMIT);

  return {
    assignedBy: params.actor.uid,
    assignedByEmail: email,
    assignedByName: name,
    assignedByRole: role,
    assignedWorkerIds: nextIds,
    assignmentHistory: cappedHistory,
  };
}

/**
 * Returns true if the worker profile belongs to an Admin or Account Manager.
 */
export function isWorkerAdminOrAccountManager(
  user?: { email?: string | null; role?: string | null } | null,
): boolean {
  if (!user) return false;
  const email = (user.email || "").trim().toLowerCase();
  if (email && ADMIN_OR_ACCOUNT_MANAGER_EMAILS.has(email)) return true;
  const role = (user.role || "").trim().toLowerCase();
  if (role && ADMIN_OR_ACCOUNT_MANAGER_ROLES.has(role)) return true;
  if (role.includes("account manager") || role.includes("account-manager") || role.includes("account_manager")) {
    return true;
  }
  return false;
}

/**
 * Determines whether the current user has edit & access-management permissions on a task.
 * Only:
 *  1) Workers currently assigned to the task (`assignedTo` / `assignedWorkerIds`)
 *  2) Admin or Account Manager
 * can edit the task, change its status/checklist, or grant/change access (assign other workers).
 * All other workers have View-Only access until assigned by an assignee, Admin, or Account Manager.
 */
export function canUserManageTask(
  task: TaskRow | null | undefined,
  uid: string | null | undefined,
  user?: { email?: string | null; role?: string | null } | null,
): boolean {
  if (!task || !uid) return false;
  if (isWorkerAdminOrAccountManager(user)) return true;
  const assignees = getTaskAssigneeIds(task);
  return assignees.includes(uid);
}

/** Loads all tasks if accessible, or falls back to tasks assigned to or created by the worker. */
export async function loadTasksForWorker(db: Firestore, uid: string): Promise<TaskRow[]> {
  // First attempt: load all tasks so workers can collaborate across the workspace
  try {
    const snap = await getDocs(query(collection(db, "tasks"), orderBy("createdAt", "desc")));
    if (!snap.empty) {
      return snap.docs.map((d) => ({ id: d.id, ...d.data() })) as TaskRow[];
    }
  } catch {
    // Fall back to targeted queries if root read is restricted
  }

  const q1 = query(collection(db, "tasks"), where("assignedTo", "array-contains", uid));
  const [snap1, snap2, snap3] = await Promise.all([
    getDocs(q1).catch(() => null),
    getDocs(query(collection(db, "tasks"), where("assignedTo", "==", uid))).catch(() => null),
    getDocs(query(collection(db, "tasks"), where("createdBy", "==", uid))).catch(() => null),
  ]);

  const map = new Map<string, TaskRow>();
  if (snap1) snap1.docs.forEach((d) => map.set(d.id, { id: d.id, ...d.data() } as TaskRow));
  if (snap2) snap2.docs.forEach((d) => { if (!map.has(d.id)) map.set(d.id, { id: d.id, ...d.data() } as TaskRow); });
  if (snap3) snap3.docs.forEach((d) => { if (!map.has(d.id)) map.set(d.id, { id: d.id, ...d.data() } as TaskRow); });

  const list = [...map.values()];
  list.sort((a, b) => {
    const da = a.createdAt?.toDate?.() ?? new Date(0);
    const db_ = b.createdAt?.toDate?.() ?? new Date(0);
    return db_.getTime() - da.getTime();
  });
  return list;
}

export async function createTask(
  db: Firestore,
  data: {
    title: string;
    description: string;
    projectId?: string;
    projectName?: string;
    accountId?: string | null;
    accountName?: string | null;
    department?: string;
    priority?: string;
    assignedTo?: string | string[];
    assignedWorkerName?: string;
    assignedWorkerIds?: string[];
    startDate?: Date | null;
    dueDate?: Date | null;
    photo?: string | null;
    briefItems?: BriefStrategyItem[];
    subtasks?: Subtask[];
    createdBy: string;
    createdByName: string;
    createdByEmail?: string | null;
    createdByRole?: string | null;
    notificationMessage?: string;
  },
): Promise<string> {
  const resolvedWorkerIds = data.assignedWorkerIds ?? assignedWorkerIds(data.assignedTo);
  const resolvedWorkerName = data.assignedWorkerName || "Unassigned";
  const attribution = buildTaskCreateAttribution({
    actor: {
      uid: data.createdBy,
      email: data.createdByEmail,
      name: data.createdByName,
      role: data.createdByRole,
    },
    assignedWorkerIds: resolvedWorkerIds,
    assignedWorkerName: resolvedWorkerName,
  });

  const cleanBriefItems = sanitizeBriefItems(
    data.briefItems && data.briefItems.length > 0 ? data.briefItems : data.subtasks,
  );
  const cleanLegacySubtasks = sanitizeSubtasks(data.subtasks);

  const payload: Record<string, unknown> = {
    title: data.title.trim(),
    description: data.description.trim(),
    projectName: data.projectName || "",
    department: data.department || "general",
    photo: data.photo?.trim() || null,
    assignedTo: data.assignedTo ?? "",
    assignedWorkerIds: resolvedWorkerIds,
    assignedWorkerName: resolvedWorkerName,
    priority: data.priority || "medium",
    status: "assigned",
    startDate: data.startDate ?? null,
    dueDate: data.dueDate ?? null,
    briefItems: cleanBriefItems,
    subtasks: cleanLegacySubtasks,
    submissions: [],
    edits: [],
    ...attribution,
    createdAt: serverTimestamp(),
    assignedAt: serverTimestamp(),
  };

  if (data.projectId) {
    payload.projectId = data.projectId;
  }
  if (data.accountId) {
    payload.accountId = data.accountId;
  }
  if (data.accountName) {
    payload.accountName = data.accountName;
  }

  const docRef = await addDoc(collection(db, "tasks"), payload);

  // Send assignment alerts & Web Push to assigned workers.
  // Keep `type: "schedule"` on worker-created `alerts` docs for strict compatibility
  // with deployed Firestore rules while attaching full task & assigner attribution fields.
  const targetWorkerIds = resolvedWorkerIds.filter(
    (wid) => wid && wid !== data.createdBy,
  );
  const actorLabel = attribution.assignedByName || "Team Member";
  const customNote = data.notificationMessage?.trim() || "";
  const alertTitle = `New Task · Assigned by ${actorLabel}`;
  const projectSuffix = data.projectName ? ` (${data.projectName})` : "";
  const alertMessage = customNote
    ? customNote.toLowerCase().includes(actorLabel.toLowerCase())
      ? customNote
      : `${actorLabel} assigned you "${data.title.trim()}"${projectSuffix} — ${customNote}`
    : `${actorLabel} assigned you "${data.title.trim()}"${projectSuffix}`;
  for (const workerId of targetWorkerIds) {
    await addDoc(collection(db, "alerts"), {
      recipients: [workerId],
      title: alertTitle,
      message: alertMessage,
      type: "schedule",
      priority: data.priority || "medium",
      isRead: false,
      hasPenalty: false,
      taskId: docRef.id,
      taskStage: "assigned",
      ...(data.projectId ? { projectId: data.projectId } : {}),
      ...(data.projectName ? { projectName: data.projectName } : {}),
      assignedByName: actorLabel,
      ...(attribution.assignedByEmail ? { assignedByEmail: attribution.assignedByEmail } : {}),
      assignedByRole: attribution.assignedByRole,
      workerNames: resolvedWorkerName && resolvedWorkerName !== "Unassigned" ? [resolvedWorkerName] : [],
      createdAt: serverTimestamp(),
      sentAt: serverTimestamp(),
      sentBy: actorLabel,
    }).catch(() => {});
  }
  if (targetWorkerIds.length > 0) {
    import("./webPush")
      .then(({ sendWebPushToWorkers }) =>
        sendWebPushToWorkers(db, {
          recipientUids: targetWorkerIds,
          title: `${alertTitle} 📋`,
          body: alertMessage,
          tab: "tasks",
          taskId: docRef.id,
        }),
      )
      .catch(() => {});
  }

  return docRef.id;
}

export async function updateTask(
  db: Firestore,
  taskId: string,
  data: Record<string, unknown>,
  notification?: {
    assignedWorkerIds?: string[];
    message?: string;
    senderName?: string;
    taskTitle?: string;
    priority?: string;
    currentUid?: string;
    projectId?: string;
    projectName?: string;
    assignedByEmail?: string | null;
    assignedByRole?: string | null;
  },
  reassign?: {
    actor: TaskAttributionActor;
    prevTask?: TaskRow | null;
    nextAssigneeIds?: readonly string[];
    nextAssignedWorkerName?: string;
    force?: boolean;
  },
): Promise<void> {
  const payload: Record<string, unknown> = {
    ...data,
    updatedAt: serverTimestamp(),
  };

  // Never allow client updates to overwrite immutable createdBy* or Sherif-only review/approval fields
  delete payload.createdBy;
  delete payload.createdByEmail;
  delete payload.createdByName;
  delete payload.createdByRole;
  delete payload.approvedAt;
  delete payload.approvedBy;
  delete payload.approvedByEmail;
  delete payload.returnedBySherif;
  delete payload.sherifReviewedAt;
  delete payload.sherifReviewedBy;
  delete payload.sentToSherifReviewAt;
  delete payload.sentToSherifByName;
  delete payload.lastSherifReminderAt;
  // Workers in the worker portal can NEVER mark a task "completed" (ONLY Sherif / super_admin in Admin Portal)
  if (typeof payload.status === "string" && payload.status.toLowerCase() === "completed") {
    delete payload.status;
  }

  if (reassign?.actor?.uid) {
    const prevIds = reassign.prevTask ? getTaskAssigneeIds(reassign.prevTask) : undefined;
    const nextIds =
      reassign.nextAssigneeIds ??
      (Array.isArray(data.assignedWorkerIds)
        ? (data.assignedWorkerIds as string[])
        : data.assignedTo !== undefined
          ? assignedWorkerIds(data.assignedTo as string | string[])
          : undefined);

    if (nextIds) {
      const nextName =
        reassign.nextAssignedWorkerName ??
        (typeof data.assignedWorkerName === "string"
          ? data.assignedWorkerName
          : reassign.prevTask?.assignedWorkerName || "Unassigned");
      const attr = buildTaskReassignAttribution({
        actor: reassign.actor,
        prevAssigneeIds: prevIds,
        nextAssigneeIds: nextIds,
        nextAssignedWorkerName: nextName,
        prevHistory: reassign.prevTask?.assignmentHistory,
        force: reassign.force,
      });
      if (attr) {
        Object.assign(payload, attr, { assignedAt: serverTimestamp() });
      }
    }
  }

  await updateDoc(doc(db, "tasks", taskId), payload);

  if (notification?.assignedWorkerIds && notification.assignedWorkerIds.length > 0) {
    const targets = notification.assignedWorkerIds.filter(
      (wid) => wid && wid !== notification.currentUid,
    );
    const assignerEmail =
      (reassign?.actor?.email || notification.assignedByEmail || "").trim().toLowerCase() || null;
    const assignerRole =
      notification.assignedByRole ||
      (reassign?.actor ? resolveTaskActorRole(reassign.actor) : null);
    const senderLabel =
      (reassign?.actor?.name || "").trim() ||
      (notification.senderName || "").trim() ||
      formatEmailDisplayName(assignerEmail) ||
      "Team Member";
    const taskTitleText = (notification.taskTitle || "").trim() || "Task";
    const projId =
      notification.projectId ||
      (typeof data.projectId === "string" ? data.projectId : undefined) ||
      reassign?.prevTask?.projectId ||
      undefined;
    const projName =
      notification.projectName ||
      (typeof data.projectName === "string" ? data.projectName : undefined) ||
      reassign?.prevTask?.projectName ||
      undefined;
    const projSuffix = projName ? ` (${projName})` : "";
    const customMsg = notification.message?.trim() || "";
    const bodyMsg = customMsg
      ? customMsg.toLowerCase().includes(senderLabel.toLowerCase())
        ? customMsg
        : `${senderLabel} updated "${taskTitleText}"${projSuffix} — ${customMsg}`
      : `${senderLabel} reassigned / updated "${taskTitleText}"${projSuffix}`;
    const alertTitle = `Task Updated · Assigned by ${senderLabel}`;
    for (const workerId of targets) {
      await addDoc(collection(db, "alerts"), {
        recipients: [workerId],
        title: alertTitle,
        message: bodyMsg,
        type: "schedule",
        priority: notification.priority || "medium",
        isRead: false,
        hasPenalty: false,
        taskId,
        ...(projId ? { projectId: projId } : {}),
        ...(projName ? { projectName: projName } : {}),
        assignedByName: senderLabel,
        ...(assignerEmail ? { assignedByEmail: assignerEmail } : {}),
        ...(assignerRole ? { assignedByRole: assignerRole } : {}),
        createdAt: serverTimestamp(),
        sentAt: serverTimestamp(),
        sentBy: senderLabel,
      }).catch(() => {});
    }
    if (targets.length > 0) {
      import("./webPush")
        .then(({ sendWebPushToWorkers }) =>
          sendWebPushToWorkers(db, {
            recipientUids: targets,
            title: `${alertTitle} 📋`,
            body: bodyMsg,
            tab: "tasks",
            taskId,
          }),
        )
        .catch(() => {});
    }
  }
}

export async function deleteTask(db: Firestore, taskId: string): Promise<void> {
  await deleteDoc(doc(db, "tasks", taskId));
}

export function taskPhotoUrl(filename: string | null | undefined): string | null {
  if (!filename?.trim()) return null;
  const base = process.env.NEXT_PUBLIC_TASK_PHOTOS_BASE?.replace(/\/$/, "") ?? "";
  if (base) return `${base}/${filename.trim()}`;
  return `/photos/${filename.trim()}`;
}
