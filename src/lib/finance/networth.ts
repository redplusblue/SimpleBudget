import { and, asc, eq, inArray, isNotNull, lte, min, ne, sql, type AnyColumn } from "drizzle-orm";
import type { DbLike } from "@/db/open";
import { accounts, balanceSnapshots, transactions } from "@/db/schema";
import type { BalancePoint } from "./accounts-overview";
import { convertCents, foreignCurrencies, getRates, scaleFor } from "./currency";
import { addDaysToDate, localDateString } from "./dates";
import { effectiveDateSql } from "./sql";

export const NET_WORTH_RANGES = { "1M": 30, "3M": 90, "6M": 180, "1Y": 365, ALL: null } as const;
export type NetWorthRange = keyof typeof NET_WORTH_RANGES;
export const DEFAULT_NET_WORTH_RANGE: NetWorthRange = "3M";
export const CHANGE_WINDOW_DAYS = 30;

/**
 * `all`: every counted account, using only the balances we recorded (history starts when the app first synced).
 * `history`: only linked bank/card accounts, with their past worked out from transactions, so it reaches back as far
 * as the transactions do. Manual accounts and investments are left out because transactions can't explain them.
 */
export const NET_WORTH_SCOPES = ["all", "history"] as const;
export type NetWorthScope = (typeof NET_WORTH_SCOPES)[number];

export interface NetWorthSummary {
  /** Sum of all counted balances right now (credit cards and loans are negative). */
  totalCents: number;
  assetsCents: number;
  /** Positive number: how much is owed. */
  liabilitiesCents: number;
  accountCount: number;
  changeCents: number | null;
  changePct: number | null;
  /** The date the change is measured from: 30 days ago, or the first day we have data for. */
  baselineDate: string | null;
  baselineKind: "30d" | "first" | null;
  range: NetWorthRange;
  scope: NetWorthScope;
  /** `history` scope: days before this date are estimated from transactions, not recorded balances. */
  estimatedBefore: string | null;
  /** `history` scope: how many counted accounts (manual, investments) are left out. */
  leftOutCount: number;
  /** Accounts in other currencies are included at these rates (1 unit = `rate` dollars; null = no rate set, counted 1 to 1). */
  converted: Array<{ currency: string; rate: number | null }>;
  series: BalancePoint[];
}

const estimateFor = (scope: NetWorthScope, counted: Array<{ id: string; balanceCents: number }>, timeZone: string) =>
  scope === "history"
    ? { timeZone, liveBalances: new Map(counted.map((a) => [a.id, a.balanceCents] as const)) }
    : undefined;

const isFalse = (col: AnyColumn) => sql`${col} = 0`;

/**
 * Accounts counted toward net worth. Hidden accounts are left out along with ones the user excluded:
 * a hidden account disappears from every list, so it shouldn't silently move the total either.
 */
function countedAccounts(db: DbLike, scope: NetWorthScope = "all") {
  const rates = getRates(db);
  const rows = db
    .select({
      id: accounts.id,
      balanceCents: accounts.balanceCents,
      currency: accounts.currency,
      linked: isNotNull(accounts.connectionId),
      type: accounts.type,
    })
    .from(accounts)
    .where(and(isFalse(accounts.excludeFromNetWorth), isFalse(accounts.isHidden)))
    .all();
  const keep = scope === "all" ? rows : rows.filter((a) => a.linked && a.type !== "investment");
  return {
    accounts: keep.map((a) => ({ id: a.id, balanceCents: convertCents(a.balanceCents, a.currency, rates) })),
    leftOut: rows.length - keep.length,
  };
}

interface Snap {
  date: string;
  balance: number;
}

/**
 * Past balances worked out from transactions, for accounts whose recorded history is short. Anchored on the first
 * recorded balance (or on the live balance when there's none yet): the balance at the end of a day is the anchor
 * minus everything that posted after that day. Pending rows are ignored (banks don't count them in the balance).
 * Returns end-of-day points strictly before the anchor day; they only exist on days where something happened,
 * and the series carries each one forward over the quiet days.
 */
