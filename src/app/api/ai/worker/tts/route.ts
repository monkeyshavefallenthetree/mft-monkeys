import { NextRequest } from "next/server";
import { handleWorkerTtsRequest } from "@/lib/server/audioTts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  return handleWorkerTtsRequest(req);
}
