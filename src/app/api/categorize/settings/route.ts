import { NextResponse } from "next/server";
import { getDb } from "@/db/client";
import { updateAutoCatSettings } from "@/lib/ai/auto-categorize-settings";
import { errorResponse, readJson } from "@/lib/api-errors";
import { requireApiAuth } from "@/lib/auth";
import { getAiConfig, isAllowedModel } from "@/lib/llm/config";

export const dynamic = "force-dynamic";

export async function PUT(request: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;
  try {
    const db = getDb();
    const cfg = getAiConfig(db);
    const settings = updateAutoCatSettings(db, await readJson(request), (id) => isAllowedModel(cfg, id));
    return NextResponse.json({ settings });
  } catch (e) {
    return errorResponse(e);
  }
}
