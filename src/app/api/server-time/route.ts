import { NextResponse } from "next/server";
import { cairoYmd } from "@/lib/worker/cairoTime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Lightweight authoritative server clock endpoint so worker browsers with
 * drifted device clocks stay aligned on shift timers, check-ins, and Cairo dates.
 */
export async function GET() {
  const nowMs = Date.now();
  return NextResponse.json(
    {
      nowMs,
      cairoYmd: cairoYmd(new Date(nowMs)),
    },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
      },
    },
  );
}
