# AI features (optional)

Off by default. The app works the same without them; every failure of the AI path degrades to the normal insights.

## What it does
- **Monthly summary** on the Insights page: 5-8 bullets and 2-3 suggestions for this month, saved until your next sync (`insights_cache`).
- **Ask about your spending**: a chat box. The model sees a compact summary and may call read-only tools (all return formatted, aggregated answers; defined in `src/lib/llm/tools.ts`, computed in `src/lib/llm/analysis.ts`):

  | Tool | Answers |
  | --- | --- |
  | `get_period_report(month \| from+to)` | totals, savings rate, categories vs the previous period, top merchants, weekday pattern |
  | `get_monthly_trend(end_month)` | 12 months of spending/income/net and category-by-month |
  | `get_year_summary(year)` | a year in review: risers, fallers, top merchants, recurring cost |
  | `get_recurring()` | subscriptions and bills, price increases, probably-cancelled |
  | `get_merchant_history(query)` | one merchant's cost month by month |
  | `get_category_totals(month)` | category totals with the previous month |
  | `search_transactions(query, from?, to?)` | ≤ 50 rows of date, normalized payee, amount, category |

## Which servers work
**Anything that speaks the OpenAI chat-completions protocol** (`POST {baseUrl}/chat/completions`, server-sent-event streaming, optional tool calls). That is all the app supports: there is no vendor SDK.

| Server | Server address | API key | Model name |
| --- | --- | --- | --- |
| **OpenRouter** | `https://openrouter.ai/api/v1` (prefilled) | create at openrouter.ai → Keys (`sk-or-…`) | OpenRouter slug, e.g. `anthropic/claude-sonnet-4.5`, `openai/gpt-4o-mini`, `google/gemini-2.0-flash-001`, `meta-llama/llama-3.3-70b-instruct` |
| **Open WebUI** | `http://<host>:<port>/api` (e.g. `http://openwebui:3000/api`) | Open WebUI → Settings → Account → API keys | the model id Open WebUI lists (e.g. `llama3.1:latest`) |
| Ollama | `http://localhost:11434/v1` | none | e.g. `llama3.1` |
| OpenAI | `https://api.openai.com/v1` | `sk-…` | e.g. `gpt-4o-mini` |

The server address is the part *before* `/chat/completions`. If SimpleBudget runs in Docker and the AI server on the host, use `http://host.docker.internal:<port>/…` (add `extra_hosts: ["host.docker.internal:host-gateway"]` to the compose service on Linux) or put both on one Docker network and use the container name.

## Set it up (OpenRouter or Open WebUI)
1. **Settings → AI**.
2. Server address: leave the OpenRouter default or enter your Open WebUI address.
3. Model: required. Paste the model id.
4. API key: paste it (stored encrypted, never shown again; leave empty only if your server needs none).
5. Turn on **Turn on AI features** and **Save**, then **Test connection** (sends a tiny fixed prompt with no financial data).
6. Open **Insights**: *Write summary* and the question box appear.

Tool use needs a model that supports function calling. If the server rejects the `tools` parameter, SimpleBudget retries without it and answers from the summary alone.
Models that insist on `max_completion_tokens` (newer OpenAI models) are handled automatically.

## Privacy: exactly what leaves your server
Assembled in `src/lib/llm/context.ts` from aggregates only:
- category totals (this month, last month, 3-month average), top merchants (name, total, count), month totals,
- the deterministic insights whose ids are on an **allow-list** (spending patterns, price increases, duplicates, …).
Never sent: account numbers/ids, the SimpleFIN access URL, raw bank descriptions, memos, notes, your API key.
**Opt-in** (checkbox "Also share account names and balances"): account names, balances, and the low-balance / credit-utilization insights.
Question tools return normalized payee, date, amount, category for ≤ 50 rows. In development (`NODE_ENV=development`) the exact outgoing payload is logged to the server console; tests assert that no account id or access URL appears in a request.
Remember that with a hosted server (OpenRouter and the model vendor behind it) this aggregated data does leave your network; use a local server (Open WebUI with a local model) if that matters.