export function reconstructBalances(
  db: DbLike,
  ids: string[],
  timeZone: string,
  anchors: Map<string, { date: string; balance: number }>,
): Map<string, Snap[]> {
  const out = new Map<string, Snap[]>();
  if (ids.length === 0) return out;
  const rows = db
    .select({ id: transactions.accountId, at: effectiveDateSql, cents: transactions.amountCents })
    .from(transactions)
    .where(and(inArray(transactions.accountId, ids), eq(transactions.pending, false), ne(transactions.amountCents, 0)))
    .all();
  const perAccount = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const day = localDateString(r.at, timeZone);
    const days = perAccount.get(r.id) ?? new Map<string, number>();
    days.set(day, (days.get(day) ?? 0) + r.cents);
    perAccount.set(r.id, days);
  }
  for (const [id, days] of perAccount) {
    const anchor = anchors.get(id);
    if (!anchor) continue;
    let bal = anchor.balance;
    const points: Snap[] = [];
    let earliest: string | null = null;
    for (const day of [...days.keys()]
      .filter((d) => d <= anchor.date)
      .sort()
      .reverse()) {
      if (day < anchor.date) points.push({ date: day, balance: bal });
      bal -= days.get(day)!;
      earliest = day;
    }
    if (earliest && earliest <= anchor.date) points.push({ date: addDaysToDate(earliest, -1), balance: bal });
    if (points.length) out.set(id, points.reverse());
  }
  return out;
}

/**
 * Daily net worth from `start` to `end` (inclusive local dates). Each account contributes its latest
 * known balance on or before the day (carried forward over gaps), and nothing before its first snapshot,
 * so adding an account mid-history never makes earlier days drop to zero. Days where no account has any
 * data are omitted.
 */
export function netWorthBetween(
  db: DbLike,
  ids: string[],
  start: string,
  end: string,
  estimate?: { timeZone: string; liveBalances: Map<string, number> },
): BalancePoint[] {
  if (ids.length === 0) return [];
  const rows = db
    .select({ id: balanceSnapshots.accountId, date: balanceSnapshots.date, balance: balanceSnapshots.balanceCents })
    .from(balanceSnapshots)
    .where(and(inArray(balanceSnapshots.accountId, ids), lte(balanceSnapshots.date, end)))
    .orderBy(asc(balanceSnapshots.date))
    .all();
  const scale = scaleFor(db, ids); // accounts in other currencies are converted at your rates
  const byAccount = new Map<string, Array<{ date: string; balance: number }>>();
  for (const r of rows) {
    const list = byAccount.get(r.id) ?? [];
    list.push({ date: r.date, balance: scale?.has(r.id) ? Math.round(r.balance * scale.get(r.id)!) : r.balance });
    byAccount.set(r.id, list);
  }

  if (estimate) {
    // Anchor on the first recorded balance, else on today's live one, and fill in what came before.
    const anchors = new Map<string, { date: string; balance: number }>();
    for (const id of ids) {
      const first = byAccount.get(id)?.[0];
      const live = estimate.liveBalances.get(id);
      if (first) anchors.set(id, first);
      else if (live !== undefined) anchors.set(id, { date: end, balance: live });
    }
    for (const [id, past] of reconstructBalances(db, ids, estimate.timeZone, anchors)) {
      byAccount.set(id, [...past, ...(byAccount.get(id) ?? [])]);
    }
  }

  const cursors = [...byAccount.values()].map((list) => ({ list, i: -1, value: undefined as number | undefined }));
  // Fast-forward each account to the last snapshot before the window.
  for (const c of cursors) {
    while (c.i + 1 < c.list.length && c.list[c.i + 1].date < start) c.i++;
    if (c.i >= 0) c.value = c.list[c.i].balance;
  }

  const points: BalancePoint[] = [];
  for (let d = start; d <= end; d = addDaysToDate(d, 1)) {
    let total = 0;
    let any = false;
    for (const c of cursors) {
      while (c.i + 1 < c.list.length && c.list[c.i + 1].date <= d) {
        c.i++;
        c.value = c.list[c.i].balance;
      }
      if (c.value !== undefined) {
        total += c.value;
        any = true;
      }
    }
    if (any) points.push({ date: d, balanceCents: total });
  }
  return points;
}

