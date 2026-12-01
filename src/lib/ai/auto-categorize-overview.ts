import "server-only";
import type { DbLike } from "@/db/open";
import { getAiConfig } from "@/lib/llm/config";
import { pendingVendors } from "./auto-categorize";
import { isAutoCatRunning } from "./auto-categorize-runner";
import { getAutoCatSettings, lastAutoCatResult } from "./auto-categorize-settings";
import type { AutoCatOverview } from "./auto-categorize-types";
import { listReview, listVendorMap } from "./vendor-review";

/** Everything the Auto-categorize page shows, in one payload. */
export function getAutoCatOverview(db: DbLike, timeZone: string): AutoCatOverview {
  const cfg = getAiConfig(db);
  return {
    aiEnabled: cfg.enabled && !!cfg.baseUrl && !!cfg.model,
    models: cfg.models.map((m) => ({ id: m.id, label: m.label ?? null })),
    settings: getAutoCatSettings(db),
    last: lastAutoCatResult(db),
    running: isAutoCatRunning(),
    pending: pendingVendors(db).length,
    review: listReview(db, timeZone),
    map: listVendorMap(db),
  };
}
