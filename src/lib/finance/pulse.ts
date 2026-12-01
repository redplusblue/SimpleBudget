import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbLike } from "@/db/open";
import { accounts, categories, transactionSplits, transactions } from "@/db/schema";
import { convertCents, getRates } from "./currency";
import { addDaysToDate, localDateString, zonedDayStart } from "./dates";
import { normalizePayee } from "./payee";
import type { Anomaly, CategoryChange, FlowItem, Pulse, Runway } from "./pulse-types";
import {
  effectiveDateSql,
  expenseCondition,
  hasSplitsSql,
  incomeCondition,
  movedOutCondition,
  sentCondition,
} from "./sql";
import { filtersToSearchParams } from "./transaction-params";
import type { TransactionFilters } from "./transaction-types";

// "Where it's going": the last 30 days against your own usual, the money that isn't spending, how long your cash lasts
// at this pace, and the charges that don't fit your pattern. One read of ~13 months of rows; the math is in TypeScript.

export const PULSE_WINDOW = 30;
/** How many earlier 30-day windows make "usual" (their median). */
const PRIOR_WINDOWS = 6;
/** How far back a merchant's history reaches for "unusual for this merchant". */
const HISTORY_DAYS = 365;

/** A category must be at least this much and this far above usual to be "spending more on". */
const MIN_DELTA = 50_00;
const MIN_RATIO = 1.3;

const LIQUID_TYPES = new Set(["checking", "savings", "cash"]);
/** Tax-advantaged accounts typed as cash are not money to live on. */
const NOT_LIQUID_NAME = /\b(hsa|fsa|529|ira|401\s*\(?k\)?|403\s*\(?b\)?)\b/i;

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

interface Line {
  id: number;
  date: string;
  /** Positive cents. */
  cents: number;
  categoryId: number | null;
  merchant: string;
  name: string;
}

const href = (f: TransactionFilters) => {
  const qs = filtersToSearchParams(f).toString();
  return qs ? `/transactions?${qs}` : "/transactions";
};

/** Window index of a date: 0 = the current 30 days, 1 = the 30 before, … (negative = future). */
const windowOf = (date: string, today: string, days: number) => {
  const diff = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
  return diff < 0 ? -1 : Math.floor(diff / days);
};

function expenseLines(db: DbLike, start: number, end: number, timeZone: string): Line[] {
  const window: SQL = and(sql`${effectiveDateSql} >= ${start}`, sql`${effectiveDateSql} < ${end}`)!;
  const rows = db
    .select({
      id: transactions.id,
      at: effectiveDateSql,
      amountCents: transactions.amountCents,
      categoryId: transactions.categoryId,
      merchant: transactions.merchantKey,
      payeeOverride: transactions.payeeOverride,
      payee: transactions.payee,
      description: transactions.description,
      split: sql<number>`${hasSplitsSql}`,
    })
    .from(transactions)
    .where(and(expenseCondition, window))
    .all();

  const splitIds = rows.filter((r) => r.split).map((r) => r.id);
  const parts = new Map<number, { categoryId: number | null; cents: number }[]>();
  for (let i = 0; i < splitIds.length; i += 500) {
    for (const p of db
      .select({
        tid: transactionSplits.transactionId,
        categoryId: transactionSplits.categoryId,
        amountCents: transactionSplits.amountCents,
      })
      .from(transactionSplits)
      .where(inArray(transactionSplits.transactionId, splitIds.slice(i, i + 500)))
      .all()) {
      const list = parts.get(p.tid) ?? [];
      // A part can be a refund (positive) inside a purchase; only money out is spending.
      if (p.amountCents < 0) list.push({ categoryId: p.categoryId, cents: -p.amountCents });
      parts.set(p.tid, list);
    }
  }

  const out: Line[] = [];
  for (const r of rows) {
    const base = {
      id: r.id,
      date: localDateString(r.at, timeZone),
      merchant: r.merchant ?? "unknown",
      name: normalizePayee(r.payeeOverride?.trim() || r.payee?.trim() || r.description) || r.description,
    };
    const ps = r.split ? parts.get(r.id) : undefined;
    if (ps?.length) for (const p of ps) out.push({ ...base, cents: p.cents, categoryId: p.categoryId });
    else out.push({ ...base, cents: -r.amountCents, categoryId: r.categoryId });
  }
  return out;
}

