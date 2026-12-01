import { and, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { transactions } from "@/db/schema";
import { expenseCondition, incomeCondition, movedOutCondition, sentCondition } from "@/lib/finance/sql";
import { createCategory } from "@/lib/finance/taxonomy-admin";
import { countsAs, fromCountsAs } from "@/lib/finance/taxonomy-schemas";
import type { Db } from "@/db/open";
import { addAccount, addTxn, categoryId, freshDb } from "../helpers/db";

const sum = (db: Db, cond: ReturnType<typeof and>) =>
  db
    .select({ s: sql<number>`coalesce(sum(${transactions.amountCents}), 0)` })
    .from(transactions)
    .where(cond)
    .get()!.s;

describe("what counts as spending", () => {
  it("leaves transfer and sent-to-people categories out of spending and income", () => {
    const db = freshDb();
    addAccount(db, "chk");
    addTxn(db, "chk", { amountCents: -5_000, categoryId: categoryId(db, "Groceries") });
    addTxn(db, "chk", { amountCents: -250_000, categoryId: categoryId(db, "Transfer") });
    addTxn(db, "chk", { amountCents: -45_000, categoryId: categoryId(db, "Sent to people") });
    addTxn(db, "chk", { amountCents: -1_000 }); // uncategorized still counts
    addTxn(db, "chk", { amountCents: 200_000, categoryId: categoryId(db, "Income") });
    addTxn(db, "chk", { amountCents: 150_000, categoryId: categoryId(db, "Transfer") }); // money back from a brokerage

    expect(sum(db, expenseCondition)).toBe(-6_000);
    expect(sum(db, incomeCondition)).toBe(200_000);
    expect(sum(db, sentCondition)).toBe(-45_000);
    expect(sum(db, movedOutCondition)).toBe(-250_000);
  });

  it("ignores activity inside investment accounts", () => {
    const db = freshDb();
    addAccount(db, "ira", { type: "investment" });
    addTxn(db, "ira", { amountCents: -300_000 }); // buying shares
    addTxn(db, "ira", { amountCents: 1_234 }); // a dividend
    expect(sum(db, expenseCondition)).toBe(0);
    expect(sum(db, incomeCondition)).toBe(0);
    expect(sum(db, movedOutCondition)).toBe(0);
  });

  it("keeps paired transfers out of 'moved out' (both sides are visible)", () => {
    const db = freshDb();
    addAccount(db, "chk");
    addAccount(db, "sav", { type: "savings" });
    const a = addTxn(db, "chk", { amountCents: -100_000, isTransfer: true });
    const b = addTxn(db, "sav", { amountCents: 100_000, isTransfer: true, transferPairId: a.id });
    db.update(transactions)
      .set({ transferPairId: b.id })
      .where(sql`${transactions.id} = ${a.id}`)
      .run();
    addTxn(db, "chk", { amountCents: -50_000, isTransfer: true }); // to an account we can't see
    expect(sum(db, movedOutCondition)).toBe(-50_000);
    expect(sum(db, expenseCondition)).toBe(0);
  });

  it("new categories can be created as transfers", () => {
    const db = freshDb();
    addAccount(db, "chk");
    const c = createCategory(db, { name: "Brokerage", color: "#10B981", ...fromCountsAs("transfer") });
    expect(c.flow).toBe("transfer");
    addTxn(db, "chk", { amountCents: -40_000, categoryId: c.id });
    expect(sum(db, expenseCondition)).toBe(0);
  });

  it("maps the form choice both ways", () => {
    for (const v of ["spending", "income", "transfer", "sent"] as const) expect(countsAs(fromCountsAs(v))).toBe(v);
  });
});
