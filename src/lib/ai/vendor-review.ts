import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbLike } from "@/db/open";
import { categories, transactions, vendorMap } from "@/db/schema";
import { localDateString } from "@/lib/finance/dates";
import { noSplitsSql } from "@/lib/finance/sql";
import { collectVendorGroups, deleteVendor, getVendor, putVendor, rowPayee, vendorKey } from "@/lib/finance/vendor-map";
import type { ModelAnswer, ReviewItem, VendorMapEntry } from "./auto-categorize-types";

// What the owner does with the vendor map: answer the review list, change or remove an entry, skip a vendor.

export class VendorError extends Error {
  constructor(
    readonly code: "not_found" | "invalid",
    message: string,
  ) {
    super(message);
  }
}

function parseAnswers(raw: string | null): ModelAnswer[] {
  try {
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(v) ? (v as ModelAnswer[]) : [];
  } catch {
    return [];
  }
}

/** Vendors waiting for the owner, the ones with the most money first. */
export function listReview(db: DbLike, timeZone: string): ReviewItem[] {
  const rows = db.select().from(vendorMap).where(eq(vendorMap.status, "review")).all();
  if (rows.length === 0) return [];
  const groups = new Map(collectVendorGroups(db).map((g) => [g.key, g]));
  const cats = db
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(eq(categories.isArchived, false))
    .all();
  const byName = new Map(cats.map((c) => [c.name.toLowerCase(), c]));

  const items = rows.map((r): ReviewItem => {
    const answers = parseAnswers(r.answersJson);
    const suggestions: ReviewItem["suggestions"] = [];
    for (const a of answers) {
      const c = a.category ? byName.get(a.category.toLowerCase()) : undefined;
      if (!c) continue;
      const s = suggestions.find((x) => x.categoryId === c.id);
      if (s) s.models.push(a.model);
      else suggestions.push({ categoryId: c.id, name: c.name, models: [a.model] });
    }
    const g = groups.get(r.key);
    let totalCents = 0;
    let lastDate: string | null = null;
    if (g) {
      const t = db
        .select({
          total: sql<number>`sum(abs(${transactions.amountCents}))`,
          last: sql<number>`max(${transactions.posted})`,
        })
        .from(transactions)
        .where(inArray(transactions.id, g.ids.slice(0, 900)))
        .get();
      totalCents = t?.total ?? 0;
      lastDate = t?.last ? localDateString(t.last, timeZone) : null;
    }
    return {
      key: r.key,
      name: r.name,
      direction: r.direction,
      sample: r.sample,
      answers,
      suggestions,
      count: g?.count ?? 0,
      totalCents,
      lastDate,
    };
  });
  // Vendors with nothing left to categorize (you filed them by hand) sink to the bottom.
  return items.sort((a, b) => b.totalCents - a.totalCents || a.name.localeCompare(b.name));
}

export function listVendorMap(db: DbLike): VendorMapEntry[] {
  return db
    .select({
      key: vendorMap.key,
      name: vendorMap.name,
      direction: vendorMap.direction,
      categoryId: vendorMap.categoryId,
      categoryName: categories.name,
      status: vendorMap.status,
      source: vendorMap.source,
      updatedAt: vendorMap.updatedAt,
    })
    .from(vendorMap)
    .leftJoin(categories, eq(categories.id, vendorMap.categoryId))
    .orderBy(desc(vendorMap.updatedAt), asc(vendorMap.name))
    .all();
}

/**
 * The owner files a vendor: it goes into the map as theirs (history never overrides it), its uncategorized
 * transactions are filled, and when it was mapped elsewhere before, its transactions still in that old category move
 * to the new one (e.g. "Zelle to Mom": Transfer -> Sent to people). Rows filed in any other category, split rows and
 * excluded rows are left alone.
 */
export function setVendorCategory(
  db: DbLike,
  key: string,
  categoryId: number,
  now = Math.floor(Date.now() / 1000),
): { filled: number; moved: number } {
  const v = getVendor(db, key);
  if (!v) throw new VendorError("not_found", "That vendor isn't in the map any more.");
  const cat = db.select({ id: categories.id }).from(categories).where(eq(categories.id, categoryId)).get();
  if (!cat) throw new VendorError("invalid", "That category doesn't exist.");
  const previous = v.status === "mapped" && v.categoryId !== null && v.categoryId !== categoryId ? v.categoryId : null;
  return db.transaction((tx) => {
    putVendor(tx, { key, name: v.name, direction: v.direction, categoryId, status: "mapped", source: "owner" }, now);
    const g = collectVendorGroups(tx).find((x) => x.key === key);
    const filled = g ? setCategory(tx, g.ids, categoryId, null) : 0;
    const moved = previous === null ? 0 : setCategory(tx, vendorRowIds(tx, key, previous), categoryId, previous);
    return { filled, moved };
  });
}

/** Ids of this vendor's unsplit, non-excluded rows currently filed under `categoryId`. */
function vendorRowIds(db: DbLike, key: string, categoryId: number): number[] {
  return db
    .select({
      id: transactions.id,
      payee: transactions.payee,
      payeeOverride: transactions.payeeOverride,
      description: transactions.description,
      amountCents: transactions.amountCents,
    })
    .from(transactions)
    .where(and(eq(transactions.categoryId, categoryId), eq(transactions.isExcluded, false), noSplitsSql))
    .all()
    .filter((r) => vendorKey(r.amountCents > 0 ? "income" : "expense", rowPayee(r)) === key)
    .map((r) => r.id);
}

/** Sets the category on `ids` whose category is still `from` (NULL = empty). */
function setCategory(db: DbLike, ids: number[], categoryId: number, from: number | null): number {
  let n = 0;
  for (let i = 0; i < ids.length; i += 500)
    n += db
      .update(transactions)
      .set({ categoryId, updatedAt: sql`(unixepoch())` })
      .where(
        and(
          inArray(transactions.id, ids.slice(i, i + 500)),
          from === null ? isNull(transactions.categoryId) : eq(transactions.categoryId, from),
        ),
      )
      .run().changes;
  return n;
}

/** Leave this vendor alone: no more model questions about it, nothing filled. */
export function skipVendor(db: DbLike, key: string, now = Math.floor(Date.now() / 1000)): void {
  const v = getVendor(db, key);
  if (!v) throw new VendorError("not_found", "That vendor isn't in the map any more.");
  putVendor(
    db,
    { key, name: v.name, direction: v.direction, categoryId: null, status: "skipped", source: "owner" },
    now,
  );
}

/** Forget the vendor; the next run may learn it again or ask the models. */
export function forgetVendor(db: DbLike, key: string): void {
  if (!deleteVendor(db, key)) throw new VendorError("not_found", "That vendor isn't in the map any more.");
}

export const reviewCount = (db: DbLike): number =>
  db
    .select({ n: sql<number>`count(*)` })
    .from(vendorMap)
    .where(eq(vendorMap.status, "review"))
    .get()?.n ?? 0;