function sumWhere(db: DbLike, cond: SQL, start: number, end: number): number {
  return Math.abs(
    db
      .select({ s: sql<number>`coalesce(sum(${transactions.amountCents}), 0)` })
      .from(transactions)
      .where(and(cond, sql`${effectiveDateSql} >= ${start}`, sql`${effectiveDateSql} < ${end}`))
      .get()?.s ?? 0,
  );
}

function biggest(db: DbLike, cond: SQL, start: number, end: number, timeZone: string, limit = 3): FlowItem[] {
  return db
    .select({
      at: effectiveDateSql,
      amountCents: transactions.amountCents,
      payeeOverride: transactions.payeeOverride,
      payee: transactions.payee,
      description: transactions.description,
    })
    .from(transactions)
    .where(and(cond, sql`${effectiveDateSql} >= ${start}`, sql`${effectiveDateSql} < ${end}`))
    .orderBy(sql`${transactions.amountCents} asc`)
    .limit(limit)
    .all()
    .map((r) => ({
      name: normalizePayee(r.payeeOverride?.trim() || r.payee?.trim() || r.description) || r.description,
      cents: Math.abs(r.amountCents),
      date: localDateString(r.at, timeZone),
    }));
}

function runway(db: DbLike, burnPerDay30: number, burnPerDay90: number, incomePerDay90: number, today: string): Runway {
  const rows = db
    .select({
      name: accounts.name,
      displayName: accounts.displayName,
      type: accounts.type,
      balanceCents: accounts.balanceCents,
      currency: accounts.currency,
    })
    .from(accounts)
    .where(and(eq(accounts.isHidden, false), eq(accounts.isClosed, false)))
    .all();
  const counted: Runway["counted"] = [];
  let cashCents = 0;
  let cardDebtCents = 0;
  const rates = getRates(db);
  for (const a of rows) {
    const name = a.displayName?.trim() || a.name;
    // Accounts in other currencies count at the rates you set (Settings -> Currency), like net worth.
    const cents = convertCents(a.balanceCents, a.currency, rates);
    if (a.type === "credit") {
      if (cents < 0) cardDebtCents += -cents;
    } else if (LIQUID_TYPES.has(a.type) && !NOT_LIQUID_NAME.test(name)) {
      cashCents += cents;
      counted.push({ name, cents });
    }
  }
  counted.sort((x, y) => y.cents - x.cents);
  const liquidCents = cashCents - cardDebtCents;
  const netPerDay = incomePerDay90 - burnPerDay30;
  const daysUntilZero = netPerDay < 0 && liquidCents > 0 ? Math.floor(liquidCents / -netPerDay) : null;
  return {
    liquidCents,
    cashCents,
    cardDebtCents,
    counted,
    burnPerDay30: Math.round(burnPerDay30),
    burnPerDay90: Math.round(burnPerDay90),
    incomePerDay90: Math.round(incomePerDay90),
    daysWithoutIncome: burnPerDay30 > 0 ? Math.max(0, Math.floor(liquidCents / burnPerDay30)) : null,
    netPer30: Math.round(netPerDay * 30),
    daysUntilZero,
    zeroDate: daysUntilZero === null ? null : addDaysToDate(today, daysUntilZero),
  };
}

