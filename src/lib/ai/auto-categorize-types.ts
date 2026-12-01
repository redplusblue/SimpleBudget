// Client-safe types and constants for auto-categorize (the page imports these).

export const AUTO_CAT_SCHEDULES = ["manual", "weekly"] as const;
export type AutoCatSchedule = (typeof AUTO_CAT_SCHEDULES)[number];

export interface AutoCatSettings {
  schedule: AutoCatSchedule;
  /** The two models that must agree. Null = not chosen yet (the job can't run without both). */
  modelA: string | null;
  modelB: string | null;
  maxVendorsPerRun: number;
  /** Unix seconds of the last run, or null. */
  lastRunAt: number | null;
}

export interface AutoCatResult {
  /** Vendors the map learned from transactions you (or your rules) categorized. */
  learned: number;
  /** Review items that went away because you categorized that vendor yourself. */
  resolved: number;
  /** Transactions filled from the vendor map, no model needed. */
  filledFromMap: number;
  /** Vendors sent to the models. */
  sent: number;
  /** Vendors both models agreed on (now in the map). */
  agreed: number;
  /** Transactions filled because both models agreed. */
  filledByModels: number;
  /** Vendors the models disagreed on (or weren't sure about): now waiting for you. */
  review: number;
  /** Vendors at least one model didn't answer (an error or a skipped line); asked again next run. */
  unanswered: number;
  /** Vendors still waiting after this run because of the per-run cap or the budget. */
  remaining: number;
  stoppedForBudget: boolean;
  /** Short reasons a model call failed, if any (shown on the page). */
  errors: string[];
  /** Why the model step didn't run (only the free lookup table did), or null when it ran. */
  modelsSkipped: "disabled" | "needs_models" | "budget" | null;
}

export interface ModelAnswer {
  model: string;
  category: string | null;
  confidence: "high" | "medium" | "low" | null;
}

/** One vendor waiting for the owner. */
export interface ReviewItem {
  key: string;
  name: string;
  direction: "expense" | "income";
  sample: string | null;
  answers: ModelAnswer[];
  /** Answer category names resolved to ids that still exist. */
  suggestions: { categoryId: number; name: string; models: string[] }[];
  count: number;
  totalCents: number;
  lastDate: string | null;
}

export interface VendorMapEntry {
  key: string;
  name: string;
  direction: "expense" | "income";
  categoryId: number | null;
  categoryName: string | null;
  status: "mapped" | "review" | "skipped";
  source: "history" | "consensus" | "owner" | null;
  updatedAt: number;
}

export interface AutoCatOverview {
  aiEnabled: boolean;
  models: { id: string; label: string | null }[];
  settings: AutoCatSettings;
  last: (AutoCatResult & { at: number }) | null;
  running: boolean;
  /** Vendors with uncategorized transactions the map doesn't know yet (the next run asks the models about these). */
  pending: number;
  review: ReviewItem[];
  map: VendorMapEntry[];
}
