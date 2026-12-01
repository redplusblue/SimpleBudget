import { describe, expect, it } from "vitest";
import { seedScenarios } from "@/db/seed-scenarios";
import { listReview } from "@/lib/ai/vendor-review";
import { getAutoCatSettings } from "@/lib/ai/auto-categorize-settings";
import { getPulse } from "@/lib/finance/pulse";
import { addAccount, freshDb } from "../helpers/db";

const NOW = 1_796_000_000;

describe("demo scenarios", () => {
  it("add the showcase data and can be run twice", () => {
    const db = freshDb();
    addAccount(db, "fake-checking", { balanceCents: 500_000 });
    addAccount(db, "fake-credit", { type: "credit", balanceCents: -100_000 });
    addAccount(db, "fake-ira", { type: "investment" });
    seedScenarios(db, NOW);
    const again = seedScenarios(db, NOW);
    expect(again).toMatchObject({ agreed: 2, review: 5 });

    const review = listReview(db, "UTC");
    expect(review.map((r) => r.name)).toContain("CHECK #1042");
    expect(review.every((r) => r.answers.length === 2)).toBe(true);
    expect(getAutoCatSettings(db)).toMatchObject({ schedule: "weekly" });

    const p = getPulse(db, NOW, "UTC");
    expect(p.flow.sentCents).toBe(1_900_00); // $400 + $1,500 to Mom in the last 30 days
    expect(p.flow.movedOutCents).toBe(4_700_00); // brokerage $500 + $3,000, savings app $1,200
    expect(p.runway.counted.map((a) => a.name)).toContain("Brightwave HYSA");
    // With no other history here, the large first-time charges stand out (the demo adds "more often" on top).
    expect(p.anomalies.map((a) => a.title)).toEqual(
      expect.arrayContaining(["$2,400 at CHECK", "$1,280 at LUXE FURNITURE GALLERY"]),
    );
  });
});
