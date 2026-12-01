# Clarity plan (done, 2026-12-01): what counts, automatic categories, where the money goes

Owner feedback (2026-12-01): big transactions are transfers but count as spending, so the numbers are hard to read;
tagging by hand defeats the point; wants to see where spending is up, what breaks the usual pattern, and how long the
money lasts at this pace.

On real data, "spending" was several times the day-to-day amount. The gap was (a) the default "Transfer" category,
which the app treated as ordinary spending because only the `is_transfer` flag was excluded; (b) one-sided moves to
accounts SimpleFIN doesn't see (a manual high-yield savings account, a brokerage); (c) share purchases inside
investment accounts; (d) money sent to family.

Decisions: money sent to family is its own bucket, outside spending (still counted for runway); two models
(from different providers) must agree, otherwise ask; the job runs **weekly**, backed by a **vendor lookup table**
the models also use for similar vendors; runway cash = checking, savings, cash and HYSAs (manual included) minus card debt.

## Phase A: what counts
- `categories.flow`: `NULL` (normal) | `transfer` (moving my own money: never spending or income) | `sent`
  (money sent to people: not spending, shown on its own, counted for runway). Category form: one "Counts as" select
  (Spending / Income / Transfer between my accounts / Sent to people).
- `expenseCondition` / `incomeCondition` exclude both flows and every row in an `investment` account (buys, sells and
  dividends move value inside net worth; they are not spending or income). `sentCondition` for the new bucket.
- Migration: a category named Transfer/Transfers becomes `transfer`; existing installs get a "Sent to people" category.

## Phase B: vendor map + two-model auto-categorize
- `vendor_map`: one row per vendor (`expense:`/`income:` + a key that ignores reference codes, so
  "Zelle to Mom JPM42xq…" and "…JPM42mw…" are one vendor). Status `mapped` (with category) | `review` (models
  disagreed, waiting for the owner) | `skipped`. Source `history` (learned from rows the owner categorized),
  `consensus`, `owner`.
- Job (weekly by default, or "Run now"): learn from history -> fill uncategorized rows from the map (free) -> send the
  remaining vendors to two models in parallel, each prompt listing up to 3 similar known vendors -> both agree with at
  least medium confidence -> map + fill; otherwise -> review queue with both answers. Budget-checked, `ai_runs` tracked
  as feature `categorize`. Payees matching the name of one of the owner's own account providers are hinted as
  likely transfers (no account names are sent).
- Every sync fills new rows from the map after rules (free, no model).
- `/categorize` page: "Needs you" (one tap on either model's answer, any category, or skip), the vendor map (change or
  remove), settings (schedule, two models, max vendors per run) and the last run's result.

## Phase C: where it's going (`/pulse`)
- Money flow for the last 30 days: spending, sent to people, moved to savings/investing, income.
- Runway: liquid cash / daily burn (spending + sent, last 30 days, and 90-day for comparison); with income: saving or
  drawing down per month and the date cash runs out at this pace.
- Spending more on: categories in the last 30 days vs the median of the six 30-day windows before, with the merchant
  that moved most.
- Unusual: charges far above that merchant's usual (median/MAD), large first-time merchants, categories well above
  their normal.