## Choosing models
Three layers (Settings → AI):
1. **The model list** ("Models you allow"): a JSON array of `{ "id", "label"?, "inputPerMTok"?, "outputPerMTok"? }` (or plain strings). All models share the one server address and key. Empty = just the "Default model".
2. **A default model per feature** (`rules`, `chat`, `insights`, `trace`, `automations`, `search`, `web`, `history`); unset falls back to the default model.
3. **A per-request choice**: buttons with a model dropdown (Monthly summary, Ask) preselect the feature default; changing it affects only that request. The server rejects any model not in the list (400).

## Costs and the monthly budget
Every model request from the app or `pnpm ai:categorize` writes one row to `ai_runs` (feature, model, trigger, tokens, cost, status; never prompt text). Cost is the provider's figure when it reports one (OpenRouter's `usage.cost`), otherwise estimated from the list's `inputPerMTok`/`outputPerMTok`, otherwise unknown. Costs are stored as integer micro-USD. The client asks for usage with `stream_options.include_usage`; a server that rejects that parameter is retried once without it. Set a **monthly budget** (USD) and every request is refused once the month's recorded cost reaches it; `0` pauses all AI, empty means no cap. Settings → AI shows this month's spend, per-feature totals and the last 20 runs.

## Rule suggestions
The recommended way to let AI categorize: it proposes **rules**, never categories, and you accept or dismiss each one on the **Rules** page. Over time rules cover every merchant and the AI has nothing left to do.
- **What it looks at:** merchants with uncategorized transactions that no enabled rule covers and that were never suggested before (each merchant is asked once; "Ask again" under *Show dismissed* resets that).
- **What is sent:** the cleaned payee name, one bank description, direction, typical amount, how many times it appears, and your category (and, if enabled, tag) names. Nothing else (see Privacy).
- **The rule is decided by code, not the model.** The model picks a category, a confidence and optionally a shorter `contains` text. Code then extends an existing rule if one fits (an enabled "any" rule with only payee conditions and exactly that one category action, including your own) or creates `AI · <Category>`. New rules go last in priority, so yours always win. A `contains` pattern falls back to `payee is …` when it is under 4 characters or would hit transactions you categorized differently.
- **Previews are computed on your server** over all history: "Matches 14 · fills 12", and a warning if some matches already have a different category. Conflicting suggestions are never bulk-accepted.
- **Accepting** writes the rule and (by default) fills existing empty matches once; splits and anything you categorized are untouched. New transactions are handled by the normal rules at sync, for free.
- **When it runs** (Settings → AI → Rule suggestions): only when you press *Find suggestions*, after each sync, or every N days. Background runs need AI on, at least N new merchants waiting (default 5), and monthly budget left; at most `max merchants per run` (default 100) are sent. A finished background run with results sends one "Rule suggestions ready" alert if alerts are on. The sync itself never waits for it or fails because of it.
- **Tag rules** (off by default, same card): existing tags only, for merchants seen at least twice in the last 180 days; rules are named `AI tag · <Tag>`. They run after categories and share the per-run cap and budget.
`pnpm ai:categorize` remains for one-off bulk work.

