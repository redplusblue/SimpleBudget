import { and, eq, sql, type SQL } from "drizzle-orm";
import { transactions } from "@/db/schema";

/**
 * The date a transaction "belongs" to. Pending items have no posted date (it's 0), so they use the
 * purchase date, falling back to when we first saw them.
 */
export const effectiveDateSql = sql<number>`CASE WHEN ${transactions.pending} = 1 THEN COALESCE(${transactions.transactedAt}, ${transactions.importedAt}) ELSE ${transactions.posted} END`;

/**
 * Activity inside an investment account (buying and selling shares, dividends, interest) moves value around within
 * net worth: it is neither spending nor income.
 */
const notInvestmentSql: SQL = sql`(select acc.type from accounts acc where acc.id = ${transactions.accountId}) IS NOT 'investment'`;

/** The category's `flow` (`transfer` / `sent`), or NULL for an ordinary or missing category. */
const categoryFlowSql: SQL = sql`(select cat.flow from categories cat where cat.id = ${transactions.categoryId})`;

/**
 * Expense = money out, not a transfer, not excluded from stats, not filed under an income, transfer or
 * "sent to people" category, and not inside an investment account.
 * Credit card payments are transfers, so purchases count once, when they happen.
 */
export const expenseCondition: SQL = and(
  sql`${transactions.amountCents} < 0`,
  eq(transactions.isTransfer, false),
  eq(transactions.isExcluded, false),
  sql`coalesce((select cat.is_income = 0 and cat.flow is null from categories cat where cat.id = ${transactions.categoryId}), 1) = 1`,
  notInvestmentSql,
)!;

/** Income = money in, not a transfer, not excluded from stats, not in a transfer/"sent" category or investment account. */
export const incomeCondition: SQL = and(
  sql`${transactions.amountCents} > 0`,
  eq(transactions.isTransfer, false),
  eq(transactions.isExcluded, false),
  sql`${categoryFlowSql} IS NULL`,
  notInvestmentSql,
)!;

/** Money sent to people (family support, gifts by Zelle): out, filed under a `sent` category. Not spending. */
export const sentCondition: SQL = and(
  sql`${transactions.amountCents} < 0`,
  eq(transactions.isTransfer, false),
  eq(transactions.isExcluded, false),
  sql`${categoryFlowSql} = 'sent'`,
)!;

/**
 * Money moved out to the owner's own accounts that the app can't see the other side of (savings at another bank, a
 * brokerage): flagged as a transfer or filed under a `transfer` category, with no paired row, outside investment
 * accounts. Paired transfers (a card payment, checking to a linked savings) stay inside the visible accounts.
 */
export const movedOutCondition: SQL = and(
  sql`${transactions.amountCents} < 0`,
  eq(transactions.isExcluded, false),
  sql`${transactions.transferPairId} IS NULL`,
  sql`(${transactions.isTransfer} = 1 OR ${categoryFlowSql} = 'transfer')`,
  notInvestmentSql,
)!;

/** A transfer: flagged as one (paired or by a rule), or filed under a category that counts as a transfer. */
export const transferCondition: SQL = sql`(${transactions.isTransfer} = 1 OR ${categoryFlowSql} = 'transfer')`;

/** True when the transaction has been split across categories (its own category is then empty). */
export const hasSplitsSql: SQL = sql`EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.transaction_id = ${transactions.id})`;
export const noSplitsSql: SQL = sql`NOT EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.transaction_id = ${transactions.id})`;
