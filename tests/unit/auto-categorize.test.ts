import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { aiRuns, categories, transactions, vendorMap } from "@/db/schema";
import {
  agrees,
  autoCategorize,
  buildPrompt,
  parseAnswers,
  type AutoCatDeps,
  type CategoryChoice,
} from "@/lib/ai/auto-categorize";
import { runAutoCategorize } from "@/lib/ai/auto-categorize-runner";
import { getAutoCatSettings, updateAutoCatSettings } from "@/lib/ai/auto-categorize-settings";
import { listReview, setVendorCategory, skipVendor } from "@/lib/ai/vendor-review";
import {
  applyVendorMap,
  learnFromHistory,
  matchesOwnProvider,
  ownProviderWords,
  similarVendors,
  vendorKey,
  vendorName,
} from "@/lib/finance/vendor-map";
import type { FeatureLlm } from "@/lib/llm";
import type { LlmClient } from "@/lib/llm/types";
import type { Db, DbLike } from "@/db/open";
import { addAccount, addTxn, categoryId, freshDb } from "../helpers/db";

const NOW = 1_760_000_000;

/** A fake model: answers every numbered vendor with `pick(name)`. */
function model(pick: (line: string) => [string, "high" | "medium" | "low"]): LlmClient & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async generate(req) {
      prompts.push(req.user);
      const lines = [...req.user.matchAll(/^(\d+)\. (.*)$/gm)];
      return JSON.stringify(
        lines.map((m) => {
          const [category, confidence] = pick(m[2]);
          return { i: Number(m[1]), category, confidence };
        }),
      );
    },
  };
}

const categoryOf = (db: Db, id: number) =>
  db.select({ c: transactions.categoryId }).from(transactions).where(eq(transactions.id, id)).get()!.c;

describe("vendor keys", () => {
  it("ignore reference codes so one person's Zelle payments are one vendor", () => {
    expect(vendorName("Zelle Transfer to Mom Jpm42xqrk7d1")).toBe("Zelle Transfer to Mom");
    expect(vendorKey("expense", "Zelle Transfer to Mom Jpm42xqrk7d1")).toBe(
      vendorKey("expense", "Zelle Transfer to Mom JPM42mw8z3np"),
    );
    expect(vendorName("7-Eleven")).toBe("7-Eleven");
    expect(vendorKey("expense", "Netflix")).not.toBe(vendorKey("income", "Netflix"));
  });

  it("find similar known vendors", () => {
    const known = [
      { key: "expense:brokerly", name: "Brokerly", direction: "expense" as const, categoryName: "Transfer" },
      {
        key: "expense:sunrisebubbletea",
        name: "Sunrise Bubble Tea",
        direction: "expense" as const,
        categoryName: "Snacks",
      },
      { key: "income:brokerly", name: "Brokerly", direction: "income" as const, categoryName: "Income" },
    ];
    expect(similarVendors({ key: "expense:brokerlycom", name: "Brokerly.com", direction: "expense" }, known)).toEqual([
      expect.objectContaining({ name: "Brokerly", categoryName: "Transfer" }),
    ]);
    expect(
      similarVendors({ key: "expense:luckybubbletea", name: "Lucky Bubble Tea", direction: "expense" }, known)[0]
        ?.categoryName,
    ).toBe("Snacks");
    expect(similarVendors({ key: "expense:shell", name: "Shell", direction: "expense" }, known)).toEqual([]);
  });

  it("recognise payees named after the owner's own banks, without credit-card words", () => {
    const db = freshDb();
    addAccount(db, "w", { orgName: "Manual", name: "Northwind HYSA", isManual: true, type: "cash" });
    addAccount(db, "c", { orgName: "Harbor Bank", name: "Store Rewards Visa", type: "credit" });
    const words = ownProviderWords(db);
    expect(words).toEqual(["harbor", "northwind"]);
    expect(matchesOwnProvider(vendorKey("expense", "Northwind EDI PYMNTS"), words)).toBe(true);
    expect(matchesOwnProvider(vendorKey("expense", "Amazon.com"), words)).toBe(false);
    // The first distinctive word of the institution's name, not a filler word.
    addAccount(db, "b", { orgName: "Bank of America", name: "Adv Plus" });
    addAccount(db, "t", { orgName: "The Bancorp", name: "Spending" });
    expect(ownProviderWords(db)).toEqual(["america", "bancorp", "harbor", "northwind"]);
  });
});

