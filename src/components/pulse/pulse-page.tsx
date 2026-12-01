"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Hourglass, Wand2 } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { EmptyState } from "@/components/empty-state";
import { Money } from "@/components/money";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { fetchJson } from "@/lib/fetch-json";
import type { Anomaly, CategoryChange, FlowItem, Pulse } from "@/lib/finance/pulse-types";
import { cn } from "@/lib/utils";

const KEY = ["pulse"] as const;

const shortDate = (d: string) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const longDate = (d: string) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

function Tile({
  label,
  cents,
  note,
  children,
}: {
  label: string;
  cents: number;
  note?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-2xl border border-border p-3" data-testid="flow-tile">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold">
        <Money cents={cents} hideZeroCents />
      </p>
      {note && <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>}
      {children}
    </div>
  );
}

function Biggest({ items }: { items: FlowItem[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
      {items.map((i, n) => (
        <li key={n} className="flex justify-between gap-2">
          <span className="min-w-0 truncate" data-sensitive>
            {i.name} · {shortDate(i.date)}
          </span>
          <Money cents={i.cents} hideZeroCents />
        </li>
      ))}
    </ul>
  );
}

function FlowCard({ p }: { p: Pulse }) {
  const f = p.flow;
  const diff = f.spendingCents - f.typicalSpendingCents;
  return (
    <section aria-labelledby="flow-heading" className="space-y-3">
      <h2 id="flow-heading" className="text-lg font-semibold">
        Where the money went · since {shortDate(p.from)}
      </h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Tile
          label="Spending"
          cents={f.spendingCents}
          note={
            f.typicalSpendingCents > 0 ? (
              <>
                Usually <Money cents={f.typicalSpendingCents} hideZeroCents /> ·{" "}
                <span className={diff > 0 ? "text-negative" : "text-positive"}>
                  {diff > 0 ? "more" : "less"} by <Money cents={Math.abs(diff)} hideZeroCents />
                </span>
              </>
            ) : undefined
          }
        />
        <Tile label="Sent to people" cents={f.sentCents} note="Not spending; still left your cash.">
          <Biggest items={f.biggestSent} />
        </Tile>
        <Tile label="Moved to your other accounts" cents={f.movedOutCents} note="Savings, brokerage: not spending.">
          <Biggest items={f.biggestMovedOut} />
        </Tile>
        <Tile label="Income" cents={f.incomeCents} />
      </div>
    </section>
  );
}

function RunwayCard({ p }: { p: Pulse }) {
  const r = p.runway;
  const saving = r.netPer30 >= 0;
  return (
    <Card data-testid="runway">
      <CardContent className="space-y-3 p-4">
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-full bg-surface-2">
            <Hourglass className="size-5" />
          </span>
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">How long your cash lasts</h2>
            {r.daysWithoutIncome === null ? (
              <p className="text-sm text-muted-foreground">No spending in the last 30 days to measure a pace from.</p>
            ) : (
              <p className="text-sm">
                At your last-30-day pace (<Money cents={r.burnPerDay30} /> a day, spending plus money sent), your{" "}
                <Money cents={r.liquidCents} hideZeroCents /> lasts{" "}
                <strong className="text-base">
                  {r.daysWithoutIncome.toLocaleString()} day{r.daysWithoutIncome === 1 ? "" : "s"}
                </strong>{" "}
                with no income at all.
              </p>
            )}
          </div>
        </div>
        <p
          className={cn("rounded-xl p-3 text-sm", saving ? "bg-positive/10" : "bg-negative/10")}
          data-testid="runway-verdict"
        >
          {saving ? (
            <>
              With your usual income you&apos;re <strong>adding</strong> about{" "}
              <Money cents={r.netPer30} hideZeroCents /> every 30 days at this pace. Keep spending like this and it
              doesn&apos;t eat into your savings.
            </>
          ) : r.daysUntilZero !== null && r.zeroDate ? (
            <>
              Even with your usual income you&apos;re <strong>drawing down</strong> about{" "}
              <Money cents={-r.netPer30} hideZeroCents /> every 30 days. At this pace your cash runs out in{" "}
              <strong>{r.daysUntilZero.toLocaleString()} days</strong> (around {longDate(r.zeroDate)}).
            </>
          ) : (
            <>
              You&apos;re spending more than you earn (about <Money cents={-r.netPer30} hideZeroCents /> every 30 days)
              and your cash is already at or below what your cards owe.
            </>
          )}
        </p>
        <p className="text-xs text-muted-foreground">
          90-day pace: <Money cents={r.burnPerDay90} /> a day out, <Money cents={r.incomePerDay90} /> a day in. Money
          moved to your own savings or brokerage doesn&apos;t count as spending here.
        </p>
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">What counts as cash</summary>
          <ul className="mt-2 space-y-0.5">
            {r.counted.map((a) => (
              <li key={a.name} className="flex justify-between gap-2">
                <span className="min-w-0 truncate" data-sensitive>
                  {a.name}
                </span>
                <Money cents={a.cents} />
              </li>
            ))}
            {r.cardDebtCents > 0 && (
              <li className="flex justify-between gap-2">
                <span>Credit cards owed</span>
                <Money cents={-r.cardDebtCents} />
              </li>
            )}
          </ul>
          <p className="mt-2">
            Checking, savings and cash accounts (HYSAs included) that aren&apos;t hidden or closed; HSAs and retirement
            accounts are left out. An account typed &quot;Other&quot; isn&apos;t counted: change its type on{" "}
            <Link href="/accounts" className="underline underline-offset-2">
              Accounts
            </Link>
            .
          </p>
        </details>
      </CardContent>
    </Card>
  );
}

function ChangeRow({ c }: { c: CategoryChange }) {
  const up = c.deltaCents > 0;
  const max = Math.max(c.currentCents, c.typicalCents, 1);
  return (
    <li>
      <Link
        href={c.href}
        className="block space-y-1.5 rounded-xl p-2 transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none"
      >
        <div className="flex items-baseline justify-between gap-2">
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <span
              className="size-2.5 shrink-0 rounded-full"
              style={{ background: c.color ?? "var(--muted-foreground)" }}
            />
            <span className="truncate">{c.name}</span>
          </span>
          <span className={cn("shrink-0 text-sm font-medium", up ? "text-negative" : "text-positive")}>
            {up ? "+" : "−"}
            <Money cents={Math.abs(c.deltaCents)} sign="never" hideZeroCents />
          </span>
        </div>
        <div className="space-y-1" aria-hidden>
          <div className="h-2 rounded-full bg-surface-2">
            <div className="h-2 rounded-full bg-foreground/70" style={{ width: `${(c.currentCents / max) * 100}%` }} />
          </div>
          <div className="h-2 rounded-full bg-surface-2">
            <div
              className="h-2 rounded-full bg-muted-foreground/40"
              style={{ width: `${(c.typicalCents / max) * 100}%` }}
            />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          <Money cents={c.currentCents} hideZeroCents /> now · usually <Money cents={c.typicalCents} hideZeroCents />
          {c.driver && (
            <span data-sensitive>
              {" "}
              · mostly {c.driver.name} ({c.driver.deltaCents > 0 ? "+" : "−"}
              <Money cents={Math.abs(c.driver.deltaCents)} sign="never" hideZeroCents />)
            </span>
          )}
        </p>
      </Link>
    </li>
  );
}

function ChangesCard({ p }: { p: Pulse }) {
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <ArrowUpRight className="size-5" /> Spending more on
        </h2>
        <p className="text-xs text-muted-foreground">
          The last 30 days against your usual 30 days (the middle of the six before). Top bar now, bottom bar usual.
        </p>
        {p.up.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="no-up">
            Nothing well above your usual. Nice.
          </p>
        ) : (
          <ul className="space-y-1" data-testid="spending-up">
            {p.up.map((c) => (
              <ChangeRow key={c.categoryId ?? "none"} c={c} />
            ))}
          </ul>
        )}
        {p.down.length > 0 && (
          <>
            <h3 className="flex items-center gap-2 pt-2 text-sm font-semibold">
              <ArrowDownRight className="size-4" /> Spending less on
            </h3>
            <ul className="space-y-1">
              {p.down.map((c) => (
                <ChangeRow key={c.categoryId ?? "none"} c={c} />
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}

const KIND_LABEL: Record<Anomaly["kind"], string> = {
  big_for_merchant: "Bigger than usual",
  new_merchant: "New and large",
  more_often: "More often",
};

function AnomaliesCard({ p }: { p: Pulse }) {
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <AlertTriangle className="size-5" /> Out of pattern
        </h2>
        {p.anomalies.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing unusual in the last 30 days.</p>
        ) : (
          <ul className="space-y-1" data-testid="anomalies">
            {p.anomalies.map((a, i) => (
              <li key={i}>
                <Link
                  href={a.href}
                  className="block rounded-xl p-2 transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none"
                >
                  <p className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-medium">
                    <span className="min-w-0 break-words" data-sensitive>
                      {a.title}
                    </span>
                    <span className="text-xs font-normal text-muted-foreground">
                      {KIND_LABEL[a.kind]} · {shortDate(a.date)}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground" data-sensitive>
                    {a.detail}
                  </p>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export function PulsePage() {
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: KEY,
    queryFn: () => fetchJson<Pulse>("/api/pulse"),
  });

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Where it&apos;s going</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          The last 30 days in plain terms: what was really spending, what you spent more on, what broke your usual
          pattern, and how long your cash lasts at this pace.
        </p>
      </div>
      {isPending ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-28 w-full rounded-2xl" />
          <Skeleton className="h-40 w-full rounded-2xl" />
          <Skeleton className="h-56 w-full rounded-2xl" />
        </div>
      ) : isError || !data ? (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="text-sm">Couldn&apos;t work this out.</p>
            <Button variant="outline" onClick={() => refetch()}>
              Try again
            </Button>
          </CardContent>
        </Card>
      ) : data.flow.spendingCents === 0 && data.flow.incomeCents === 0 && data.runway.counted.length === 0 ? (
        <EmptyState icon={Hourglass} title="No transactions yet. Once your accounts sync, this fills in." />
      ) : (
        <>
          {!data.enoughHistory && (
            <p className="rounded-xl bg-surface-2 p-3 text-sm">
              There&apos;s less than three months of history, so &quot;usual&quot; is rough for now.
            </p>
          )}
          <FlowCard p={data} />
          <RunwayCard p={data} />
          <div className="grid gap-4 lg:grid-cols-2">
            <ChangesCard p={data} />
            <AnomaliesCard p={data} />
          </div>
          <p className="text-sm text-muted-foreground">
            <Wand2 className="mr-1.5 inline size-4 align-text-bottom" aria-hidden /> Numbers look off? Big transfers
            counted as spending usually mean a category needs to count as a transfer (Settings → Categories), or a
            vendor needs a category on{" "}
            <Link href="/categorize" className="underline underline-offset-2">
              Auto-categorize
            </Link>
            .
          </p>
        </>
      )}
    </div>
  );
}
