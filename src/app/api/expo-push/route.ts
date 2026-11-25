import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_TOKEN_RE = /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/;

interface RawExpoMessage {
  to?: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
  urgent?: boolean;
  channelId?: string;
  sound?: string;
  badge?: number;
  priority?: "default" | "normal" | "high";
  ttl?: number;
  interruptionLevel?: "passive" | "active" | "time-sensitive" | "critical";
  mutableContent?: boolean;
  _displayInForeground?: boolean;
}

interface ExpoTicket {
  status?: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error?: string };
}

/**
 * Server-side Expo Push proxy so worker-initiated notifications reach native
 * Android & iOS APK devices reliably even when the app is completely closed.
 */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as { messages?: RawExpoMessage[] };
    const rawMessages = Array.isArray(body?.messages) ? body.messages : [];

    const validMessages = rawMessages
      .filter((m) => m && typeof m.to === "string" && EXPO_TOKEN_RE.test(m.to.trim()))
      .map((m) => {
        const urgent = Boolean(m.urgent);
        return {
          to: m.to!.trim(),
          title: String(m.title || "MFT Monkeys").slice(0, 120),
          body: String(m.body || "").slice(0, 400),
          sound: m.sound || "default",
          priority: "high" as const,
          ttl: typeof m.ttl === "number" && m.ttl > 0 ? Math.min(m.ttl, 2419200) : 86400,
          badge: typeof m.badge === "number" && m.badge >= 0 ? m.badge : 1,
          channelId: m.channelId || (urgent ? "urgent" : "default"),
          mutableContent: m.mutableContent !== false,
          _displayInForeground: m._displayInForeground !== false,
          interruptionLevel: m.interruptionLevel || (urgent ? "time-sensitive" : "active"),
          data: m.data && typeof m.data === "object" ? m.data : {},
        };
      });

    if (validMessages.length === 0) {
      return NextResponse.json({
        ok: true,
        sent: 0,
        failed: 0,
        invalidTokens: [],
        tickets: [],
      });
    }

    let sent = 0;
    let failed = 0;
    const invalidTokens: string[] = [];
    const tickets: ExpoTicket[] = [];

    for (let i = 0; i < validMessages.length; i += 100) {
      const chunk = validMessages.slice(i, i + 100);
      const res = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Accept-Encoding": "gzip, deflate",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(chunk),
      });

      if (!res.ok) {
        failed += chunk.length;
        continue;
      }

      const json = (await res.json()) as { data?: ExpoTicket[] };
      const chunkTickets = Array.isArray(json.data) ? json.data : [];
      chunkTickets.forEach((ticket, idx) => {
        tickets.push(ticket);
        if (ticket.status === "ok") {
          sent += 1;
        } else {
          failed += 1;
          if (ticket.details?.error === "DeviceNotRegistered" && chunk[idx]?.to) {
            invalidTokens.push(chunk[idx]!.to);
          }
        }
      });
    }

    return NextResponse.json({
      ok: true,
      sent,
      failed,
      invalidTokens: Array.from(new Set(invalidTokens)),
      tickets,
    });
  } catch (err) {
    console.error("[expo-push] route error:", err);
    return NextResponse.json({ ok: false, error: "Expo push server error" }, { status: 500 });
  }
}