describe("the vendor map", () => {
  it("learns from rows you categorized and fills the same vendor later", () => {
    const db = freshDb();
    addAccount(db, "a");
    const dining = categoryId(db, "Dining");
    addTxn(db, "a", { description: "CHIPOTLE 1234", categoryId: dining });
    addTxn(db, "a", { description: "CHIPOTLE 5678", categoryId: dining });
    const later = addTxn(db, "a", { description: "CHIPOTLE 9999" });
    expect(learnFromHistory(db, NOW).learned).toBe(1);
    expect(applyVendorMap(db, [later.id])).toBe(1);
    expect(categoryOf(db, later.id)).toBe(dining);
  });

  it("does not learn a vendor you file in different places", () => {
    const db = freshDb();
    addAccount(db, "a");
    addTxn(db, "a", { description: "AMAZON", categoryId: categoryId(db, "Shopping") });
    addTxn(db, "a", { description: "AMAZON", categoryId: categoryId(db, "Groceries") });
    expect(learnFromHistory(db, NOW).learned).toBe(0);
  });

  it("doesn't fill an archived category", () => {
    const db = freshDb();
    addAccount(db, "a");
    const travel = categoryId(db, "Travel");
    addTxn(db, "a", { description: "HOSTEL", categoryId: travel });
    learnFromHistory(db, NOW);
    db.update(categories).set({ isArchived: true }).where(eq(categories.id, travel)).run();
    const later = addTxn(db, "a", { description: "HOSTEL" });
    expect(applyVendorMap(db, [later.id])).toBe(0);
  });

  it("never overwrites a category, a split or a transfer", () => {
    const db = freshDb();
    addAccount(db, "a");
    const dining = categoryId(db, "Dining");
    addTxn(db, "a", { description: "CAFE", categoryId: dining });
    learnFromHistory(db, NOW);
    const t = addTxn(db, "a", { description: "CAFE", isTransfer: true });
    const u = addTxn(db, "a", { description: "CAFE", categoryId: categoryId(db, "Travel") });
    expect(applyVendorMap(db)).toBe(0);
    expect(categoryOf(db, t.id)).toBeNull();
    expect(categoryOf(db, u.id)).toBe(categoryId(db, "Travel"));
  });
});

describe("changing a vendor on the map", () => {
  it("moves its rows from the old category, but not rows you filed elsewhere", () => {
    const db = freshDb();
    addAccount(db, "a");
    const transfer = categoryId(db, "Transfer");
    const sent = categoryId(db, "Sent to people");
    const gifts = categoryId(db, "Gifts");
    const p = { payee: "Zelle Transfer to Mom Jpm42xqrk7d1", amountCents: -45_000 };
    const r1 = addTxn(db, "a", { ...p, categoryId: transfer });
    const r2 = addTxn(db, "a", { ...p, payee: "Zelle Transfer to Mom JPM42mw8z3np", categoryId: transfer });
    const r3 = addTxn(db, "a", { ...p, categoryId: transfer });
    const r4 = addTxn(db, "a", { ...p, categoryId: transfer });
    const birthday = addTxn(db, "a", { ...p, categoryId: gifts });
    const empty = addTxn(db, "a", { ...p });
    learnFromHistory(db, NOW); // 4 of 5 categorized rows in Transfer: mapped there
    const key = vendorKey("expense", p.payee);
    expect(setVendorCategory(db, key, sent, NOW)).toEqual({ filled: 1, moved: 4 });
    for (const r of [r1, r2, r3, r4, empty]) expect(categoryOf(db, r.id)).toBe(sent);
    expect(categoryOf(db, birthday.id)).toBe(gifts);
    // Yours now: history doesn't take it back.
    learnFromHistory(db, NOW);
    expect(db.select().from(vendorMap).where(eq(vendorMap.key, key)).get()).toMatchObject({
      categoryId: sent,
      source: "owner",
    });
  });
});

