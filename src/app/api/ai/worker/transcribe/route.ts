import { NextRequest } from "next/server";
import { handleWorkerTranscribeRequest } from "@/lib/server/audioTranscribe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  return handleWorkerTranscribeRequest(req);
}
