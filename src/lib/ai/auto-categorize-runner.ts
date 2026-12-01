import "server-only";
import cron, { type ScheduledTask } from "node-cron";
import { getDb } from "@/db/client";
import type { DbLike } from "@/db/open";
import type { AiTrigger } from "@/db/schema";
import { getEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { getLlmFor, type FeatureLlm } from "@/lib/llm";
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
  disabled: "AI is turned off (Settings -> AI).",
  needs_models: "Choose two different models first.",
  budget: "This month's AI budget is used up.",
  busy: "A run is already in progress.",
  schedule: "Not due yet.",
  nothing: "Nothing to do.",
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
 * One run with the two configured models. `trigger` "manual" runs whenever asked; "interval" only when the weekly
 * schedule is on and a week has passed. Never throws.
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
    if (!s.modelA || !s.modelB || s.modelA === s.modelB) return refuse("needs_models");
    const pick = deps.getLlm ?? ((d: DbLike, m: string) => getLlmFor(d, "categorize", m));
    const a = pick(db, s.modelA);
    const b = pick(db, s.modelB);
    if (!a || !b) return refuse("disabled");
    if (budgetState(db, now, timeZone).over) return refuse("budget");
    if (g.__sbAutoCatRunning) return refuse("busy");

    g.__sbAutoCatRunning = true;
    try {
      const subject = `${Math.min(pendingVendors(db).length, s.maxVendorsPerRun)} vendors`;
      const track = (p: FeatureLlm) => ({
        model: p.model,
        llm: trackRuns(db, p.llm, { feature: "categorize", model: p.model, trigger, subject, entry: p.entry }),
      });
      const result = await autoCategorize({
        db,
        models: [track(a), track(b)],
        now,
        budgetOk: () => !budgetState(db, now, timeZone).over,
        maxVendors: s.maxVendorsPerRun,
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
