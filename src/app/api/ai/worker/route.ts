import { NextRequest } from "next/server";
import { handleWorkerAiRequest } from "@/lib/server/workerAiHandler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  return handleWorkerAiRequest(req);
}
