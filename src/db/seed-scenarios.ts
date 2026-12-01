import { and, eq, inArray, like } from "drizzle-orm";
import type { Db } from "./open";
import { accounts, categories, settings, transactions, vendorMap } from "./schema";
import { applyVendorMap, learnFromHistory, putVendor, vendorKey } from "../lib/finance/vendor-map";

// Optional extra fake data (`pnpm db:seed-fake --scenarios`) that shows off what counts as spending, auto-categorize
// and "Where it's going": one-sided moves to your own accounts, money sent to family, share purchases in an IRA,
// out-of-pattern charges, and a vendor map with things both models agreed on and things waiting for you.
// The demo site is built with it; the e2e datasets are not.

const DAY = 86_400;

/** The two example models the demo shows (no requests are ever made with them). */
export const SCENARIO_MODELS = [
  { id: "google/gemini-2.0-flash-001", label: "Gemini Flash" },
  { id: "meta-llama/llama-3.3-70b-instruct", label: "Llama 3.3 70B" },
] as const;

interface Row {
  account: "fake-checking" | "fake-credit" | "fake-ira";
  daysAgo: number;
  dollars: number;
  description: string;
  category?: string;
  payee?: string;
}

export interface ScenarioResult {
  added: number;
  learned: number;
  filledFromMap: number;
  agreed: number;
  review: number;
}

