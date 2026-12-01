"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { fetchJson, jsonBody } from "@/lib/fetch-json";
import type { SuppressionView } from "@/lib/insights/suppress";
import { INSIGHTS_KEY } from "./keys";

export const SUPPRESSIONS_KEY = ["insight-suppressions"] as const;

/** Delete (`dismiss`) an insight or stop flagging it (`mute`); restoring brings it back. */
export function useSuppressInsight() {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: INSIGHTS_KEY });
    void qc.invalidateQueries({ queryKey: SUPPRESSIONS_KEY });
  };
  const hide = useMutation({
    mutationFn: (v: { id: string; mode: "dismiss" | "mute"; title: string }) =>
      fetchJson<{ suppression: SuppressionView }>("/api/insights/suppressions", jsonBody("POST", v)),
    onSuccess: (res, v) => {
      refresh();
      toast.success(v.mode === "mute" ? "Won't flag this again." : "Insight deleted.", {
        action: {
          label: "Undo",
          onClick: () =>
            void fetchJson(`/api/insights/suppressions?key=${encodeURIComponent(res.suppression.key)}`, {
              method: "DELETE",
            }).then(refresh),
        },
      });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Couldn't hide that insight."),
  });
  const restore = useMutation({
    mutationFn: (key: string) =>
      fetchJson(`/api/insights/suppressions?key=${encodeURIComponent(key)}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => toast.error(e instanceof Error ? e.message : "Couldn't restore that."),
  });
  return { hide, restore };
}
