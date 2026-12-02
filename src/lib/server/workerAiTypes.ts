/**
 * Shared types for the Restricted Worker AI Assistant (API contract, Draft Action cards,
 * Personal Report cards, and Egyptian Arabic / Arabic / English Voice Assistant).
 *
 * Strictly self-scoped: workers can only create self-assigned tasks (`status: "assigned"`),
 * update their own assigned tasks (`in-progress` / `edit` [AM Edit] ONLY — NEVER `completed`),
 * draft pending exception requests (`status: "pending"`), and generate personal-only reports.
 */

export type WorkerTabId = "tasks" | "vault" | "time" | "alerts" | "exceptions" | "expenses" | "profile";

export type WorkerVoiceDialect = "ar-EG" | "ar-SA" | "en-US";

export type WorkerRequestType =
  | "advance_late"
  | "late"
  | "early_permission"
  | "overtime"
  | "annual_leave"
  | "unpaid_leave"
  | "sick_leave"
  | "emergency_leave"
  | "advance_request";

export type WorkerModalId = "shift_choice" | "overtime" | "outside_location";

export type WorkerAiAction =
  | { type: "switch_tab"; tab: WorkerTabId; label: string }
  | { type: "open_request"; requestType: WorkerRequestType; label: string }
  | { type: "open_modal"; modal: WorkerModalId; label: string }
  | { type: "open_push_setup"; label: string }
  | { type: "open_task"; taskId: string; label: string };

export type WorkerTaskPriority = "urgent" | "high" | "medium" | "low";

export type WorkerOwnTaskNextStatus = "in-progress" | "edit";

export type WorkerPersonalReportType =
  | "shifts_hours"
  | "my_tasks"
  | "leave_and_requests"
  | "full_summary";

export type WorkerPersonalReportPeriod = "week" | "cycle" | "month";

export interface WorkerAiProjectOption {
  id: string;
  name: string;
  accountId?: string | null;
  accountName?: string | null;
}

export interface WorkerCreateTaskDraft {
  kind: "create_task";
  title: string;
  description: string;
  priority: WorkerTaskPriority;
  /** Strictly locked to `"assigned"` for worker-created tasks. */
  status: "assigned";
  /** Optional Cairo calendar date `YYYY-MM-DD`. */
  dueDate: string | null;
  projectId: string | null;
  projectName: string | null;
  department?: string;
  briefItems?: Array<{ title: string; link?: string; description?: string }>;
  subtasks: Array<{ title: string }>;
}

export interface WorkerUpdateOwnTaskStatusDraft {
  kind: "update_own_task_status";
  taskId: string;
  taskTitle: string;
  /** Strictly `"in-progress"` or `"edit"` (AM Edit) — workers can NEVER mark `"completed"`. */
  nextStatus: WorkerOwnTaskNextStatus;
  projectName?: string | null;
}

export interface WorkerCreateExceptionDraft {
  kind: "create_exception_request";
  exceptionType: WorkerRequestType;
  /** Strictly locked to `"pending"` — admin/HR approval required. */
  status: "pending";
  /** Cairo calendar date `YYYY-MM-DD`. */
  date: string;
  endDate?: string | null;
  reason: string;
  requestedMinutes?: number | null;
  requestedHours?: number | null;
  leaveDays?: number | null;
  amount?: number | null;
}

export interface WorkerGeneratePersonalReportDraft {
  kind: "generate_personal_report";
  reportType: WorkerPersonalReportType;
  period: WorkerPersonalReportPeriod;
  title?: string;
}

export type WorkerAiDraft =
  | WorkerCreateTaskDraft
  | WorkerUpdateOwnTaskStatusDraft
  | WorkerCreateExceptionDraft
  | WorkerGeneratePersonalReportDraft;

export interface WorkerAiChatRequest {
  message: string;
  currentTab?: WorkerTabId;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  dialect?: WorkerVoiceDialect;
  voiceMode?: boolean;
}

export interface WorkerAiChatResponse {
  ok: true;
  reply: string;
  blocked?: boolean;
  mode: "llm" | "local" | "guardrail";
  actions: WorkerAiAction[];
  draft?: WorkerAiDraft | null;
  drafts?: WorkerAiDraft[];
}
