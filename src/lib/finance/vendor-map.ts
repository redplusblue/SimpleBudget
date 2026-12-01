import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbLike } from "@/db/open";
import { accounts, categories, transactions, vendorMap, type VendorSource, type VendorStatus } from "@/db/schema";
import { normalizePayee, payeeKey } from "./payee";
import { noSplitsSql } from "./sql";

// The vendor lookup table. Every vendor you (or two agreeing models) have filed is remembered here, so the same vendor
// is categorized for free from then on: at every sync (after your rules) and at the start of every auto-categorize run.

export type Direction = "expense" | "income";

/**
 * Reference codes, confirmation and store numbers: 3+ digits alone, or 6+ characters mixing at least two digits and
 * two letters ("JPM42xqrk7d1", "WXYZ0QRS7T"). "7-Eleven" or "3M" survive.
 */
const isCode = (w: string) => /^\d{3,}$/.test(w) || (w.length >= 6 && /\d.*\d/.test(w) && /[a-z].*[a-z]/i.test(w));

/**
 * The vendor's display name: the cleaned payee without reference codes, so "Zelle Transfer to Mom JPM42xqrk7d1" and
 * "Zelle Transfer to Mom JPM42mw8z3np" are one vendor.
 */
export function vendorName(raw: string): string {
  const cleaned = normalizePayee(raw) || raw.trim();
  const words = cleaned.split(/\s+/).filter((w) => !isCode(w.replace(/[^a-z0-9]/gi, "")));
  return words.join(" ").trim() || cleaned;
}

export function vendorKey(direction: Direction, raw: string): string {
  const name = vendorName(raw);
  return `${direction}:${payeeKey(name) || payeeKey(raw) || "unknown"}`;
}

/** The text a row is filed under: your payee override, then the bank's payee, then the description. */
export const rowPayee = (r: { payeeOverride: string | null; payee: string | null; description: string }) =>
  r.payeeOverride?.trim() || r.payee?.trim() || r.description;

const directionOf = (amountCents: number): Direction => (amountCents > 0 ? "income" : "expense");

const notInvestment = sql`(select acc.type from accounts acc where acc.id = ${transactions.accountId}) IS NOT 'investment'`;

/** Uncategorized rows the map (or the models) may fill: unsplit, not a transfer, not excluded, not in an investment account. */
const fillable = and(
  isNull(transactions.categoryId),
  eq(transactions.isTransfer, false),
  eq(transactions.isExcluded, false),
  noSplitsSql,
  notInvestment,
);

export interface VendorRow {
  key: string;
  name: string;
  direction: Direction;
  categoryId: number | null;
  status: VendorStatus;
  source: VendorSource | null;
  answersJson: string | null;
  sample: string | null;
  updatedAt: number;
}

export function getVendor(db: DbLike, key: string): VendorRow | undefined {
  return db.select().from(vendorMap).where(eq(vendorMap.key, key)).get();
}

/** Writes (or replaces) one vendor. */
export function putVendor(
  db: DbLike,
  v: Omit<VendorRow, "updatedAt" | "answersJson" | "sample"> & { answersJson?: string | null; sample?: string | null },
  now = Math.floor(Date.now() / 1000),
): void {
  const values = { ...v, answersJson: v.answersJson ?? null, sample: v.sample ?? null, updatedAt: now };
  db.insert(vendorMap)
    .values(values)
    .onConflictDoUpdate({
      target: vendorMap.key,
      set: {
        name: values.name,
        categoryId: values.categoryId,
        status: values.status,
        source: values.source,
        // Keep the models' answers and the sample when a later write (the owner's choice) doesn't carry them.
        answersJson: sql`coalesce(${values.answersJson}, ${vendorMap.answersJson})`,
        sample: sql`coalesce(${values.sample}, ${vendorMap.sample})`,
        updatedAt: now,
      },
    })
    .run();
}

export function deleteVendor(db: DbLike, key: string): boolean {
  return db.delete(vendorMap).where(eq(vendorMap.key, key)).run().changes > 0;
}

/** Share of a vendor's categorized rows that must agree before history teaches the map. */
export const HISTORY_SHARE = 0.8;

export interface LearnResult {
  /** Vendors added or changed. */
  learned: number;
  /** Review items resolved because you categorized that vendor yourself in the meantime. */
  resolved: number;
}

/**
 * Teaches the map from transactions that already have a category (yours, your rules', earlier fills): a vendor whose
 * rows sit at least 80% in one category maps to it. Never overrides a choice you made on the map itself, and never
 * touches skipped vendors.
 */
