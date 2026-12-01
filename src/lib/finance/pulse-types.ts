// Client-safe shapes for the "Where it's going" page (`src/lib/finance/pulse.ts`).

export interface FlowItem {
  name: string;
  cents: number;
  date: string;
}

export interface MoneyFlow {
  /** Positive cents over the window. */
  spendingCents: number;
  /** The median of the six windows before, for comparison. */
  typicalSpendingCents: number;
  sentCents: number;
  movedOutCents: number;
  incomeCents: number;
  /** The largest single items in the two non-spending buckets, so the big numbers are explained. */
  biggestSent: FlowItem[];
  biggestMovedOut: FlowItem[];
}

export interface Runway {
  /** Checking, savings and cash accounts (HYSAs included), not hidden or closed, minus credit card debt. */
  liquidCents: number;
  cashCents: number;
  cardDebtCents: number;
  counted: { name: string; cents: number }[];
  /** Spending + sent to people per day: the last 30 days and the last 90. */
  burnPerDay30: number;
  burnPerDay90: number;
  /** Income per day over the last 90 days (paychecks are lumpy, so the longer window). */
  incomePerDay90: number;
  /** How long the liquid cash lasts with no income at all, at the last-30-day pace. Null with no spending. */
  daysWithoutIncome: number | null;
  /** (income - burn) per 30 days at the current pace; negative = drawing down. */
  netPer30: number;
  /** When drawing down: days until liquid cash reaches zero at this pace, and that date. */
  daysUntilZero: number | null;
  zeroDate: string | null;
}

export interface CategoryChange {
  categoryId: number | null;
  name: string;
  color: string | null;
  currentCents: number;
  typicalCents: number;
  deltaCents: number;
  /** The merchant whose change explains most of it. */
  driver: { name: string; deltaCents: number } | null;
  /** The category's spending in the window. */
  href: string;
}

export type AnomalyKind = "big_for_merchant" | "new_merchant" | "more_often";

export interface Anomaly {
  kind: AnomalyKind;
  title: string;
  detail: string;
  /** The money this is about (the charge, or the extra spent). */
  cents: number;
  date: string;
  /** Opens the transactions behind it. */
  href: string;
}

export interface Pulse {
  today: string;
  windowDays: number;
  /** First day of the window (inclusive). */
  from: string;
  flow: MoneyFlow;
  runway: Runway;
  /** Categories well above their usual, biggest increase first. */
  up: CategoryChange[];
  /** Categories well below their usual. */
  down: CategoryChange[];
  anomalies: Anomaly[];
  /** False when there are fewer than ~2 months of history: the "usual" numbers are rough. */
  enoughHistory: boolean;
}
