import { NextRequest, NextResponse } from "next/server";
import {
  handleWorkerAiSessionsDelete,
  handleWorkerAiSessionsGet,
  handleWorkerAiSessionsPost,
} from "@/lib/server/workerAiSessionsHandler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const res = await handleWorkerAiSessionsGet({
    authHeader: req.headers.get("authorization"),
    searchParams: req.nextUrl.searchParams,
  });
  return NextResponse.json(res.body, { status: res.status });
}

export async function POST(req: NextRequest) {
  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const res = await handleWorkerAiSessionsPost({
    authHeader: req.headers.get("authorization"),
    body,
  });
  return NextResponse.json(res.body, { status: res.status });
}

export async function DELETE(req: NextRequest) {
  const res = await handleWorkerAiSessionsDelete({
    authHeader: req.headers.get("authorization"),
    searchParams: req.nextUrl.searchParams,
  });
  return NextResponse.json(res.body, { status: res.status });
}
