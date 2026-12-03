"use client";

import { getAuth } from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  query,
  setDoc,
  where,
  type Firestore,
} from "firebase/firestore";
import type { WorkerAiAction } from "@/lib/server/workerAiTypes";
import {
  extractWorkerChatSessionMemory,
  sanitizeWorkerChatMemory,
  type WorkerChatSessionMemory,
} from "@/lib/worker/workerAiChatMemory";

export const WORKER_AI_SESSIONS_COLLECTION = "aiChatSessions";
const MAX_LOCAL_SESSIONS = 30;
const MAX_MESSAGES_PER_SESSION = 50;

export interface SavedWorkerChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  mode?: "llm" | "local" | "guardrail";
  blocked?: boolean;
  actions?: WorkerAiAction[];
  inputSource?: "text" | "voice";
  feedback?: "up" | "down";
  feedbackNote?: string;
}

export interface SavedWorkerChatSession {
  id: string;
  app: "worker";
  ownerUid: string;
  ownerEmail?: string;
  ownerName?: string;
  role: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  flaggedCount: number;
  lastPreview: string;
  memorySummary?: string;
  memory?: WorkerChatSessionMemory | null;
  messages: SavedWorkerChatMessage[];
}

export function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return value;
}

export function workerArchiveStorageKey(uid: string): string {
  return `mft_worker_ai_sessions_v2_${uid}`;
}

