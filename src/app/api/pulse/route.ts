import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { requireApiAuth } from "@/lib/auth";
import { getEnv } from "@/lib/env";
import { getPulse } from "@/lib/finance/pulse";

export const dynamic = "force-dynamic";

/** The last 30 days against your usual: money flow, runway, categories up/down, out-of-pattern charges. */
export async function GET() {
  const denied = await requireApiAuth();
  if (denied) return denied;
  return NextResponse.json(getPulse(getDb(), Math.floor(Date.now() / 1000), getEnv().TZ));
}