function categoryChanges(db: DbLike, lines: Line[], today: string, from: string, to: string) {
  type Agg = { windows: number[]; merchants: Map<string, { name: string; windows: number[] }> };
  const byCat = new Map<number | null, Agg>();
  for (const l of lines) {
    const w = windowOf(l.date, today, PULSE_WINDOW);
    if (w < 0 || w > PRIOR_WINDOWS) continue;
    let agg = byCat.get(l.categoryId);
    if (!agg) {
      agg = { windows: Array(PRIOR_WINDOWS + 1).fill(0), merchants: new Map() };
      byCat.set(l.categoryId, agg);
    }
    agg.windows[w] += l.cents;
    let m = agg.merchants.get(l.merchant);
    if (!m) {
      m = { name: l.name, windows: Array(PRIOR_WINDOWS + 1).fill(0) };
      agg.merchants.set(l.merchant, m);
    }
    m.windows[w] += l.cents;
  }
  const cats = new Map(
    db
      .select({ id: categories.id, name: categories.name, color: categories.color })
      .from(categories)
      .all()
      .map((c) => [c.id, c]),
  );
  const changes: CategoryChange[] = [];
  for (const [categoryId, agg] of byCat) {
    const current = agg.windows[0];
    const typical = median(agg.windows.slice(1));
    const delta = current - typical;
    let driver: CategoryChange["driver"] = null;
    for (const m of agg.merchants.values()) {
      const d = m.windows[0] - median(m.windows.slice(1));
      if (!driver || Math.abs(d) > Math.abs(driver.deltaCents)) driver = { name: m.name, deltaCents: d };
    }
    const c = categoryId === null ? undefined : cats.get(categoryId);
    changes.push({
      categoryId,
      name: c?.name ?? "Uncategorized",
      color: c?.color ?? null,
      currentCents: current,
      typicalCents: typical,
      deltaCents: delta,
      driver: driver && Math.sign(driver.deltaCents) === Math.sign(delta) ? driver : null,
      href: href({ from, to, type: "expense", categoryId: categoryId ?? "none" }),
    });
  }
  const up = changes
    .filter((c) => c.deltaCents >= MIN_DELTA && c.currentCents >= c.typicalCents * MIN_RATIO)
    .sort((a, b) => b.deltaCents - a.deltaCents)
    .slice(0, 6);
  const down = changes
    .filter((c) => -c.deltaCents >= MIN_DELTA && c.currentCents * MIN_RATIO <= c.typicalCents)
    .sort((a, b) => a.deltaCents - b.deltaCents)
    .slice(0, 4);
  return { up, down };
}