/** The range's series with today's point replaced by the live balances so it matches the account list. */
export function getNetWorthSeries(
  db: DbLike,
  range: NetWorthRange,
  now: number,
  timeZone: string,
  scope: NetWorthScope = "all",
): BalancePoint[] {
  const counted = countedAccounts(db, scope).accounts;
  const ids = counted.map((a) => a.id);
  const estimate = estimateFor(scope, counted, timeZone);
  const today = localDateString(now, timeZone);
  const days = NET_WORTH_RANGES[range];
  let start: string;
  if (days !== null) start = addDaysToDate(today, -(days - 1));
  else {
    const first = ids.length
      ? db
          .select({ d: min(balanceSnapshots.date) })
          .from(balanceSnapshots)
          .where(inArray(balanceSnapshots.accountId, ids))
          .get()?.d
      : null;
    const earliestTxn =
      estimate && ids.length
        ? db
            .select({ d: min(effectiveDateSql) })
            .from(transactions)
            .where(and(inArray(transactions.accountId, ids), eq(transactions.pending, false)))
            .get()?.d
        : null;
    const txnDay = earliestTxn ? addDaysToDate(localDateString(Number(earliestTxn), timeZone), -1) : null;
    start = [first, txnDay].filter((d): d is string => !!d).sort()[0] ?? today;
  }
  const series = netWorthBetween(db, ids, start, today, estimate);
  const live = counted.reduce((s, a) => s + a.balanceCents, 0);
  if (counted.length === 0) return series;
  const last = series[series.length - 1];
  if (last?.date === today) last.balanceCents = live;
  else series.push({ date: today, balanceCents: live });
  return series;
}

export function getNetWorthSummary(
  db: DbLike,
  range: NetWorthRange,
  now: number,
  timeZone: string,
  scope: NetWorthScope = "all",
): NetWorthSummary {
  const { accounts: counted, leftOut } = countedAccounts(db, scope);
  const estimate = estimateFor(scope, counted, timeZone);
  const totalCents = counted.reduce((s, a) => s + a.balanceCents, 0);
  const assetsCents = counted.reduce((s, a) => s + Math.max(a.balanceCents, 0), 0);
  const liabilitiesCents = counted.reduce((s, a) => s + Math.max(-a.balanceCents, 0), 0);

  const today = localDateString(now, timeZone);
  const baselineTarget = addDaysToDate(today, -CHANGE_WINDOW_DAYS);
  // Always measure against the last 30 days, whatever range the chart shows.
  const recent = netWorthBetween(
    db,
    counted.map((a) => a.id),
    baselineTarget,
    today,
    estimate,
  );
  let changeCents: number | null = null;
  let changePct: number | null = null;
  let baselineDate: string | null = null;
  let baselineKind: NetWorthSummary["baselineKind"] = null;
  if (recent.length >= 2) {
    const base = recent[0];
    changeCents = totalCents - base.balanceCents;
    changePct = base.balanceCents === 0 ? null : changeCents / Math.abs(base.balanceCents);
    baselineDate = base.date;
    baselineKind = base.date === baselineTarget ? "30d" : "first";
  }

  return {
    totalCents,
    assetsCents,
    liabilitiesCents,
    accountCount: counted.length,
    changeCents,
    changePct,
    baselineDate,
    baselineKind,
    range,
    scope,
    estimatedBefore:
      scope === "history" && counted.length
        ? (db
            .select({ d: min(balanceSnapshots.date) })
            .from(balanceSnapshots)
            .where(
              inArray(
                balanceSnapshots.accountId,
                counted.map((a) => a.id),
              ),
            )
            .get()?.d ?? today)
        : null,
    leftOutCount: scope === "history" ? leftOut : 0,
    converted: counted.length === 0 ? [] : foreignCurrencies(db).map((c) => ({ currency: c.currency, rate: c.rate })),
    series: getNetWorthSeries(db, range, now, timeZone, scope),
  };
}