describe("parsing and agreement", () => {
  const choices: CategoryChoice[] = [
    { id: 1, name: "Dining", isIncome: false, flow: null },
    { id: 2, name: "Transfer", isIncome: false, flow: "transfer" },
  ];
  it("reads fenced JSON and drops junk", () => {
    const m = parseAnswers(
      '```json\n[{"i":0,"category":"dining","confidence":"high"},{"i":1,"category":"Nope","confidence":"high"},{"i":7,"category":"Dining","confidence":"high"},{"i":0,"category":"Transfer","confidence":"low"}]\n```',
      2,
      choices,
    )!;
    expect([...m.entries()]).toEqual([[0, { categoryId: 1, categoryName: "Dining", confidence: "high" }]]);
    expect(parseAnswers("sorry", 2, choices)).toBeNull();
    // Cut off by the token limit: the complete answers before the cut still count.
    const cut = parseAnswers(
      '```json\n[\n  {"i": 0, "category": "Dining", "confidence": "high"},\n  {"i": 1, "category": "Transfer", "confid',
      2,
      choices,
    )!;
    expect([...cut.keys()]).toEqual([0]);
  });

  it("agrees only on the same category with neither model guessing", () => {
    const hi = { categoryId: 1, categoryName: "Dining", confidence: "high" as const };
    expect(agrees(hi, { ...hi, confidence: "medium" })).toBe(true);
    expect(agrees(hi, { ...hi, confidence: "low" })).toBe(false);
    expect(agrees(hi, { categoryId: 2, categoryName: "Transfer", confidence: "high" })).toBe(false);
    expect(agrees(hi, undefined)).toBe(false);
  });

  it("labels transfer categories and passes hints", () => {
    const p = buildPrompt(
      [
        {
          key: "expense:northwind",
          name: "Northwind",
          sample: "Northwind EDI PYMNTS",
          direction: "expense",
          count: 3,
          medianCents: 100_000,
          ids: [1],
          ownProvider: true,
          similar: [{ name: "Brokerly", categoryName: "Transfer" }],
        },
      ],
      choices,
    );
    expect(p).toContain("- Transfer [transfer]");
    expect(p).toContain("0. Northwind [bank text: Northwind EDI PYMNTS] | out | ~$1,000.00 | 3x");
    expect(p).toContain("own banks");
    expect(p).toContain('similar: "Brokerly" -> Transfer');
  });
});

describe("autoCategorize", () => {
  function setup() {
    const db = freshDb();
    addAccount(db, "a");
    const ids = {
      netflix: addTxn(db, "a", { description: "NETFLIX.COM" }).id,
      check: addTxn(db, "a", { description: "Check payment", amountCents: -950_000 }).id,
      zelle1: addTxn(db, "a", {
        payee: "Zelle Transfer to Mom Jpm42xqrk7d1",
        description: "Zelle payment to Mom",
        amountCents: -45_000,
      }).id,
      zelle2: addTxn(db, "a", {
        payee: "Zelle Transfer to Mom JPM42mw8z3np",
        description: "Zelle payment to Mom",
        amountCents: -45_000,
      }).id,
    };
    return { db, ids };
  }
  const a = () =>
    model((l) =>
      l.startsWith("NETFLIX")
        ? ["Subscriptions", "high"]
        : l.startsWith("Zelle")
          ? ["Sent to people", "high"]
          : ["Rent/Mortgage", "low"],
    );
  const b = () =>
    model((l) =>
      l.startsWith("NETFLIX")
        ? ["Subscriptions", "medium"]
        : l.startsWith("Zelle")
          ? ["Sent to people", "high"]
          : ["Other", "medium"],
    );

  it("applies what both models agree on and asks about the rest", async () => {
    const { db, ids } = setup();
    const r = await autoCategorize({
      db,
      models: [
        { model: "A", llm: a() },
        { model: "B", llm: b() },
      ],
      now: NOW,
      budgetOk: () => true,
      maxVendors: 50,
    });
    expect(r).toMatchObject({ sent: 3, agreed: 2, review: 1, filledByModels: 3, unanswered: 0 });
    expect(categoryOf(db, ids.netflix)).toBe(categoryId(db, "Subscriptions"));
    expect(categoryOf(db, ids.zelle2)).toBe(categoryId(db, "Sent to people"));
    expect(categoryOf(db, ids.check)).toBeNull();

    const review = listReview(db, "UTC");
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({ name: "Check payment", count: 1, totalCents: 950_000 });
    expect(review[0].suggestions.map((s) => s.name)).toEqual(["Rent/Mortgage", "Other"]);

    // The owner answers: the vendor is theirs from now on and its rows are filled.
    expect(setVendorCategory(db, review[0].key, categoryId(db, "Rent/Mortgage"), NOW)).toEqual({ filled: 1, moved: 0 });
    expect(listReview(db, "UTC")).toHaveLength(0);
    const later = addTxn(db, "a", { description: "Check payment", amountCents: -200_000 });
    expect(applyVendorMap(db, [later.id])).toBe(1);
  });

  it("asks nothing the second time and doesn't re-ask skipped vendors", async () => {
    const { db } = setup();
    const ma = a();
    const deps: AutoCatDeps = {
      db,
      models: [
        { model: "A", llm: ma },
        { model: "B", llm: b() },
      ],
      now: NOW,
      budgetOk: () => true,
      maxVendors: 50,
    };
    await autoCategorize(deps);
    skipVendor(db, listReview(db, "UTC")[0].key, NOW);
    const again = await autoCategorize(deps);
    expect(again.sent).toBe(0);
    expect(ma.prompts).toHaveLength(1);
  });

  it("writes nothing for a batch one model fails on", async () => {
    const { db } = setup();
    const broken: LlmClient = { generate: async () => "I can't help with that." };
    const r = await autoCategorize({
      db,
      models: [
        { model: "A", llm: a() },
        { model: "B", llm: broken },
      ],
      now: NOW,
      budgetOk: () => true,
      maxVendors: 50,
    });
    expect(r).toMatchObject({ agreed: 0, review: 0, unanswered: 3 });
    expect(r.errors[0]).toMatch(/^B: /);
    expect(db.select().from(vendorMap).all()).toHaveLength(0);
  });

  it("stops when the budget runs out", async () => {
    const { db } = setup();
    const r = await autoCategorize({
      db,
      models: [
        { model: "A", llm: a() },
        { model: "B", llm: b() },
      ],
      now: NOW,
      budgetOk: () => false,
      maxVendors: 50,
    });
    expect(r).toMatchObject({ sent: 0, stoppedForBudget: true, remaining: 3 });
  });
});

