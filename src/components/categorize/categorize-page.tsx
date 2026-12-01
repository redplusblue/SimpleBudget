"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookMarked, Check, Loader2, Play, Search, Sparkles, Trash2, Wand2 } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/empty-state";
import { Money } from "@/components/money";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useInvalidateTaxonomy } from "@/hooks/use-invalidate";
import { useCategories } from "@/hooks/use-lookups";
import type {
  AutoCatOverview,
  AutoCatResult,
  AutoCatSettings,
  ReviewItem,
  VendorMapEntry,
} from "@/lib/ai/auto-categorize-types";
import { ApiError, fetchJson, jsonBody } from "@/lib/fetch-json";

const KEY = ["categorize"] as const;
const NONE = "__none__";
const MAP_PAGE = 60;

const SOURCE_LABEL: Record<NonNullable<VendorMapEntry["source"]>, string> = {
  history: "Learned from you",
  consensus: "Both models agreed",
  owner: "Your choice",
};

function useOverview() {
  return useQuery({ queryKey: KEY, queryFn: () => fetchJson<AutoCatOverview>("/api/categorize") });
}

function useVendorAction() {
  const qc = useQueryClient();
  const invalidate = useInvalidateTaxonomy();
  return useMutation({
    mutationFn: (
      body: { action: "set"; key: string; categoryId: number } | { action: "skip" | "forget"; key: string },
    ) => fetchJson<{ filled?: number; moved?: number }>("/api/categorize/vendors", jsonBody("POST", body)),
    onSuccess: (r, body) => {
      if (body.action === "set") {
        const n = (r.filled ?? 0) + (r.moved ?? 0);
        toast.success(n ? `Saved · ${n} transaction${n === 1 ? "" : "s"} updated` : "Saved");
      }
      qc.invalidateQueries({ queryKey: KEY });
      invalidate();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Couldn't save that"),
  });
}

function summary(r: AutoCatResult): string {
  const parts: string[] = [];
  const filled = r.filledFromMap + r.filledByModels;
  if (filled) parts.push(`${filled} transaction${filled === 1 ? "" : "s"} categorized`);
  if (r.agreed) parts.push(`${r.agreed} new vendor${r.agreed === 1 ? "" : "s"} agreed on`);
  if (r.review) parts.push(`${r.review} for you to check`);
  if (r.learned) parts.push(`${r.learned} learned from your own choices`);
  if (r.unanswered) parts.push(`${r.unanswered} unanswered (asked again next run)`);
  if (r.remaining) parts.push(`${r.remaining} left for the next run`);
  if (r.stoppedForBudget) parts.push("stopped: monthly AI budget reached");
  if (r.modelsSkipped)
    parts.push(
      r.modelsSkipped === "budget"
        ? "models skipped: monthly AI budget reached"
        : r.modelsSkipped === "disabled"
          ? "models skipped: AI is off"
          : "models skipped: choose two models",
    );
  return parts.length ? parts.join(" · ") : "Nothing new to categorize.";
}

function CategorySelect({
  value,
  onChange,
  placeholder,
  label,
  disabled,
}: {
  value: number | null;
  onChange: (id: number) => void;
  placeholder: string;
  label: string;
  disabled?: boolean;
}) {
  const { data: categories = [] } = useCategories();
  return (
    <Select
      value={value === null ? NONE : String(value)}
      onValueChange={(v) => v !== NONE && onChange(Number(v))}
      disabled={disabled}
    >
      <SelectTrigger aria-label={label} className="h-11 w-full min-w-0 sm:w-56 md:h-9">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE} disabled>
          {placeholder}
        </SelectItem>
        {categories
          .filter((c) => !c.isArchived || c.id === value)
          .map((c) => (
            <SelectItem key={c.id} value={String(c.id)}>
              {c.name}
              {c.flow === "transfer" ? " (transfer)" : c.flow === "sent" ? " (sent to people)" : ""}
            </SelectItem>
          ))}
      </SelectContent>
    </Select>
  );
}

