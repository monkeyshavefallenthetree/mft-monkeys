import {
  arrayUnion,
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  query,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import type { Firestore, Timestamp } from "firebase/firestore";

export type AlertRow = {
  id: string;
  title?: string;
  message?: string;
  type?: string;
  priority?: string;
  recipient?: string;
  isRead?: boolean;
  readBy?: string[];
  sentAt?: Timestamp;
  createdAt?: Timestamp;
  sentBy?: string;
  taskId?: string;
  taskStage?: "assigned" | "in-progress" | "edit" | "pending-approval" | "completed" | string;
  projectId?: string;
  projectName?: string;
  assignedByName?: string;
  assignedByEmail?: string;
  assignedByRole?: string;
  workerNames?: string[];
  finishedAtIso?: string;
  editsCount?: number;
  editsPreview?: string;
  returnedBySherif?: boolean;
  hasPenalty?: boolean;
  penaltyApplied?: number;
  [k: string]: unknown;
};

export function isAlertForWorker(data: Record<string, unknown>, uid: string): boolean {
  // Never expose admin-only notifications or admin push subscription docs to workers
  if (data.adminNotif === true || data.type === "admin_push_sub") return false;
  if (data.recipient === "all") return true;
  if (data.workerId === uid) return true;
  if (Array.isArray(data.recipients) && (data.recipients.includes(uid) || data.recipients.includes("all"))) {
    return true;
  }
  return false;
}

function mapDocToAlertRow(id: string, data: Record<string, unknown>, uid: string): AlertRow {
  const readBy = Array.isArray(data.readBy) ? (data.readBy as string[]) : [];
  const isIndividual = data.recipient === "individual" || (!data.recipient && data.workerId === uid);
  const isReadForWorker = readBy.includes(uid) || (isIndividual && Boolean(data.isRead));
  return {
    id,
    ...data,
    readBy,
    isRead: isReadForWorker,
  } as AlertRow;
}

function sortAlerts(list: AlertRow[]): AlertRow[] {
  return list.sort((a, b) => {
    const da = a.sentAt?.toDate?.() ?? a.createdAt?.toDate?.() ?? new Date(0);
    const db_ = b.sentAt?.toDate?.() ?? b.createdAt?.toDate?.() ?? new Date(0);
    return db_.getTime() - da.getTime();
  });
}

function buildWorkerAlertQueries(db: Firestore, uid: string) {
  const col = collection(db, "alerts");
  return [
    query(col, where("recipients", "array-contains", uid), limit(40)),
    query(col, where("recipients", "array-contains", "all"), limit(30)),
    query(col, where("recipient", "==", "all"), limit(30)),
    query(col, where("workerId", "==", uid), limit(30)),
  ];
}

export async function loadAlertsForWorker(db: Firestore, uid: string): Promise<AlertRow[]> {
  if (!uid) return [];
  const queries = buildWorkerAlertQueries(db, uid);
  const snaps = await Promise.allSettled(queries.map((q) => getDocs(q)));
  const merged = new Map<string, AlertRow>();
  for (const res of snaps) {
    if (res.status !== "fulfilled") continue;
    res.value.docs.forEach((d) => {
      const data = d.data() as Record<string, unknown>;
      if (isAlertForWorker(data, uid)) {
        merged.set(d.id, mapDocToAlertRow(d.id, data, uid));
      }
    });
  }
  return sortAlerts(Array.from(merged.values()));
}

/**
 * Live recipient-scoped alerts feed (only reads this worker's own + broadcast alerts;
 * never scans peer workers' private alerts and matches strict Firestore `allow list` rules).
 */
export function subscribeAlertsForWorker(
  db: Firestore,
  uid: string,
  onData: (rows: AlertRow[]) => void,
  onError?: (e: Error) => void,
): () => void {
  if (!uid) {
    onData([]);
    return () => {};
  }
  const queries = buildWorkerAlertQueries(db, uid);
  const buckets: Array<Map<string, AlertRow>> = queries.map(() => new Map());

  const emitMerged = () => {
    const combined = new Map<string, AlertRow>();
    for (const bucket of buckets) {
      for (const [id, row] of bucket.entries()) {
        combined.set(id, row);
      }
    }
    onData(sortAlerts(Array.from(combined.values())));
  };

  const unsubs = queries.map((q, idx) =>
    onSnapshot(
      q,
      (snap) => {
        const next = new Map<string, AlertRow>();
        snap.docs.forEach((d) => {
          const data = d.data() as Record<string, unknown>;
          if (isAlertForWorker(data, uid)) {
            next.set(d.id, mapDocToAlertRow(d.id, data, uid));
          }
        });
        buckets[idx] = next;
        emitMerged();
      },
      (e) => onError?.(e),
    ),
  );

  return () => {
    unsubs.forEach((u) => u());
  };
}

export async function markAlertRead(db: Firestore, alertId: string, uid: string): Promise<void> {
  await updateDoc(doc(db, "alerts", alertId), {
    readBy: arrayUnion(uid),
  });
}

export async function markAlertsRead(db: Firestore, alertIds: string[], uid: string): Promise<void> {
  if (!alertIds.length) return;
  const batch = writeBatch(db);
  alertIds.forEach((id) => batch.update(doc(db, "alerts", id), { readBy: arrayUnion(uid) }));
  await batch.commit();
}