export function learnFromHistory(db: DbLike, now = Math.floor(Date.now() / 1000)): LearnResult {
  const rows = db
    .select({
      payee: transactions.payee,
      payeeOverride: transactions.payeeOverride,
      description: transactions.description,
      amountCents: transactions.amountCents,
      categoryId: transactions.categoryId,
    })
    .from(transactions)
    .innerJoin(categories, eq(categories.id, transactions.categoryId))
    .where(and(eq(transactions.isExcluded, false), eq(categories.isArchived, false), noSplitsSql, notInvestment))
    .all();

  const byKey = new Map<string, { name: string; direction: Direction; counts: Map<number, number>; total: number }>();
  for (const r of rows) {
    const direction = directionOf(r.amountCents);
    const payee = rowPayee(r);
    const key = vendorKey(direction, payee);
    let g = byKey.get(key);
    if (!g) {
      g = { name: vendorName(payee), direction, counts: new Map(), total: 0 };
      byKey.set(key, g);
    }
    g.counts.set(r.categoryId!, (g.counts.get(r.categoryId!) ?? 0) + 1);
    g.total++;
  }

  const existing = new Map(
    db
      .select()
      .from(vendorMap)
      .all()
      .map((v) => [v.key, v]),
  );
  const out: LearnResult = { learned: 0, resolved: 0 };
  for (const [key, g] of byKey) {
    const [categoryId, n] = [...g.counts].sort((a, b) => b[1] - a[1])[0];
    if (n / g.total < HISTORY_SHARE) continue;
    const prev = existing.get(key);
    if (prev?.status === "skipped" || prev?.source === "owner") continue;
    if (prev?.status === "mapped" && prev.categoryId === categoryId) continue;
    putVendor(db, { key, name: g.name, direction: g.direction, categoryId, status: "mapped", source: "history" }, now);
    if (prev?.status === "review") out.resolved++;
    else out.learned++;
  }
  return out;
}

/**
 * Fills uncategorized rows from the map. `ids` limits it to some rows (new ones after a sync); otherwise every
 * fillable row is considered. Only empty categories are filled. Returns how many rows changed.
 */
export function applyVendorMap(db: DbLike, ids?: number[]): number {
  if (ids && ids.length === 0) return 0;
  const mapped = new Map(
    db
      .select({ key: vendorMap.key, categoryId: vendorMap.categoryId })
      .from(vendorMap)
      .innerJoin(categories, eq(categories.id, vendorMap.categoryId))
      // An archived category is hidden from pickers; it shouldn't keep receiving new transactions either.
      .where(and(eq(vendorMap.status, "mapped"), eq(categories.isArchived, false)))
      .all()
      .filter((v) => v.categoryId !== null)
      .map((v) => [v.key, v.categoryId!]),
  );
  if (mapped.size === 0) return 0;

  const rows = db
    .select({
      id: transactions.id,
      payee: transactions.payee,
      payeeOverride: transactions.payeeOverride,
      description: transactions.description,
      amountCents: transactions.amountCents,
    })
    .from(transactions)
    .where(and(fillable, ids ? inArray(transactions.id, ids) : undefined))
    .all();

  const byCategory = new Map<number, number[]>();
  for (const r of rows) {
    const c = mapped.get(vendorKey(directionOf(r.amountCents), rowPayee(r)));
    if (c === undefined) continue;
    const list = byCategory.get(c) ?? [];
    list.push(r.id);
    byCategory.set(c, list);
  }
  let changed = 0;
  for (const [categoryId, list] of byCategory) {
    for (let i = 0; i < list.length; i += 500) {
      changed += db
        .update(transactions)
        .set({ categoryId, updatedAt: sql`(unixepoch())` })
        // Re-check emptiness: never overwrite a category set in the meantime.
        .where(and(inArray(transactions.id, list.slice(i, i + 500)), isNull(transactions.categoryId)))
        .run().changes;
    }
  }
  return changed;
}

/** All the uncategorized transactions that share one vendor. */
export interface VendorGroup {
  key: string;
  name: string;
  /** One raw bank description, in case the cleaned name is too terse. */
  sample: string;
  direction: Direction;
  count: number;
  /** Typical amount in cents (absolute). */
  medianCents: number;
  ids: number[];
}