const fmt = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { maximumFractionDigits: cents >= 100_00 ? 0 : 2, minimumFractionDigits: 0 })}`;

/** Robust spread: median absolute deviation, scaled to be comparable with a standard deviation. */
const mad = (xs: number[], m: number) => median(xs.map((x) => Math.abs(x - m))) * 1.4826;

function anomalies(lines: Line[], today: string, from: string): Anomaly[] {
  const current = lines.filter((l) => l.date >= from);
  const earlier = lines.filter((l) => l.date < from);
  const out: Anomaly[] = [];

  // Your "large" threshold: the 90th percentile of all your charges, at least $100.
  const all = earlier.map((l) => l.cents).sort((a, b) => a - b);
  const p90 = all.length ? all[Math.floor(all.length * 0.9)] : 0;
  const largeForYou = Math.max(100_00, p90);

  const history = new Map<string, number[]>();
  for (const l of earlier) {
    const list = history.get(l.merchant) ?? [];
    list.push(l.cents);
    history.set(l.merchant, list);
  }

  for (const l of current) {
    const past = history.get(l.merchant);
    if (l.merchant === "unknown") continue;
    if (past && past.length >= 4) {
      const m = median(past);
      const spread = mad(past, m);
      if (l.cents >= Math.max(3 * m, m + 4 * spread) && l.cents - m >= 40_00) {
        out.push({
          kind: "big_for_merchant",
          title: `${fmt(l.cents)} at ${l.name}`,
          detail: `Usually about ${fmt(m)} there (${past.length} earlier charges).`,
          cents: l.cents,
          date: l.date,
          href: href({ merchant: l.merchant, merchantName: l.name }),
        });
      }
    } else if (!past && l.cents >= largeForYou) {
      out.push({
        kind: "new_merchant",
        title: `${fmt(l.cents)} at ${l.name}`,
        detail: `First time here in a year, and larger than 9 in 10 of your purchases.`,
        cents: l.cents,
        date: l.date,
        href: href({ merchant: l.merchant, merchantName: l.name }),
      });
    }
  }

  // Going somewhere much more often than usual (rides, delivery, coffee).
  const counts = new Map<string, { name: string; windows: number[]; cents: number[]; last: string }>();
  for (const l of lines) {
    const w = windowOf(l.date, today, PULSE_WINDOW);
    if (w < 0 || w > PRIOR_WINDOWS) continue;
    let c = counts.get(l.merchant);
    if (!c) {
      c = {
        name: l.name,
        windows: Array(PRIOR_WINDOWS + 1).fill(0),
        cents: Array(PRIOR_WINDOWS + 1).fill(0),
        last: l.date,
      };
      counts.set(l.merchant, c);
    }
    c.windows[w]++;
    c.cents[w] += l.cents;
    if (l.date > c.last) c.last = l.date;
  }
  for (const [merchant, c] of counts) {
    if (merchant === "unknown") continue;
    const usual = median(c.windows.slice(1));
    const now = c.windows[0];
    const extra = c.cents[0] - median(c.cents.slice(1));
    if (usual >= 1 && now >= Math.max(2 * usual, usual + 4) && extra >= 30_00) {
      out.push({
        kind: "more_often",
        title: `${c.name} ${now} times in ${PULSE_WINDOW} days`,
        detail: `Usually about ${usual} a month; ${fmt(extra)} more than usual.`,
        cents: extra,
        date: c.last,
        href: href({ merchant, merchantName: c.name, from }),
      });
    }
  }
  return out.sort((a, b) => b.cents - a.cents).slice(0, 8);
}

export function getPulse(db: DbLike, now: number, timeZone: string): Pulse {
  const today = localDateString(now, timeZone);
  const from = addDaysToDate(today, -(PULSE_WINDOW - 1));
  const end = zonedDayStart(addDaysToDate(today, 1), timeZone);
  const start = zonedDayStart(from, timeZone);
  const start90 = zonedDayStart(addDaysToDate(today, -89), timeZone);
  const historyStart = zonedDayStart(addDaysToDate(from, -HISTORY_DAYS), timeZone);

  const lines = expenseLines(db, historyStart, end, timeZone);
  const windows: number[] = Array(PRIOR_WINDOWS + 1).fill(0);
  for (const l of lines) {
    const w = windowOf(l.date, today, PULSE_WINDOW);
    if (w >= 0 && w <= PRIOR_WINDOWS) windows[w] += l.cents;
  }
  const spendingCents = windows[0];
  const sentCents = sumWhere(db, sentCondition, start, end);
  const sent90 = sumWhere(db, sentCondition, start90, end);
  const spend90 = lines.filter((l) => windowOf(l.date, today, 90) === 0).reduce((s, l) => s + l.cents, 0);
  const income90 = sumWhere(db, incomeCondition, start90, end);

  const firstExpense = lines.reduce<string | null>((lo, l) => (lo === null || l.date < lo ? l.date : lo), null);
  const enoughHistory = firstExpense !== null && firstExpense < addDaysToDate(from, -PULSE_WINDOW * 2);
  // With less than 90 days of history, average over what there is (but at least 30 days).
  const days90 = firstExpense ? Math.max(PULSE_WINDOW, Math.min(90, windowOf(firstExpense, today, 1) + 1)) : 90;

  const { up, down } = categoryChanges(
    db,
    lines.filter((l) => l.date >= addDaysToDate(from, -PULSE_WINDOW * PRIOR_WINDOWS)),
    today,
    from,
    today,
  );

  return {
    today,
    windowDays: PULSE_WINDOW,
    from,
    flow: {
      spendingCents,
      typicalSpendingCents: median(windows.slice(1)),
      sentCents,
      movedOutCents: sumWhere(db, movedOutCondition, start, end),
      incomeCents: sumWhere(db, incomeCondition, start, end),
      biggestSent: biggest(db, sentCondition, start, end, timeZone),
      biggestMovedOut: biggest(db, movedOutCondition, start, end, timeZone),
    },
    runway: runway(
      db,
      (spendingCents + sentCents) / PULSE_WINDOW,
      (spend90 + sent90) / days90,
      income90 / days90,
      today,
    ),
    up,
    down,
    anomalies: anomalies(lines, today, from),
    enoughHistory,
  };
}