export function seedScenarios(db: Db, now: number): ScenarioResult {
  const cat = new Map(
    db
      .select()
      .from(categories)
      .all()
      .map((c) => [c.name, c.id]),
  );
  const need = (name: string) => {
    const id = cat.get(name);
    if (id === undefined) throw new Error(`The scenarios need a "${name}" category (it is one of the defaults).`);
    return id;
  };

  const rows: Row[] = [];
  // 1. Saving into a brokerage the bank can't see: one side only, so it can never be paired. Filed under Transfer.
  for (let m = 0; m < 6; m++)
    rows.push({
      account: "fake-checking",
      daysAgo: 3 + m * 30,
      dollars: -500,
      description: "NORTHWIND INVEST ACH XFER",
      category: "Transfer",
    });
  rows.push({
    account: "fake-checking",
    daysAgo: 9,
    dollars: -3000,
    description: "TRANSFER TO NORTHWIND INVEST",
    category: "Transfer",
  });
  // ...and a new savings app nobody filed yet: both models agree it's a transfer.
  rows.push({ account: "fake-checking", daysAgo: 12, dollars: -1200, description: "BRIGHTWAVE SAVINGS DEPOSIT" });

  // 2. Money sent to family: its own bucket, not spending.
  for (let m = 0; m < 6; m++)
    rows.push({
      account: "fake-checking",
      daysAgo: 2 + m * 30,
      dollars: -400,
      description: "ZELLE TO MOM",
      category: "Sent to people",
    });
  rows.push({
    account: "fake-checking",
    daysAgo: 16,
    dollars: -1500,
    description: "ZELLE TO MOM CAR REPAIR",
    payee: "Zelle to Mom",
    category: "Sent to people",
  });

  // 3. Buying shares inside the IRA: value moving within net worth, not spending.
  for (let m = 0; m < 4; m++)
    rows.push({ account: "fake-ira", daysAgo: 6 + m * 30, dollars: -1000, description: "BUY VTI 3.6 SH" });

  // 4. Out of pattern in the last 30 days.
  rows.push({
    account: "fake-credit",
    daysAgo: 6,
    dollars: -412.37,
    description: "WHOLE FOODS MARKET",
    category: "Groceries",
  });
  rows.push({ account: "fake-credit", daysAgo: 11, dollars: -1280, description: "LUXE FURNITURE GALLERY" });
  for (let i = 0; i < 18; i++)
    rows.push({
      account: "fake-credit",
      daysAgo: 1 + ((i * 5) % 28),
      dollars: -(14 + ((i * 7) % 19)),
      description: "UBER *TRIP",
      category: "Transport",
    });

  // 5. Vendors the two models disagreed on (uncategorized, waiting for you).
  const review = [
    { description: "CHECK #1042", dollars: -2400, daysAgo: 20, a: ["Rent/Mortgage", "low"], b: ["Other", "medium"] },
    {
      description: "PAYPAL *JSMITHDESIGNS",
      dollars: -85,
      daysAgo: 14,
      a: ["Gifts", "medium"],
      b: ["Shopping", "medium"],
    },
    {
      description: "VENMO PAYMENT ALEX R",
      dollars: -120,
      daysAgo: 8,
      a: ["Sent to people", "medium"],
      b: ["Dining", "low"],
    },
    {
      description: "CITY OF SPRINGFIELD",
      dollars: -65,
      daysAgo: 25,
      a: ["Fees", "medium"],
      b: ["Bills & Utilities", "high"],
    },
    { description: "MKTPL*ACME 7734", dollars: -37.5, daysAgo: 4, a: ["Shopping", "low"], b: ["Other", "low"] },
  ] as const;
  for (const r of review)
    rows.push({ account: "fake-checking", daysAgo: r.daysAgo, dollars: r.dollars, description: r.description });

  let n = 0;
  const values = rows.map((r) => {
    const posted = now - r.daysAgo * DAY - 5 * 3600;
    const amountCents = Math.round(r.dollars * 100);
    return {
      accountId: r.account,
      sfTxnId: `scenario-${++n}`,
      posted,
      amountCents,
      description: r.description,
      payee: r.payee ?? null,
      categoryId: r.category ? need(r.category) : null,
      rawJson: JSON.stringify({
        id: `scenario-${n}`,
        posted,
        amount: (amountCents / 100).toFixed(2),
        description: r.description,
      }),
      importedAt: now,
      updatedAt: now,
    };
  });

  return db.transaction((tx) => {
    tx.delete(transactions).where(like(transactions.sfTxnId, "scenario-%")).run();
    tx.delete(vendorMap).run();
    // A high-yield savings account at an app the bank connection doesn't cover: kept by hand, counted as cash for
    // runway, and the reason the BRIGHTWAVE deposits have no other side.
    tx.delete(accounts).where(eq(accounts.id, "fake-hysa")).run();
    tx.insert(accounts)
      .values({
        id: "fake-hysa",
        orgName: "Manual",
        name: "Brightwave HYSA",
        type: "cash",
        isManual: true,
        balanceCents: 18_000_00,
        balanceDate: now,
        sortOrder: 10,
      })
      .run();
    for (let i = 0; i < values.length; i += 200)
      tx.insert(transactions)
        .values(values.slice(i, i + 200))
        .run();

    // The savings transfers between the two fake accounts are visible on both sides: pair them, as a sync would.
    const sav = tx
      .select({
        id: transactions.id,
        amt: transactions.amountCents,
        posted: transactions.posted,
        acc: transactions.accountId,
      })
      .from(transactions)
      .where(and(like(transactions.description, "ONLINE BANKING TRANSFER%"), eq(transactions.isTransfer, true)))
      .all();
    const ins = new Map(sav.filter((r) => r.acc === "fake-savings").map((r) => [`${r.posted}:${r.amt}`, r.id]));
    for (const o of sav.filter((r) => r.acc === "fake-checking")) {
      const i = ins.get(`${o.posted}:${-o.amt}`);
      if (!i) continue;
      tx.update(transactions).set({ transferPairId: i }).where(eq(transactions.id, o.id)).run();
      tx.update(transactions).set({ transferPairId: o.id }).where(eq(transactions.id, i)).run();
    }

    // The free part of auto-categorize: learn from what is categorized, fill the rest of those vendors.
    const learned = learnFromHistory(tx, now).learned;
    const [ma, mb] = SCENARIO_MODELS.map((m) => m.id);
    const agreed = [
      { description: "BRIGHTWAVE SAVINGS DEPOSIT", category: "Transfer" },
      { description: "LUXE FURNITURE GALLERY", category: "Shopping" },
    ];
    for (const g of agreed) {
      const answers = [
        { model: ma, category: g.category, confidence: "high" },
        { model: mb, category: g.category, confidence: "medium" },
      ];
      putVendor(
        tx,
        {
          key: vendorKey("expense", g.description),
          name: g.description,
          direction: "expense",
          categoryId: need(g.category),
          status: "mapped",
          source: "consensus",
          answersJson: JSON.stringify(answers),
          sample: g.description,
        },
        now - DAY,
      );
    }
    const filledFromMap = applyVendorMap(tx);
    for (const r of review) {
      const answers = [
        { model: ma, category: r.a[0], confidence: r.a[1] },
        { model: mb, category: r.b[0], confidence: r.b[1] },
      ];
      putVendor(
        tx,
        {
          key: vendorKey("expense", r.description),
          name: r.description,
          direction: "expense",
          categoryId: null,
          status: "review",
          source: null,
          answersJson: JSON.stringify(answers),
          sample: r.description,
        },
        now - DAY,
      );
    }

    // AI "on" with two example models so the page shows a configured setup (the demo never sends a request), and the
    // last weekly run's summary.
    const lastRun = {
      learned,
      resolved: 0,
      filledFromMap,
      sent: agreed.length + review.length,
      agreed: agreed.length,
      filledByModels: agreed.length,
      review: review.length,
      unanswered: 0,
      remaining: 0,
      stoppedForBudget: false,
      errors: [],
      modelsSkipped: null,
      at: now - DAY,
    };
    const put = (key: string, value: string) =>
      tx.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run();
    put("ai:enabled", "1");
    put("ai:base_url", "https://openrouter.ai/api/v1");
    put("ai:model", ma);
    put("ai:models", JSON.stringify(SCENARIO_MODELS));
    put("ai:autocat:model_a", ma);
    put("ai:autocat:model_b", mb);
    put("ai:autocat:schedule", "weekly");
    put("ai:autocat:last_run_at", String(now - DAY));
    put("ai:autocat:last_result", JSON.stringify(lastRun));

    const added = tx
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        inArray(
          transactions.sfTxnId,
          values.map((v) => v.sfTxnId),
        ),
      )
      .all().length;
    return { added, learned, filledFromMap, agreed: agreed.length, review: review.length };
  });
}
