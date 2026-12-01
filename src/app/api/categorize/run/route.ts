import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { runAutoCategorize } from "@/lib/ai/auto-categorize-runner";
import { requireApiAuth } from "@/lib/auth";
import { getEnv } from "@/lib/env";

export const dynamic = "force-dynamic";

/** Runs auto-categorize now: the free lookup table always, the two models when set (costs money; budget-checked). */
export async function POST() {
  const denied = await requireApiAuth();
  if (denied) return denied;
  const out = await runAutoCategorize(getDb(), "manual", Math.floor(Date.now() / 1000), getEnv().TZ);
  if (out.ran) return NextResponse.json(out.result);
  return NextResponse.json({ error: out.reason, message: out.message }, { status: out.reason === "error" ? 500 : 409 });
}