## Auto-categorize (two models must agree)
The **Auto-categorize** page (`/categorize`) is the hands-off way to get categories. Three layers, cheapest first:
1. **Your rules** (at every sync).
2. **The vendor map** (`vendor_map`, free): a lookup table of vendors -> category. It learns from every vendor whose categorized rows sit at least 80% in one category, and fills uncategorized rows of known vendors at every sync and at the start of each run. This part needs no AI: with AI off or no models chosen, syncs and *Run now* still learn and fill. Vendor keys ignore reference codes, so "Zelle to Mom JPM42xq…" and "…JPM42mw…" are one vendor. You can change or forget any entry: changing one moves that vendor's transactions out of its old category into the new one (rows you filed elsewhere stay), and a vendor you set yourself is never relearned over.
3. **Two models** (Settings on the page: first and second model, from your model list, must differ): every vendor still unknown goes to both in the same batch (40 per request). The prompt lists the categories with their meaning (`[transfer]`, `[sent to people]`, `[income]`), up to three **similar vendors you already filed** ("similar: "Brokerly" -> Transfer"), and a hint when the payee is named after one of your own banks (computed on the server; account names are never sent). If both pick the same category and neither says "low" confidence, the vendor goes into the map and its rows are filled. Otherwise it lands in **Needs you** with both answers as one-tap buttons, any other category, or Skip.
- **When:** weekly by default (a daily 04:30 check runs it once 7 days have passed), or "Only when I press Run now". A background run with vendors to check sends one alert if alerts are on.
- **Reasoning models:** against OpenRouter the request asks for low reasoning effort (`reasoning.effort`), and the reply budget is 2,000 + 100 tokens per vendor (max 8,000): reasoning models spend that budget thinking, and a tight one returned cut-off or empty JSON. Complete answers before a cut are still used.
- **Cost:** both models' requests are recorded as feature `categorize` in the usage card; the run stops at the monthly budget. A batch one model fails on writes nothing and is retried next run.
- **What is sent:** the same as rule suggestions: cleaned vendor name, one raw bank description, direction, typical amount, count, your category names, and names of similar vendors you filed.
- Rule suggestions skip vendors the map already knows, so you are never asked twice.

## Assistant
The **Assistant** page (`/assistant`, three tabs) is the main AI surface. Nothing in it runs until you press a button.
- **Insights:** *Generate* writes 3-5 short cards. Code computes **facts** (the existing insights, merchant growth, subscriptions total, bills due in 7 days, savings rate, targets over, goals, rules coverage, manual accounts not updated); the model only picks and phrases them. A card citing no valid fact is dropped, and each card's link comes from the cited fact, never from model output. With no facts there is no model call.
- **Chat:** saved conversations focused by a **lens**, each with its own instructions and tool subset:

| Lens | Focus | Can propose |
| --- | --- | --- |
| General | anything; all read tools | rule, memory, target |
| Spending | categories, merchants, changes | target, memory |
| Subscriptions | recurring charges, price rises | memory |
| Cash flow | income vs spending, bills, savings rate | memory |
| Accounts | manual accounts, utilization, low balances | memory |
| Goals | progress and pace | memory, target |
| Cleanup | uncategorized, duplicates, rules | rule, memory |

- **Proposals, not writes:** the assistant's only write tools (`propose_rule`, `propose_memory`, `propose_target`) create pending proposals shown as cards with Apply / Dismiss. Applying goes through the normal code (rules, memories, targets). They are never offered to the MCP server, which stays read-only.
- **Memory:** short facts you write or approve (3-300 characters, at most 50, 2,000 characters in total are sent). They are sent with every AI request.
- **What is sent:** the same privacy rules as everywhere else. Facts about accounts and goals are *sensitive*: unless you ticked "share account names and balances" the model gets a redacted wording ("One of your manual accounts hasn't been updated in 84 days"). Memories and your first name (optional, Settings → AI) are included.

### Saving tokens
- **Stable prompt prefix:** the system prompt is `[base rules][lens][tool guide][proposal rules][memories]` and only then today's date and data, so providers that cache prompt prefixes can reuse it.
- **Memory** instead of repeating yourself, **rolling summaries** (past 24 messages everything but the last 12 is folded into one summary), **stats first** (compact computed reports and tools, never raw transaction lists), and **no vector database**: the data is structured and queried exactly.

