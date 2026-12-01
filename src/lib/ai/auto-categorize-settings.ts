import "server-only";
import { z } from "zod";
import type { DbLike } from "@/db/open";
import { AiConfigError } from "@/lib/llm/config";
import { deleteSetting, getSetting, setSetting } from "@/lib/settings";
import { AUTO_CAT_SCHEDULES, type AutoCatResult, type AutoCatSettings } from "./auto-categorize-types";

const KEYS = {
  schedule: "ai:autocat:schedule",
  modelA: "ai:autocat:model_a",
  modelB: "ai:autocat:model_b",
  maxVendorsPerRun: "ai:autocat:max_vendors",
  lastRunAt: "ai:autocat:last_run_at",
  lastResult: "ai:autocat:last_result",
} as const;

/** Days between background runs on the weekly schedule. */
export const WEEKLY_DAYS = 7;

export function getAutoCatSettings(db: DbLike): AutoCatSettings {
  const schedule = getSetting(db, KEYS.schedule);
  const max = Number(getSetting(db, KEYS.maxVendorsPerRun));
  const last = Number(getSetting(db, KEYS.lastRunAt));
  return {
    schedule: AUTO_CAT_SCHEDULES.find((s) => s === schedule) ?? "weekly",
    modelA: getSetting(db, KEYS.modelA) || null,
    modelB: getSetting(db, KEYS.modelB) || null,
    maxVendorsPerRun: Number.isInteger(max) && max >= 1 && max <= 500 ? max : 150,
    lastRunAt: Number.isFinite(last) && last > 0 ? last : null,
  };
}

const model = z.string().trim().min(1).max(120).nullable();
const patchSchema = z
  .object({
    schedule: z.enum(AUTO_CAT_SCHEDULES),
    modelA: model,
    modelB: model,
    maxVendorsPerRun: z.number().int().min(1).max(500),
  })
  .partial()
  .strict();

export function updateAutoCatSettings(db: DbLike, input: unknown, isAllowed: (id: string) => boolean): AutoCatSettings {
  const patch = patchSchema.parse(input);
  for (const m of [patch.modelA, patch.modelB])
    if (m && !isAllowed(m)) throw new AiConfigError("That model isn't in your model list.");
  const next = { ...getAutoCatSettings(db), ...patch };
  if (next.modelA && next.modelA === next.modelB)
    throw new AiConfigError("Pick two different models: the point is that two independent models agree.");
  db.transaction((tx) => {
    if (patch.schedule !== undefined) setSetting(tx, KEYS.schedule, patch.schedule);
    for (const [k, v] of [
      [KEYS.modelA, patch.modelA],
      [KEYS.modelB, patch.modelB],
    ] as const) {
      if (v === undefined) continue;
      if (v === null) deleteSetting(tx, k);
      else setSetting(tx, k, v);
    }
    if (patch.maxVendorsPerRun !== undefined) setSetting(tx, KEYS.maxVendorsPerRun, String(patch.maxVendorsPerRun));
  });
  return getAutoCatSettings(db);
}

export function recordAutoCatRun(db: DbLike, at: number, result: AutoCatResult): void {
  setSetting(db, KEYS.lastRunAt, String(at));
  setSetting(db, KEYS.lastResult, JSON.stringify({ ...result, at }));
}

export function lastAutoCatResult(db: DbLike): (AutoCatResult & { at: number }) | null {
  try {
    const raw = getSetting(db, KEYS.lastResult);
    return raw ? (JSON.parse(raw) as AutoCatResult & { at: number }) : null;
  } catch {
    return null;
  }
}