function ReviewRow({ item, modelLabel }: { item: ReviewItem; modelLabel: (id: string) => string }) {
  const act = useVendorAction();
  const busy = act.isPending;
  return (
    <li className="space-y-3 rounded-2xl border border-border p-3" data-testid="review-item">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium break-words">{item.name}</p>
          {item.sample && item.sample !== item.name && (
            <p className="text-xs break-words text-muted-foreground">{item.sample}</p>
          )}
          <p className="text-xs text-muted-foreground">
            {item.count > 0 ? (
              <>
                {item.count}× · <Money cents={item.totalCents} /> {item.direction === "income" ? "in" : "out"}
                {item.lastDate ? ` · last ${item.lastDate}` : ""}
              </>
            ) : (
              "Nothing left uncategorized"
            )}
          </p>
        </div>
      </div>
      {item.answers.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {item.answers
            .map(
              (a) => `${modelLabel(a.model)}: ${a.category ?? "no answer"}${a.confidence ? ` (${a.confidence})` : ""}`,
            )
            .join(" · ")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {item.suggestions.map((s) => (
          <Button
            key={s.categoryId}
            size="sm"
            variant="outline"
            className="h-11 md:h-8"
            disabled={busy}
            onClick={() => act.mutate({ action: "set", key: item.key, categoryId: s.categoryId })}
          >
            <Check /> {s.name}
          </Button>
        ))}
        <CategorySelect
          value={null}
          placeholder="Something else…"
          label={`Pick a category for ${item.name}`}
          disabled={busy}
          onChange={(categoryId) => act.mutate({ action: "set", key: item.key, categoryId })}
        />
        <Button
          size="sm"
          variant="ghost"
          className="h-11 md:h-8"
          disabled={busy}
          onClick={() => act.mutate({ action: "skip", key: item.key })}
        >
          Skip
        </Button>
      </div>
    </li>
  );
}

function SettingsCard({ data }: { data: AutoCatOverview }) {
  const qc = useQueryClient();
  const invalidate = useInvalidateTaxonomy();
  const s = data.settings;
  const save = useMutation({
    mutationFn: (patch: Partial<Omit<AutoCatSettings, "lastRunAt">>) =>
      fetchJson<{ settings: AutoCatSettings }>("/api/categorize/settings", jsonBody("PUT", patch)),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Couldn't save the settings"),
  });
  const run = useMutation({
    mutationFn: () => fetchJson<AutoCatResult>("/api/categorize/run", { method: "POST" }),
    onSuccess: (r) => {
      toast.success(summary(r));
      if (r.errors.length) toast.warning(r.errors[0]);
      qc.invalidateQueries({ queryKey: KEY });
      invalidate();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "The run failed"),
  });
  const ready = data.aiEnabled && !!s.modelA && !!s.modelB && s.modelA !== s.modelB;
  const modelSelect = (which: "modelA" | "modelB", label: string) => (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={`autocat-${which}`}>{label}</Label>
      <Select
        value={s[which] ?? NONE}
        onValueChange={(v) => save.mutate({ [which]: v === NONE ? null : v })}
        disabled={!data.aiEnabled || save.isPending}
      >
        <SelectTrigger id={`autocat-${which}`} className="h-11 w-full md:h-9">
          <SelectValue placeholder="Choose a model" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>Not chosen</SelectItem>
          {data.models.map((m) => (
            <SelectItem key={m.id} value={m.id}>
              {m.label ? `${m.label} · ${m.id}` : m.id}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <Card>
      <CardContent className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-medium">How it works</p>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              Vendors you&apos;ve already filed are filled in for free at every sync. For new ones, two models answer
              separately; when they pick the same category (and neither is guessing) it&apos;s applied and remembered.
              If they don&apos;t agree, the vendor waits for you below. Your rules always come first.
            </p>
          </div>
          <Button className="h-11 md:h-9" disabled={run.isPending || data.running} onClick={() => run.mutate()}>
            {run.isPending || data.running ? <Loader2 className="animate-spin" /> : <Play />} Run now
          </Button>
        </div>

        {!data.aiEnabled ? (
          <p className="rounded-xl bg-surface-2 p-3 text-sm">
            AI is off, so only the free lookup table runs.{" "}
            <Link href="/settings/ai" className="underline underline-offset-2">
              Turn it on in Settings → AI
            </Link>{" "}
            to let two models handle new vendors.
          </p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {modelSelect("modelA", "First model")}
            {modelSelect("modelB", "Second model")}
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="autocat-schedule">Runs</Label>
              <Select
                value={s.schedule}
                onValueChange={(v) => save.mutate({ schedule: v as AutoCatSettings["schedule"] })}
              >
                <SelectTrigger id="autocat-schedule" className="h-11 w-full md:h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="weekly">Every week</SelectItem>
                  <SelectItem value="manual">Only when I press Run now</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="autocat-max">Vendors per run</Label>
              <Input
                id="autocat-max"
                type="number"
                min={1}
                max={500}
                defaultValue={s.maxVendorsPerRun}
                key={s.maxVendorsPerRun}
                className="h-11 md:h-9"
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isInteger(n) && n >= 1 && n <= 500 && n !== s.maxVendorsPerRun)
                    save.mutate({ maxVendorsPerRun: n });
                }}
              />
            </div>
          </div>
        )}
        {data.aiEnabled && !ready && (
          <p className="text-sm text-muted-foreground">
            Choose two different models to turn on the automatic part. Until then, Run now only uses the lookup table.
          </p>
        )}

        <div className="space-y-1 text-sm" data-testid="autocat-status">
          <p>
            <span className="text-muted-foreground">Waiting for a model: </span>
            {data.pending} vendor{data.pending === 1 ? "" : "s"}
          </p>
          {data.last && (
            <p className="break-words">
              <span className="text-muted-foreground">Last run {new Date(data.last.at * 1000).toLocaleString()}: </span>
              {summary(data.last)}
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function VendorMapList({ entries }: { entries: VendorMapEntry[] }) {
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(MAP_PAGE);
  const act = useVendorAction();
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return entries.filter(
      (e) =>
        e.status !== "review" &&
        (!needle || e.name.toLowerCase().includes(needle) || (e.categoryName ?? "").toLowerCase().includes(needle)),
    );
  }, [entries, q]);

  return (
    <section className="space-y-3" aria-labelledby="vendor-map-heading">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 id="vendor-map-heading" className="text-lg font-semibold">
            Vendor map
          </h2>
          <p className="text-sm text-muted-foreground">
            The lookup table. Changing a vendor moves its transactions from the old category to the new one and fills
            its uncategorized ones; transactions you filed somewhere else stay where they are.
          </p>
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Find a vendor or category"
            aria-label="Find a vendor or category"
            className="h-11 pl-9 md:h-9"
          />
        </div>
      </div>
      {shown.length === 0 ? (
        <EmptyState
          icon={BookMarked}
          title={
            entries.length
              ? "No vendor matches that."
              : "Empty so far. It fills itself from the transactions you categorize and from runs."
          }
        />
      ) : (
        <ul className="divide-y divide-border rounded-2xl border border-border" data-testid="vendor-map">
          {shown.slice(0, limit).map((e) => (
            <li key={e.key} className="flex flex-wrap items-center gap-2 p-3">
              <div className="min-w-0 flex-1 basis-40">
                <p className="text-sm font-medium break-words">{e.name}</p>
                <p className="flex flex-wrap gap-1 text-xs text-muted-foreground">
                  <span>{e.direction === "income" ? "Money in" : "Money out"}</span>
                  <span aria-hidden>·</span>
                  <span>{e.status === "skipped" ? "Skipped" : e.source ? SOURCE_LABEL[e.source] : ""}</span>
                </p>
              </div>
              {e.status === "skipped" ? (
                <Badge variant="outline">Left alone</Badge>
              ) : (
                <CategorySelect
                  value={e.categoryId}
                  placeholder="Category"
                  label={`Category for ${e.name}`}
                  disabled={act.isPending}
                  onChange={(categoryId) => act.mutate({ action: "set", key: e.key, categoryId })}
                />
              )}
              <Button
                size="icon"
                variant="ghost"
                className="size-11 md:size-8"
                aria-label={`Forget ${e.name}`}
                disabled={act.isPending}
                onClick={() => act.mutate({ action: "forget", key: e.key })}
              >
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {shown.length > limit && (
        <Button variant="outline" className="h-11 w-full md:h-9" onClick={() => setLimit((n) => n + MAP_PAGE)}>
          Show more ({shown.length - limit} left)
        </Button>
      )}
    </section>
  );
}

export function CategorizePage() {
  const { data, isPending, isError, refetch } = useOverview();
  const modelLabel = useMemo(() => {
    const labels = new Map((data?.models ?? []).map((m) => [m.id, m.label ?? m.id]));
    return (id: string) => labels.get(id) ?? id;
  }, [data?.models]);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Auto-categorize</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          Categories fill themselves in: from vendors you&apos;ve filed before, and from two AI models that have to
          agree. You only see what they couldn&apos;t settle.
        </p>
      </div>

      {isPending ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-40 w-full rounded-2xl" />
          <Skeleton className="h-24 w-full rounded-2xl" />
        </div>
      ) : isError || !data ? (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="text-sm">Couldn&apos;t load auto-categorize.</p>
            <Button variant="outline" onClick={() => refetch()}>
              Try again
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          <SettingsCard data={data} />
          <section className="space-y-3" aria-labelledby="review-heading">
            <h2 id="review-heading" className="flex items-center gap-2 text-lg font-semibold">
              <Sparkles className="size-4" /> Needs you
              {data.review.length > 0 && <Badge>{data.review.length}</Badge>}
            </h2>
            {data.review.length === 0 ? (
              <EmptyState
                icon={Wand2}
                title="Nothing to check. Vendors the two models disagree on will show up here."
              />
            ) : (
              <ul className="space-y-2">
                {data.review.map((item) => (
                  <ReviewRow key={item.key} item={item} modelLabel={modelLabel} />
                ))}
              </ul>
            )}
          </section>
          <VendorMapList entries={data.map} />
        </>
      )}
    </div>
  );
}
