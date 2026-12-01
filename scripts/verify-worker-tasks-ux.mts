/**
 * Automated unit test suite for Worker Tasks & Projects UX engine:
 *  1. Project filter rail extraction, active/overdue/unread counts & sorting
 *  2. Per-project filtering (All, specific project, General)
 *  3. Scope filtering (My Tasks / All Tasks / Created by Me) + assignee extraction
 *  4. Multi-dimensional filtering (status, priority, due, department, calendar date, Arabic/English search)
 *  5. Africa/Cairo due-date math across UTC midnight rollover (overdue, today, this week, no due, completed)
 *  6. Smart sorting (smart, due, updated, project A-Z)
 *  7. Project grouping with per-project completion progress bars
 *  8. Unread chat aggregation (project group chat + task chat) & SSR-safe preference parsing
 *
 * Run:  node scripts/verify-worker-tasks-ux.mts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import module from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const base = path.join(ROOT, "src", specifier.slice(2));
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return { url: pathToFileURL(cand).href, shortCircuit: true };
        }
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(parentDir, specifier);
      if (!fs.existsSync(base) || fs.statSync(base).isDirectory()) {
        for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            return { url: pathToFileURL(cand).href, shortCircuit: true };
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  ALL_PROJECTS_ID,
  DEFAULT_TASK_FILTERS,
  DEFAULT_TASK_PREFS,
  GENERAL_PROJECT_ID,
  addCairoDaysYmd,
  buildProjectFilterSummaries,
  buildUnreadChatCounts,
  computeFilterCounts,
  countActiveTaskFilters,
  extractTaskAssigneeIds,
  filterAndSortTasks,
  getProjectAccent,
  getTaskDueStatus,
  groupTasksByProject,
  isTaskDueThisWeek,
  isTaskDueToday,
  isTaskOverdue,
  isTaskUrgent,
  normalizeTaskStatus,
  parseTaskDueDate,
  parseTaskWorkspacePrefs,
  partitionActiveAndArchivedTasks,
  sortTasks,
  stripHtmlForSearch,
  taskDateToCairoYmd,
  ymdToNoonUtcDate,
} = await import("../src/lib/worker/taskFilters.ts");

import type { ProjectRow, TaskRow } from "../src/lib/worker/tasks";
import type { ChatNotification } from "../src/lib/worker/chatNotifications";

const { sanitizeHttpUrl } = await import("../src/lib/worker/tasks.ts");
const {
  VAULT_EDIT_HISTORY_LIMIT,
  buildVaultEditSummary,
  canWorkerDeleteVaultItem,
  detectVaultPlatformFromUrl,
  formatVaultMonthLabel,
  sanitizeVaultEditHistory,
  smartSearchVaultItems,
} = await import("../src/lib/worker/projectVault.ts");
import type { ProjectVaultItem } from "../src/lib/worker/projectVault";

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    throw err;
  }
}

function fakeTs(iso: string) {
  const d = new Date(iso);
  return { toDate: () => d };
}

// Reference time: 2026-11-29 12:00 Cairo (10:00 UTC, EET UTC+2)
const NOW = new Date("2026-11-29T10:00:00Z");

const PROJECTS: ProjectRow[] = [
  { id: "proj-alpha", name: "Alpha Web Redesign" },
  { id: "proj-beta", name: "Beta Campaign" },
  { id: "proj-zeta", name: "Zeta Branding" },
  { id: "proj-empty", name: "Empty Archive" },
];

const TASKS: TaskRow[] = [
  {
    id: "t1",
    title: "Fix checkout latency",
    description: "<p>Reduce API latency on <strong>checkout</strong></p>",
    projectId: "proj-alpha",
    projectName: "Alpha Web Redesign",
    department: "web-development",
    priority: "urgent",
    status: "in-progress",
    assignedTo: ["worker-1", "worker-2"],
    assignedWorkerName: "Ali, Sara",
    createdBy: "admin-1",
    dueDate: "2026-11-27" as unknown as Date, // 2d overdue in Cairo
    updatedAt: fakeTs("2026-11-29T08:00:00Z") as unknown as TaskRow["updatedAt"],
    createdAt: fakeTs("2026-11-20T08:00:00Z") as unknown as TaskRow["createdAt"],
  },
  {
    id: "t2",
    title: "تصميم بوست انستغرام للعميل",
    description: "<p>مراجعة الألوان والخط العربي</p>",
    projectId: "proj-beta",
    projectName: "Beta Campaign",
    department: "social-media",
    priority: "high",
    status: "assigned",
    assignedTo: "worker-1",
    assignedWorkerName: "Ali",
    createdBy: "worker-1",
    startDate: "2026-11-29" as unknown as Date,
    dueDate: "2026-11-29" as unknown as Date, // Due today
    updatedAt: fakeTs("2026-11-29T09:30:00Z") as unknown as TaskRow["updatedAt"],
    createdAt: fakeTs("2026-11-25T08:00:00Z") as unknown as TaskRow["createdAt"],
  },
  {
    id: "t3",
    title: "SEO meta audit",
    description: "Check canonical URLs and sitemap",
    projectId: "proj-alpha",
    projectName: "Alpha Web Redesign",
    department: "seo",
    priority: "medium",
    status: "pending-approval",
    assignedTo: "worker-2",
    assignedWorkerName: "Sara",
    createdBy: "worker-1",
    dueDate: "2026-12-03" as unknown as Date, // In 4d (this week)
    submittedForApprovalAt: fakeTs("2026-11-29T09:50:00Z") as unknown as TaskRow["submittedForApprovalAt"],
    createdAt: fakeTs("2026-11-22T08:00:00Z") as unknown as TaskRow["createdAt"],
  },
  {
    id: "t4",
    title: "Logo export pack",
    description: "Export SVG and PNG dark variants",
    projectId: "proj-zeta",
    projectName: "Zeta Branding",
    department: "branding",
    priority: "low",
    status: "completed",
    assignedTo: "worker-1",
    assignedWorkerName: "Ali",
    createdBy: "admin-1",
    dueDate: "2026-11-25" as unknown as Date, // Past due date, but completed -> NOT overdue!
    createdAt: fakeTs("2026-11-18T08:00:00Z") as unknown as TaskRow["createdAt"],
  },
  {
    id: "t5",
    title: "Internal office checklist",
    description: "General operational items",
    department: "general",
    priority: "low",
    status: "assigned",
    assignedTo: "worker-2",
    assignedWorkerName: "Sara",
    createdBy: "admin-1",
    dueDate: null, // No due date
    createdAt: fakeTs("2026-11-28T08:00:00Z") as unknown as TaskRow["createdAt"],
  },
  {
    id: "t6",
    title: "Q1 Landing wireframes",
    description: "Longer term planning",
    projectId: "proj-alpha",
    projectName: "Alpha Web Redesign",
    department: "web-development",
    priority: "medium",
    status: "assigned",
    assignedTo: "worker-1",
    assignedWorkerName: "Ali",
    createdBy: "admin-1",
    dueDate: "2026-12-12" as unknown as Date, // 13d away (not this week)
    createdAt: fakeTs("2026-11-21T08:00:00Z") as unknown as TaskRow["createdAt"],
  },
];

const CHAT_NOTIFS: ChatNotification[] = [
  {
    id: "n1",
    recipientUid: "worker-1",
    taskId: "project:proj-alpha",
    taskTitle: "Alpha Web Redesign (Group Chat)",
    senderName: "Doaa",
    senderRole: "admin",
    messagePreview: "Any ETA on checkout?",
    isRead: false,
    createdAt: fakeTs("2026-11-29T09:00:00Z"),
  },
  {
    id: "n2",
    recipientUid: "worker-1",
    taskId: "t1",
    taskTitle: "Fix checkout latency",
    senderName: "Sara",
    senderRole: "worker",
    messagePreview: "Pushed profile trace",
    isRead: false,
    createdAt: fakeTs("2026-11-29T09:10:00Z"),
  },
  {
    id: "n3",
    recipientUid: "worker-1",
    taskId: "project:proj-beta",
    taskTitle: "Beta Campaign (Group Chat)",
    senderName: "Gloria",
    senderRole: "admin",
    messagePreview: "Old read message",
    isRead: true,
    createdAt: fakeTs("2026-11-28T09:00:00Z"),
  },
];

console.log("\n=== Worker Tasks & Projects UX Verification Suite ===");

console.log("\n1. Cairo Timezone & Due-Date Logic");
test("parseTaskDueDate handles Firestore Timestamp, {seconds}, Date, YYYY-MM-DD, ISO, and invalid", () => {
  assert.ok(parseTaskDueDate(fakeTs("2026-11-29T10:00:00Z")) instanceof Date);
  assert.ok(parseTaskDueDate({ seconds: 1795946400 }) instanceof Date);
  assert.equal(taskDateToCairoYmd("2026-11-29"), "2026-11-29");
  assert.equal(parseTaskDueDate("not-a-date"), null);
  assert.equal(taskDateToCairoYmd("not-a-date"), null);
  assert.equal(parseTaskDueDate(null), null);
});

test("ymdToNoonUtcDate & addCairoDaysYmd preserve exact Cairo calendar days across timezones", () => {
  const noon = ymdToNoonUtcDate("2026-11-29");
  assert.ok(noon instanceof Date);
  assert.equal(noon.toISOString(), "2026-11-29T12:00:00.000Z");
  assert.equal(taskDateToCairoYmd(noon), "2026-11-29");
  assert.equal(ymdToNoonUtcDate(""), null);
  // 2026-11-29 22:30 UTC is already 2026-11-30 in Africa/Cairo
  const lateUtc = new Date("2026-11-29T22:30:00Z");
  assert.equal(addCairoDaysYmd(0, lateUtc), "2026-11-30");
  assert.equal(addCairoDaysYmd(1, lateUtc), "2026-12-01");
  assert.equal(addCairoDaysYmd(7, lateUtc), "2026-12-07");
});

test("UTC midnight rollover respects Africa/Cairo calendar day (22:30Z = 00:30 next day Cairo)", () => {
  // 2026-11-29 22:30 UTC == 2026-11-30 00:30 Africa/Cairo (EET UTC+2)
  const lateUtc = new Date("2026-11-29T22:30:00Z");
  const dueNov29 = { dueDate: "2026-11-29" as unknown as Date, status: "in-progress" };
  const dueNov30 = { dueDate: "2026-11-30" as unknown as Date, status: "assigned" };
  const dueDec07 = { dueDate: "2026-12-07" as unknown as Date, status: "assigned" };
  const dueDec08 = { dueDate: "2026-12-08" as unknown as Date, status: "assigned" };

  assert.equal(isTaskOverdue(dueNov29, lateUtc), true);
  assert.equal(getTaskDueStatus(dueNov29, lateUtc).badgeLabel, "Overdue 1d");

  assert.equal(isTaskDueToday(dueNov30, lateUtc), true);
  assert.equal(getTaskDueStatus(dueNov30, lateUtc).badgeLabel, "Due today");

  assert.equal(isTaskDueThisWeek(dueDec07, lateUtc), true);
  assert.equal(getTaskDueStatus(dueDec07, lateUtc).badgeLabel, "In 7d");
  assert.equal(isTaskDueThisWeek(dueDec08, lateUtc), false);
});

test("Completed tasks are NEVER marked overdue, due today, due this week, or urgent", () => {
  const completedTask = TASKS.find((t) => t.id === "t4")!;
  assert.equal(isTaskOverdue(completedTask, NOW), false);
  assert.equal(isTaskDueToday(completedTask, NOW), false);
  assert.equal(isTaskDueThisWeek(completedTask, NOW), false);
  assert.equal(isTaskUrgent({ priority: "urgent", status: "completed" }), false);
  assert.equal(getTaskDueStatus(completedTask, NOW).tone, "completed");
});

console.log("\n2. Project Filter Rail Extraction & Unread Chats");
test("buildUnreadChatCounts aggregates project group chat and task chats cleanly (ignoring read)", () => {
  const unread = buildUnreadChatCounts(CHAT_NOTIFS, TASKS);
  assert.equal(unread.totalUnread, 2);
  assert.equal(unread.byProjectChatId["proj-alpha"], 1);
  assert.equal(unread.byTaskId["t1"], 1);
  assert.equal(unread.byProjectTotal["proj-alpha"], 2);
  assert.equal(unread.byProjectTotal["proj-beta"] ?? 0, 0);
});

test("buildProjectFilterSummaries sorts by open task count desc, keeps General last, and reflects scope", () => {
  const allSummaries = buildProjectFilterSummaries({
    projects: PROJECTS,
    tasks: TASKS,
    scope: "all",
    uid: "worker-1",
    chatNotifications: CHAT_NOTIFS,
    now: NOW,
  });

  // Order: proj-alpha (3 open), proj-beta (1 open), proj-zeta (0 open, 1 total), proj-empty (0 open, 0 total), __general__ last
  assert.deepEqual(
    allSummaries.map((p) => p.id),
    ["proj-alpha", "proj-beta", "proj-zeta", "proj-empty", GENERAL_PROJECT_ID],
  );

  const alpha = allSummaries[0]!;
  assert.equal(alpha.openCount, 3);
  assert.equal(alpha.totalCount, 3);
  assert.equal(alpha.overdueCount, 1);
  assert.equal(alpha.inReviewCount, 1);
  assert.equal(alpha.unreadChatCount, 2);
  assert.equal(alpha.projectChatUnreadCount, 1);
  assert.equal(alpha.completionRate, 0);

  const zeta = allSummaries.find((p) => p.id === "proj-zeta")!;
  assert.equal(zeta.completedCount, 1);
  assert.equal(zeta.completionRate, 100);

  // Scoped to My Tasks (worker-1): proj-alpha has t1 & t6 (2 open, not t3), __general__ disappears because t5 is worker-2
  const mySummaries = buildProjectFilterSummaries({
    projects: PROJECTS,
    tasks: TASKS,
    scope: "assigned-me",
    uid: "worker-1",
    chatNotifications: CHAT_NOTIFS,
    now: NOW,
  });
  const myAlpha = mySummaries.find((p) => p.id === "proj-alpha")!;
  assert.equal(myAlpha.openCount, 2);
  assert.equal(myAlpha.totalCount, 2);
  assert.equal(mySummaries.some((p) => p.id === GENERAL_PROJECT_ID), false);
});

test("getProjectAccent is deterministic per projectId and neutral for General/All", () => {
  assert.equal(getProjectAccent("proj-alpha").id, getProjectAccent("proj-alpha").id);
  assert.equal(getProjectAccent(GENERAL_PROJECT_ID).id, "zinc");
  assert.equal(getProjectAccent(ALL_PROJECTS_ID).id, "zinc");
});

console.log("\n3. Multi-Dimensional Filtering & Assignee Extraction");
test("extractTaskAssigneeIds handles string, array, fallback assignedWorkerIds, and explicit unassigned clear", () => {
  assert.deepEqual(extractTaskAssigneeIds({ id: "a", assignedTo: "u1" }), ["u1"]);
  assert.deepEqual(extractTaskAssigneeIds({ id: "b", assignedTo: ["u1", "u2", "u1"] }), [
    "u1",
    "u2",
  ]);
  assert.deepEqual(
    extractTaskAssigneeIds({ id: "c", assignedTo: "", assignedWorkerIds: ["u1"] }),
    [],
  );
  assert.deepEqual(
    extractTaskAssigneeIds({ id: "d", assignedWorkerIds: ["u3"] }),
    ["u3"],
  );
});

test("Per-project filtering isolates specific project or General tasks", () => {
  const alphaOnly = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, projectId: "proj-alpha" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(alphaOnly.map((t) => t.id).sort(), ["t1", "t3", "t6"]);

  const generalOnly = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, projectId: GENERAL_PROJECT_ID },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(generalOnly.map((t) => t.id), ["t5"]);
});

test("Scope, status, priority, due, department, and calendar filters combine accurately", () => {
  const myTasks = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, scope: "assigned-me" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(myTasks.map((t) => t.id).sort(), ["t1", "t2", "t4", "t6"]);

  const createdByMe = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, scope: "created-me" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(createdByMe.map((t) => t.id).sort(), ["t2", "t3"]);

  const inReview = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, status: "pending-approval" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(inReview.map((t) => t.id), ["t3"]);

  const overdue = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, due: "overdue" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(overdue.map((t) => t.id), ["t1"]);

  const dueToday = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, due: "today" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(dueToday.map((t) => t.id), ["t2"]);

  const dueWeek = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, due: "week" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(dueWeek.map((t) => t.id).sort(), ["t2", "t3"]);

  const noDue = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, due: "none" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(noDue.map((t) => t.id), ["t5"]);

  const calDay = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, selectedDateYmd: "2026-12-03" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(calDay.map((t) => t.id), ["t3"]);
});

test("Search matches Arabic titles, stripped HTML descriptions, and project names", () => {
  assert.equal(stripHtmlForSearch("<p>Hello&nbsp;<strong>World</strong></p>"), "Hello World");

  const arabicMatch = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, search: "انستغرام" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(arabicMatch.map((t) => t.id), ["t2"]);

  const htmlDescMatch = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, search: "latency on checkout" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(htmlDescMatch.map((t) => t.id), ["t1"]);

  const projMatch = filterAndSortTasks(
    TASKS,
    { ...DEFAULT_TASK_FILTERS, search: "zeta branding" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(projMatch.map((t) => t.id), ["t4"]);
});

console.log("\n4. Smart Sorting & Project Grouping");
test("sortTasks smart order puts overdue -> today -> priority/soonest -> no-due -> completed", () => {
  const sorted = sortTasks(TASKS, "smart", { projects: PROJECTS, now: NOW });
  assert.deepEqual(
    sorted.map((t) => t.id),
    ["t1", "t2", "t3", "t6", "t5", "t4"],
  );
});

test("sortTasks due puts open tasks by soonest deadline, no-due after, completed last", () => {
  const sorted = sortTasks(TASKS, "due", { projects: PROJECTS, now: NOW });
  assert.deepEqual(
    sorted.map((t) => t.id),
    ["t1", "t2", "t3", "t6", "t5", "t4"],
  );
});

test("sortTasks updated sorts by most recent activity timestamp descending", () => {
  const sorted = sortTasks(TASKS, "updated", { projects: PROJECTS, now: NOW });
  assert.equal(sorted[0]?.id, "t3"); // submittedForApprovalAt 09:50Z
  assert.equal(sorted[1]?.id, "t2"); // updatedAt 09:30Z
  assert.equal(sorted[2]?.id, "t1"); // updatedAt 08:00Z
});

test("sortTasks project orders alphabetically A-Z by project name with General at the end", () => {
  const sorted = sortTasks(TASKS, "project", { projects: PROJECTS, now: NOW });
  assert.equal(sorted[0]?.projectId, "proj-alpha");
  assert.equal(sorted[3]?.projectId, "proj-beta");
  assert.equal(sorted[4]?.projectId, "proj-zeta");
  assert.equal(sorted[5]?.id, "t5"); // General last
});

test("groupTasksByProject calculates per-project progress and respects alphabetical sort mode", () => {
  const groups = groupTasksByProject(TASKS, PROJECTS, {
    sortBy: "project",
    chatNotifications: CHAT_NOTIFS,
    allTasks: TASKS,
    now: NOW,
  });
  assert.deepEqual(
    groups.map((g) => g.projectId),
    ["proj-alpha", "proj-beta", "proj-zeta", GENERAL_PROJECT_ID],
  );
  const zeta = groups.find((g) => g.projectId === "proj-zeta")!;
  assert.equal(zeta.completionRate, 100);
  const alpha = groups.find((g) => g.projectId === "proj-alpha")!;
  assert.equal(alpha.overdueCount, 1);
  assert.equal(alpha.projectChatUnreadCount, 1);
});

console.log("\n5. Filter Counts & Preference Parsing");
test("countActiveTaskFilters and computeFilterCounts return exact totals", () => {
  assert.equal(countActiveTaskFilters(DEFAULT_TASK_FILTERS), 0);
  assert.equal(
    countActiveTaskFilters({
      ...DEFAULT_TASK_FILTERS,
      projectId: "proj-alpha",
      status: "in-progress",
      due: "overdue",
      search: "api",
    }),
    4,
  );
  const counts = computeFilterCounts(TASKS, { uid: "worker-1", now: NOW });
  assert.equal(counts.total, 6);
  assert.equal(counts.assignedMe, 4);
  assert.equal(counts.createdMe, 2);
  assert.equal(counts.overdue, 1);
  assert.equal(counts.today, 1);
  assert.equal(counts.week, 2);
  assert.equal(counts.noDue, 1);
  assert.equal(counts.completed, 1);
  assert.equal(counts.completionRate, 17);
});

test("parseTaskWorkspacePrefs safely parses valid, invalid, and corrupt storage payloads", () => {
  assert.deepEqual(parseTaskWorkspacePrefs(null), DEFAULT_TASK_PREFS);
  assert.deepEqual(parseTaskWorkspacePrefs("{bad-json"), DEFAULT_TASK_PREFS);
  assert.deepEqual(
    parseTaskWorkspacePrefs(
      JSON.stringify({ viewMode: "board", sortBy: "project", groupByProject: false }),
    ),
    { viewMode: "board", sortBy: "project", groupByProject: false },
  );
  assert.deepEqual(
    parseTaskWorkspacePrefs(
      JSON.stringify({ viewMode: "invalid", sortBy: "nope", groupByProject: "yes" }),
    ),
    DEFAULT_TASK_PREFS,
  );
});

console.log("\n6. 5-Stage Sherif Task Workflow (AM Edit & Review by Sherif)");
test("normalizeTaskStatus, computeFilterCounts, and filterAndSortTasks support 5-stage edit (AM Edit) cleanly", () => {
  assert.equal(normalizeTaskStatus("assigned"), "assigned");
  assert.equal(normalizeTaskStatus("in-progress"), "in-progress");
  assert.equal(normalizeTaskStatus("edit"), "edit");
  assert.equal(normalizeTaskStatus("pending-approval"), "pending-approval");
  assert.equal(normalizeTaskStatus("completed"), "completed");
  assert.equal(normalizeTaskStatus("unknown"), "assigned");

  const withEdit: TaskRow[] = [
    ...TASKS,
    {
      id: "t-edit-1",
      title: "Ramadan Reel V2 (Edits by Sherif)",
      projectId: "proj-alpha",
      projectName: "Alpha Web Redesign",
      department: "content-creation",
      priority: "urgent",
      status: "edit",
      returnedBySherif: true,
      assignedTo: "worker-1",
      assignedWorkerName: "Ali",
      dueDate: "2026-11-30" as unknown as Date,
      submittedForEditAt: fakeTs("2026-11-29T09:55:00Z") as unknown as TaskRow["submittedForEditAt"],
    },
  ];
  const counts = computeFilterCounts(withEdit, { uid: "worker-1", now: NOW });
  assert.equal(counts.amEdit, 1);
  assert.equal(counts.inReview, 1);
  assert.equal(counts.total, 7);

  const editOnly = filterAndSortTasks(
    withEdit,
    { ...DEFAULT_TASK_FILTERS, status: "edit" },
    { uid: "worker-1", projects: PROJECTS, now: NOW },
  );
  assert.deepEqual(editOnly.map((t) => t.id), ["t-edit-1"]);

  const byUpdated = sortTasks(withEdit, "updated", { projects: PROJECTS, now: NOW });
  assert.equal(byUpdated[0]?.id, "t-edit-1", "submittedForEditAt must participate in recently-updated sort");
});

console.log("\n7. Client Data Vault (Platform Detection, Typo-Tolerant EN+AR Smart Search & Audit Trail)");
test("detectVaultPlatformFromUrl, formatVaultMonthLabel, sanitizeHttpUrl, buildVaultEditSummary & 15-entry editHistory cap", () => {
  assert.equal(detectVaultPlatformFromUrl("https://www.canva.com/design/DAG123/edit"), "canva");
  assert.equal(detectVaultPlatformFromUrl("https://drive.google.com/drive/folders/abc"), "drive");
  assert.equal(detectVaultPlatformFromUrl("https://docs.google.com/spreadsheets/d/xyz"), "drive");
  assert.equal(detectVaultPlatformFromUrl("https://www.figma.com/file/abc/SilkMeadow"), "figma");
  assert.equal(detectVaultPlatformFromUrl("https://www.notion.so/mft/Strategy-123"), "notion");
  assert.equal(detectVaultPlatformFromUrl("https://www.loom.com/share/abc123"), "loom");
  assert.equal(detectVaultPlatformFromUrl("https://www.instagram.com/silkmeadow/"), "social");
  assert.equal(detectVaultPlatformFromUrl("https://frame.io/presentations/123"), "other");
  assert.equal(detectVaultPlatformFromUrl("javascript:alert(1)"), "other");

  assert.equal(sanitizeHttpUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeHttpUrl("data:text/html,<b>hi</b>"), null);
  assert.equal(sanitizeHttpUrl("https://www.canva.com/design/1"), "https://www.canva.com/design/1");

  assert.equal(formatVaultMonthLabel("2026-11"), "Nov 2026");
  assert.equal(formatVaultMonthLabel("2026-01"), "Jan 2026");
  assert.equal(formatVaultMonthLabel("evergreen"), "Evergreen");
  assert.equal(formatVaultMonthLabel("bad-month"), "Evergreen");

  const summary = buildVaultEditSummary(
    {
      title: "Strategy Oct",
      url: "https://canva.com/old",
      platform: "canva",
      category: "strategy",
      categoryLabel: "Strategy",
      monthKey: "2026-10",
    },
    {
      title: "Strategy Nov",
      url: "https://canva.com/new",
      platform: "drive",
      category: "calendar",
      categoryLabel: "Calendar",
      monthKey: "2026-11",
    },
  );
  assert.ok(summary.includes("link"), "diff summary must note link update");
  assert.ok(summary.includes("Oct 2026 → Nov 2026"), "diff summary must note month change");
  assert.ok(summary.includes("Strategy → Calendar"), "diff summary must note category change");

  const twentyEntries = Array.from({ length: 20 }, (_, i) => ({
    action: i === 0 ? "created" : "edited",
    byUid: `u-${i}`,
    byEmail: `u${i}@mft.com`,
    byName: `User ${i}`,
    byRole: "worker",
    at: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
    summary: `Edit #${i}`,
  }));
  const capped = sanitizeVaultEditHistory(twentyEntries);
  assert.equal(capped.length, VAULT_EDIT_HISTORY_LIMIT);
  assert.equal(capped[0]?.summary, "Edit #5");
  assert.equal(capped[capped.length - 1]?.summary, "Edit #19");

  assert.equal(canWorkerDeleteVaultItem({ createdByUid: "worker-1" }, "worker-1"), true);
  assert.equal(canWorkerDeleteVaultItem({ createdByUid: "worker-2" }, "worker-1", { email: "dev@mft.com", role: "developer" }), false);
  assert.equal(canWorkerDeleteVaultItem({ createdByUid: "worker-2" }, "doaa-uid", { email: "doaa@mft.com" }), true);
});

test("smartSearchVaultItems handles EN typos, Arabic synonyms, platform/category/month filters accurately", () => {
  const vaultItems: ProjectVaultItem[] = [
    {
      id: "v1",
      projectId: "proj-silk",
      projectName: "Silk Meadow",
      clientName: "Silk Meadow Skincare",
      platform: "drive",
      category: "strategy",
      categoryLabel: "Strategy",
      monthKey: "2026-11",
      monthLabel: "Nov 2026",
      title: "Strategy Silk Meadow Nov",
      url: "https://drive.google.com/file/d/silk-nov-strategy",
      description: "Full Q4 campaign pillars and hooks",
      tags: ["q4", "skincare"],
      createdByUid: "u-doaa",
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
      createdByRole: "ops_admin",
      updatedByUid: "u-doaa",
      updatedByEmail: "doaa@mft.com",
      updatedByName: "Doaa",
      updatedByRole: "ops_admin",
      editHistory: [],
    },
    {
      id: "v2",
      projectId: "proj-silk",
      projectName: "Silk Meadow",
      platform: "canva",
      category: "mood-boards",
      categoryLabel: "Mood Boards",
      monthKey: "2026-11",
      monthLabel: "Nov 2026",
      title: "Silk Meadow Visual Mood Boards",
      url: "https://www.canva.com/design/silk-moodboards",
      description: "Photography & color direction",
      tags: ["visuals"],
      createdByUid: "u-worker",
      createdByEmail: "omar@mft.com",
      createdByName: "Omar",
      createdByRole: "worker",
      updatedByUid: "u-worker",
      updatedByEmail: "omar@mft.com",
      updatedByName: "Omar",
      updatedByRole: "worker",
      editHistory: [],
    },
    {
      id: "v3",
      projectId: "proj-67",
      projectName: "67 Studio",
      platform: "canva",
      category: "references",
      categoryLabel: "References",
      monthKey: "evergreen",
      monthLabel: "Evergreen",
      title: "67 Studio Canva References Pack",
      url: "https://www.canva.com/design/67-refs",
      description: "Reels hooks and typography inspiration",
      tags: ["reels"],
      createdByUid: "u-gloria",
      createdByEmail: "gloria@mft.com",
      createdByName: "Gloria",
      createdByRole: "ops_admin",
      updatedByUid: "u-gloria",
      updatedByEmail: "gloria@mft.com",
      updatedByName: "Gloria",
      updatedByRole: "ops_admin",
      editHistory: [],
    },
    {
      id: "v4",
      projectId: "proj-arc",
      projectName: "Arc",
      platform: "drive",
      category: "calendar",
      categoryLabel: "Calendar",
      monthKey: "2026-11",
      monthLabel: "Nov 2026",
      title: "Arc Content Calendar November",
      url: "https://docs.google.com/spreadsheets/d/arc-nov-cal",
      description: "Social media posting schedule",
      tags: ["posts"],
      createdByUid: "u-doaa",
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
      createdByRole: "ops_admin",
      updatedByUid: "u-doaa",
      updatedByEmail: "doaa@mft.com",
      updatedByName: "Doaa",
      updatedByRole: "ops_admin",
      editHistory: [],
    },
    {
      id: "v5",
      projectId: "proj-arc",
      projectName: "Arc",
      platform: "drive",
      category: "references",
      categoryLabel: "References",
      monthKey: "2026-12",
      monthLabel: "Dec 2026",
      title: "Arc Drive References Folder",
      url: "https://drive.google.com/drive/folders/arc-refs",
      description: "Client brand photos and references",
      tags: ["photos"],
      createdByUid: "u-worker",
      createdByEmail: "omar@mft.com",
      createdByName: "Omar",
      createdByRole: "worker",
      updatedByUid: "u-worker",
      updatedByEmail: "omar@mft.com",
      updatedByName: "Omar",
      updatedByRole: "worker",
      editHistory: [],
    },
  ];

  // Typo-tolerant EN queries
  const typoStrategy = smartSearchVaultItems(vaultItems, "stratgey silk medow nov");
  assert.equal(typoStrategy[0]?.item.id, "v1", '"stratgey silk medow nov" MUST rank "Strategy Silk Meadow Nov" #1');

  const typoMood = smartSearchVaultItems(vaultItems, "canva moad boadrs");
  assert.equal(typoMood[0]?.item.id, "v2", '"canva moad boadrs" MUST rank Canva Mood Boards #1');

  const driveRef = smartSearchVaultItems(vaultItems, "drive ref");
  assert.equal(driveRef[0]?.item.id, "v5", '"drive ref" MUST rank Google Drive References #1');

  // Arabic queries (months + categories + platforms)
  const arStratNov = smartSearchVaultItems(vaultItems, "استراتيجي نوفمبر");
  assert.equal(arStratNov[0]?.item.id, "v1", '"استراتيجي نوفمبر" MUST rank Nov Strategy #1');

  const arCalNov = smartSearchVaultItems(vaultItems, "كالندر نوفمبر");
  assert.equal(arCalNov[0]?.item.id, "v4", '"كالندر نوفمبر" MUST rank Nov Calendar #1');

  const arCanvaRef = smartSearchVaultItems(vaultItems, "كانفا ريفرنس");
  assert.equal(arCanvaRef[0]?.item.id, "v3", '"كانفا ريفرنس" MUST rank Canva References #1');

  // Hierarchical filters
  const byProjectAndPlatform = smartSearchVaultItems(vaultItems, "", {
    projectId: "proj-silk",
    platform: "canva",
  });
  assert.deepEqual(byProjectAndPlatform.map((h) => h.item.id), ["v2"]);

  const byMonthEvergreen = smartSearchVaultItems(vaultItems, "", { monthKey: "evergreen" });
  assert.deepEqual(byMonthEvergreen.map((h) => h.item.id), ["v3"]);
});

test("Static Client Vault invariants: anti-spoofing attribution, zero serverTimestamp inside editHistory, and UI wiring", () => {
  const vaultLib = fs.readFileSync(path.join(ROOT, "src", "lib", "worker", "projectVault.ts"), "utf8");
  assert.ok(vaultLib.includes('collectionGroup(db, "vaultItems")'), "projectVault.ts must read globally via collectionGroup(db, 'vaultItems')");
  assert.ok(
    vaultLib.includes("createdByUid: byUid") &&
      vaultLib.includes("createdByEmail: byEmail") &&
      vaultLib.includes("updatedByUid: byUid") &&
      vaultLib.includes("updatedByEmail: byEmail"),
    "createWorkerVaultItem & updateWorkerVaultItem must stamp honest auth uid & lowercase email",
  );
  // Ensure editHistory entries use ISO strings, never serverTimestamp() inside arrays
  const historyBlocks = vaultLib.match(/editHistory:\s*\[[^\]]*\]/g) ?? [];
  assert.ok(historyBlocks.every((b) => !b.includes("serverTimestamp")), "editHistory array must NEVER contain serverTimestamp()");

  const dashSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "DashboardApp.tsx"), "utf8");
  assert.ok(dashSrc.includes("<ClientVaultPanel") && dashSrc.includes('label: "Client Vault"'), "DashboardApp must wire ClientVaultPanel and Client Vault nav tab");
  assert.ok(dashSrc.includes("onOpenProjectVault="), "DashboardApp must wire project Client Vault shortcuts");
  assert.ok(
    dashSrc.includes("isWorkerAdminOrAccountManager("),
    "DashboardApp must grant Client Vault write access to Admin/AM accounts via isWorkerAdminOrAccountManager",
  );

  const vaultPanelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "ClientVaultPanel.tsx"), "utf8");
  assert.ok(
    vaultPanelSrc.includes("dialog.showModal()") && vaultPanelSrc.includes('dialog.setAttribute("open", "")'),
    "ClientVaultPanel must safely wrap dialog.showModal() with try/catch open-attribute fallback",
  );

  const panelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TasksPanel.tsx"), "utf8");
  assert.ok(panelSrc.includes("onOpenProjectVault") && panelSrc.includes("Client Data"), "TasksPanel must expose Client Data shortcut on project chips");

  const drawerSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TaskDetailDrawer.tsx"), "utf8");
  assert.ok(drawerSrc.includes("onOpenProjectVault") && drawerSrc.includes("Client Data"), "TaskDetailDrawer must expose Client Data shortcut");

  const cmdSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "WorkerCommandPalette.tsx"), "utf8");
  assert.ok(cmdSrc.includes("Client Vault") && cmdSrc.includes("onOpenProjectVault"), "WorkerCommandPalette must expose Client Vault quick navigation");
});

// ═══════════════════════════════════════════════════════════════════════════
// 10. Completed Tasks Archive & UX Declutter Regression Suite (#217)
// ═══════════════════════════════════════════════════════════════════════════

console.log("\n=== 10. Completed Tasks Archive & UX Declutter ===");

test("partitionActiveAndArchivedTasks cleanly separates active stages vs completed preserving order", () => {
  const sample: TaskRow[] = [
    { id: "a1", title: "Assigned item", status: "assigned" },
    { id: "c1", title: "Sherif completed", status: "completed" },
    { id: "a2", title: "In progress item", status: "in-progress" },
    { id: "c2", title: "Uppercase completed", status: "COMPLETED" },
    { id: "a3", title: "AM Edit item", status: "edit" },
    { id: "a4", title: "Review by Sherif item", status: "pending-approval" },
    { id: "a5", title: "Missing status defaults assigned", status: undefined },
  ];
  const snapshot = sample.map((t) => t.id);
  const { active, archived } = partitionActiveAndArchivedTasks(sample);

  assert.deepEqual(
    active.map((t) => t.id),
    ["a1", "a2", "a3", "a4", "a5"],
    "active must keep all non-completed stages in original order",
  );
  assert.deepEqual(
    archived.map((t) => t.id),
    ["c1", "c2"],
    "archived must collect completed tasks (case-insensitive) in original order",
  );
  assert.deepEqual(sample.map((t) => t.id), snapshot, "input array must not be mutated");

  // Empty & all-completed edge cases
  const emptyRes = partitionActiveAndArchivedTasks([]);
  assert.equal(emptyRes.active.length, 0);
  assert.equal(emptyRes.archived.length, 0);

  const allDone = partitionActiveAndArchivedTasks([
    { id: "d1", title: "Finished 1", status: "completed" },
    { id: "d2", title: "Finished 2", status: "completed" },
  ]);
  assert.equal(allDone.active.length, 0, "all-completed list yields 0 active tasks (triggers celebratory All caught up state)");
  assert.equal(allDone.archived.length, 2, "all-completed list places all items in archived");
});

test("Search & project grouping stay accurate alongside partitionActiveAndArchivedTasks", () => {
  const mixed: TaskRow[] = [
    { id: "p1-active", title: "Hero Banner Active", projectId: "p1", status: "in-progress", assignedTo: "u1" },
    { id: "p1-done", title: "Hero Banner Archived", projectId: "p1", status: "completed", assignedTo: "u1" },
    { id: "p2-done", title: "Brand Guide Done", projectId: "p2", status: "completed", assignedTo: "u1" },
  ];
  const projs: ProjectRow[] = [
    { id: "p1", name: "Alpha Project" },
    { id: "p2", name: "Beta Project" },
  ];

  const searched = filterAndSortTasks(
    mixed,
    { ...DEFAULT_TASK_FILTERS, search: "hero banner" },
    { uid: "u1", projects: projs },
  );
  const { active, archived } = partitionActiveAndArchivedTasks(searched);
  assert.deepEqual(active.map((t) => t.id), ["p1-active"]);
  assert.deepEqual(archived.map((t) => t.id), ["p1-done"]);

  // Feeding only active tasks into groupTasksByProject hides projects that only have completed tasks,
  // while buildProjectFilterSummaries still provides the full project completion percentage (50%).
  const allFiltered = filterAndSortTasks(mixed, DEFAULT_TASK_FILTERS, { uid: "u1", projects: projs });
  const partitionedAll = partitionActiveAndArchivedTasks(allFiltered);
  const groups = groupTasksByProject(partitionedAll.active, projs, { allTasks: mixed });
  assert.deepEqual(groups.map((g) => g.projectId), ["p1"], "only projects with active tasks appear in active groups");
  assert.equal(groups[0]?.tasks.length, 1, "active group contains only active tasks");

  const summaries = buildProjectFilterSummaries({ tasks: mixed, projects: projs, uid: "u1", scope: "all" });
  const p1Summary = summaries.find((s) => s.id === "p1");
  assert.equal(p1Summary?.completionRate, 50, "project summary progress bar still reflects full project completion (1/2 = 50%)");
});

test("Static UX declutter invariants across TasksPanel, TaskBoardView, TaskDetailDrawer, DashboardApp, PwaPushBanner, WorkerAiAssistant, globals.css", () => {
  const panelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TasksPanel.tsx"), "utf8");
  assert.ok(panelSrc.includes("partitionActiveAndArchivedTasks"), "TasksPanel must partition active & archived tasks");
  assert.ok(panelSrc.includes("Completed Archive") && panelSrc.includes("أرشيف المهام المكتملة"), "TasksPanel must render bilingual Completed Archive bar");
  assert.ok(panelSrc.includes("Archive View"), "TasksPanel must render expanded Archive View when Archive status is selected");
  assert.ok(panelSrc.includes("hideCompletedColumn"), "TasksPanel must hide empty Completed column on active Board view");
  assert.ok(panelSrc.includes("filtersPopoverOpen"), "TasksPanel must consolidate secondary selects into Filters popover");

  const boardSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TaskBoardView.tsx"), "utf8");
  assert.ok(boardSrc.includes("hideCompletedColumn") && boardSrc.includes("xl:grid-cols-4"), "TaskBoardView must render clean 4-column active grid when hideCompletedColumn is true");

  const drawerSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "TaskDetailDrawer.tsx"), "utf8");
  assert.ok(
    drawerSrc.includes("Overview &amp; Brief") && drawerSrc.includes("Submissions &amp; Edits") && drawerSrc.includes('id="task-drawer-tab-chat"'),
    "TaskDetailDrawer must expose 3 crisp accessible tabs (Overview & Brief | Submissions & Edits | Chat)",
  );

  const pwaSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "PwaPushBanner.tsx"), "utf8");
  assert.ok(pwaSrc.includes("mft.pwaBanner.snoozedUntil") && pwaSrc.includes("localStorage"), "PwaPushBanner must persist 7-day snooze in localStorage");

  const aiSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "WorkerAiAssistant.tsx"), "utf8");
  assert.ok(!aiSrc.includes("fixed bottom-20 right-4"), "WorkerAiAssistant must NOT render duplicate floating bottom-right FAB");
  assert.ok(aiSrc.includes("voiceMenuOpen"), "WorkerAiAssistant must tuck voice toggles into compact Voice popover");

  const dashSrc = fs.readFileSync(path.join(ROOT, "src", "components", "worker", "DashboardApp.tsx"), "utf8");
  assert.ok(dashSrc.includes("mft-compact-strip") && dashSrc.includes("unread HR notice"), "DashboardApp must use sleek 1-line unread HR notices strip");
  assert.ok(dashSrc.includes("requestsQuotasExpanded") && dashSrc.includes("Policy Quotas"), "DashboardApp Requests tab must collapse Policy Quotas by default");

  const cssSrc = fs.readFileSync(path.join(ROOT, "src", "app", "globals.css"), "utf8");
  assert.ok(cssSrc.includes(".mft-compact-strip") && cssSrc.includes(".mft-archive-bar"), "globals.css must define .mft-compact-strip and .mft-archive-bar utilities");
});

console.log(`\nALL ${passed} WORKER TASKS UX TESTS PASSED!\n`);
