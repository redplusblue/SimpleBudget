import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { extractionToCsv } from "@/lib/ai/history-csv";
import { extractStatement, MAX_STATEMENT_CHARS } from "@/lib/ai/history-extract";
import { errorResponse, readJson } from "@/lib/api-errors";
import { requireApiAuth } from "@/lib/auth";
import { getEnv } from "@/lib/env";
import { getLlmFor } from "@/lib/llm";
import { assertWithinBudget, trackRuns } from "@/lib/llm/runs";

export const dynamic = "force-dynamic";

const body = z.object({
  text: z
    .string()
    .trim()
    .min(1, "Paste the statement text")
    .max(MAX_STATEMENT_CHARS, "That's too long: paste one statement at a time"),
  year: z.number().int().min(1990).max(2100).optional(),
});

/**
 * Reads pasted statement text and returns the transactions it found, for review. Writes nothing: the rows go through
 * the normal importer (preview, then commit) after you've checked them. The pasted text is sent to your AI provider.
 */
export async function POST(request: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;
  try {
    const { text, year } = body.parse(await readJson(request));
    const db = getDb();
    const now = Math.floor(Date.now() / 1000);
    const picked = getLlmFor(db, "history");
    if (!picked) return NextResponse.json({ error: "ai_disabled", message: "AI is turned off." }, { status: 409 });
    assertWithinBudget(db, now, getEnv().TZ);
    const llm = trackRuns(db, picked.llm, {
      feature: "history",
      model: picked.model,
      trigger: "manual",
      subject: "statement",
      entry: picked.entry,
    });
    const result = await extractStatement(llm, text, { year });
    if (!result || result.rows.length === 0)
      return NextResponse.json(
        { error: "not_understood", message: "I couldn't find any transactions in that text." },
        { status: 422 },
      );
    return NextResponse.json({ ...result, csv: extractionToCsv(result.rows) });
  } catch (e) {
    return errorResponse(e);
  }
}
