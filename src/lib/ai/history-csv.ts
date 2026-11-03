import { toCsv } from "@/lib/export/csv";
import { centsToDecimalString } from "@/lib/finance/cents";

// Client-safe: the review step in the import page and the server share this shape.

export interface ExtractedRow {
  date: string;
  payee: string;
  amountCents: number;
}

/** The same shape the importer reads: Date, Payee, Amount (signed, negative = money out). */
export function extractionToCsv(rows: ExtractedRow[]): string {
  return toCsv(
    ["Date", "Payee", "Amount"],
    rows.map((r) => [r.date, r.payee, centsToDecimalString(r.amountCents)]),
  );
}