describe("runAutoCategorize", () => {
  const pick =
    (clients: Record<string, LlmClient>) =>
    (_db: DbLike, m: string): FeatureLlm | null =>
      clients[m] ? { llm: clients[m], model: m, entry: undefined } : null;

  it("needs two different models and respects the weekly schedule", async () => {
    const db = freshDb();
    addAccount(db, "a");
    addTxn(db, "a", { description: "NETFLIX.COM" });
    const clients = { A: model(() => ["Subscriptions", "high"]), B: model(() => ["Subscriptions", "high"]) };
    // Without two models only the free part runs.
    expect(await runAutoCategorize(db, "manual", NOW, "UTC", { getLlm: pick(clients) })).toMatchObject({
      ran: true,
      result: { modelsSkipped: "needs_models", sent: 0, remaining: 1 },
    });
    expect(db.select().from(aiRuns).all()).toHaveLength(0);
    // Against OpenRouter (the default server) the models are asked for low reasoning effort.
    let extra: unknown;
    const spy: LlmClient = {
      async generate(req) {
        extra = req.extraBody;
        return clients.A.generate(req);
      },
    };
    updateAutoCatSettings(db, { modelA: "A", modelB: "B" }, () => true);
    await runAutoCategorize(db, "manual", NOW, "UTC", { getLlm: pick({ A: spy, B: clients.B }) });
    expect(extra).toEqual({ reasoning: { effort: "low" } });
    db.delete(vendorMap).run();
    db.update(transactions).set({ categoryId: null }).run();
    db.delete(aiRuns).run();
    expect(() => updateAutoCatSettings(db, { modelA: "A", modelB: "A" }, () => true)).toThrow(/two different/);
    expect(() => updateAutoCatSettings(db, { modelA: "Z" }, () => false)).toThrow(/model list/);
    updateAutoCatSettings(db, { modelA: "A", modelB: "B" }, () => true);

    const first = await runAutoCategorize(db, "interval", NOW + 8 * 86_400, "UTC", { getLlm: pick(clients) });
    expect(first).toMatchObject({ ran: true, result: { agreed: 1 } });
    expect(getAutoCatSettings(db).lastRunAt).toBe(NOW + 8 * 86_400);
    // Both models' calls are recorded under the "categorize" feature.
    expect(
      db
        .select()
        .from(aiRuns)
        .all()
        .map((r) => [r.feature, r.model]),
    ).toEqual([
      ["categorize", "A"],
      ["categorize", "B"],
    ]);
    expect(await runAutoCategorize(db, "interval", NOW + 9 * 86_400, "UTC", { getLlm: pick(clients) })).toMatchObject({
      reason: "schedule",
    });
    const later = await runAutoCategorize(db, "interval", NOW + 15 * 86_400, "UTC", { getLlm: pick(clients) });
    expect(later.ran).toBe(true);
    updateAutoCatSettings(db, { schedule: "manual" }, () => true);
    const off = await runAutoCategorize(db, "interval", NOW + 30 * 86_400, "UTC", { getLlm: pick(clients) });
    expect(off.ran).toBe(false);
    // AI off: the free part still runs, no model is called.
    const free = await runAutoCategorize(db, "manual", NOW + 31 * 86_400, "UTC", { getLlm: () => null });
    expect(free).toMatchObject({ ran: true, result: { modelsSkipped: "disabled" } });
  });
});
