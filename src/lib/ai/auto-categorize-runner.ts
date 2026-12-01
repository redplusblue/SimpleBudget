import "server-only";
import cron, { type ScheduledTask } from "node-cron";
import { getDb } from "@/db/client";
import type { DbLike } from "@/db/open";
import type { AiTrigger } from "@/db/schema";
import { getEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { getLlmFor, type FeatureLlm } from "@/lib/llm";
import { getAiConfig } from "@/lib/llm/config";
import { isOpenRouter } from "@/lib/llm/models";
import { budgetState, trackRuns } from "@/lib/llm/runs";
import { getNotifyConfig, getNotifyTarget } from "@/lib/notify/config";
import { sendNotification } from "@/lib/notify/send";
import { autoCategorize, pendingVendors } from "./auto-categorize";
import { getAutoCatSettings, recordAutoCatRun, WEEKLY_DAYS } from "./auto-categorize-settings";
import type { AutoCatResult } from "./auto-categorize-types";

const g = globalThis as unknown as { __sbAutoCatRunning?: boolean; __sbAutoCatCron?: ScheduledTask };

export const isAutoCatRunning = () => g.__sbAutoCatRunning === true;

export type AutoCatOutcome =
  | { ran: true; result: AutoCatResult }
  | {
      ran: false;
      reason: "disabled" | "needs_models" | "budget" | "busy" | "schedule" | "nothing" | "error";
      message: string;
    };

export interface AutoCatRunnerDeps {
  /** Tests inject fake clients; the app builds them from Settings -> AI. */
  getLlm?: (db: DbLike, model: string) => FeatureLlm | null;
  fetchImpl?: typeof fetch;
}

const MESSAGES = {
  busy: "A run is already in progress.",
  schedule: "Not due yet.",
  error: "The run failed; see the server log.",
} as const;

const refuse = (reason: keyof typeof MESSAGES): AutoCatOutcome => ({ ran: false, reason, message: MESSAGES[reason] });

async function notifyReview(db: DbLike, n: number, fetchImpl?: typeof fetch) {
  try {
    if (n < 1 || !getNotifyConfig(db).enabled) return;
    const target = getNotifyTarget(db);
    if (!target) return;
    await sendNotification(
      target,
      {
        event: "ai_suggestions",
        title: "Vendors to check",
        message: `${n} vendor${n === 1 ? "" : "s"} couldn't be categorized automatically (the two models disagreed). Open Auto-categorize to pick.`,
      },
      fetchImpl,
    );
  } catch (err) {
    logger.warn({ err }, "auto-categorize alert failed");
  }
}

/**
 * One run. `trigger` "manual" runs whenever asked; "interval" only when the weekly schedule is on and a week has
 * passed. The model step is skipped (with the reason in the result) when AI is off, the two models aren't chosen or
 * the budget is used up; learning and filling from the map still happen. Never throws.
 */
export async function runAutoCategorize(
  db: DbLike,
  trigger: Extract<AiTrigger, "manual" | "interval">,
  now: number,
  timeZone: string,
  deps: AutoCatRunnerDeps = {},
): Promise<AutoCatOutcome> {
  try {
    const s = getAutoCatSettings(db);
    if (trigger === "interval") {
      if (s.schedule !== "weekly") return refuse("schedule");
      if (s.lastRunAt !== null && now - s.lastRunAt < WEEKLY_DAYS * 86_400 - 3600) return refuse("schedule");
    }
    if (g.__sbAutoCatRunning) return refuse("busy");

    // The free part (learn from your history, fill from the map) always runs; the models only when everything is set.
    let skipped: AutoCatResult["modelsSkipped"] = null;
    let pair: [FeatureLlm, FeatureLlm] | null = null;
    if (!s.modelA || !s.modelB || s.modelA === s.modelB) skipped = "needs_models";
    else {
      const pick = deps.getLlm ?? ((d: DbLike, m: string) => getLlmFor(d, "categorize", m));
      let a: FeatureLlm | null = null;
      let b: FeatureLlm | null = null;
      try {
        a = pick(db, s.modelA);
        b = pick(db, s.modelB);
      } catch {
        // A model was removed from the list since it was chosen.
        skipped = "needs_models";
      }
      if (!skipped && (!a || !b)) skipped = "disabled";
      else if (!skipped && budgetState(db, now, timeZone).over) skipped = "budget";
      else if (a && b) pair = [a, b];
    }

    g.__sbAutoCatRunning = true;
    try {
      const subject = `${Math.min(pendingVendors(db).length, s.maxVendorsPerRun)} vendors`;
      const track = (p: FeatureLlm) => ({
        model: p.model,
        llm: trackRuns(db, p.llm, { feature: "categorize", model: p.model, trigger, subject, entry: p.entry }),
      });
      const result = await autoCategorize({
        db,
        models: pair ? [track(pair[0]), track(pair[1])] : null,
        skipped,
        now,
        budgetOk: () => !budgetState(db, now, timeZone).over,
        maxVendors: s.maxVendorsPerRun,
        // Picking a category needs little thought; reasoning models otherwise spend the whole reply budget thinking
        // (GLM flash returned nothing at 5,100 tokens). Only OpenRouter is known to accept this field.
        extraBody: isOpenRouter(getAiConfig(db).baseUrl) ? { reasoning: { effort: "low" } } : undefined,
      });
      recordAutoCatRun(db, now, result);
      if (trigger === "interval") await notifyReview(db, result.review, deps.fetchImpl);
      return { ran: true, result };
    } finally {
      g.__sbAutoCatRunning = false;
    }
  } catch (err) {
    logger.warn({ err }, "auto-categorize failed");
    return refuse("error");
  }
}

/** Daily at 04:30 server time: the weekly schedule checks whether a week has passed. */
export function startAutoCategorizeScheduler(): void {
  if (g.__sbAutoCatCron) return;
  g.__sbAutoCatCron = cron.schedule(
    "30 4 * * *",
    () => {
      void runAutoCategorize(getDb(), "interval", Math.floor(Date.now() / 1000), getEnv().TZ);
    },
    { timezone: getEnv().TZ, noOverlap: true },
  );
}