export function createWorkerSessionId(): string {
  return `wrk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function buildSavedWorkerSession(params: {
  id: string;
  ownerUid: string;
  ownerEmail?: string;
  ownerName?: string;
  role?: string;
  createdAt?: number;
  existingMemory?: WorkerChatSessionMemory | null;
  memoryOverride?: WorkerChatSessionMemory | null;
  messages: SavedWorkerChatMessage[];
}): SavedWorkerChatSession {
  const trimmed = params.messages.slice(-MAX_MESSAGES_PER_SESSION);
  const now = Date.now();
  const createdAt = params.createdAt ?? (trimmed[0]?.createdAt || now);
  const lastMsg = trimmed[trimmed.length - 1];
  const firstUser = trimmed.find((m) => m.role === "user" && m.content.trim().length > 0);
  const rawTitle = firstUser ? firstUser.content.replace(/\s+/g, " ").trim() : "New Chat";
  const title = rawTitle.length > 64 ? `${rawTitle.slice(0, 61)}…` : rawTitle;
  const flaggedCount = trimmed.filter((m) => m.feedback === "down").length;
  const lastPreview = lastMsg ? lastMsg.content.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  const memory =
    params.memoryOverride !== undefined
      ? params.memoryOverride
      : extractWorkerChatSessionMemory(trimmed, params.existingMemory);

  return stripUndefinedDeep({
    id: params.id,
    app: "worker",
    ownerUid: params.ownerUid,
    ...(params.ownerEmail ? { ownerEmail: params.ownerEmail } : {}),
    ...(params.ownerName ? { ownerName: params.ownerName } : {}),
    role: params.role || "member",
    title,
    createdAt,
    updatedAt: lastMsg?.createdAt ?? now,
    messageCount: trimmed.length,
    flaggedCount,
    lastPreview,
    memorySummary: memory?.summary ?? "",
    memory: memory ?? null,
    messages: trimmed,
  });
}

export function loadLocalWorkerSessions(uid: string): SavedWorkerChatSession[] {
  if (typeof window === "undefined" || !uid) return [];
  try {
    const raw = window.localStorage.getItem(workerArchiveStorageKey(uid));
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((s): s is SavedWorkerChatSession => Boolean(s && typeof s === "object" && Array.isArray((s as SavedWorkerChatSession).messages)))
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
          .slice(0, MAX_LOCAL_SESSIONS);
      }
    }

    // One-time migration from legacy v1 key
    const legacyRaw = window.localStorage.getItem(`mft_worker_ai_v1_${uid}`);
    if (legacyRaw) {
      const parsedLegacy = JSON.parse(legacyRaw) as unknown;
      if (Array.isArray(parsedLegacy) && parsedLegacy.length > 0) {
        const migrated = buildSavedWorkerSession({
          id: `wrk_migrated_${Date.now()}`,
          ownerUid: uid,
          messages: parsedLegacy as SavedWorkerChatMessage[],
        });
        saveLocalWorkerSessions(uid, [migrated]);
        return [migrated];
      }
    }
  } catch {
    /* ignore */
  }
  return [];
}

export function saveLocalWorkerSessions(uid: string, sessions: SavedWorkerChatSession[]): void {
  if (typeof window === "undefined" || !uid) return;
  try {
    const clean = sessions
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, MAX_LOCAL_SESSIONS);
    window.localStorage.setItem(workerArchiveStorageKey(uid), JSON.stringify(clean));
  } catch {
    /* ignore */
  }
}

export function upsertLocalWorkerSession(
  uid: string,
  session: SavedWorkerChatSession,
): SavedWorkerChatSession[] {
  const existing = loadLocalWorkerSessions(uid).filter((s) => s.id !== session.id);
  const next = [session, ...existing]
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_LOCAL_SESSIONS);
  saveLocalWorkerSessions(uid, next);
  return next;
}

export function removeLocalWorkerSession(uid: string, sessionId: string): SavedWorkerChatSession[] {
  const next = loadLocalWorkerSessions(uid).filter((s) => s.id !== sessionId);
  saveLocalWorkerSessions(uid, next);
  return next;
}

export async function saveWorkerAiSessionToCloud(
  db: Firestore,
  session: SavedWorkerChatSession,
): Promise<void> {
  if (!session.ownerUid || session.messages.length === 0) return;
  const clean = stripUndefinedDeep(session);

  if (typeof window !== "undefined") {
    try {
      const token = await getAuth(db.app).currentUser?.getIdToken();
      if (token) {
        const res = await fetch("/api/ai/worker/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(clean),
        });
        if (res.ok) {
          const json = (await res.json().catch(() => null)) as {
            ok?: boolean;
            configured?: boolean;
            source?: string;
          } | null;
          if (json?.ok && json.configured && json.source === "supabase") {
            return;
          }
        }
      }
    } catch {
      /* fall through to Firestore fallback */
    }
  }

  try {
    await setDoc(doc(db, WORKER_AI_SESSIONS_COLLECTION, session.id), clean, {
      merge: true,
    });
  } catch {
    /* offline or Firestore rules not yet deployed */
  }
}

export async function listWorkerAiSessionsFromCloud(
  db: Firestore,
  ownerUid: string,
): Promise<SavedWorkerChatSession[]> {
  if (!ownerUid) return [];

  if (typeof window !== "undefined") {
    try {
      const token = await getAuth(db.app).currentUser?.getIdToken();
      if (token) {
        const res = await fetch("/api/ai/worker/sessions", {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const json = (await res.json().catch(() => null)) as {
            ok?: boolean;
            configured?: boolean;
            source?: string;
            sessions?: SavedWorkerChatSession[];
          } | null;
          if (
            json?.ok &&
            json.configured &&
            json.source === "supabase" &&
            Array.isArray(json.sessions)
          ) {
            return json.sessions;
          }
        }
      }
    } catch {
      /* fall through to Firestore fallback */
    }
  }

  try {
    const q = query(
      collection(db, WORKER_AI_SESSIONS_COLLECTION),
      where("ownerUid", "==", ownerUid),
      limit(35),
    );
    const snap = await getDocs(q);
    const out: SavedWorkerChatSession[] = [];
    snap.forEach((d) => {
      const data = d.data() as Partial<SavedWorkerChatSession>;
      if (!data || data.app !== "worker" || !Array.isArray(data.messages)) return;
      const mem = sanitizeWorkerChatMemory(data.memory);
      const memSummary =
        typeof data.memorySummary === "string" && data.memorySummary.trim()
          ? data.memorySummary.trim()
          : mem?.summary;
      out.push({
        id: d.id,
        app: "worker",
        ownerUid: String(data.ownerUid ?? ""),
        ...(data.ownerEmail ? { ownerEmail: String(data.ownerEmail) } : {}),
        ...(data.ownerName ? { ownerName: String(data.ownerName) } : {}),
        role: String(data.role ?? "member"),
        title: String(data.title || "Chat"),
        createdAt: Number(data.createdAt || 0),
        updatedAt: Number(data.updatedAt || 0),
        messageCount: Number(data.messageCount ?? data.messages.length),
        flaggedCount: Number(data.flaggedCount ?? 0),
        lastPreview: String(data.lastPreview ?? ""),
        ...(memSummary ? { memorySummary: memSummary } : {}),
        ...(mem ? { memory: mem } : {}),
        messages: data.messages as SavedWorkerChatMessage[],
      });
    });
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export async function deleteWorkerAiSessionFromCloud(
  db: Firestore,
  sessionId: string,
): Promise<void> {
  if (!sessionId) return;

  if (typeof window !== "undefined") {
    try {
      const token = await getAuth(db.app).currentUser?.getIdToken();
      if (token) {
        const res = await fetch(
          `/api/ai/worker/sessions?id=${encodeURIComponent(sessionId)}`,
          {
            method: "DELETE",
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        if (res.ok) {
          const json = (await res.json().catch(() => null)) as {
            ok?: boolean;
            configured?: boolean;
            source?: string;
          } | null;
          if (json?.ok && json.configured && json.source === "supabase") {
            return;
          }
        }
      }
    } catch {
      /* fall through to Firestore fallback */
    }
  }

  try {
    await deleteDoc(doc(db, WORKER_AI_SESSIONS_COLLECTION, sessionId));
  } catch {
    /* ignore */
  }
}

export function exportWorkerSessionsDebugJson(sessions: SavedWorkerChatSession[]): void {
  if (typeof window === "undefined" || sessions.length === 0) return;
  const payload = {
    exportedAt: new Date().toISOString(),
    totalSessions: sessions.length,
    totalFlaggedMessages: sessions.reduce((sum, s) => sum + (s.flaggedCount ?? 0), 0),
    sessions,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `mft-worker-ai-review-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
