import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbLike } from "@/db/open";
import { categories, transactions, vendorMap } from "@/db/schema";
import { formatCents } from "@/lib/finance/cents";
import {
  applyVendorMap,
  collectVendorGroups,
  learnFromHistory,
  listMappedVendors,
  matchesOwnProvider,
  ownProviderWords,
  putVendor,
  similarVendors,
  type MappedVendor,
  type VendorGroup,
} from "@/lib/finance/vendor-map";
import { LlmError, type LlmClient } from "@/lib/llm/types";
import type { AutoCatResult, ModelAnswer } from "./auto-categorize-types";

// Two independent models categorize the vendors the lookup table doesn't know yet. When they agree (same category, both
// at least "medium" sure) the vendor goes into the map and its transactions are filled; otherwise it waits for the owner
// with both answers shown. Nothing a model says is applied on its own.

export const AUTO_CAT_BATCH = 40;

/**
 * Room for the reply. Reasoning models spend part of `max_tokens` thinking before they write, so a tight limit cuts
 * the JSON off (seen with GLM and Gemini flash: ~2,000 tokens used, ~500 of them visible).
 */
export const replyTokens = (vendors: number) => Math.min(8000, 2000 + 100 * vendors);
const CONFIDENCES = ["low", "medium", "high"] as const;
type Confidence = (typeof CONFIDENCES)[number];

export interface CategoryChoice {
  id: number;
  name: string;
  isIncome: boolean;
  flow: "transfer" | "sent" | null;
}

export function categoryChoices(db: DbLike): CategoryChoice[] {
  return db
    .select({ id: categories.id, name: categories.name, isIncome: categories.isIncome, flow: categories.flow })
    .from(categories)
    .where(eq(categories.isArchived, false))
    .orderBy(asc(categories.sortOrder), asc(categories.id))
    .all();
}

export const AUTO_CAT_SYSTEM = `You categorize bank transactions for one person's budget. For each numbered vendor choose exactly one category from the list, spelled exactly as written.
- "out" is money leaving the person's accounts, "in" is money arriving. A refund belongs to the category of what was bought.
- Categories marked [transfer] are for the person moving their OWN money: to their savings or another bank, a brokerage or investing app (e.g. Vanguard, Schwab, Betterment), paying their own credit card, "to savings"/"to brokerage". A vendor marked "(name matches one of the person's own banks)" is very likely this.
- Categories marked [sent to people] are money sent to other people: family support, Zelle/Venmo/Cash App to a person. Paying a business through Zelle is not this.
- Categories marked [income] are money earned (salary, interest is fine too).
- "similar:" lists vendors this person already filed; follow them when the vendor is clearly the same kind.
- confidence: "high" only when the vendor clearly belongs there; "medium" when probable; "low" when guessing (e.g. a bare "Check payment"). Never invent a category.
Reply with JSON only, no prose: an array of {"i": <vendor number>, "category": "<name>", "confidence": "high"|"medium"|"low"}.`;

const choiceLabel = (c: CategoryChoice) =>
  `- ${c.name}${c.flow === "transfer" ? " [transfer]" : c.flow === "sent" ? " [sent to people]" : c.isIncome ? " [income]" : ""}`;

export interface PromptVendor extends VendorGroup {
  similar: { name: string; categoryName: string }[];
  ownProvider: boolean;
}

export function buildPrompt(vendors: PromptVendor[], choices: CategoryChoice[]): string {
  const lines = vendors.map((v, i) => {
    const parts = [
      `${i}. ${v.name}`,
      v.sample && v.sample.trim() !== v.name ? ` [bank text: ${v.sample.slice(0, 80)}]` : "",
      ` | ${v.direction === "income" ? "in" : "out"} | ~${formatCents(v.medianCents)} | ${v.count}x`,
      v.ownProvider ? " | (name matches one of the person's own banks)" : "",
      v.similar.length ? ` | similar: ${v.similar.map((s) => `"${s.name}" -> ${s.categoryName}`).join("; ")}` : "",
    ];
    return parts.join("");
  });
  return `Categories:\n${choices.map(choiceLabel).join("\n")}\n\nVendors (number. name | direction | typical amount | how many):\n${lines.join("\n")}`;
}

export interface ParsedAnswer {
  categoryId: number;
  categoryName: string;
  confidence: Confidence;
}

/** Tolerant of code fences and chatter. Unknown categories, out-of-range numbers and repeats are dropped. */
export function parseAnswers(text: string, count: number, choices: CategoryChoice[]): Map<number, ParsedAnswer> | null {
  const byName = new Map(choices.map((c) => [c.name.trim().toLowerCase(), c]));
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  let raw: unknown;
  try {
    raw = start >= 0 && end > start ? JSON.parse(text.slice(start, end + 1)) : null;
  } catch {
    raw = null;
  }
  // A reply cut off by the token limit (reasoning models spend part of it thinking) still holds every complete
  // {"i": …} object before the cut: keep those; the missing vendors are simply unanswered.
  if (!Array.isArray(raw) && start >= 0) {
    const objects: unknown[] = [];
    for (const m of text.slice(start).matchAll(/\{[^{}]*\}/g)) {
      try {
        objects.push(JSON.parse(m[0]));
      } catch {
        // a fragment; skip it
      }
    }
    raw = objects.length ? objects : null;
  }
  if (!Array.isArray(raw)) return null;
  const out = new Map<number, ParsedAnswer>();
  for (const item of raw as Array<Record<string, unknown>>) {
    const i = typeof item?.i === "number" ? item.i : typeof item?.i === "string" ? Number(item.i) : NaN;
    if (!Number.isInteger(i) || i < 0 || i >= count || out.has(i)) continue;
    const choice = typeof item?.category === "string" ? byName.get(item.category.trim().toLowerCase()) : undefined;
    const confidence = CONFIDENCES.find((c) => c === item?.confidence);
    if (!choice || !confidence) continue;
    out.set(i, { categoryId: choice.id, categoryName: choice.name, confidence });
  }
  return out;
}

