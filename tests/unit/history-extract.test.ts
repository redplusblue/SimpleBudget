import { describe, expect, it } from "vitest";
import { extractionToCsv } from "@/lib/ai/history-csv";
import { extractStatement, MAX_EXTRACTED_ROWS, parseExtraction } from "@/lib/ai/history-extract";
import { parseCsv } from "@/lib/export/csv";

describe("parseExtraction", () => {
  it("reads rows from JSON wrapped in prose or fences and converts dollars to cents", () => {
    const out = parseExtraction(
      'Here you go:\n```json\n[{"date":"2026-01-05","payee":"Coffee","amount":-4.5},{"date":"2026-01-06","payee":"Payroll","amount":1200}]\n```',
    );
    expect(out).toEqual({
      rows: [
        { date: "2026-01-05", payee: "Coffee", amountCents: -450 },
        { date: "2026-01-06", payee: "Payroll", amountCents: 120_000 },
      ],
      dropped: 0,
      truncated: false,
    });
  });

  it("drops unusable rows instead of guessing", () => {
    const out = parseExtraction(
      JSON.stringify([
        { date: "2026-02-30", payee: "Bad date", amount: -1 },
        { date: "2026-02-01", payee: "", amount: -1 },
        { date: "2026-02-01", payee: "Zero", amount: 0 },
        { date: "2026-02-01", payee: "Text amount", amount: "12" },
        { date: "2026-02-01", payee: "OK", amount: -1.1 },
      ]),
    );
    expect(out?.rows).toEqual([{ date: "2026-02-01", payee: "OK", amountCents: -110 }]);
    expect(out?.dropped).toBe(4);
  });

  it("rejects non-JSON and caps the row count", () => {
    expect(parseExtraction("no transactions here")).toBeNull();
    expect(parseExtraction("[not json]")).toBeNull();
    const many = Array.from({ length: MAX_EXTRACTED_ROWS + 5 }, (_, i) => ({
      date: "2026-03-01",
      payee: `P${i}`,
      amount: -1,
    }));
    const out = parseExtraction(JSON.stringify(many))!;
    expect(out.rows).toHaveLength(MAX_EXTRACTED_ROWS);
    expect(out.truncated).toBe(true);
  });
});

describe("extractionToCsv / extractStatement", () => {
  it("produces the Date, Payee, Amount CSV the importer reads, defusing formulas", () => {
    const rows = parseCsv(extractionToCsv([{ date: "2026-01-05", payee: "=SUM(A1)", amountCents: -450 }]));
    expect(rows).toEqual([
      ["Date", "Payee", "Amount"],
      ["2026-01-05", "'=SUM(A1)", "-4.50"],
    ]);
  });

  it("sends only the statement text (and year) to the model", async () => {
    let seen = "";
    const llm = {
      generate: async (req: { user: string }) => {
        seen = req.user;
        return '[{"date":"2026-01-05","payee":"X","amount":-1}]';
      },
    };
    const out = await extractStatement(llm as never, "STATEMENT BODY", { year: 2026 });
    expect(out?.rows).toHaveLength(1);
    expect(seen).toContain("STATEMENT BODY");
    expect(seen).toContain("2026");
  });
});