## Trace and Explain
Every transaction's drawer has a **Trace history** button. It is computed on your server, costs nothing and works with AI off: how many times you've paid this merchant and since when, totals, last 12 months, typical charge and range, where this charge sits (larger than N% of charges here, the largest, the first), whether it repeats and when it is next expected, lasting price changes (a one-off blip isn't one), a 24-month chart, refunds within 60 days after, possible duplicates (same amount within 48 hours), the other side of a transfer, similar merchant names, how the merchant's rows are categorized (split parts counted) and which rule covers it. Merchants are grouped by `merchant_key`; a transaction with no key traces only itself.

With AI on, **Explain with AI** (optional question, model picker) sends the *statistics*, not rows: formatted totals, dates, counts, cadence, price changes, the last 12 months, refunds and duplicates as date and amount, similar merchant *names* and category counts. No ids, account names, raw bank text, notes or memos, and a rule is reduced to "a rule covers this merchant". The model may call merchant history, search or recurring for more, and may propose a rule or memory (shown with Apply / Dismiss). The `get_merchant_trace` tool gives chat and MCP the same model-safe trace.

**Similar names are a heuristic:** one key extends the other (shorter at least 5 characters, e.g. `amazon` / `amazonmktplace`) or the first words match (4+ letters). `amzn` is not recognized as `amazon`; that is a known limit.

## Automations
Settings → Automations: **trigger → action → destination**. This is the only place AI runs without a button press, and only because you created the automation.
- **Triggers:** a preset schedule (every day, week or month at a quarter-hour time; no free-form cron), a matching transaction after a sync (the same conditions as rules; pending rows only if you ask), a category going over its target (once per category per month), or an account balance falling below an amount (at most once a day).
- **Actions:** a message with `{variables}` (`payee`, `amount`, `date`, `category`, `account` for transaction triggers, plus `month_spent`, `month_income`, `today`; anything else stays as literal text), a computed **fact** (free), an **AI insight** (cards from facts) or an **AI prompt** (a read-only conversation, saved as a thread titled "Automation: <name>" you can continue in the Assistant).
- **Destinations:** Discord, ntfy or a webhook, stored encrypted and write-only. Payee and account names are left out of messages unless you tick "Include payee and account names".
- **Cost:** AI actions use the model you pick (default: the "automations" model), are recorded in the usage card, and are **skipped with a reason** ("monthly AI budget reached", "AI is off") rather than failing. Message and fact actions cost nothing.
- Automations never create proposals, so nothing they do changes your data.

## Web research (optional, off)
Off by default and invisible until you turn it on in Settings → AI ("Allow web research"). It needs **OpenRouter** (its web plugin); against any other server the switch is disabled and the API refuses it. Nothing in the app makes a web request while it is off.
- **Two steps, so your data never reaches a search engine.** (1) *Research*: the app asks a **fixed, generic** question built from a template and the optional generic profile (age range, country, household size), e.g. "the median retirement account balance for people aged 30-39 in US". No amounts, merchants, memories, names or accounts are in that request. (2) *Compare*: the results become facts (`benchmark:<topic>`) in the normal insight-card or chat request, which sees your aggregated numbers but makes no web call.
- Where it appears: a **Compare with public data** checkbox next to *Generate* (Assistant → Insights) and in the chat composer, only while the setting is on.
- **Cached for 30 days** per topic and profile (in `insights_cache`), so the same statistic is fetched at most once a month. Research counts toward the monthly budget (feature "web") and is skipped when it is used up.
- **Sources:** links come only from the provider's `url_citation` annotations, only `https:`, with `rel="noopener noreferrer nofollow"`. Insight cards show them as "Source: <title> (<domain>)"; chat answers get a plain-text "Sources:" line. Links in the model's own text are never used.
- Topics per lens: Cash flow (average savings rate, emergency fund), Goals (median retirement balance by age), Spending (average household spending by category), Accounts (average credit utilization).

## Add history from a statement
Settings → Import shows **Add history from a statement (AI)** when AI is on. Paste the text of a statement (for an account you don't link, or an older period); the "history" default model lists the transactions it contains (date, payee, signed amount). **Only the pasted text is sent**, and only when you press the button. You then see every row and can remove any before it goes to the ordinary importer, whose preview shows what would be added and what matches existing transactions; nothing is written until you confirm there, and re-running is safe (matched rows are not duplicated). Rows with bad dates or amounts are dropped, not guessed. Counts toward the monthly budget (feature "history").

## Plain-English transaction search
On Transactions, when AI is on, the sparkles toggle next to the search box lets you type something like "coffee over $5 since March". Only that question, today's date and the **names** of your categories and tags go to the model (the "search" default model; no picker); no transactions, accounts or notes. The reply is validated (unknown category or tag names are dropped and reported, dollars become cents) and applied as ordinary filters, so you can see and edit exactly what was understood. Identical questions are answered from a small in-memory per-day cache.

## Where the code is
| File | Role |
| --- | --- |
| `src/lib/llm/types.ts` | `LlmClient.generate({system, user, history?, tools?, runTool?, onText?})`, `LlmError` |
| `src/lib/llm/openai-compatible.ts` | the only client: SSE streaming, tool loop (≤ 6 rounds), error mapping, `max_tokens` fallback, tool-less retry |
| `src/lib/llm/config.ts` | settings (`ai:*`), encrypted key, validation, `modelFor` / `isAllowedModel` |
| `src/lib/llm/models.ts` | client-safe: `AiFeature`s, model-list schema and parser |
| `src/lib/finance/trace.ts`, `src/lib/ai/trace-model.ts`, `src/lib/ai/trace-explain.ts` | the computed trace, its model-safe form, Explain with AI |
| `src/lib/ai/history-extract.ts`, `src/lib/ai/history-csv.ts` | statement text to reviewable rows (Settings -> Import) |
| `src/lib/ai/web-research.ts`, `src/lib/ai/nl-search.ts` | web benchmarks (generic questions, cached) and plain-English search |
| `src/lib/automations/` | destinations, store and validation (`types.ts`), `run.ts` (build, send, record), `fire.ts` (after-sync, scheduled and manual triggers), `scheduler.ts` (cron timers) |
| `src/lib/ai/` | assistant: `facts.ts`, `lenses.ts`, `memory.ts`, `propose-tools.ts`, `insight-cards.ts`, `assistant.ts` (chat engine); rule suggestions: `rule-suggestions.ts` (the job), `tag-suggestions.ts`, `rule-target.ts` (extend-or-new, previews), `proposals.ts` (store, accept, accept-all), `rule-runner.ts` / `rule-settings.ts` (schedule) |
| `src/lib/llm/runs.ts` | `trackRuns` (writes `ai_runs`), monthly spend, budget check, usage report |
| `src/lib/llm/context.ts` | the allow-listed data the model may see |
| `src/lib/llm/tools.ts` | the tools |
| `src/lib/llm/analysis.ts` | the compact reports the tools, MCP server and export share |
| `src/lib/llm/categorize.ts`, `src/db/ai-categorize.ts` | the bulk categorize job (CLI) |
| `src/lib/finance/vendor-map.ts`, `src/lib/ai/auto-categorize*.ts`, `src/lib/ai/vendor-review.ts` | vendor map, the two-model job, its runner/scheduler and settings, the review list |
| `src/lib/llm/export.ts`, `src/db/ai-export.ts` | the markdown snapshot |
| `src/lib/mcp/server.ts`, `src/db/mcp-server.ts` | the MCP server |
| `src/lib/llm/narrative.ts` | prompts, summary cache (stale after a later sync), question answering |
| `src/app/api/settings/ai*`, `src/app/api/insights/{summary,ask}` | HTTP |
| `src/components/ai/` | settings panel, Insights panel, tiny markdown renderer |
| tests | `tests/unit/llm.test.ts` (fake clients + mocked `fetch`), `tests/e2e/ai.spec.ts` (mock OpenAI-compatible server) |

## Troubleshooting
| Message | Meaning |
| --- | --- |
| "The AI provider rejected the API key." | 401/403: wrong or expired key |
| "…doesn't know that model or URL." | 404: wrong model id or server address (remember the address excludes `/chat/completions`) |
| "…rate limiting requests." | 429: slow down or change model |
| "Couldn't reach the AI provider." | DNS/connection: check the address from *inside* the container |
| 400 with `Unsupported parameter` | a server quirk not yet handled; look at the server's error body and extend `openai-compatible.ts` (add a test) |

## Bulk categorizing (manual, pay-per-run)
`pnpm ai:categorize` asks your configured model to categorize transactions that have **no category** (rules run first at sync time, so this only handles what they missed). It never runs on its own, which is the cost control: nothing happens unless you type the command.

How it keeps the bill small:
- It works **per distinct payee**, not per transaction: 4,000 uncategorized rows from 26 merchants is a single call. Biggest merchants first.
- Defaults cap a run at 200 payees, 40 per call, 5 calls (`--max-payees`, `--batch-size`, `--max-calls`). Whatever is left waits for the next run.
- It prints the plan (payees, calls, estimated input tokens, model, server) and asks `Continue? [y/N]` before sending anything (`--yes` skips the prompt).
- `--model cheap/model-name` overrides the model for this run only; a small model is plenty for this.

```bash
pnpm ai:categorize                      # 1. ask the model; saves ./data/ai-categorize-proposals.json; changes nothing
pnpm ai:categorize --from data/ai-categorize-proposals.json --apply --make-rules   # 2. write them, no second charge
pnpm ai:categorize --apply              # or ask and write in one go
```
- Only answers at or above `--min-confidence` (default `high`; `medium`, `low` also accepted) are written. Model answers naming a category you don't have are dropped, never invented.
- Only **empty** categories are filled; anything you categorized (or split) since the preview is left alone. Transfers and excluded rows are never touched.
- `--make-rules` also creates a rule per merchant (*payee is X and direction is Y → category*, named `AI: X`), so future syncs categorize that merchant for free and you can edit or delete the rule on the Rules page.
- Uses the server address, model and key from **Settings → AI** (the "Turn on AI features" switch is not required for this job). Needs `APP_SECRET` and `DATABASE_PATH` set as for the app.
- Sent to the model: cleaned payee name, one raw bank description for that payee, typical amount, how many, direction, and your category names. Never account ids, notes or memos.

## Making insights easy for any LLM
Three ways to put your numbers in front of a model, from cheapest to most convenient:

1. **`pnpm -s ai:export --out snapshot.md`**: one markdown file (~5k tokens) with this month, a full period report, the 12-month trend, subscriptions and this/last year in review, plus a short analyst prompt. Calls no model; paste or attach it to any chat assistant. Options: `--month YYYY-MM`, `--include-balances`.
2. **The in-app assistant** (above): the model pulls only what it needs through the tools.
3. **MCP server** for Claude Desktop / Claude Code (below).

### Ask from Claude Desktop or Claude Code (MCP)
`pnpm mcp` is a local, **read-only** [MCP](https://modelcontextprotocol.io) server on stdio exposing `get_overview` plus all the tools above. It opens the database read-only, so it cannot change your budget, and it needs no `APP_SECRET`.

Claude Code: `claude mcp add simplebudget -e DATABASE_PATH=/path/to/simplebudget.db -e TZ=America/New_York -- pnpm --dir /path/to/SimpleBudget exec tsx --conditions=react-server src/db/mcp-server.ts`

Claude Desktop (`claude_desktop_config.json`):
```json
{ "mcpServers": { "simplebudget": {
  "command": "pnpm",
  "args": ["--dir", "/path/to/SimpleBudget", "exec", "tsx", "--conditions=react-server", "src/db/mcp-server.ts"],
  "env": { "DATABASE_PATH": "/path/to/simplebudget.db", "TZ": "America/New_York" }
} } }
```
Add `--include-balances` to the args to let it see account names and balances (off by default, like the in-app opt-in). Remember that whatever the tools return is sent to the model behind that client; the same aggregate-only rules as above apply. Use the demo database (`pnpm db:seed-fake --setup`) to try it first.
