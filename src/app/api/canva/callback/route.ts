import type { NextRequest } from "next/server";
import { handleCanvaCallbackGet } from "@/lib/server/canvaConnect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return handleCanvaCallbackGet(req);
}
