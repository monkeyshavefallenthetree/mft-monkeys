"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Firestore } from "firebase/firestore";
import { serverTimestamp } from "firebase/firestore";
import {
  createTask,
  loadAllWorkers,
  loadProjects,
  loadTasksForWorker,
  updateTask,
  deleteTask,
  getTaskAssigneeIds,
  getTaskAssignerLabel,
  canUserManageTask,
  isWorkerAdminOrAccountManager,
  sanitizeSubtask,
  sanitizeSubtasks,
  type ProjectRow,
  type TaskRow,
  type WorkerRow,
  type Subtask,
} from "@/lib/worker/tasks";
import {
  subscribeChatNotifications,
  type ChatNotification,
} from "@/lib/worker/chatNotifications";
import {
  ALL_PROJECTS_ID,
  DEFAULT_TASK_PREFS,
  GENERAL_PROJECT_ID,
  TASK_PREFS_STORAGE_KEY,
  addCairoDaysYmd,
  buildProjectFilterSummaries,
  buildUnreadChatCounts,
  computeFilterCounts,
  countActiveTaskFilters,
  filterAndSortTasks,
  getProjectAccent,
  getTaskDueStatus,
  groupTasksByProject,
  isTaskDueToday,
  isTaskOverdue,
  isTaskUrgent,
  normalizeTaskPriority,
  normalizeTaskStatus,
  parseTaskDueDate,
  parseTaskWorkspacePrefs,
  resolveProjectName,
  saveTaskWorkspacePrefs,
  taskDateToCairoYmd,
  ymdToNoonUtcDate,
  type TaskDueFilter,
  type TaskFilterState,
  type TaskPriorityFilter,
  type TaskScopeFilter,
  type TaskSortOption,
  type TaskStatusFilter,
  type TaskViewMode,
  type TaskWorkspacePrefs,
  type TasksExternalFilter,
} from "@/lib/worker/taskFilters";
import TasksCalendar from "./TasksCalendar";
import TaskBoardView from "./TaskBoardView";
import TaskDetailDrawer from "./TaskDetailDrawer";
import ProjectGroupChatModal from "./ProjectGroupChatModal";
import LinkifiedText, { stripRichHtml } from "./LinkifiedText";
import RichDescriptionEditor from "./RichDescriptionEditor";
import { toast, confirmDialog } from "@/lib/worker/feedback";
import { notifyAdmins } from "@/lib/worker/adminNotifications";
import { sendWebPushToWorkers } from "@/lib/worker/webPush";

export { parseTaskDueDate, isTaskOverdue, isTaskDueToday, isTaskUrgent };
export type { TasksExternalFilter };

export type TasksPanelProps = {
  db: Firestore;
  uid: string;
  workerName: string;
  workerEmail?: string;
  workerRole?: string;
  focusTaskId?: string | null;
  onFocusTaskHandled?: () => void;
  onToast?: (msg: string, kind?: "ok" | "err") => void;
  onNewAdminMessage?: () => void;
  /** Optional external filter preset trigger (e.g. Today Hero KPI strip or Cmd+K jump). */
  externalFilter?: TasksExternalFilter | null;
  /** Optional live unread chat notifications passed from DashboardApp to avoid a duplicate listener. */
  chatNotifications?: ChatNotification[];
};

const DEPTS = [
  { v: "all", l: "All Departments" },
  { v: "social-media", l: "Social Media" },
  { v: "web-development", l: "Web Development" },
  { v: "media-buying", l: "Media Buying" },
  { v: "branding", l: "Branding" },
  { v: "seo", l: "SEO" },
  { v: "content-creation", l: "Content Creation" },
  { v: "general", l: "General" },
];

const STATUS_OPTIONS: {
  id: TaskStatusFilter;
  label: string;
  dot?: string;
}[] = [
  { id: "all", label: "All" },
  { id: "assigned", label: "To Do", dot: "bg-sky-500" },
  { id: "in-progress", label: "In Progress", dot: "bg-amber-500" },
  { id: "pending-approval", label: "In Review", dot: "bg-violet-500" },
  { id: "completed", label: "Completed", dot: "bg-emerald-500" },
];

const PRIORITY_BADGE: Record<
  "urgent" | "high" | "medium" | "low",
  { label: string; dot: string; cls: string }
> = {
  urgent: {
    label: "Urgent",
    dot: "bg-red-500",
    cls: "border-red-200/80 bg-red-50/80 text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300",
  },
  high: {
    label: "High",
    dot: "bg-orange-500",
    cls: "border-orange-200/80 bg-orange-50/80 text-orange-700 dark:border-orange-900/60 dark:bg-orange-950/50 dark:text-orange-300",
  },
  medium: {
    label: "Medium",
    dot: "bg-sky-500",
    cls: "border-sky-200/80 bg-sky-50/80 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300",
  },
  low: {
    label: "Low",
    dot: "bg-zinc-400",
    cls: "border-zinc-200/80 bg-zinc-100/80 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300",
  },
};

const STATUS_BADGE: Record<
  "assigned" | "in-progress" | "pending-approval" | "completed",
  { label: string; dot: string; cls: string }
> = {
  assigned: {
    label: "To Do",
    dot: "bg-sky-500",
    cls: "border-sky-200/80 bg-sky-50/80 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300",
  },
  "in-progress": {
    label: "In Progress",
    dot: "bg-amber-500",
    cls: "border-amber-200/80 bg-amber-50/80 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300",
  },
  "pending-approval": {
    label: "In Review",
    dot: "bg-violet-500",
    cls: "border-violet-200/80 bg-violet-50/80 text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/50 dark:text-violet-300",
  },
  completed: {
    label: "Completed",
    dot: "bg-emerald-500",
    cls: "border-emerald-200/80 bg-emerald-50/80 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300",
  },
};

function formatRole(role?: string) {
  if (!role) return "Worker";
  return role
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function dateToLocalYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// ── SSR-safe external store for localStorage workspace preferences ────────────

const prefsListeners = new Set<() => void>();
let cachedPrefsRaw: string | null | undefined;
let cachedPrefsObj: TaskWorkspacePrefs = DEFAULT_TASK_PREFS;

function getPrefsSnapshot(): TaskWorkspacePrefs {
  if (typeof window === "undefined") return DEFAULT_TASK_PREFS;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(TASK_PREFS_STORAGE_KEY);
  } catch {
    raw = null;
  }
  if (raw !== cachedPrefsRaw) {
    cachedPrefsRaw = raw;
    cachedPrefsObj = parseTaskWorkspacePrefs(raw);
  }
  return cachedPrefsObj;
}

function getServerPrefsSnapshot(): TaskWorkspacePrefs {
  return DEFAULT_TASK_PREFS;
}

function subscribePrefs(listener: () => void): () => void {
  prefsListeners.add(listener);
  return () => {
    prefsListeners.delete(listener);
  };
}

function updateStoredPrefs(patch: Partial<TaskWorkspacePrefs>): void {
  const next: TaskWorkspacePrefs = { ...getPrefsSnapshot(), ...patch };
  saveTaskWorkspacePrefs(next);
  cachedPrefsRaw = JSON.stringify(next);
  cachedPrefsObj = next;
  prefsListeners.forEach((l) => l());
}