/** Both answered, same category, neither merely guessing. */
export const agrees = (a: ParsedAnswer | undefined, b: ParsedAnswer | undefined) =>
  !!a && !!b && a.categoryId === b.categoryId && a.confidence !== "low" && b.confidence !== "low";

export interface AutoCatModel {
  model: string;
  llm: LlmClient;
}

export interface AutoCatDeps {
  db: DbLike;
  /** Null runs only the free part (learn from history, fill from the map); `skipped` says why. */
  models: [AutoCatModel, AutoCatModel] | null;
  skipped?: AutoCatResult["modelsSkipped"];
  now: number;
  /** Checked before every batch; false stops the run (the monthly AI budget). */
  budgetOk: () => boolean;
  maxVendors: number;
  batchSize?: number;
  /** Provider-specific request fields (OpenRouter: low reasoning effort). */
  extraBody?: Record<string, unknown>;
}

/** Vendors with uncategorized rows that the map doesn't already know (mapped, waiting for review, or skipped). */
export function pendingVendors(db: DbLike): VendorGroup[] {
  const known = new Set(
    db
      .select({ key: vendorMap.key })
      .from(vendorMap)
      .all()
      .map((v) => v.key),
  );
  return collectVendorGroups(db).filter((g) => !known.has(g.key));
}

const shortError = (e: unknown) => (e instanceof LlmError ? e.message : "The model's reply couldn't be read.");

function fill(db: DbLike, ids: number[], categoryId: number): number {
  let n = 0;
  for (let i = 0; i < ids.length; i += 500)
    n += db
      .update(transactions)
      .set({ categoryId, updatedAt: sql`(unixepoch())` })
      .where(and(inArray(transactions.id, ids.slice(i, i + 500)), isNull(transactions.categoryId)))
      .run().changes;
  return n;
}

/**
 * The whole run: learn from history, fill from the map (free), then ask both models about the rest. Each batch goes
 * to both models at once. A batch one model fails on is left for the next run (nothing is written for it).
 */
export async function autoCategorize(deps: AutoCatDeps): Promise<AutoCatResult> {
  const { db, now } = deps;
  const batchSize = deps.batchSize ?? AUTO_CAT_BATCH;
  const learned = learnFromHistory(db, now);
  const filledFromMap = applyVendorMap(db);
  const result: AutoCatResult = {
    learned: learned.learned,
    resolved: learned.resolved,
    filledFromMap,
    sent: 0,
    agreed: 0,
    filledByModels: 0,
    review: 0,
    unanswered: 0,
    remaining: 0,
    stoppedForBudget: false,
    errors: [],
    modelsSkipped: deps.models ? null : (deps.skipped ?? "needs_models"),
  };

  const pending = pendingVendors(db);
  const choices = categoryChoices(db);
  const models = deps.models;
  if (!models) {
    result.remaining = pending.length;
    return result;
  }
  if (pending.length === 0 || choices.length === 0) return result;

  const known: MappedVendor[] = listMappedVendors(db);
  const providers = ownProviderWords(db);
  const toSend = pending.slice(0, deps.maxVendors);
  result.remaining = pending.length - toSend.length;

  for (let start = 0; start < toSend.length; start += batchSize) {
    if (!deps.budgetOk()) {
      result.stoppedForBudget = true;
      result.remaining += toSend.length - start;
      break;
    }
    const batch: PromptVendor[] = toSend.slice(start, start + batchSize).map((g) => ({
      ...g,
      similar: similarVendors(g, known),
      ownProvider: matchesOwnProvider(g.key, providers),
    }));
    const user = buildPrompt(batch, choices);
    result.sent += batch.length;

    const replies = await Promise.allSettled(
      models.map((m) =>
        m.llm.generate({
          system: AUTO_CAT_SYSTEM,
          user,
          maxTokens: replyTokens(batch.length),
          extraBody: deps.extraBody,
        }),
      ),
    );
    const parsed = replies.map((r, n) => {
      if (r.status === "rejected") {
        result.errors.push(`${models[n].model}: ${shortError(r.reason)}`);
        return null;
      }
      const p = parseAnswers(r.value, batch.length, choices);
      if (!p) result.errors.push(`${models[n].model}: ${shortError(null)}`);
      return p;
    });
    const [a, b] = parsed;
    if (!a || !b) {
      result.unanswered += batch.length;
      continue;
    }

    db.transaction((tx) => {
      batch.forEach((v, i) => {
        const ansA = a.get(i);
        const ansB = b.get(i);
        if (!ansA || !ansB) {
          result.unanswered++;
          return;
        }
        const answers: ModelAnswer[] = [
          { model: models[0].model, category: ansA.categoryName, confidence: ansA.confidence },
          { model: models[1].model, category: ansB.categoryName, confidence: ansB.confidence },
        ];
        const base = {
          key: v.key,
          name: v.name,
          direction: v.direction,
          answersJson: JSON.stringify(answers),
          sample: v.sample,
        };
        if (agrees(ansA, ansB)) {
          putVendor(tx, { ...base, categoryId: ansA.categoryId, status: "mapped", source: "consensus" }, now);
          result.agreed++;
          result.filledByModels += fill(tx, v.ids, ansA.categoryId);
          known.push({ key: v.key, name: v.name, direction: v.direction, categoryName: ansA.categoryName });
        } else {
          putVendor(tx, { ...base, categoryId: null, status: "review", source: null }, now);
          result.review++;
        }
      });
    });
  }
  return result;
}
