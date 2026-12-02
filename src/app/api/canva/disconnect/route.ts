import type { NextRequest } from "next/server";
import { handleCanvaDisconnectPost } from "@/lib/server/canvaConnect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  return handleCanvaDisconnectPost(req);
}
