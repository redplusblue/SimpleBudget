import "server-only";
import { z } from "zod";
import { isDateString } from "@/lib/finance/dates";
import type { ExtractedRow } from "./history-csv";
import type { LlmClient } from "@/lib/llm/types";

// Add past transactions from a statement you paste in. The text you paste is sent to your AI provider (and nothing
// else is), you review every extracted row, and only then does it go through the normal importer, which previews and
// matches against what's already there. Nothing is written by this module.

export const MAX_STATEMENT_CHARS = 30_000;
export const MAX_EXTRACTED_ROWS = 500;

export const EXTRACT_SYSTEM = `You read the text of a bank or credit-card statement and list its transactions.
Reply with JSON only: an array of objects {"date": "YYYY-MM-DD", "payee": string, "amount": number}.
- amount is in dollars: NEGATIVE for money out (purchases, fees, withdrawals, payments made), POSITIVE for money in (deposits, refunds, interest).
- Credit-card statements usually show purchases as positive numbers: flip the sign so purchases are negative.
- Use the statement's year when dates omit it. Keep payee text short and as printed (no account numbers).
- Skip balances, totals, headings, summaries and anything that is not a single transaction. Never invent rows.`;

const rowSchema = z.object({
  date: z.string(),
  payee: z.string().trim().max(200),
  amount: z.number().finite().min(-1_000_000_000).max(1_000_000_000),
});

export interface Extraction {
  rows: ExtractedRow[];
  /** Entries in the reply that weren't usable (bad date, no amount...). */
  dropped: number;
  truncated: boolean;
}

/** Tolerant of prose or code fences around the JSON; strict about every row. */
export function parseExtraction(text: string): Extraction | null {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const rows: ExtractedRow[] = [];
  let dropped = 0;
  for (const item of raw) {
    const r = rowSchema.safeParse(item);
    if (!r.success || !isDateString(r.data.date) || r.data.amount === 0 || !r.data.payee) {
      dropped++;
      continue;
    }
    rows.push({ date: r.data.date, payee: r.data.payee, amountCents: Math.round(r.data.amount * 100) });
  }
  const truncated = rows.length > MAX_EXTRACTED_ROWS;
  return { rows: rows.slice(0, MAX_EXTRACTED_ROWS), dropped, truncated };
}

export async function extractStatement(
  llm: LlmClient,
  statement: string,
  opts: { year?: number } = {},
): Promise<Extraction | null> {
  const text = statement.slice(0, MAX_STATEMENT_CHARS);
  const answer = await llm.generate({
    system: EXTRACT_SYSTEM,
    user: `${opts.year ? `The statement year is ${opts.year} unless a date says otherwise.\n\n` : ""}Statement text:\n${text}`,
    maxTokens: 16_000,
  });
  return parseExtraction(answer);
}
