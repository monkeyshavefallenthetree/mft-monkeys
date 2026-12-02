import type { NextRequest } from "next/server";
import { handleCanvaConnectPost } from "@/lib/server/canvaConnect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  return handleCanvaConnectPost(req);
}