/** Uncategorized vendors, biggest (by count, then money) first. */
export function collectVendorGroups(db: DbLike): VendorGroup[] {
  const rows = db
    .select({
      id: transactions.id,
      payee: transactions.payee,
      payeeOverride: transactions.payeeOverride,
      description: transactions.description,
      amountCents: transactions.amountCents,
    })
    .from(transactions)
    .where(fillable)
    .orderBy(sql`${transactions.posted} desc`, sql`${transactions.id} desc`)
    .all();

  const byKey = new Map<string, Omit<VendorGroup, "medianCents"> & { amounts: number[] }>();
  for (const r of rows) {
    const direction = directionOf(r.amountCents);
    const payee = rowPayee(r);
    const key = vendorKey(direction, payee);
    let g = byKey.get(key);
    if (!g) {
      g = { key, name: vendorName(payee), sample: r.description, direction, count: 0, ids: [], amounts: [] };
      byKey.set(key, g);
    }
    g.count++;
    g.ids.push(r.id);
    g.amounts.push(Math.abs(r.amountCents));
  }
  return [...byKey.values()]
    .map(({ amounts, ...g }) => {
      amounts.sort((a, b) => a - b);
      return { ...g, medianCents: amounts[Math.floor(amounts.length / 2)], total: amounts.reduce((s, a) => s + a, 0) };
    })
    .sort((a, b) => b.count - a.count || b.total - a.total || a.key.localeCompare(b.key))
    .map(({ total: _t, ...g }) => {
      void _t;
      return g;
    });
}

// ── similarity ──────────────────────────────────────────────────────────────

const STOP = new Set(["the", "and", "inc", "llc", "com", "www", "co", "of", "to", "for", "on", "at", "pos", "ach"]);

const tokens = (name: string) =>
  new Set(
    name
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => w.length >= 3 && !STOP.has(w)),
  );

/** 0..1: shared words (Jaccard), or a strong prefix match of the keys ("brokerly" / "brokerlycom"). */
export function vendorSimilarity(a: { key: string; name: string }, b: { key: string; name: string }): number {
  const ka = a.key.slice(a.key.indexOf(":") + 1);
  const kb = b.key.slice(b.key.indexOf(":") + 1);
  if (ka === kb) return 1;
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  const prefix = short.length >= 5 && long.startsWith(short) ? 0.9 : 0;
  const ta = tokens(a.name);
  const tb = tokens(b.name);
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  const union = ta.size + tb.size - shared;
  return Math.max(prefix, union ? shared / union : 0);
}

export interface SimilarVendor {
  name: string;
  categoryName: string;
  score: number;
}

export interface MappedVendor {
  key: string;
  name: string;
  direction: Direction;
  categoryName: string;
}

export function listMappedVendors(db: DbLike): MappedVendor[] {
  return db
    .select({ key: vendorMap.key, name: vendorMap.name, direction: vendorMap.direction, categoryName: categories.name })
    .from(vendorMap)
    .innerJoin(categories, eq(categories.id, vendorMap.categoryId))
    .where(eq(vendorMap.status, "mapped"))
    .all();
}

/** Up to `limit` known vendors (same direction) that look like this one, most similar first. */
export function similarVendors(
  v: { key: string; name: string; direction: Direction },
  known: MappedVendor[],
  limit = 3,
  min = 0.34,
): SimilarVendor[] {
  return known
    .filter((k) => k.direction === v.direction && k.key !== v.key)
    .map((k) => ({ name: k.name, categoryName: k.categoryName, score: vendorSimilarity(v, k) }))
    .filter((s) => s.score >= min)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
}

// ── your own banks ──────────────────────────────────────────────────────────

const PROVIDER_STOP = new Set(
  "bank banks credit card cards manual savings checking cash online account accounts federal union financial national trust company spending debit visa signature rewards the of and with".split(
    " ",
  ),
);

/**
 * Words naming the banks and brokerages where you hold accounts: linked accounts' institution names, and the first
 * word of manual accounts' names ("Northwind HYSA" -> northwind). Used only on the server, to hint that a payee
 * like "Northwind EDI PYMNTS" is probably money moved to your own account. Account names are never sent anywhere.
 */
export function ownProviderWords(db: DbLike): string[] {
  const out = new Set<string>();
  const rows = db
    .select({ orgName: accounts.orgName, name: accounts.name, isManual: accounts.isManual })
    .from(accounts)
    .all();
  for (const r of rows) {
    // The first distinctive word: "Bank of America" -> america, "The Bancorp" -> bancorp, "Northwind HYSA" -> northwind.
    const words = (r.isManual ? r.name : r.orgName).toLowerCase().split(/\s+/);
    const w = words.map((x) => x.replace(/[^a-z]/g, "")).find((x) => x.length >= 4 && !PROVIDER_STOP.has(x));
    if (w) out.add(w);
  }
  return [...out].sort();
}

export const matchesOwnProvider = (key: string, words: string[]) => {
  const k = key.slice(key.indexOf(":") + 1);
  return words.some((w) => k.includes(w));
};
