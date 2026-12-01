import { describe, expect, it } from "vitest";
import { setRates } from "@/lib/finance/currency";
import { getPulse } from "@/lib/finance/pulse";
import { zonedDayStart, addDaysToDate } from "@/lib/finance/dates";
import type { Db } from "@/db/open";
import { addAccount, addTxn, categoryId, freshDb } from "../helpers/db";

const TODAY = "2026-11-30";
const NOW = zonedDayStart(TODAY, "UTC") + 12 * 3600;
const at = (daysAgo: number) => zonedDayStart(addDaysToDate(TODAY, -daysAgo), "UTC") + 3600;

function spend(db: Db, daysAgo: number, cents: number, description: string, category?: string) {
  return addTxn(db, "chk", {
    posted: at(daysAgo),
    amountCents: -cents,
    description,
    categoryId: category ? categoryId(db, category) : null,
  });
}

/** Seven months of steady life: groceries weekly, coffee a few times a month, a paycheck twice a month. */
function steady() {
  const db = freshDb();
  addAccount(db, "chk", { balanceCents: 500_000, type: "checking" });
  addAccount(db, "hysa", { balanceCents: 1_000_000, type: "cash", isManual: true, name: "Northwind HYSA" });
  addAccount(db, "hsa", { balanceCents: 300_000, type: "cash", isManual: true, name: "Employer HSA" });
  addAccount(db, "card", { balanceCents: -100_000, type: "credit" });
  for (let d = 0; d < 210; d += 7) spend(db, d + 3, 8_000, "TRADER JOES", "Groceries");
  for (let d = 0; d < 210; d += 10) spend(db, d + 2, 500, "BLUE BOTTLE COFFEE", "Dining");
  for (let d = 0; d < 210; d += 15)
    addTxn(db, "chk", {
      posted: at(d + 1),
      amountCents: 250_000,
      description: "PAYROLL",
      categoryId: categoryId(db, "Income"),
    });
  return db;
}

describe("getPulse", () => {
  it("separates spending from money sent and moved, and compares with the usual", () => {
    const db = steady();
    spend(db, 5, 250_000, "Zelle to Mom", "Sent to people");
    spend(db, 6, 240_000, "Northwind EDI PYMNTS", "Transfer");
    const p = getPulse(db, NOW, "UTC");
    expect(p.from).toBe("2026-11-01");
    expect(p.flow.sentCents).toBe(250_000);
    expect(p.flow.movedOutCents).toBe(240_000);
    expect(p.flow.biggestSent[0]).toMatchObject({ cents: 250_000 });
    // 4-5 grocery runs and 3 coffees: nowhere near the Zelle or savings amounts.
    expect(p.flow.spendingCents).toBeLessThan(50_000);
    expect(Math.abs(p.flow.spendingCents - p.flow.typicalSpendingCents)).toBeLessThan(10_000);
    expect(p.flow.incomeCents).toBe(500_000);
    expect(p.enoughHistory).toBe(true);
  });

  it("works out runway from cash minus card debt, leaving tax-advantaged accounts out", () => {
    const db = steady();
    const p = getPulse(db, NOW, "UTC");
    expect(p.runway.counted.map((a) => a.name).sort()).toEqual(["Northwind HYSA", "chk"]);
    expect(p.runway.cashCents).toBe(1_500_000);
    expect(p.runway.cardDebtCents).toBe(100_000);
    expect(p.runway.liquidCents).toBe(1_400_000);
    // Earning far more than spending: no date when the cash runs out.
    expect(p.runway.netPer30).toBeGreaterThan(0);
    expect(p.runway.daysUntilZero).toBeNull();
    expect(p.runway.daysWithoutIncome).toBe(Math.floor(1_400_000 / p.runway.burnPerDay30));
  });

  it("counts accounts in other currencies at your rates", () => {
    const db = freshDb();
    addAccount(db, "eur", { balanceCents: 100_000, type: "savings", currency: "EUR" });
    setRates(db, { EUR: 1.1 });
    expect(getPulse(db, NOW, "UTC").runway.cashCents).toBe(110_000);
  });

  it("gives a date when spending outpaces income", () => {
    const db = freshDb();
    addAccount(db, "chk", { balanceCents: 300_000, type: "checking" });
    for (let d = 0; d < 90; d++) spend(db, d, 10_000, `SHOP ${d % 5}`); // $100 a day, no income
    const p = getPulse(db, NOW, "UTC");
    expect(p.runway.burnPerDay30).toBe(10_000);
    expect(p.runway.daysUntilZero).toBe(30);
    expect(p.runway.zeroDate).toBe("2026-12-30");
    expect(p.enoughHistory).toBe(false);
  });

  it("names the categories you spend more on and the merchant behind it", () => {
    const db = steady();
    spend(db, 4, 30_000, "OUTLET MALL", "Shopping");
    spend(db, 8, 22_000, "OUTLET MALL", "Shopping");
    const p = getPulse(db, NOW, "UTC");
    expect(p.up[0]).toMatchObject({ name: "Shopping", currentCents: 52_000, typicalCents: 0 });
    expect(p.up[0].driver).toMatchObject({ name: "OUTLET MALL", deltaCents: 52_000 });
    expect(p.up[0].href).toContain("category=");
    expect(p.up.find((c) => c.name === "Groceries")).toBeUndefined();
  });

  it("flags charges that don't fit the pattern", () => {
    const db = steady();
    spend(db, 3, 31_200, "TRADER JOES", "Groceries"); // usually $80
    spend(db, 9, 45_000, "BEST BUY"); // never been there, and large for you
    for (let i = 0; i < 9; i++) spend(db, 1 + i * 3, 500, "BLUE BOTTLE COFFEE", "Dining"); // 12 coffees, usually 3
    const kinds = getPulse(db, NOW, "UTC").anomalies.map((a) => [a.kind, a.title]);
    expect(kinds).toContainEqual(["big_for_merchant", "$312 at TRADER JOES"]);
    expect(kinds).toContainEqual(["new_merchant", "$450 at BEST BUY"]);
    expect(kinds.find(([k]) => k === "more_often")?.[1]).toMatch(/^BLUE BOTTLE COFFEE 1\d times in 30 days$/);
  });

  it("is calm with no data", () => {
    const p = getPulse(freshDb(), NOW, "UTC");
    expect(p.flow.spendingCents).toBe(0);
    expect(p.runway.daysWithoutIncome).toBeNull();
    expect(p.up).toEqual([]);
    expect(p.anomalies).toEqual([]);
  });
});
