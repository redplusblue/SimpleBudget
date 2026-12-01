import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { errorResponse, readJson } from "@/lib/api-errors";
import { requireApiAuth } from "@/lib/auth";
import { listSuppressions, restoreSuppression, suppressInsight } from "@/lib/insights/suppress";

export const dynamic = "force-dynamic";

const addBody = z.object({
  id: z.string().trim().min(1).max(200),
  mode: z.enum(["dismiss", "mute"]),
  title: z.string().max(200).optional(),
});

/** Insights you've deleted ("dismiss") or told the app to stop flagging ("mute"). */
export async function GET() {
  const denied = await requireApiAuth();
  if (denied) return denied;
  return NextResponse.json({ suppressions: listSuppressions(getDb()) });
}

/** Hide one insight, or mute its kind. Idempotent. */
export async function POST(request: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;
  try {
    const input = addBody.parse(await readJson(request));
    return NextResponse.json({ suppression: suppressInsight(getDb(), input, Math.floor(Date.now() / 1000)) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Bring one back: `?key=...`. */
export async function DELETE(request: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;
  const key = new URL(request.url).searchParams.get("key")?.trim();
  if (!key) return NextResponse.json({ error: "invalid_request", message: "key is required" }, { status: 400 });
  return NextResponse.json({ restored: restoreSuppression(getDb(), key) });
}
