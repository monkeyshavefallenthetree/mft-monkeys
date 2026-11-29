/**
 * Shared types for the Restricted Worker AI Assistant (API contract + Task Draft cards).
 *
 * Strictly self-scoped: workers can only draft tasks with `status: "assigned"` assigned to
 * themselves — never exposing other workers' private/HR/salary data or admin-only fields.
 */

export type WorkerTabId = "tasks" | "time" | "alerts" | "exceptions" | "expenses" | "profile";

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
  subtasks: Array<{ title: string }>;
}

export interface WorkerAiChatResponse {
  ok: true;
  reply: string;
  blocked?: boolean;
  mode: "llm" | "local" | "guardrail";
  actions: WorkerAiAction[];
  draft?: WorkerCreateTaskDraft | null;
  drafts?: WorkerCreateTaskDraft[];
}
