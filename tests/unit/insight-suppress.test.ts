import { describe, expect, it } from "vitest";
import { getInsights } from "@/lib/insights";
import {
  isSuppressed,
  listSuppressions,
  restoreSuppression,
  suppressInsight,
  suppressionKey,
} from "@/lib/insights/suppress";
import { addAccount, addTxn, freshDb } from "../helpers/db";

describe("suppression keys", () => {
  it("dismiss is the exact id; mute drops the month or widens one-off kinds", () => {
    expect(suppressionKey("category-up:12:2026-10", "dismiss")).toBe("category-up:12:2026-10");
    expect(suppressionKey("category-up:12:2026-10", "mute")).toBe("category-up:12");
    expect(suppressionKey("pace:2026-10", "mute")).toBe("pace");
    expect(suppressionKey("large-txn:812", "mute")).toBe("large-txn");
    expect(suppressionKey("price-increase:netflix", "mute")).toBe("price-increase:netflix");
    expect(suppressionKey("uncategorized", "mute")).toBe("uncategorized");
  });

  it("matches on whole segments only", () => {
    const rules = [{ key: "new-merchant:amazon", mode: "mute" as const }];
    expect(isSuppressed("new-merchant:amazon", rules)).toBe(true);
    expect(isSuppressed("new-merchant:amazonprime", rules)).toBe(false);
    expect(isSuppressed("category-up:12:2026-10", [{ key: "category-up:12", mode: "mute" }])).toBe(true);
    expect(isSuppressed("category-up:120:2026-10", [{ key: "category-up:12", mode: "mute" }])).toBe(false);
    // a dismissed id is only that id
    expect(isSuppressed("category-up:12:2026-11", [{ key: "category-up:12:2026-10", mode: "dismiss" }])).toBe(false);
  });
});

describe("suppressing insights", () => {
  it("hides a dismissed or muted insight from getInsights, and restoring brings it back", () => {
    const db = freshDb();
    addAccount(db, "A");
    const now = 1_790_000_000;
    for (let i = 0; i < 40; i++)
      addTxn(db, "A", { posted: now - 3600 - i, amountCents: -500 - i, description: `THING ${i}` });
    const opts = { now, timeZone: "UTC" };
    const before = getInsights(db, opts).insights;
    expect(before.length).toBeGreaterThan(0);

    const target = before[0];
    suppressInsight(db, { id: target.id, mode: "mute", title: target.title }, now);
    expect(getInsights(db, opts).insights.some((i) => i.id === target.id)).toBe(false);
    expect(listSuppressions(db)).toHaveLength(1);

    const key = listSuppressions(db)[0].key;
    expect(restoreSuppression(db, key)).toBe(true);
    expect(restoreSuppression(db, key)).toBe(false);
    expect(getInsights(db, opts).insights.some((i) => i.id === target.id)).toBe(true);
  });

  it("is idempotent", () => {
    const db = freshDb();
    suppressInsight(db, { id: "pace:2026-10", mode: "dismiss" }, 1);
    suppressInsight(db, { id: "pace:2026-10", mode: "dismiss" }, 2);
    expect(listSuppressions(db)).toHaveLength(1);
  });
});
