import { eq } from "drizzle-orm";
import type { DbLike } from "@/db/open";
import { insightSuppressions } from "@/db/schema";
import type { Insight } from "./types";

// Deleting an insight. "Dismiss" hides this one finding. "Mute" (stop flagging) hides every future finding of the
// same kind about the same subject, so the same non-issue doesn't come back next month under a new id.

export type SuppressionMode = "dismiss" | "mute";

/** These are about one-off events: a new id every time, so muting means "never flag this kind of event again". */
const KIND_WIDE = new Set(["large-txn", "duplicate", "income-changed", "income-arrived"]);
const MONTH_SUFFIX = /:\d{4}-\d{2}$/;

/**
 * What a mute covers. `category-up:12:2026-10` → `category-up:12` (that category, any month);
 * `pace:2026-10` → `pace`; `large-txn:812` → `large-txn` (all large-transaction notes).
 */
export function suppressionKey(id: string, mode: SuppressionMode): string {
  if (mode === "dismiss") return id;
  const kind = id.split(":")[0];
  return KIND_WIDE.has(kind) ? kind : id.replace(MONTH_SUFFIX, "");
}

export interface SuppressionView {
  key: string;
  mode: SuppressionMode;
  title: string;
  createdAt: number;
}

export function listSuppressions(db: DbLike): SuppressionView[] {
  return db.select().from(insightSuppressions).orderBy(insightSuppressions.createdAt).all();
}

export function suppressInsight(
  db: DbLike,
  input: { id: string; mode: SuppressionMode; title?: string },
  now: number,
): SuppressionView {
  const key = suppressionKey(input.id, input.mode);
  const row = { key, mode: input.mode, title: (input.title ?? "").slice(0, 200), createdAt: now };
  db.insert(insightSuppressions).values(row).onConflictDoUpdate({ target: insightSuppressions.key, set: row }).run();
  return row;
}

/** Brings a hidden insight (or a whole muted pattern) back. */
export function restoreSuppression(db: DbLike, key: string): boolean {
  return db.delete(insightSuppressions).where(eq(insightSuppressions.key, key)).run().changes > 0;
}

export function isSuppressed(id: string, rules: Array<{ key: string; mode: SuppressionMode }>): boolean {
  return rules.some((r) => (r.mode === "dismiss" ? id === r.key : id === r.key || id.startsWith(`${r.key}:`)));
}

export function withoutSuppressed(db: DbLike, insights: Insight[]): Insight[] {
  const rules = listSuppressions(db);
  return rules.length === 0 ? insights : insights.filter((i) => !isSuppressed(i.id, rules));
}
