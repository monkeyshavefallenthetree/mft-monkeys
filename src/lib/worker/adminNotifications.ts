import {
  addDoc,
  collection,
  doc,
  runTransaction,
  serverTimestamp,
  setDoc,
  type Firestore,
} from "firebase/firestore";
import { sendWebPushToAdmins } from "./webPush";

export type AdminTargetRole = "super_admin" | "ops_admin" | "account_manager" | "hr_admin";
type CanonicalAdminRole = "super_admin" | "ops_admin" | "hr_admin";

export type AdminNotificationCategory = "chat" | "project" | "task" | "tasks" | "client" | "hr";

export interface NotifyAdminsInput {
  targetRoles: AdminTargetRole[];
  /** Optional lowercase admin emails — scopes `ops_admin` notifications strictly to owning Account Manager(s). */
  targetEmails?: string[];
  category: AdminNotificationCategory;
  eventType: string;
  title: string;
  body: string;
  href: string;
  actorUid?: string;
  actorName?: string;
  assignedByName?: string | null;
  assignedByEmail?: string | null;
  taskStage?: "assigned" | "in-progress" | "edit" | "pending-approval" | "completed" | null;
  workerNames?: string[] | null;
  finishedAtIso?: string | null;
  editsCount?: number | null;
  editsPreview?: string | null;
  returnedBySherif?: boolean | null;
  entityId?: string;
  projectId?: string;
  taskId?: string;
  urgent?: boolean;
  /**
   * Optional deterministic document ID in `adminNotifications/{dedupeDocId}` for
   * transactional at-most-once event delivery (e.g. `shift_clockin_${sessionId}`).
   * If a document with this ID already exists, BOTH Firestore creation AND Web Push
   * dispatch are skipped so multiple tabs/devices/cron never duplicate alerts.
   */
  dedupeDocId?: string;
}

function normalizeAdminRoles(inputRoles: AdminTargetRole[]): CanonicalAdminRole[] {
  const mapped: CanonicalAdminRole[] = ["super_admin"];
  for (const r of inputRoles) {
    if (r === "account_manager") mapped.push("ops_admin");
    else mapped.push(r);
  }
  return Array.from(new Set<CanonicalAdminRole>(mapped));
}

function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? String((err as { code?: unknown }).code || "") : "";
  const msg = "message" in err ? String((err as { message?: unknown }).message || "") : "";
  return code.includes("permission-denied") || msg.toLowerCase().includes("missing or insufficient permissions");
}

/**
 * Records a real-time notification document in `adminNotifications` (with
 * deterministic transactional deduplication when `dedupeDocId` is supplied,
 * and automatic fallback to `alerts` for non-deduped events under legacy rules)
 * AND dispatches background Web Push notifications to subscribed admin devices
 * with a deterministic collapse `tag` (`mft-ev-<docId>`).
 */
export async function notifyAdmins(db: Firestore, input: NotifyAdminsInput): Promise<void> {
  const roles = normalizeAdminRoles(input.targetRoles);
  const cleanTargetEmails = Array.from(
    new Set((input.targetEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
  );

  const payload = {
    targetRoles: roles,
    ...(cleanTargetEmails.length > 0 ? { targetEmails: cleanTargetEmails } : {}),
    category: input.category,
    eventType: input.eventType,
    title: input.title,
    body: input.body,
    href: input.href,
    actorUid: input.actorUid ?? null,
    actorName: input.actorName ?? null,
    assignedByName: input.assignedByName ?? null,
    assignedByEmail: input.assignedByEmail ?? null,
    ...(input.taskStage ? { taskStage: input.taskStage } : {}),
    ...(Array.isArray(input.workerNames) && input.workerNames.length > 0
      ? { workerNames: input.workerNames }
      : {}),
    ...(input.finishedAtIso ? { finishedAtIso: input.finishedAtIso } : {}),
    ...(typeof input.editsCount === "number" ? { editsCount: input.editsCount } : {}),
    ...(input.editsPreview ? { editsPreview: input.editsPreview } : {}),
    ...(typeof input.returnedBySherif === "boolean"
      ? { returnedBySherif: input.returnedBySherif }
      : {}),
    entityId: input.entityId ?? null,
    projectId: input.projectId ?? null,
    taskId: input.taskId ?? null,
    readBy: [],
    createdAt: serverTimestamp(),
  };

  let createdId: string | null = null;

  if (input.dedupeDocId) {
    const safeId = input.dedupeDocId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 140);
    const dedupeRef = doc(db, "adminNotifications", safeId);
    try {
      const created = await runTransaction(db, async (tx) => {
        const snap = await tx.get(dedupeRef);
        if (snap.exists()) return false;
        tx.set(dedupeRef, payload);
        return true;
      });
      if (!created) {
        // Already notified by another tab, device, or server reconciliation cron.
        return;
      }
      createdId = safeId;
    } catch (txErr) {
      if (isPermissionDeniedError(txErr)) {
        // Fallback when rules allow worker `create` on `adminNotifications/{id}`
        // (and disallow `update` / `get`): `setDoc` creates only if absent and rejects
        // with `permission-denied` if the deterministic doc already exists.
        try {
          await setDoc(dedupeRef, payload);
          createdId = safeId;
        } catch {
          return;
        }
      } else {
        console.warn("[AdminNotifications] Deterministic notification tx failed:", txErr);
        return;
      }
    }
  } else {
    try {
      const ref = await addDoc(collection(db, "adminNotifications"), payload);
      createdId = ref.id;
    } catch {
      try {
        const fallbackRef = await addDoc(collection(db, "alerts"), {
          ...payload,
          type: "schedule",
          isRead: false,
          hasPenalty: false,
          adminNotif: true,
        });
        createdId = fallbackRef.id;
      } catch (err2) {
        console.warn("[AdminNotifications] Could not create adminNotification doc:", err2);
      }
    }
  }

  try {
    await sendWebPushToAdmins(db, {
      roles,
      ...(cleanTargetEmails.length > 0 ? { targetEmails: cleanTargetEmails } : {}),
      title: input.title,
      body: input.body,
      url: input.href,
      taskId: input.taskId,
      tag: createdId ? `mft-ev-${createdId}` : undefined,
      dedupe: Boolean(createdId),
      urgent: input.urgent,
    });
  } catch (err) {
    console.warn("[AdminNotifications] Web Push failed:", err);
  }
}
