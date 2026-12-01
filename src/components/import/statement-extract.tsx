"use client";

import { useMutation } from "@tanstack/react-query";
import { Loader2, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { useAiConfig } from "@/components/ai/ai-config";
import { Money } from "@/components/money";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { extractionToCsv, type ExtractedRow } from "@/lib/ai/history-csv";
import { fetchJson, jsonBody } from "@/lib/fetch-json";

interface Extraction {
  rows: ExtractedRow[];
  dropped: number;
  truncated: boolean;
}

/**
 * Past transactions from a pasted statement (AI). You review and delete rows here, then hand them to the importer
 * below, which previews what it would add or match before anything is written.
 */
export function StatementExtract({ onUse }: { onUse: (csv: string, label: string) => void }) {
  const { data: ai } = useAiConfig();
  const [text, setText] = useState("");
  const [rows, setRows] = useState<ExtractedRow[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const extract = useMutation({
    mutationFn: () => fetchJson<Extraction>("/api/ai/history-extract", jsonBody("POST", { text })),
    onSuccess: (r) => {
      setRows(r.rows);
      setError(null);
      setNote(
        [
          r.dropped ? `${r.dropped} unreadable ${r.dropped === 1 ? "entry was" : "entries were"} skipped.` : "",
          r.truncated ? "Only the first rows were kept: paste a shorter statement for the rest." : "",
        ]
          .filter(Boolean)
          .join(" ") || null,
      );
    },
    onError: (e) => {
      setRows(null);
      setError(e instanceof Error ? e.message : "Couldn't read that statement.");
    },
  });

  if (!ai?.enabled) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Sparkles className="size-4" aria-hidden /> Add history from a statement (AI)
        </CardTitle>
        <CardDescription>
          Paste the text of a statement for an account you don&apos;t link, such as an older statement or a manual
          account. The AI lists the transactions, you check them, then the importer below shows what would be added. The
          pasted text is sent to your AI provider; nothing else is.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Textarea
          aria-label="Statement text"
          rows={6}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Paste the statement text here…"
          className="font-mono text-xs"
        />
        <Button
          variant="outline"
          className="h-11 md:h-9"
          disabled={!text.trim() || extract.isPending}
          onClick={() => extract.mutate()}
        >
          {extract.isPending ? <Loader2 className="animate-spin" /> : <Sparkles />} Find transactions
        </Button>
        {error && (
          <p role="alert" className="text-sm text-negative">
            {error}
          </p>
        )}
        {rows && (
          <div className="space-y-3" data-testid="statement-review">
            <p className="text-sm text-muted-foreground">
              {rows.length} {rows.length === 1 ? "transaction" : "transactions"} found. Remove anything that looks
              wrong. {note}
            </p>
            <ul className="max-h-72 divide-y divide-border/60 overflow-y-auto rounded-xl border border-border text-sm">
              {rows.map((r, i) => (
                <li key={`${r.date}-${i}`} className="flex items-center gap-3 px-3 py-1.5">
                  <span className="w-24 shrink-0 text-muted-foreground tabular-nums">{r.date}</span>
                  <span data-sensitive className="min-w-0 flex-1 truncate">
                    {r.payee}
                  </span>
                  <Money cents={r.amountCents} className="shrink-0" />
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0"
                    aria-label={`Remove ${r.payee}`}
                    onClick={() => setRows((cur) => cur?.filter((_, j) => j !== i) ?? null)}
                  >
                    <X />
                  </Button>
                </li>
              ))}
            </ul>
            <Button
              className="h-11 md:h-9"
              disabled={rows.length === 0}
              onClick={() => onUse(extractionToCsv(rows), "Pasted statement")}
            >
              Use these {rows.length} rows in the importer
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