export default function TasksPanel({
  db,
  uid,
  workerName,
  workerEmail,
  workerRole,
  focusTaskId,
  onFocusTaskHandled,
  onNewAdminMessage,
  externalFilter,
  chatNotifications: externalChatNotifications,
}: TasksPanelProps) {
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [workers, setWorkers] = useState<WorkerRow[]>([]);
  const [fallbackChatNotifs, setFallbackChatNotifs] = useState<ChatNotification[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  // Persisted Studio preferences (viewMode, sortBy, groupByProject) — SSR-safe
  const storedPrefs = useSyncExternalStore(
    subscribePrefs,
    getPrefsSnapshot,
    getServerPrefsSnapshot,
  );
  const [groupOverride, setGroupOverride] = useState<boolean | null>(null);
  const [viewOverride, setViewOverride] = useState<TaskViewMode | null>(null);
  const viewMode: TaskViewMode = viewOverride ?? storedPrefs.viewMode;
  const sortBy: TaskSortOption = storedPrefs.sortBy;
  const groupByProject: boolean = groupOverride ?? storedPrefs.groupByProject;

  const setViewMode = (next: TaskViewMode) => {
    setViewOverride(null);
    updateStoredPrefs({ viewMode: next });
  };
  const setSortBy = (next: TaskSortOption) => updateStoredPrefs({ sortBy: next });
  const setGroupByProject = (next: boolean) => {
    setGroupOverride(null);
    updateStoredPrefs({ groupByProject: next });
  };

  // Multi-dimensional filter states
  const [projectFilter, setProjectFilter] = useState<string>(ALL_PROJECTS_ID);
  const [scopeFilter, setScopeFilter] = useState<TaskScopeFilter>("all");
  const [statusFilter, setStatusFilter] = useState<TaskStatusFilter>("all");
  const [priorityFilter, setPriorityFilter] = useState<TaskPriorityFilter>("all");
  const [dueFilter, setDueFilter] = useState<TaskDueFilter>("all");
  const [deptFilter, setDeptFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [inlineActionTaskId, setInlineActionTaskId] = useState<string | null>(null);

  // Apply external filter presets cleanly when `externalFilter.seq` increments
  const [appliedExternalSeq, setAppliedExternalSeq] = useState<number>(0);
  if (externalFilter && externalFilter.seq !== appliedExternalSeq) {
    setAppliedExternalSeq(externalFilter.seq);
    if (externalFilter.resetOthers) {
      setProjectFilter(ALL_PROJECTS_ID);
      setScopeFilter("all");
      setStatusFilter("all");
      setPriorityFilter("all");
      setDueFilter("all");
      setDeptFilter("all");
      setSearchQuery("");
      setSelectedDate(null);
      setGroupOverride(null);
      setViewOverride(null);
    }
    if (externalFilter.projectId !== undefined) {
      setProjectFilter(externalFilter.projectId ?? ALL_PROJECTS_ID);
    }
    if (externalFilter.status !== undefined) {
      setStatusFilter(externalFilter.status ?? "all");
    }
    if (externalFilter.priority !== undefined) {
      setPriorityFilter(externalFilter.priority ?? "all");
    }
    if (externalFilter.due !== undefined) {
      setDueFilter(externalFilter.due ?? "all");
    }
    if (externalFilter.scope !== undefined) {
      setScopeFilter(externalFilter.scope ?? "all");
    }
    if (typeof externalFilter.groupByProject === "boolean") {
      setGroupOverride(externalFilter.groupByProject);
      if (externalFilter.groupByProject) {
        setViewOverride("list");
      }
    }
  }

  // Only subscribe to chatNotifications internally when DashboardApp did not pass them
  useEffect(() => {
    if (externalChatNotifications !== undefined) return;
    const unsub = subscribeChatNotifications(db, uid, setFallbackChatNotifs);
    return () => unsub();
  }, [db, uid, externalChatNotifications]);

  const activeChatNotifications = externalChatNotifications ?? fallbackChatNotifs;

  // Refs for accessible project/view tablists & native <dialog>
  const projectTabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const viewTabRefs = useRef<Record<TaskViewMode, HTMLButtonElement | null>>({
    list: null,
    board: null,
    calendar: null,
  });
  const taskDialogRef = useRef<HTMLDialogElement>(null);

  const canManageTask = useCallback(
    (task: TaskRow | null | undefined) =>
      canUserManageTask(task, uid, { email: workerEmail, role: workerRole }),
    [uid, workerEmail, workerRole],
  );

  const isPrivilegedManager = useMemo(
    () => isWorkerAdminOrAccountManager({ email: workerEmail, role: workerRole }),
    [workerEmail, workerRole],
  );

  // Drawer & Modals
  const [activeTask, setActiveTask] = useState<TaskRow | null>(null);
  const [activeProjectChat, setActiveProjectChat] = useState<ProjectRow | null>(null);
  const focusProjectId = focusTaskId?.startsWith("project:")
    ? focusTaskId.slice("project:".length).trim()
    : null;
  const focusedProject = useMemo(
    () => (focusProjectId ? projects.find((p) => p.id === focusProjectId) ?? null : null),
    [focusProjectId, projects],
  );
  const focusedTask = useMemo(
    () =>
      focusTaskId && !focusProjectId
        ? tasks.find((t) => t.id === focusTaskId) ?? null
        : null,
    [focusTaskId, focusProjectId, tasks],
  );
  const drawerTask = focusedTask ?? (focusedProject ? null : activeTask);
  const modalProjectChat = focusedProject ?? (focusedTask ? null : activeProjectChat);

  const [modalMode, setModalMode] = useState<"create" | "edit" | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Form states
  const [formTitle, setFormTitle] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formDept, setFormDept] = useState("general");
  const [formPriority, setFormPriority] = useState("medium");
  const [formStatus, setFormStatus] = useState("assigned");
  const [formProjectId, setFormProjectId] = useState("");
  const [formStartDate, setFormStartDate] = useState("");
  const [formDueDate, setFormDueDate] = useState("");
  const [formPhoto, setFormPhoto] = useState("");
  const [formAssignedWorkerIds, setFormAssignedWorkerIds] = useState<string[]>([]);
  const [formSubtasks, setFormSubtasks] = useState<Subtask[]>([]);
  const [newSubtaskInput, setNewSubtaskInput] = useState("");
  const [newSubtaskDesc, setNewSubtaskDesc] = useState("");
  const [newSubtaskLink, setNewSubtaskLink] = useState("");
  const [formNotificationMessage, setFormNotificationMessage] = useState("");
  const [workerSearch, setWorkerSearch] = useState("");
  const [formSaving, setFormSaving] = useState(false);

  // Sync native <dialog> for Create / Edit modal (modern-web-guidance: dialog)
  useEffect(() => {
    const dialog = taskDialogRef.current;
    if (!dialog) return;
    if (modalMode !== null) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [modalMode]);

  const refresh = useCallback(async () => {
    setErr(null);
    try {
      const [p, w, t] = await Promise.all([
        loadProjects(db),
        loadAllWorkers(db),
        loadTasksForWorker(db, uid),
      ]);
      setProjects(p);
      setWorkers(w);
      setTasks(t);

      setActiveTask((current) => {
        if (!current) return null;
        return t.find((x) => x.id === current.id) ?? current;
      });

      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        const projectChatId = params.get("projectChat");
        if (projectChatId) {
          const foundProj = p.find((x) => x.id === projectChatId);
          if (foundProj) setActiveProjectChat(foundProj);
        }
      }
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : "Failed to load tasks");
    } finally {
      setLoading(false);
    }
  }, [db, uid]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Keep selected project pill scrolled smoothly into view inside the single-row tablist
  useEffect(() => {
    const el = projectTabRefs.current.get(projectFilter);
    if (el) {
      el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    }
  }, [projectFilter]);

  const approvedWorkers = useMemo(() => {
    const list = workers.filter((w) => !w.status || w.status === "approved");
    if (!list.some((w) => w.id === uid)) {
      list.unshift({
        id: uid,
        firstName: workerName || "You",
        role: "Worker",
        status: "approved",
      });
    }
    return list;
  }, [workers, uid, workerName]);

  const filteredModalWorkers = useMemo(() => {
    const q = workerSearch.trim().toLowerCase();
    if (!q) return approvedWorkers;
    return approvedWorkers.filter((w) => {
      const name = `${w.firstName ?? ""} ${w.lastName ?? ""}`.toLowerCase();
      const role = (w.role ?? "").toLowerCase();
      const dept = (w.department ?? "").toLowerCase();
      return name.includes(q) || role.includes(q) || dept.includes(q);
    });
  }, [approvedWorkers, workerSearch]);

  const toggleAssignee = (workerId: string) => {
    setFormAssignedWorkerIds((prev) => {
      const s = new Set(prev);
      if (s.has(workerId)) s.delete(workerId);
      else s.add(workerId);
      return [...s];
    });
  };

  const getWorkerDisplayName = (id: string) => {
    const w = workers.find((x) => x.id === id);
    if (!w) return id === uid ? workerName || "You" : "Worker";
    return `${w.firstName ?? ""} ${w.lastName ?? ""}`.trim() || id;
  };

  const resolveAssigneeDisplay = useCallback(
    (task: TaskRow): string => {
      const ids = getTaskAssigneeIds(task);
      if (ids.length > 0) {
        const names = ids.map((id) => {
          if (id === uid) return workerName ? `${workerName} (You)` : "You";
          const w = workers.find((x) => x.id === id);
          if (w) {
            const full = `${w.firstName ?? ""} ${w.lastName ?? ""}`.trim();
            if (full) return full;
          }
          return id;
        });
        return names.join(", ");
      }
      if (task.assignedWorkerName && task.assignedWorkerName.toLowerCase() !== "unassigned") {
        return task.assignedWorkerName;
      }
      if (
        task.workerName &&
        typeof task.workerName === "string" &&
        task.workerName.toLowerCase() !== "unassigned"
      ) {
        return task.workerName;
      }
      return "Unassigned";
    },
    [workers, uid, workerName],
  );

  // Unread chat counts across tasks & projects
  const unreadChats = useMemo(
    () => buildUnreadChatCounts(activeChatNotifications, tasks),
    [activeChatNotifications, tasks],
  );

  // Per-project summaries for the Project Filter Rail (derived from visible projects & tasks)
  const projectSummaries = useMemo(
    () =>
      buildProjectFilterSummaries({
        projects,
        tasks,
        scope: scopeFilter,
        uid,
        chatNotifications: activeChatNotifications,
      }),
    [projects, tasks, scopeFilter, uid, activeChatNotifications],
  );

  const selectedProjectSummary = useMemo(
    () =>
      projectFilter === ALL_PROJECTS_ID
        ? null
        : projectSummaries.find((s) => s.id === projectFilter) ?? null,
    [projectFilter, projectSummaries],
  );

  // All-projects aggregate for the "All Projects" pill & workspace KPI strip
  const scopedAllTasks = useMemo(() => {
    if (scopeFilter === "assigned-me") {
      return tasks.filter((t) => getTaskAssigneeIds(t).includes(uid));
    }
    if (scopeFilter === "created-me") {
      return tasks.filter((t) => t.createdBy === uid);
    }
    return tasks;
  }, [tasks, scopeFilter, uid]);

  const workspaceCounts = useMemo(
    () => computeFilterCounts(tasks, { uid }),
    [tasks, uid],
  );

  // Contextual counts inside the current project + scope for status & due badges
  const contextualTasks = useMemo(() => {
    if (projectFilter === ALL_PROJECTS_ID) return scopedAllTasks;
    return scopedAllTasks.filter((t) => {
      const pid = t.projectId?.trim() || GENERAL_PROJECT_ID;
      return pid === projectFilter;
    });
  }, [scopedAllTasks, projectFilter]);

  const contextCounts = useMemo(
    () => computeFilterCounts(contextualTasks, { uid }),
    [contextualTasks, uid],
  );

  const allProjectsOpenCount = useMemo(
    () =>
      scopedAllTasks.filter((t) => normalizeTaskStatus(t.status) !== "completed").length,
    [scopedAllTasks],
  );
  const allProjectsOverdueCount = useMemo(
    () => scopedAllTasks.filter((t) => isTaskOverdue(t)).length,
    [scopedAllTasks],
  );

  // Complete filter object
  const filterState: TaskFilterState = useMemo(
    () => ({
      projectId: projectFilter,
      scope: scopeFilter,
      status: statusFilter,
      priority: priorityFilter,
      due: dueFilter,
      department: deptFilter,
      search: searchQuery,
      sortBy,
      selectedDateYmd:
        viewMode === "calendar" && selectedDate ? dateToLocalYmd(selectedDate) : null,
    }),
    [
      projectFilter,
      scopeFilter,
      statusFilter,
      priorityFilter,
      dueFilter,
      deptFilter,
      searchQuery,
      sortBy,
      viewMode,
      selectedDate,
    ],
  );

  const activeFilterCount = useMemo(
    () => countActiveTaskFilters(filterState),
    [filterState],
  );

  // Filtered & sorted tasks
  const filteredTasks = useMemo(
    () =>
      filterAndSortTasks(tasks, filterState, {
        uid,
        projects,
        resolveAssigneeText: resolveAssigneeDisplay,
      }),
    [tasks, filterState, uid, projects, resolveAssigneeDisplay],
  );

  // Tasks scoped to current filters EXCEPT selectedDate (so Calendar displays dots for matching project/filters)
  const calendarDotTasks = useMemo(() => {
    if (viewMode !== "calendar") return tasks;
    return filterAndSortTasks(
      tasks,
      { ...filterState, selectedDateYmd: null },
      { uid, projects, resolveAssigneeText: resolveAssigneeDisplay },
    );
  }, [viewMode, tasks, filterState, uid, projects, resolveAssigneeDisplay]);

  // Project groups for List View
  const projectGroups = useMemo(
    () =>
      groupTasksByProject(filteredTasks, projects, {
        sortBy,
        chatNotifications: activeChatNotifications,
        allTasks: tasks,
      }),
    [filteredTasks, projects, sortBy, activeChatNotifications, tasks],
  );

  const clearAllFilters = () => {
    setProjectFilter(ALL_PROJECTS_ID);
    setScopeFilter("all");
    setStatusFilter("all");
    setPriorityFilter("all");
    setDueFilter("all");
    setDeptFilter("all");
    setSearchQuery("");
    setSelectedDate(null);
  };

  const openProjectChatById = useCallback(
    (pid: string) => {
      if (!pid || pid === GENERAL_PROJECT_ID) return;
      // Clear any focused task deep-link so modalProjectChat isn't shadowed by focusedTask
      onFocusTaskHandled?.();
      setActiveTask(null);
      const found = projects.find((p) => p.id === pid);
      if (found) {
        setActiveProjectChat(found);
      } else {
        setActiveProjectChat({
          id: pid,
          name: resolveProjectName(pid, projects),
        });
      }
    },
    [projects, onFocusTaskHandled],
  );

  // Project tablist keyboard navigation (modern-web-guidance: tabs)
  const projectTabIds = useMemo(
    () => [ALL_PROJECTS_ID, ...projectSummaries.map((p) => p.id)],
    [projectSummaries],
  );

  const projectTabDomId = (id: string) =>
    `tasks-project-tab-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  const handleProjectTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = projectTabIds.indexOf(projectFilter);
    if (idx === -1) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % projectTabIds.length;
    else if (e.key === "ArrowLeft")
      nextIdx = (idx - 1 + projectTabIds.length) % projectTabIds.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = projectTabIds.length - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      const nextId = projectTabIds[nextIdx]!;
      setProjectFilter(nextId);
      const btn = projectTabRefs.current.get(nextId);
      btn?.focus();
      btn?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    }
  };

  const VIEW_MODES: readonly TaskViewMode[] = ["list", "board", "calendar"];
  const handleViewTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = VIEW_MODES.indexOf(viewMode);
    if (idx === -1) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % VIEW_MODES.length;
    else if (e.key === "ArrowLeft")
      nextIdx = (idx - 1 + VIEW_MODES.length) % VIEW_MODES.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = VIEW_MODES.length - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      const nextMode = VIEW_MODES[nextIdx]!;
      setViewMode(nextMode);
      viewTabRefs.current[nextMode]?.focus();
    }
  };

  // Modal Open Handlers
  const openCreateModal = (presetProjectId?: string) => {
    const initialProj =
      presetProjectId && presetProjectId !== ALL_PROJECTS_ID && presetProjectId !== GENERAL_PROJECT_ID
        ? presetProjectId
        : projectFilter !== ALL_PROJECTS_ID && projectFilter !== GENERAL_PROJECT_ID
          ? projectFilter
          : "";
    setFormTitle("");
    setFormDesc("");
    setFormDept("general");
    setFormPriority("medium");
    setFormStatus("assigned");
    setFormProjectId(initialProj);
    setFormStartDate("");
    setFormDueDate("");
    setFormPhoto("");
    setFormAssignedWorkerIds([uid]);
    setFormSubtasks([]);
    setNewSubtaskInput("");
    setNewSubtaskDesc("");
    setNewSubtaskLink("");
    setFormNotificationMessage("");
    setWorkerSearch("");
    setFormError(null);
    setEditId(null);
    setModalMode("create");
  };

  const openEditModal = (task: TaskRow) => {
    if (!canManageTask(task)) {
      toast.warning(
        "للعرض فقط — التعديل وتغيير صلاحيات الوصول متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر",
      );
      return;
    }

    const startDateStr = taskDateToCairoYmd(task.startDate) ?? "";
    const dateStr = taskDateToCairoYmd(task.dueDate) ?? "";

    setFormTitle(task.title || "");
    setFormDesc(task.description || "");
    setFormDept(task.department || "general");
    setFormPriority(task.priority || "medium");
    setFormStatus(task.status || "assigned");
    setFormProjectId(task.projectId || "");
    setFormStartDate(startDateStr);
    setFormDueDate(dateStr);
    setFormPhoto(task.photo || "");
    const initialWorkerIds = getTaskAssigneeIds(task);
    setFormAssignedWorkerIds(initialWorkerIds.length > 0 ? initialWorkerIds : [uid]);
    setFormSubtasks(task.subtasks || []);
    setNewSubtaskInput("");
    setNewSubtaskDesc("");
    setNewSubtaskLink("");
    setFormNotificationMessage("");
    setWorkerSearch("");
    setFormError(null);
    setEditId(task.id);
    setModalMode("edit");
  };

  const handleAddModalSubtask = () => {
    if (!newSubtaskInput.trim()) return;
    const item: Subtask = sanitizeSubtask({
      id: `st-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: newSubtaskInput.trim(),
      description: newSubtaskDesc.trim() || undefined,
      link: newSubtaskLink.trim() || undefined,
      completed: false,
    });
    setFormSubtasks((prev) => [...prev, item]);
    setNewSubtaskInput("");
    setNewSubtaskDesc("");
    setNewSubtaskLink("");
  };

  async function startTask(id: string) {
    try {
      const targetTask = tasks.find((t) => t.id === id) || activeTask;
      if (!canManageTask(targetTask)) {
        toast.warning(
          "للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر",
        );
        return;
      }
      await updateTask(db, id, {
        status: "in-progress",
        startedAt: serverTimestamp(),
      });
      const assigner = getTaskAssignerLabel(targetTask);
      const assignerEmail = targetTask?.assignedByEmail || targetTask?.createdByEmail || null;
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "task",
        eventType: "task_started",
        title: `Task Started: ${targetTask?.title || "Directive"}`,
        body: `${workerName || "Team Member"} started working on "${targetTask?.title || id}"${targetTask?.projectName ? ` (${targetTask.projectName})` : ""}${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(id)}`,
        actorUid: uid,
        actorName: workerName || "Team Member",
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: id,
        projectId: targetTask?.projectId,
      });
      if (targetTask) {
        const coWorkers = getTaskAssigneeIds(targetTask).filter((wId) => wId && wId !== uid);
        if (coWorkers.length > 0) {
          void sendWebPushToWorkers(db, {
            recipientUids: coWorkers,
            title: `Task Started: ${targetTask.title || "Directive"}`,
            body: `${workerName || "Teammate"} started working on "${targetTask.title || id}".`,
            tab: "tasks",
            taskId: id,
          });
        }
      }
      toast.success("Task started", { description: "Status moved to In Progress." });
      await refresh();
    } catch {
      toast.error("Could not start task");
    }
  }

  async function submitApproval(id: string) {
    try {
      const targetTask = tasks.find((t) => t.id === id) || activeTask;
      if (!canManageTask(targetTask)) {
        toast.warning(
          "للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر",
        );
        return;
      }
      await updateTask(db, id, {
        status: "pending-approval",
        submittedForApprovalAt: serverTimestamp(),
      });
      if (activeTask?.id === id) {
        setActiveTask((prev) => (prev ? { ...prev, status: "pending-approval" } : null));
      }
      const assigner = getTaskAssignerLabel(targetTask);
      const assignerEmail = targetTask?.assignedByEmail || targetTask?.createdByEmail || null;
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "task",
        eventType: "task_submitted_approval",
        title: `Task Submitted for Review: ${targetTask?.title || "Directive"}`,
        body: `${workerName || "Team Member"} submitted "${targetTask?.title || id}" for approval${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(id)}`,
        actorUid: uid,
        actorName: workerName || "Team Member",
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: id,
        projectId: targetTask?.projectId,
      });
      if (targetTask) {
        const coWorkers = getTaskAssigneeIds(targetTask).filter((wId) => wId && wId !== uid);
        if (coWorkers.length > 0) {
          void sendWebPushToWorkers(db, {
            recipientUids: coWorkers,
            title: `Task Submitted for Review: ${targetTask.title || "Directive"}`,
            body: `${workerName || "Teammate"} submitted "${targetTask.title || id}" for admin approval.`,
            tab: "tasks",
            taskId: id,
          });
        }
      }
      toast.success("Submitted for review", {
        description: "Admin & Account Manager notified. You can undo anytime before approval.",
        action: {
          label: "Undo",
          onClick: () => void undoSubmission(id),
        },
      });
      await refresh();
    } catch {
      toast.error("Could not submit task");
    }
  }

  async function undoSubmission(id: string) {
    try {
      const targetTask = tasks.find((t) => t.id === id) || activeTask;
      if (!canManageTask(targetTask)) {
        toast.warning(
          "للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر",
        );
        return;
      }
      await updateTask(db, id, {
        status: "in-progress",
        submittedForApprovalAt: null,
      });
      if (activeTask?.id === id) {
        setActiveTask((prev) =>
          prev ? { ...prev, status: "in-progress", submittedForApprovalAt: undefined } : null,
        );
      }
      const assigner = getTaskAssignerLabel(targetTask);
      const assignerEmail = targetTask?.assignedByEmail || targetTask?.createdByEmail || null;
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "task",
        eventType: "task_submission_undone",
        title: `Submission Reverted: ${targetTask?.title || "Directive"}`,
        body: `${workerName || "Team Member"} reverted "${targetTask?.title || id}" back to In Progress for further edits${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(id)}`,
        actorUid: uid,
        actorName: workerName || "Team Member",
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: id,
        projectId: targetTask?.projectId,
      });
      toast.success("Submission reverted", {
        description: "Task returned to In Progress for further edits.",
      });
      await refresh();
    } catch {
      toast.error("Could not undo submission");
    }
  }

  async function claimTask(id: string) {
    try {
      const targetTask = tasks.find((t) => t.id === id) || activeTask;
      if (!canManageTask(targetTask)) {
        toast.warning(
          "للعرض فقط — يجب أن يتم تعيينك من قِبل أحد المعينين أو الأدمن أو الأكونت مانجر",
        );
        return;
      }
      await updateTask(
        db,
        id,
        {
          assignedTo: uid,
          assignedWorkerName: workerName || "Team Member",
          assignedWorkerIds: [uid],
          status: "in-progress",
          startedAt: serverTimestamp(),
        },
        undefined,
        {
          actor: {
            uid,
            email: workerEmail,
            name: workerName || "Team Member",
            role: workerRole,
          },
          prevTask: targetTask,
          nextAssigneeIds: [uid],
          nextAssignedWorkerName: workerName || "Team Member",
        },
      );
      const assigner = getTaskAssignerLabel(targetTask);
      const assignerEmail = targetTask?.assignedByEmail || targetTask?.createdByEmail || null;
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "ops_admin"],
        category: "task",
        eventType: "task_claimed",
        title: `Task Claimed & Started: ${targetTask?.title || "Directive"}`,
        body: `${workerName || "Team Member"} claimed and started "${targetTask?.title || id}"${assigner ? ` · Assigned by ${assigner}` : ""}.`,
        href: `/admin/tasks?task=${encodeURIComponent(id)}`,
        actorUid: uid,
        actorName: workerName || "Team Member",
        assignedByName: assigner,
        assignedByEmail: assignerEmail,
        taskId: id,
        projectId: targetTask?.projectId,
      });
      toast.success("Task claimed", {
        description: "You are now assigned and moved to In Progress.",
      });
      await refresh();
    } catch {
      toast.error("Could not claim directive");
    }
  }

  async function handleDeleteTask(taskId: string) {
    const targetTask = tasks.find((t) => t.id === taskId) || activeTask;
    if (!canManageTask(targetTask)) {
      toast.warning(
        "للعرض فقط — الحذف متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر",
      );
      return;
    }
    const ok = await confirmDialog({
      title: "Delete Task Directive",
      message: "Are you sure you want to delete this task? This action cannot be undone.",
      confirmLabel: "Delete Task",
      cancelLabel: "Cancel",
      tone: "danger",
    });
    if (!ok) return;

    try {
      await deleteTask(db, taskId);
      toast.success("Task deleted");
      if (activeTask?.id === taskId) setActiveTask(null);
      await refresh();
    } catch {
      toast.error("Failed to delete task");
    }
  }

  async function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!formTitle.trim()) {
      setFormError("Task title is required.");
      toast.warning("Task title is required");
      return;
    }

    if (formAssignedWorkerIds.length === 0) {
      setFormError("Please assign at least one team member.");
      toast.warning("Please assign at least one team member");
      return;
    }

    setFormSaving(true);
    try {
      const p = projects.find((x) => x.id === formProjectId);
      const projName = p?.name || (p?.title as string) || "";
      const assignedNames = formAssignedWorkerIds
        .map((id) => getWorkerDisplayName(id))
        .join(", ");

      const assignedToVal =
        formAssignedWorkerIds.length === 1 ? formAssignedWorkerIds[0] : formAssignedWorkerIds;

      const pAccountId =
        typeof p?.accountId === "string" && p.accountId.trim() ? p.accountId.trim() : null;
      const pAccountName =
        (typeof p?.accountName === "string" && p.accountName.trim()) ||
        (pAccountId && typeof p?.clientName === "string" && p.clientName.trim()) ||
        null;

      if (modalMode === "create") {
        const createdTaskId = await createTask(db, {
          title: formTitle.trim(),
          description: formDesc.trim(),
          projectId: formProjectId || undefined,
          projectName: projName,
          accountId: pAccountId,
          accountName: pAccountName,
          department: formDept,
          priority: formPriority,
          assignedTo: assignedToVal,
          assignedWorkerName: assignedNames || "Unassigned",
          assignedWorkerIds: formAssignedWorkerIds,
          startDate: ymdToNoonUtcDate(formStartDate),
          dueDate: ymdToNoonUtcDate(formDueDate),
          photo: formPhoto.trim() || null,
          subtasks: sanitizeSubtasks(formSubtasks),
          createdBy: uid,
          createdByName: workerName || "Team Member",
          createdByEmail: workerEmail,
          createdByRole: workerRole,
          notificationMessage: formNotificationMessage.trim() || undefined,
        });
        const creatorLabel = workerName || "Team Member";
        void notifyAdmins(db, {
          targetRoles: ["super_admin", "ops_admin"],
          category: "task",
          eventType: "task_created_by_worker",
          title: `New Task Created: ${formTitle.trim()}`,
          body: `${creatorLabel} created task "${formTitle.trim()}" (assigned to ${assignedNames || "team"})${projName ? ` in ${projName}` : ""} · Assigned by ${creatorLabel}.`,
          href: `/admin/tasks?task=${encodeURIComponent(createdTaskId)}`,
          actorUid: uid,
          actorName: creatorLabel,
          assignedByName: creatorLabel,
          assignedByEmail: workerEmail || null,
          taskId: createdTaskId,
          projectId: formProjectId || undefined,
        });
        toast.success("Task created & assigned", { description: `Assigned to ${assignedNames}` });
      } else if (modalMode === "edit" && editId) {
        const targetTask = tasks.find((t) => t.id === editId);
        if (!canManageTask(targetTask)) {
          setFormError(
            "للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر",
          );
          toast.warning(
            "للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر",
          );
          setFormSaving(false);
          return;
        }
        const updateData: Record<string, unknown> = {
          title: formTitle.trim(),
          description: formDesc.trim(),
          department: formDept,
          priority: formPriority,
          status: formStatus,
          assignedTo: assignedToVal,
          assignedWorkerIds: formAssignedWorkerIds,
          assignedWorkerName: assignedNames || "Unassigned",
          startDate: ymdToNoonUtcDate(formStartDate),
          dueDate: ymdToNoonUtcDate(formDueDate),
          photo: formPhoto.trim() || null,
          subtasks: sanitizeSubtasks(formSubtasks),
        };
        if (formProjectId) {
          updateData.projectId = formProjectId;
          updateData.projectName = projName;
          if (formProjectId !== (targetTask?.projectId || "")) {
            updateData.accountId = pAccountId;
            updateData.accountName = pAccountName;
          }
        } else {
          updateData.projectId = null;
          updateData.projectName = "";
          if (targetTask?.projectId) {
            updateData.accountId = null;
            updateData.accountName = null;
          }
        }

        await updateTask(
          db,
          editId,
          updateData,
          {
            assignedWorkerIds: formAssignedWorkerIds,
            senderName: workerName,
            taskTitle: formTitle.trim(),
            priority: formPriority,
            currentUid: uid,
            projectId: formProjectId || undefined,
            projectName: projName || undefined,
            assignedByEmail: workerEmail || null,
            assignedByRole: workerRole || null,
            message: formNotificationMessage.trim() || undefined,
          },
          {
            actor: {
              uid,
              email: workerEmail,
              name: workerName || "Team Member",
              role: workerRole,
            },
            prevTask: targetTask,
            nextAssigneeIds: formAssignedWorkerIds,
            nextAssignedWorkerName: assignedNames || "Unassigned",
          },
        );
        const assigner = getTaskAssignerLabel(targetTask);
        const assignerEmail = targetTask?.assignedByEmail || targetTask?.createdByEmail || null;
        void notifyAdmins(db, {
          targetRoles: ["super_admin", "ops_admin"],
          category: "task",
          eventType: "task_updated_by_worker",
          title: `Task Updated: ${formTitle.trim()}`,
          body: `${workerName || "Team Member"} updated task "${formTitle.trim()}" (assigned to ${assignedNames || "team"})${assigner ? ` · Assigned by ${assigner}` : ""}.`,
          href: `/admin/tasks?task=${encodeURIComponent(editId)}`,
          actorUid: uid,
          actorName: workerName || "Team Member",
          assignedByName: assigner,
          assignedByEmail: assignerEmail,
          taskId: editId,
          projectId: formProjectId || undefined,
        });
        toast.success("Task updated", { description: `Assigned to ${assignedNames}` });
      }

      setModalMode(null);
      await refresh();
    } catch {
      setFormError(modalMode === "create" ? "Failed to create task." : "Failed to update task.");
      toast.error(modalMode === "create" ? "Failed to create task" : "Failed to update task");
    } finally {
      setFormSaving(false);
    }
  }

  // Render a single Studio Task Row (shared between Grouped & Flat List Views)
  const renderTaskRow = (task: TaskRow, showProjectTag: boolean) => {
    const statusKey = normalizeTaskStatus(task.status);
    const priorityKey = normalizeTaskPriority(task.priority);
    const st = STATUS_BADGE[statusKey];
    const pr = PRIORITY_BADGE[priorityKey];
    const due = getTaskDueStatus(task);
    const startDate = parseTaskDueDate(task.startDate);
    const isRevision = statusKey === "in-progress" && Boolean(task.rejectionReason);
    const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
    const completedSub = subtasks.filter((s) => s.completed).length;
    const subPct = subtasks.length > 0 ? Math.round((completedSub / subtasks.length) * 100) : 0;
    const canManage = canManageTask(task);
    const assigneeLabel = resolveAssigneeDisplay(task);
    const isUnassigned = assigneeLabel === "Unassigned";
    const taskUnread = unreadChats.byTaskId[task.id] ?? 0;

    const projLabel = task.projectId
      ? resolveProjectName(task.projectId, projects, task.projectName)
      : task.projectName?.trim() || "";
    const projAccent = getProjectAccent(task.projectId);

    return (
      <div
        key={task.id}
        onClick={() => setActiveTask(task)}
        className="group flex flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-zinc-50/90 dark:hover:bg-zinc-800/45 sm:flex-row sm:items-center sm:justify-between cursor-pointer"
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          {/* Primary line: status dot + title + badges */}
          <div className="flex flex-wrap items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${st.dot}`} aria-hidden />
            <h4
              dir="auto"
              className={`text-sm font-semibold leading-snug transition-colors group-hover:text-red-600 dark:group-hover:text-red-400 ${
                statusKey === "completed"
                  ? "text-zinc-500 line-through decoration-zinc-300 dark:text-zinc-400 dark:decoration-zinc-700"
                  : "text-zinc-900 dark:text-zinc-50"
              }`}
            >
              {task.title || "Untitled Task"}
            </h4>

            <span
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${pr.cls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${pr.dot}`} aria-hidden />
              {pr.label}
            </span>

            {showProjectTag && projLabel && (
              <span
                dir="auto"
                className={`inline-flex max-w-[160px] items-center gap-1.5 truncate rounded-md border px-2 py-0.5 text-[10px] font-semibold ${projAccent.pill}`}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${projAccent.dot}`} aria-hidden />
                <span className="truncate">{projLabel}</span>
              </span>
            )}

            {task.accountName && (
              <span
                dir="auto"
                className="inline-flex max-w-[140px] items-center truncate rounded-md border border-indigo-200/80 bg-indigo-50/75 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300"
                title={`Account: ${task.accountName}`}
              >
                Account: {task.accountName}
              </span>
            )}

            {task.department && (
              <span className="rounded-md border border-zinc-200/75 bg-zinc-50 px-1.5 py-0.5 text-[10px] font-medium capitalize text-zinc-600 dark:border-zinc-800 dark:bg-zinc-800/70 dark:text-zinc-400">
                {task.department.replace(/-/g, " ")}
              </span>
            )}

            {taskUnread > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-semibold text-white tabular-nums"
                title={`${taskUnread} unread message${taskUnread === 1 ? "" : "s"}`}
              >
                <svg
                  className="h-2.5 w-2.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M8 10h.01M12 10h.01M16 10h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                  />
                </svg>
                {taskUnread}
              </span>
            )}
          </div>

          {/* Description snippet */}
          {task.description && stripRichHtml(task.description) && (
            <div
              dir="auto"
              className="line-clamp-1 pl-4 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400"
            >
              <LinkifiedText text={task.description} />
            </div>
          )}

          {/* Metadata strip: subtasks micro-bar, dates, assignee, creator */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-4 text-[11px] text-zinc-500 dark:text-zinc-400">
            {due.hasDue && (
              <span
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                  due.tone === "overdue"
                    ? "bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300"
                    : due.tone === "today"
                      ? "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300"
                      : due.tone === "soon"
                        ? "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
                        : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                }`}
                title={`Due ${due.shortDate}`}
              >
                <svg
                  className="h-3 w-3 shrink-0"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={1.75}
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
                <span>{due.badgeLabel}</span>
                {due.tone !== "completed" && due.badgeLabel !== due.shortDate && (
                  <span className="opacity-70">· {due.shortDate}</span>
                )}
              </span>
            )}

            {startDate && !due.hasDue && (
              <span className="inline-flex items-center gap-1 rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-400">
                Start{" "}
                {startDate.toLocaleDateString("en-US", {
                  timeZone: "Africa/Cairo",
                  month: "short",
                  day: "numeric",
                })}
              </span>
            )}

            {subtasks.length > 0 && (
              <span
                className="inline-flex items-center gap-1.5 rounded-md bg-zinc-100/90 px-2 py-0.5 text-[10px] font-medium text-zinc-600 tabular-nums dark:bg-zinc-800/90 dark:text-zinc-300"
                title={`${completedSub} of ${subtasks.length} subtasks completed`}
              >
                <span className="h-1.5 w-10 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
                  <span
                    className={`block h-full rounded-full transition-all duration-300 ${
                      completedSub === subtasks.length ? "bg-emerald-500" : "bg-red-500"
                    }`}
                    style={{ width: `${subPct}%` }}
                  />
                </span>
                <span>
                  {completedSub}/{subtasks.length} subtasks
                </span>
              </span>
            )}

            <span className="inline-flex items-center gap-1">
              <svg
                className="h-3.5 w-3.5 text-zinc-400 dark:text-zinc-500"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.75}
                aria-hidden
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"
                />
              </svg>
              {isUnassigned ? (
                <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                  Unassigned
                </span>
              ) : (
                <span className="font-medium text-zinc-700 dark:text-zinc-300">
                  {assigneeLabel}
                </span>
              )}
            </span>

            {(() => {
              const assignerLabel = getTaskAssignerLabel(task);
              if (!assignerLabel) return null;
              const isSelf =
                (task.assignedBy && task.assignedBy === uid) ||
                (!task.assignedBy && task.createdBy === uid);
              return (
                <span className="inline-flex items-center gap-1 rounded-md border border-zinc-200/75 bg-zinc-50/80 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:border-zinc-800 dark:bg-zinc-800/60 dark:text-zinc-300">
                  Assigned by {isSelf ? "You" : assignerLabel}
                </span>
              );
            })()}
          </div>

          {isRevision && (
            <div className="ml-4 mt-1.5 flex items-start gap-2 rounded-xl border border-amber-200/90 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
              <svg
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.75}
                aria-hidden
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"
                />
              </svg>
              <p dir="auto" className="min-w-0 leading-relaxed">
                <span className="font-semibold">Revision requested:</span> {task.rejectionReason}
              </p>
            </div>
          )}
        </div>

        {/* Right Side: Quick Actions (Assigned-Only) + Status Badge */}
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 self-end sm:self-center"
          onClick={(e) => e.stopPropagation()}
        >
          {canManage ? (
            <>
              {statusKey === "assigned" && !isUnassigned && (
                <button
                  type="button"
                  disabled={inlineActionTaskId === task.id}
                  onClick={async (e) => {
                    e.stopPropagation();
                    setInlineActionTaskId(task.id);
                    try {
                      await startTask(task.id);
                    } finally {
                      setInlineActionTaskId(null);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-all hover:bg-emerald-700 active:scale-[0.98] disabled:opacity-60 cursor-pointer"
                  title="Start working on this task"
                >
                  {inlineActionTaskId === task.id ? (
                    <span className="h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
                  ) : (
                    <svg
                      className="h-3.5 w-3.5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                      aria-hidden
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.348a1.125 1.125 0 010 1.971l-11.54 6.347a1.125 1.125 0 01-1.667-.985V5.653z"
                      />
                    </svg>
                  )}
                  <span>Start</span>
                </button>
              )}

              {statusKey === "in-progress" && (
                <button
                  type="button"
                  disabled={inlineActionTaskId === task.id}
                  onClick={async (e) => {
                    e.stopPropagation();
                    setInlineActionTaskId(task.id);
                    try {
                      await submitApproval(task.id);
                    } finally {
                      setInlineActionTaskId(null);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-all hover:bg-violet-700 active:scale-[0.98] disabled:opacity-60 cursor-pointer"
                  title="Submit for review"
                >
                  {inlineActionTaskId === task.id ? (
                    <span className="h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
                  ) : (
                    <svg
                      className="h-3.5 w-3.5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                      aria-hidden
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                      />
                    </svg>
                  )}
                  <span>Submit for Review</span>
                </button>
              )}

              {statusKey === "pending-approval" && (
                <button
                  type="button"
                  disabled={inlineActionTaskId === task.id}
                  onClick={async (e) => {
                    e.stopPropagation();
                    setInlineActionTaskId(task.id);
                    try {
                      await undoSubmission(task.id);
                    } finally {
                      setInlineActionTaskId(null);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                  title="Undo submission and return to In Progress"
                >
                  {inlineActionTaskId === task.id ? (
                    <span className="h-3 w-3 animate-spin rounded-full border-2 border-zinc-600 border-t-transparent" />
                  ) : (
                    <svg
                      className="h-3.5 w-3.5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={1.75}
                      aria-hidden
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M9 15L3 9m0 0l6-6M3 9h12a6 6 0 010 12h-3"
                      />
                    </svg>
                  )}
                  <span>Undo</span>
                </button>
              )}
            </>
          ) : (
            <span
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/80 bg-zinc-50 px-2 py-1 text-[10px] font-medium text-zinc-500 dark:border-zinc-800 dark:bg-zinc-800/80 dark:text-zinc-400"
              title="للعرض فقط — التعديل متاح فقط للمعينين على التاسك أو الأدمن أو الأكونت مانجر"
            >
              <svg
                className="h-3 w-3"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.75}
                aria-hidden
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z"
                />
              </svg>
              <span>Read-only</span>
            </span>
          )}

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${st.cls}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} aria-hidden />
            {st.label}
          </span>

          {canManage && (
            <button
              type="button"
              onClick={() => openEditModal(task)}
              className="rounded-lg p-1.5 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 cursor-pointer"
              title="Edit or Reassign Task"
              aria-label="Edit task"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.75}
                aria-hidden
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z"
                />
              </svg>
            </button>
          )}

          {canManage && (task.createdBy === uid || isPrivilegedManager) && (
            <button
              type="button"
              onClick={() => void handleDeleteTask(task.id)}
              className="rounded-lg p-1.5 text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40 cursor-pointer"
              title="Delete Task"
              aria-label="Delete task"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.75}
                aria-hidden
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0"
                />
              </svg>
            </button>
          )}
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-12 rounded-2xl mft-skeleton" />
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="h-20 rounded-2xl mft-skeleton" />
          ))}
        </div>
        <div className="h-72 rounded-2xl mft-skeleton" />
      </div>
    );
  }

  if (err) {
    return (
      <div className="rounded-2xl border border-red-200/85 bg-red-50/80 p-6 text-red-800 dark:border-red-900/60 dark:bg-red-950/35 dark:text-red-200">
        <p className="text-sm font-semibold">Failed to load tasks: {err}</p>
        <button
          type="button"
          onClick={() => void refresh()}
          className="mt-3 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-red-700 cursor-pointer"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4 animate-fade-in">
      {/* ── 1. Per-Project Accessible Filter Rail (modern-web-guidance: tabs) ── */}
      <div className="rounded-2xl border border-zinc-200/85 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <div
          role="tablist"
          aria-label="Filter tasks by project"
          onKeyDown={handleProjectTabKeyDown}
          className="mft-no-scrollbar flex items-center gap-1 overflow-x-auto px-3 pt-1.5 snap-x"
        >
          {/* All Projects Tab */}
          <button
            id={projectTabDomId(ALL_PROJECTS_ID)}
            ref={(el) => {
              if (el) projectTabRefs.current.set(ALL_PROJECTS_ID, el);
              else projectTabRefs.current.delete(ALL_PROJECTS_ID);
            }}
            type="button"
            role="tab"
            aria-selected={projectFilter === ALL_PROJECTS_ID}
            aria-controls="tasks-project-tabpanel"
            tabIndex={projectFilter === ALL_PROJECTS_ID ? 0 : -1}
            onClick={() => setProjectFilter(ALL_PROJECTS_ID)}
            className={`mft-tab-btn inline-flex shrink-0 items-center gap-2 px-3 py-2.5 text-xs font-semibold whitespace-nowrap cursor-pointer ${
              projectFilter === ALL_PROJECTS_ID
                ? "text-zinc-950 dark:text-white"
                : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            }`}
          >
            <svg
              className="h-3.5 w-3.5 shrink-0"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={1.75}
              aria-hidden
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z"
              />
            </svg>
            <span>All Projects</span>
            <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
              {allProjectsOpenCount}/{scopedAllTasks.length}
            </span>
            {allProjectsOverdueCount > 0 && (
              <span
                className="h-1.5 w-1.5 rounded-full bg-red-500"
                title={`${allProjectsOverdueCount} overdue`}
              />
            )}
          </button>

          {/* Individual Project Tabs */}
          {projectSummaries.map((proj) => {
            const isSelected = projectFilter === proj.id;
            return (
              <button
                key={proj.id}
                id={projectTabDomId(proj.id)}
                ref={(el) => {
                  if (el) projectTabRefs.current.set(proj.id, el);
                  else projectTabRefs.current.delete(proj.id);
                }}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls="tasks-project-tabpanel"
                tabIndex={isSelected ? 0 : -1}
                onClick={() => setProjectFilter(proj.id)}
                className={`mft-tab-btn inline-flex shrink-0 items-center gap-2 px-3 py-2.5 text-xs font-semibold whitespace-nowrap cursor-pointer ${
                  isSelected
                    ? "text-zinc-950 dark:text-white"
                    : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                <span className={`h-2 w-2 shrink-0 rounded-full ${proj.accent.dot}`} aria-hidden />
                <span dir="auto" className="max-w-[160px] truncate">
                  {proj.name}
                </span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                    isSelected
                      ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                      : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {proj.openCount}/{proj.totalCount}
                </span>
                {proj.overdueCount > 0 && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500"
                    title={`${proj.overdueCount} overdue task${proj.overdueCount === 1 ? "" : "s"}`}
                  />
                )}
                {proj.unreadChatCount > 0 && (
                  <span
                    className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-sky-500 px-1 text-[9px] font-bold text-white tabular-nums"
                    title={`${proj.unreadChatCount} unread chat message${proj.unreadChatCount === 1 ? "" : "s"}`}
                  >
                    {proj.unreadChatCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Project Tabpanel Container */}
      <div
        id="tasks-project-tabpanel"
        role="tabpanel"
        aria-labelledby={projectTabDomId(projectFilter)}
        className="space-y-4"
      >
      {/* ── 2. Project Overview Banner (when a specific project is selected) OR Workspace KPI Strip ── */}
      {selectedProjectSummary ? (
        <section
          aria-label={`${selectedProjectSummary.name} overview`}
          className="overflow-hidden rounded-2xl border border-zinc-200/85 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
        >
          <div className={`h-1 w-full ${selectedProjectSummary.accent.bar}`} aria-hidden />
          <div className="flex flex-col gap-4 p-4 sm:p-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="min-w-0 flex-1 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <span
                  className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${selectedProjectSummary.accent.softBg}`}
                >
                  <svg
                    className="h-4 w-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    aria-hidden
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z"
                    />
                  </svg>
                </span>
                <div className="min-w-0">
                  <h3
                    dir="auto"
                    className="truncate text-base font-bold tracking-tight text-zinc-900 dark:text-white"
                  >
                    {selectedProjectSummary.name}
                  </h3>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                    {selectedProjectSummary.completedCount} of {selectedProjectSummary.totalCount}{" "}
                    completed ({selectedProjectSummary.completionRate}%)
                  </p>
                </div>
              </div>

              {/* Project Completion Progress Bar */}
              <div className="max-w-xl space-y-1.5">
                <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      selectedProjectSummary.completionRate === 100
                        ? "bg-emerald-500"
                        : selectedProjectSummary.accent.bar
                    }`}
                    style={{ width: `${selectedProjectSummary.completionRate}%` }}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[11px] tabular-nums">
                  <span className="inline-flex items-center gap-1 rounded-md bg-zinc-100 px-2 py-0.5 font-semibold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                    Open: {selectedProjectSummary.openCount}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-md bg-violet-50 px-2 py-0.5 font-semibold text-violet-700 dark:bg-violet-950/50 dark:text-violet-300">
                    In Review: {selectedProjectSummary.inReviewCount}
                  </span>
                  {selectedProjectSummary.overdueCount > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-red-50 px-2 py-0.5 font-semibold text-red-700 dark:bg-red-950/50 dark:text-red-300">
                      Overdue: {selectedProjectSummary.overdueCount}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                    Done: {selectedProjectSummary.completedCount}
                  </span>
                </div>
              </div>
            </div>

            {/* Banner Quick Actions */}
            <div className="flex flex-wrap items-center gap-2">
              {!selectedProjectSummary.isGeneral && (
                <button
                  type="button"
                  onClick={() => openProjectChatById(selectedProjectSummary.id)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-red-200/90 bg-red-50 px-3.5 py-2 text-xs font-semibold text-red-700 transition-colors hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/45 dark:text-red-300 dark:hover:bg-red-950/70 cursor-pointer"
                >
                  <svg
                    className="h-4 w-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    aria-hidden
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M8.625 12a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H8.25m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H12m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 01-2.555-.337A5.972 5.972 0 015.41 20.97a5.969 5.969 0 01-.474-.065 4.48 4.48 0 00.978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25z"
                    />
                  </svg>
                  <span>Project Chat</span>
                  {selectedProjectSummary.projectChatUnreadCount > 0 && (
                    <span className="rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white tabular-nums">
                      {selectedProjectSummary.projectChatUnreadCount}
                    </span>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => openCreateModal(selectedProjectSummary.id)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-zinc-800 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                  aria-hidden
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                </svg>
                <span>Add Task</span>
              </button>

              <button
                type="button"
                onClick={() => setProjectFilter(ALL_PROJECTS_ID)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
              >
                <span>Show All Projects</span>
              </button>
            </div>
          </div>
        </section>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <button
            type="button"
            onClick={() => {
              setStatusFilter("all");
              setDueFilter("all");
            }}
            className="rounded-2xl border border-zinc-200/85 bg-white p-3.5 text-left shadow-xs transition-all hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700 cursor-pointer"
          >
            <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">Open Tasks</p>
            <p className="mt-1 text-2xl font-bold tracking-tight text-zinc-900 tabular-nums dark:text-white">
              {contextCounts.total - contextCounts.completed}
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setStatusFilter(statusFilter === "in-progress" ? "all" : "in-progress");
              setDueFilter("all");
            }}
            className={`rounded-2xl border p-3.5 text-left shadow-xs transition-all cursor-pointer ${
              statusFilter === "in-progress"
                ? "border-amber-400 bg-amber-50/70 dark:border-amber-700 dark:bg-amber-950/30"
                : "border-zinc-200/85 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700"
            }`}
          >
            <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">In Progress</p>
            <p className="mt-1 text-2xl font-bold tracking-tight text-amber-600 tabular-nums dark:text-amber-400">
              {contextCounts.inProgress}
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setStatusFilter(statusFilter === "pending-approval" ? "all" : "pending-approval");
              setDueFilter("all");
            }}
            className={`rounded-2xl border p-3.5 text-left shadow-xs transition-all cursor-pointer ${
              statusFilter === "pending-approval"
                ? "border-violet-400 bg-violet-50/70 dark:border-violet-700 dark:bg-violet-950/30"
                : "border-zinc-200/85 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700"
            }`}
          >
            <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">In Review</p>
            <p className="mt-1 text-2xl font-bold tracking-tight text-violet-600 tabular-nums dark:text-violet-400">
              {contextCounts.inReview}
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setDueFilter(dueFilter === "overdue" ? "all" : "overdue");
              setStatusFilter("all");
            }}
            className={`rounded-2xl border p-3.5 text-left shadow-xs transition-all cursor-pointer ${
              dueFilter === "overdue"
                ? "border-red-400 bg-red-50/70 dark:border-red-700 dark:bg-red-950/30"
                : "border-zinc-200/85 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700"
            }`}
          >
            <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">Overdue</p>
            <p
              className={`mt-1 text-2xl font-bold tracking-tight tabular-nums ${
                contextCounts.overdue > 0
                  ? "text-red-600 dark:text-red-400"
                  : "text-zinc-900 dark:text-white"
              }`}
            >
              {contextCounts.overdue}
            </p>
          </button>

          <div className="col-span-2 rounded-2xl border border-zinc-200/85 bg-white p-3.5 shadow-xs sm:col-span-1 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">Completion</p>
              <span className="text-[10px] font-semibold text-zinc-400 tabular-nums">
                {contextCounts.completed}/{contextCounts.total}
              </span>
            </div>
            <p className="mt-1 text-2xl font-bold tracking-tight text-emerald-600 tabular-nums dark:text-emerald-400">
              {contextCounts.completionRate}%
            </p>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${contextCounts.completionRate}%` }}
              />
            </div>
          </div>
        </div>
      )}

      {/* ── 3. Multi-Dimensional Organization & Control Bar ── */}
      <div className="space-y-3 rounded-2xl border border-zinc-200/85 bg-white p-4 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        {/* Top Control Row: Scope Switcher + View Mode + Group by Project + New Task */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Scope Segmented Switcher */}
          <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-zinc-200/85 bg-zinc-100/80 p-1 dark:border-zinc-800 dark:bg-zinc-950/70">
            {[
              { id: "assigned-me" as const, label: "My Tasks", count: workspaceCounts.assignedMe },
              { id: "all" as const, label: "All Tasks", count: workspaceCounts.total },
              { id: "created-me" as const, label: "Created by Me", count: workspaceCounts.createdMe },
            ].map((item) => {
              const active = scopeFilter === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setScopeFilter(item.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                    active
                      ? "bg-white text-zinc-950 shadow-xs dark:bg-zinc-800 dark:text-white"
                      : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                  }`}
                >
                  <span>{item.label}</span>
                  <span
                    className={`rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                      active
                        ? "bg-zinc-100 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200"
                        : "bg-zinc-200/70 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                    }`}
                  >
                    {item.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Right side: Group Toggle + View Switcher + New Task */}
          <div className="flex flex-wrap items-center gap-2">
            {viewMode === "list" && (
              <button
                type="button"
                aria-pressed={groupByProject}
                onClick={() => setGroupByProject(!groupByProject)}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                  groupByProject
                    ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-200 dark:bg-zinc-100 dark:text-zinc-900"
                    : "border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:text-white"
                }`}
                title="Toggle grouping tasks by project in List View"
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={1.75}
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z"
                  />
                </svg>
                <span>Group by Project</span>
              </button>
            )}

            {/* View Mode Switcher */}
            <div
              role="tablist"
              aria-label="Task view mode"
              onKeyDown={handleViewTabKeyDown}
              className="inline-flex items-center rounded-xl border border-zinc-200/85 bg-zinc-100/80 p-0.5 dark:border-zinc-800 dark:bg-zinc-950/70"
            >
              {(
                [
                  {
                    id: "list" as const,
                    label: "List",
                    icon: "M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5",
                  },
                  {
                    id: "board" as const,
                    label: "Board",
                    icon: "M9 4.5v15m6-15v15m-10.875 0h15.75c.621 0 1.125-.504 1.125-1.125V5.625c0-.621-.504-1.125-1.125-1.125H4.125C3.504 4.5 3 5.004 3 5.625v12.75c0 .621.504 1.125 1.125 1.125z",
                  },
                  {
                    id: "calendar" as const,
                    label: "Calendar",
                    icon: "M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5",
                  },
                ] as const
              ).map((v) => {
                const active = viewMode === v.id;
                return (
                  <button
                    key={v.id}
                    id={`tasks-view-tab-${v.id}`}
                    ref={(el) => {
                      viewTabRefs.current[v.id] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls="tasks-view-tabpanel"
                    tabIndex={active ? 0 : -1}
                    onClick={() => setViewMode(v.id)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                      active
                        ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-white"
                        : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                    }`}
                  >
                    <svg
                      className="h-3.5 w-3.5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={1.75}
                      aria-hidden
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d={v.icon} />
                    </svg>
                    <span className="hidden sm:inline">{v.label}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => openCreateModal()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-all hover:bg-red-700 active:scale-[0.98] cursor-pointer"
            >
              <svg
                className="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2.2}
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
              <span>New Task</span>
            </button>
          </div>
        </div>

        {/* Status Quick Chips Row */}
        <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-100 pt-3 dark:border-zinc-800/80">
          {STATUS_OPTIONS.map((opt) => {
            const active = statusFilter === opt.id;
            const count =
              opt.id === "all"
                ? contextCounts.total
                : opt.id === "assigned"
                  ? contextCounts.todo
                  : opt.id === "in-progress"
                    ? contextCounts.inProgress
                    : opt.id === "pending-approval"
                      ? contextCounts.inReview
                      : contextCounts.completed;

            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(opt.id)}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-xs font-semibold transition-all cursor-pointer ${
                  active
                    ? "border-zinc-900 bg-zinc-900 text-white dark:border-white dark:bg-white dark:text-zinc-900"
                    : "border-zinc-200/85 bg-zinc-50/70 text-zinc-600 hover:border-zinc-300 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-800/50 dark:text-zinc-300 dark:hover:border-zinc-700"
                }`}
              >
                {opt.dot && <span className={`h-1.5 w-1.5 rounded-full ${opt.dot}`} aria-hidden />}
                <span>{opt.label}</span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                    active
                      ? "bg-white/20 text-current dark:bg-zinc-900/15"
                      : "bg-zinc-200/70 text-zinc-500 dark:bg-zinc-700/80 dark:text-zinc-300"
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Search + Priority + Due + Department + Smart Sort Row */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[210px] flex-1">
            <svg
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={1.75}
              aria-hidden
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"
              />
            </svg>
            <input
              dir="auto"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search title, project, description, assignee…"
              className="w-full rounded-xl border border-zinc-200 bg-zinc-50/60 py-2 pl-9 pr-8 text-xs text-zinc-900 placeholder:text-zinc-400 transition-all focus:border-red-500 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-950/70 dark:text-zinc-100 dark:focus:bg-zinc-950"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 cursor-pointer"
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                  aria-hidden
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>

          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value as TaskPriorityFilter)}
            aria-label="Filter by priority"
            className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
          >
            <option value="all">Priority: All</option>
            <option value="urgent">Urgent ({contextCounts.urgent})</option>
            <option value="high">High ({contextCounts.high})</option>
            <option value="medium">Medium ({contextCounts.medium})</option>
            <option value="low">Low ({contextCounts.low})</option>
          </select>

          <select
            value={dueFilter}
            onChange={(e) => setDueFilter(e.target.value as TaskDueFilter)}
            aria-label="Filter by due date"
            className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
          >
            <option value="all">Due: Any</option>
            <option value="overdue">Overdue ({contextCounts.overdue})</option>
            <option value="today">Due Today ({contextCounts.today})</option>
            <option value="week">This Week ({contextCounts.week})</option>
            <option value="none">No Due Date ({contextCounts.noDue})</option>
          </select>

          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            aria-label="Filter by department"
            className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-700 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
          >
            {DEPTS.map((d) => (
              <option key={d.v} value={d.v}>
                {d.l}
              </option>
            ))}
          </select>

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as TaskSortOption)}
            aria-label="Sort tasks"
            className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-800 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
          >
            <option value="smart">Sort: Smart Priority &amp; Due</option>
            <option value="due">Sort: Due Date (Soonest)</option>
            <option value="updated">Sort: Recently Updated</option>
            <option value="project">Sort: Project Name (A–Z)</option>
          </select>
        </div>

        {/* Active Filter Summary Chips + Clear All */}
        {activeFilterCount > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-100 pt-2.5 text-[11px] dark:border-zinc-800/80">
            <span className="font-medium text-zinc-400">Active filters:</span>

            {projectFilter !== ALL_PROJECTS_ID && (
              <button
                type="button"
                onClick={() => setProjectFilter(ALL_PROJECTS_ID)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                <span>
                  Project:{" "}
                  {selectedProjectSummary?.name || resolveProjectName(projectFilter, projects)}
                </span>
                <span aria-hidden>×</span>
              </button>
            )}

            {scopeFilter !== "all" && (
              <button
                type="button"
                onClick={() => setScopeFilter("all")}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                <span>
                  Scope: {scopeFilter === "assigned-me" ? "My Tasks" : "Created by Me"}
                </span>
                <span aria-hidden>×</span>
              </button>
            )}

            {statusFilter !== "all" && (
              <button
                type="button"
                onClick={() => setStatusFilter("all")}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                <span>Status: {STATUS_BADGE[statusFilter].label}</span>
                <span aria-hidden>×</span>
              </button>
            )}

            {priorityFilter !== "all" && (
              <button
                type="button"
                onClick={() => setPriorityFilter("all")}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                <span>Priority: {PRIORITY_BADGE[priorityFilter].label}</span>
                <span aria-hidden>×</span>
              </button>
            )}

            {dueFilter !== "all" && (
              <button
                type="button"
                onClick={() => setDueFilter("all")}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                <span>
                  Due:{" "}
                  {dueFilter === "overdue"
                    ? "Overdue"
                    : dueFilter === "today"
                      ? "Due Today"
                      : dueFilter === "week"
                        ? "This Week"
                        : "No Due Date"}
                </span>
                <span aria-hidden>×</span>
              </button>
            )}

            {deptFilter !== "all" && (
              <button
                type="button"
                onClick={() => setDeptFilter("all")}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                <span>Dept: {DEPTS.find((d) => d.v === deptFilter)?.l || deptFilter}</span>
                <span aria-hidden>×</span>
              </button>
            )}

            {searchQuery.trim() && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                <span>Search: &ldquo;{searchQuery.trim()}&rdquo;</span>
                <span aria-hidden>×</span>
              </button>
            )}

            {viewMode === "calendar" && selectedDate && (
              <button
                type="button"
                onClick={() => setSelectedDate(null)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-700 hover:border-red-300 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                <span>Date: {selectedDate.toLocaleDateString("en-US", { month: "short", day: "numeric" })}</span>
                <span aria-hidden>×</span>
              </button>
            )}

            <button
              type="button"
              onClick={clearAllFilters}
              className="ml-auto font-semibold text-red-600 transition-colors hover:text-red-700 dark:text-red-400 cursor-pointer"
            >
              Clear all filters
            </button>
          </div>
        )}
      </div>

      {/* ── 4. Main Workspace Body: Board / Calendar / List ── */}
      <div
        id="tasks-view-tabpanel"
        role="tabpanel"
        aria-labelledby={`tasks-view-tab-${viewMode}`}
      >
      {viewMode === "board" ? (
        <TaskBoardView
          tasks={filteredTasks}
          projects={projects}
          canManageTask={canManageTask}
          resolveAssigneeDisplay={resolveAssigneeDisplay}
          unreadChatByTaskId={unreadChats.byTaskId}
          onSelectTask={(t) => setActiveTask(t)}
          onStartTask={startTask}
          onSubmitApproval={submitApproval}
          onUndoSubmission={undoSubmission}
        />
      ) : viewMode === "calendar" ? (
        <div className="space-y-4">
          <TasksCalendar
            tasks={calendarDotTasks}
            selectedDate={selectedDate}
            onSelectDate={(d) => setSelectedDate(d)}
          />
          <div className="overflow-hidden rounded-2xl border border-zinc-200/85 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center justify-between border-b border-zinc-200/80 px-5 py-3 dark:border-zinc-800">
              <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                {selectedDate
                  ? `Tasks on ${selectedDate.toLocaleDateString("en-US", {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                    })}`
                  : "Scheduled Tasks"}
              </h3>
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-semibold text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
                {filteredTasks.length}
              </span>
            </div>
            {filteredTasks.length === 0 ? (
              <p className="py-10 text-center text-xs text-zinc-400 dark:text-zinc-500">
                No tasks scheduled for this selection.
              </p>
            ) : (
              <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                {filteredTasks.map((t) => renderTaskRow(t, true))}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* List View (Grouped by Project OR Flat Studio List) */
        <div className="space-y-4">
          {filteredTasks.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-zinc-200/85 bg-white p-12 text-center shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-zinc-100 text-zinc-400 dark:bg-zinc-800">
                <svg
                  className="h-6 w-6"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={1.75}
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"
                  />
                </svg>
              </div>
              <h3 className="mt-3 text-sm font-semibold text-zinc-900 dark:text-white">
                No tasks match your current filters
              </h3>
              <p className="mt-1 max-w-sm text-xs text-zinc-500 dark:text-zinc-400">
                Try clearing your search or switching project, status, priority, or due filters.
              </p>
              {activeFilterCount > 0 && (
                <button
                  type="button"
                  onClick={clearAllFilters}
                  className="mt-4 rounded-xl border border-red-200 bg-red-50 px-3.5 py-1.5 text-xs font-semibold text-red-700 transition-colors hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300 cursor-pointer"
                >
                  Clear all filters
                </button>
              )}
            </div>
          ) : groupByProject ? (
            projectGroups.map((group) => {
              const isCollapsed = Boolean(collapsedGroups[group.projectId]);
              return (
                <section
                  key={group.projectId}
                  className="overflow-hidden rounded-2xl border border-zinc-200/85 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
                >
                  {/* Collapsible Project Group Header */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200/80 bg-zinc-50/70 px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900/70">
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() =>
                        setCollapsedGroups((prev) => ({
                          ...prev,
                          [group.projectId]: !prev[group.projectId],
                        }))
                      }
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
                    >
                      <svg
                        className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-150 ${
                          isCollapsed ? "-rotate-90" : ""
                        }`}
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                        aria-hidden
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M19.5 8.25l-7.5 7.5-7.5-7.5"
                        />
                      </svg>
                      <span
                        className={`h-2.5 w-2.5 shrink-0 rounded-full ${group.accent.dot}`}
                        aria-hidden
                      />
                      <span
                        dir="auto"
                        className="truncate text-sm font-bold text-zinc-900 dark:text-white"
                      >
                        {group.projectName}
                      </span>
                      <span className="shrink-0 rounded-full bg-zinc-200/80 px-2 py-0.5 text-[11px] font-semibold text-zinc-700 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
                        {group.openCount} open · {group.totalCount}
                      </span>
                      {group.overdueCount > 0 && (
                        <span className="shrink-0 rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700 tabular-nums dark:bg-red-950/60 dark:text-red-300">
                          {group.overdueCount} overdue
                        </span>
                      )}
                    </button>

                    <div className="flex items-center gap-3">
                      {/* Per-Project Progress Bar */}
                      <div
                        className="hidden items-center gap-2 sm:flex"
                        title={`${group.completedCount} of ${group.totalCount} completed`}
                      >
                        <div className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${
                              group.completionRate === 100
                                ? "bg-emerald-500"
                                : group.accent.bar
                            }`}
                            style={{ width: `${group.completionRate}%` }}
                          />
                        </div>
                        <span className="w-8 text-right text-[11px] font-semibold text-zinc-500 tabular-nums dark:text-zinc-400">
                          {group.completionRate}%
                        </span>
                      </div>

                      {!group.isGeneral && (
                        <button
                          type="button"
                          onClick={() => openProjectChatById(group.projectId)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 py-1 text-xs font-semibold text-zinc-700 transition-colors hover:border-red-300 hover:bg-red-50 hover:text-red-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:border-red-800 dark:hover:bg-red-950/40 cursor-pointer"
                        >
                          <svg
                            className="h-3.5 w-3.5"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={1.75}
                            aria-hidden
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              d="M8.625 12a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H8.25m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H12m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 01-2.555-.337A5.972 5.972 0 015.41 20.97a5.969 5.969 0 01-.474-.065 4.48 4.48 0 00.978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25z"
                            />
                          </svg>
                          <span>Chat</span>
                          {group.projectChatUnreadCount > 0 && (
                            <span className="rounded-full bg-red-600 px-1.5 py-0.2 text-[10px] font-bold text-white tabular-nums">
                              {group.projectChatUnreadCount}
                            </span>
                          )}
                        </button>
                      )}
                    </div>
                  </div>

                  {!isCollapsed && (
                    <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                      {group.tasks.map((task) => renderTaskRow(task, false))}
                    </div>
                  )}
                </section>
              );
            })
          ) : (
            /* Flat Studio List View */
            <div className="overflow-hidden rounded-2xl border border-zinc-200/85 bg-white shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center justify-between border-b border-zinc-200/80 bg-zinc-50/70 px-4 py-2.5 dark:border-zinc-800 dark:bg-zinc-900/70">
                <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300 tabular-nums">
                  Showing {filteredTasks.length} task{filteredTasks.length === 1 ? "" : "s"}
                </span>
                <span className="text-[11px] text-zinc-400 dark:text-zinc-500">
                  Sorted by{" "}
                  {sortBy === "smart"
                    ? "Smart Priority & Due"
                    : sortBy === "due"
                      ? "Due Date"
                      : sortBy === "updated"
                        ? "Recently Updated"
                        : "Project Name"}
                </span>
              </div>
              <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                {filteredTasks.map((task) => renderTaskRow(task, true))}
              </div>
            </div>
          )}
        </div>
      )}
      </div>
      </div>

      {/* Task Detail Drawer */}
      <TaskDetailDrawer
        db={db}
        task={drawerTask}
        uid={uid}
        workerName={workerName}
        workerEmail={workerEmail}
        workerRole={workerRole}
        workers={workers}
        projects={projects}
        unreadChatCount={drawerTask ? unreadChats.byTaskId[drawerTask.id] ?? 0 : 0}
        canManage={canManageTask(drawerTask)}
        suspendEscape={modalMode !== null || modalProjectChat !== null}
        onClose={() => {
          setActiveTask(null);
          onFocusTaskHandled?.();
        }}
        onStartTask={startTask}
        onSubmitApproval={submitApproval}
        onUndoSubmission={undoSubmission}
        onClaimTask={claimTask}
        onEditTask={openEditModal}
        onOpenProjectChat={openProjectChatById}
        onNewAdminMessage={onNewAdminMessage}
        onTaskUpdated={() => void refresh()}
      />

      {/* Project Group Chat Modal */}
      <ProjectGroupChatModal
        db={db}
        project={modalProjectChat}
        tasks={tasks}
        workers={workers}
        uid={uid}
        workerName={workerName}
        onClose={() => {
          setActiveProjectChat(null);
          onFocusTaskHandled?.();
        }}
        onNewAdminMessage={onNewAdminMessage}
      />

      {/* Create / Edit Task Native <dialog> (modern-web-guidance: dialog) */}
      <dialog
        ref={taskDialogRef}
        aria-labelledby="task-modal-heading"
        onCancel={(e) => {
          e.preventDefault();
          setModalMode(null);
        }}
        onClick={(e) => {
          const dialog = taskDialogRef.current;
          if (!dialog || e.target !== dialog) return;
          if (e.clientX === 0 && e.clientY === 0) return;
          const rect = dialog.getBoundingClientRect();
          const outside =
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom;
          if (outside) setModalMode(null);
        }}
        className="m-auto w-[min(42rem,calc(100vw-2rem))] max-h-[90vh] overflow-y-auto rounded-2xl border border-zinc-200/90 bg-white p-0 text-zinc-900 shadow-2xl overscroll-contain backdrop:bg-zinc-950/55 backdrop:backdrop-blur-xs dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
      >
        {modalMode !== null && (
          <div className="p-6">
            <div className="flex items-center justify-between border-b border-zinc-200/80 pb-3.5 dark:border-zinc-800">
              <div>
                <h3
                  id="task-modal-heading"
                  className="text-base font-bold tracking-tight text-zinc-900 dark:text-white"
                >
                  {modalMode === "create" ? "Create New Task Directive" : "Edit & Reassign Task"}
                </h3>
                <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                  Assign work with project context, deadlines, checklists, and real-time alerts.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalMode(null)}
                aria-label="Close modal"
                className="rounded-xl p-2 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
              >
                <svg
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                  aria-hidden
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {formError && (
              <div className="mt-4 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-semibold text-red-700 dark:border-red-900/60 dark:bg-red-950/45 dark:text-red-300">
                {formError}
              </div>
            )}

            <form onSubmit={handleFormSubmit} className="mt-5 space-y-4">
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Task Title *
                </label>
                <input
                  required
                  dir="auto"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="e.g. Design responsive landing hero"
                  className="brutal-input"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Description / Directives
                </label>
                <RichDescriptionEditor
                  value={formDesc}
                  onChange={setFormDesc}
                  placeholder="Details, requirements, guidelines, deliverables…"
                />
              </div>

              {/* Project & Department */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    Project
                  </label>
                  <select
                    value={formProjectId}
                    onChange={(e) => setFormProjectId(e.target.value)}
                    className="brutal-input"
                  >
                    <option value="">No Project (General)</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name || (p.title as string) || p.id}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    Department
                  </label>
                  <select
                    value={formDept}
                    onChange={(e) => setFormDept(e.target.value)}
                    className="brutal-input"
                  >
                    {DEPTS.filter((d) => d.v !== "all").map((d) => (
                      <option key={d.v} value={d.v}>
                        {d.l}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Priority, Start Date & Due Date */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    Priority
                  </label>
                  <select
                    value={formPriority}
                    onChange={(e) => setFormPriority(e.target.value)}
                    className="brutal-input"
                  >
                    <option value="low">Low Priority</option>
                    <option value="medium">Medium Priority</option>
                    <option value="high">High Priority</option>
                    <option value="urgent">Urgent Priority</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    Start Date
                  </label>
                  <input
                    type="date"
                    value={formStartDate}
                    onChange={(e) => setFormStartDate(e.target.value)}
                    className="brutal-input"
                  />
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    {[
                      { label: "Today", offset: 0 },
                      { label: "Tmrw", offset: 1 },
                      { label: "+3d", offset: 3 },
                    ].map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => {
                          setFormStartDate(addCairoDaysYmd(p.offset));
                        }}
                        className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700 cursor-pointer"
                      >
                        {p.label}
                      </button>
                    ))}
                    {formStartDate && (
                      <button
                        type="button"
                        onClick={() => setFormStartDate("")}
                        className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-zinc-400 hover:text-red-600 cursor-pointer"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    Due Date
                  </label>
                  <input
                    type="date"
                    value={formDueDate}
                    onChange={(e) => setFormDueDate(e.target.value)}
                    className="brutal-input"
                  />
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    {[
                      { label: "Today", offset: 0 },
                      { label: "Tmrw", offset: 1 },
                      { label: "+3d", offset: 3 },
                      { label: "+1w", offset: 7 },
                    ].map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => {
                          setFormDueDate(addCairoDaysYmd(p.offset));
                        }}
                        className="rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700 cursor-pointer"
                      >
                        {p.label}
                      </button>
                    ))}
                    {formDueDate && (
                      <button
                        type="button"
                        onClick={() => setFormDueDate("")}
                        className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-zinc-400 hover:text-red-600 cursor-pointer"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {formStartDate && formDueDate && formStartDate > formDueDate && (
                <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                  Start date ({formStartDate}) is after the due date ({formDueDate}).
                </p>
              )}

              {modalMode === "edit" && (
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    Workflow Status
                  </label>
                  <select
                    value={formStatus}
                    onChange={(e) => setFormStatus(e.target.value)}
                    className="brutal-input"
                  >
                    <option value="assigned">To Do (Assigned)</option>
                    <option value="in-progress">In Progress</option>
                    <option value="pending-approval">In Review</option>
                    <option value="completed">Completed</option>
                  </select>
                </div>
              )}

              {/* Assignees Selection */}
              <div className="space-y-2.5 rounded-2xl border border-zinc-200/85 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-950/50">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-bold text-zinc-800 dark:text-zinc-200">
                    Assign To Team Members *
                  </label>
                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setFormAssignedWorkerIds([uid])}
                      className="font-semibold text-red-600 hover:underline cursor-pointer"
                    >
                      Assign to Me
                    </button>
                    <span className="text-zinc-300 dark:text-zinc-700">|</span>
                    <button
                      type="button"
                      onClick={() => setFormAssignedWorkerIds(approvedWorkers.map((w) => w.id))}
                      className="text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-300 cursor-pointer"
                    >
                      Select All
                    </button>
                    <span className="text-zinc-300 dark:text-zinc-700">|</span>
                    <button
                      type="button"
                      onClick={() => setFormAssignedWorkerIds([])}
                      className="text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-300 cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <input
                  value={workerSearch}
                  onChange={(e) => setWorkerSearch(e.target.value)}
                  placeholder="Filter team members by name, role or department…"
                  className="brutal-input bg-white py-1.5 text-xs dark:bg-zinc-900"
                />

                <div className="max-h-48 space-y-1 overflow-y-auto rounded-xl border border-zinc-200 bg-white p-1 dark:border-zinc-800 dark:bg-zinc-900">
                  {filteredModalWorkers.map((w) => {
                    const isSelected = formAssignedWorkerIds.includes(w.id);
                    const isSelf = w.id === uid;
                    return (
                      <div
                        key={w.id}
                        onClick={() => toggleAssignee(w.id)}
                        className={`flex items-center justify-between rounded-lg p-2 transition-all cursor-pointer ${
                          isSelected
                            ? "bg-red-50 text-red-950 ring-1 ring-red-500/35 dark:bg-red-950/40 dark:text-red-200"
                            : "text-zinc-700 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        }`}
                      >
                        <div className="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => {}}
                            className="h-4 w-4 rounded accent-red-600 cursor-pointer"
                          />
                          <div className="flex h-7 w-7 items-center justify-center rounded-full bg-zinc-200 text-[10px] font-bold text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200">
                            {w.firstName?.[0]?.toUpperCase() || "W"}
                          </div>
                          <div>
                            <p className="text-xs font-semibold leading-none">
                              {w.firstName} {w.lastName}{" "}
                              {isSelf && (
                                <span className="text-[10px] font-normal text-zinc-400">(You)</span>
                              )}
                            </p>
                            <p className="mt-0.5 text-[10px] text-zinc-400">
                              {w.role ? formatRole(w.role) : "Worker"}{" "}
                              {w.department ? `· ${w.department}` : ""}
                            </p>
                          </div>
                        </div>
                        {isSelected && (
                          <span className="rounded-md bg-red-100 px-2 py-0.5 text-[10px] font-semibold text-red-700 dark:bg-red-950 dark:text-red-300">
                            Selected
                          </span>
                        )}
                      </div>
                    );
                  })}
                  {filteredModalWorkers.length === 0 && (
                    <p className="p-4 text-center text-xs text-zinc-400">
                      No team members match &ldquo;{workerSearch}&rdquo;
                    </p>
                  )}
                </div>
                <p className="text-[11px] text-zinc-500 tabular-nums">
                  {formAssignedWorkerIds.length} member
                  {formAssignedWorkerIds.length === 1 ? "" : "s"} selected.
                </p>
              </div>

              {/* Subtasks Builder */}
              <div className="space-y-2.5 rounded-2xl border border-zinc-200/85 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-950/50">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-zinc-800 dark:text-zinc-200">
                    Checklist &amp; Subtasks
                  </label>
                  <span className="text-[11px] font-medium text-zinc-400 tabular-nums">
                    {formSubtasks.length} item{formSubtasks.length === 1 ? "" : "s"}
                  </span>
                </div>

                <div className="space-y-2">
                  {formSubtasks.map((stItem) => (
                    <div
                      key={stItem.id}
                      className="rounded-xl border border-zinc-200 bg-white p-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <span
                            dir="auto"
                            className="block truncate font-semibold text-zinc-800 dark:text-zinc-200"
                          >
                            {stItem.title}
                          </span>
                          {stItem.description && (
                            <div
                              dir="auto"
                              className="mt-0.5 whitespace-pre-wrap text-[11px] text-zinc-500 dark:text-zinc-400"
                            >
                              <LinkifiedText text={stItem.description} />
                            </div>
                          )}
                          {stItem.link && (
                            <a
                              href={
                                /^https?:\/\//i.test(stItem.link.trim())
                                  ? stItem.link.trim()
                                  : `https://${stItem.link.trim()}`
                              }
                              target="_blank"
                              rel="noopener noreferrer"
                              className="mt-1 inline-flex items-center gap-1 text-[10px] text-sky-600 hover:underline dark:text-sky-400"
                            >
                              <svg
                                className="h-3 w-3 shrink-0"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                                strokeWidth={1.75}
                                aria-hidden
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244"
                                />
                              </svg>
                              <span className="truncate">
                                {stItem.link.replace(/^https?:\/\//i, "")}
                              </span>
                            </a>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setFormSubtasks((prev) => prev.filter((x) => x.id !== stItem.id))
                          }
                          aria-label="Remove subtask"
                          className="shrink-0 rounded p-1 text-zinc-400 hover:text-red-600 cursor-pointer"
                          title="Remove item"
                        >
                          <svg
                            className="h-3.5 w-3.5"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={2}
                            aria-hidden
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              d="M6 18L18 6M6 6l12 12"
                            />
                          </svg>
                        </button>
                      </div>
                    </div>
                  ))}
                  {formSubtasks.length === 0 && (
                    <p className="text-xs text-zinc-400">No subtasks added yet.</p>
                  )}
                </div>

                <div className="space-y-2 rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
                  <input
                    dir="auto"
                    value={newSubtaskInput}
                    onChange={(e) => setNewSubtaskInput(e.target.value)}
                    placeholder="+ Subtask title (required)…"
                    className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
                  />
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      type="text"
                      dir="auto"
                      value={newSubtaskDesc}
                      onChange={(e) => setNewSubtaskDesc(e.target.value)}
                      placeholder="Description / criteria (optional)…"
                      className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[11px] text-zinc-700 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                    />
                    <input
                      type="text"
                      value={newSubtaskLink}
                      onChange={(e) => setNewSubtaskLink(e.target.value)}
                      placeholder="Link URL (figma, PR, doc, optional)…"
                      className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[11px] text-zinc-700 placeholder:text-zinc-400 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={handleAddModalSubtask}
                      disabled={!newSubtaskInput.trim()}
                      className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-zinc-800 disabled:opacity-50 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
                    >
                      + Add Subtask
                    </button>
                  </div>
                </div>
              </div>

              {/* Attachment Photo */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Photo / Deliverable Asset URL (optional)
                </label>
                <input
                  type="url"
                  value={formPhoto}
                  onChange={(e) => setFormPhoto(e.target.value)}
                  placeholder="https://..."
                  className="brutal-input"
                />
              </div>

              {/* Notification Message */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Custom Notification Message to Assignees (optional)
                </label>
                <input
                  dir="auto"
                  value={formNotificationMessage}
                  onChange={(e) => setFormNotificationMessage(e.target.value)}
                  placeholder="e.g. Please finish this before sprint review on Thursday"
                  className="brutal-input"
                />
                <p className="mt-1 text-[10px] text-zinc-400">
                  Assigned team members will receive an instant push notification &amp; portal alert.
                </p>
              </div>

              <div className="mt-6 flex justify-end gap-2 border-t border-zinc-200/80 pt-3.5 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setModalMode(null)}
                  className="brutal-btn-outline"
                >
                  Cancel
                </button>
                <button type="submit" disabled={formSaving} className="brutal-btn">
                  {formSaving
                    ? "Saving…"
                    : modalMode === "create"
                      ? "Create & Assign"
                      : "Save Changes"}
                </button>
              </div>
            </form>
          </div>
        )}
      </dialog>
    </div>
  );
}
