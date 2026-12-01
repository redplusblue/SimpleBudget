import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { getAutoCatOverview } from "@/lib/ai/auto-categorize-overview";
import { requireApiAuth } from "@/lib/auth";
import { getEnv } from "@/lib/env";

export const dynamic = "force-dynamic";

/** The vendor map, the review list, settings and the last run. */
export async function GET() {
  const denied = await requireApiAuth();
  if (denied) return denied;
  return NextResponse.json(getAutoCatOverview(getDb(), getEnv().TZ));
}
