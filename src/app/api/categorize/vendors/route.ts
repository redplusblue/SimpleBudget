import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/client";
import { forgetVendor, setVendorCategory, skipVendor } from "@/lib/ai/vendor-review";
import { errorResponse, readJson } from "@/lib/api-errors";
import { requireApiAuth } from "@/lib/auth";

export const dynamic = "force-dynamic";

const key = z.string().min(3).max(300);
const body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set"), key, categoryId: z.number().int().positive() }),
  z.object({ action: z.literal("skip"), key }),
  z.object({ action: z.literal("forget"), key }),
]);

/** File a vendor (and fill its uncategorized transactions), skip it, or forget it. */
export async function POST(request: Request) {
  const denied = await requireApiAuth();
  if (denied) return denied;
  try {
    const input = body.parse(await readJson(request));
    const db = getDb();
    if (input.action === "set") return NextResponse.json(setVendorCategory(db, input.key, input.categoryId));
    if (input.action === "skip") skipVendor(db, input.key);
    else forgetVendor(db, input.key);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
