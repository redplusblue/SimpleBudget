import { z } from "zod";
import { CATEGORY_ICON_NAMES } from "./category-icons";

/** Client-safe copy of `CATEGORY_FLOWS` in the schema (see `categories.flow`). */
export const CATEGORY_FLOW_VALUES = ["transfer", "sent"] as const;
export type CategoryFlowValue = (typeof CATEGORY_FLOW_VALUES)[number];

/** The one "counts as" choice the forms show; `income`/`spending` are `isIncome` with no flow. */
export const COUNTS_AS = ["spending", "income", "transfer", "sent"] as const;
export type CountsAs = (typeof COUNTS_AS)[number];

export const COUNTS_AS_LABELS: Record<CountsAs, { label: string; hint: string }> = {
  spending: { label: "Spending", hint: "Money out counts as spending." },
  income: { label: "Income", hint: "Money in counts as income, not spending." },
  transfer: {
    label: "Transfer between my accounts",
    hint: "Moving your own money (savings, brokerage, card payments). Never spending or income.",
  },
  sent: {
    label: "Sent to people",
    hint: "Money you send family or friends. Shown on its own, not as spending; still counts for how long your cash lasts.",
  },
};

export function countsAs(c: { isIncome: boolean; flow: CategoryFlowValue | null }): CountsAs {
  return c.flow ?? (c.isIncome ? "income" : "spending");
}

export function fromCountsAs(v: CountsAs): { isIncome: boolean; flow: CategoryFlowValue | null } {
  return { isIncome: v === "income", flow: v === "transfer" || v === "sent" ? v : null };
}

// Client-safe validation shared by the admin APIs and the settings forms.

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a hex color like #6366F1");

export const categoryInputSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(60),
  groupName: z
    .string()
    .trim()
    .max(40)
    .nullish()
    .transform((v) => (v ? v : null)),
  color: hexColor,
  icon: z
    .enum(CATEGORY_ICON_NAMES)
    .nullish()
    .transform((v) => v ?? null),
  isIncome: z.boolean().default(false),
  flow: z
    .enum(CATEGORY_FLOW_VALUES)
    .nullish()
    .transform((v) => v ?? null),
});

export const categoryPatchSchema = z
  .object({
    name: categoryInputSchema.shape.name,
    groupName: categoryInputSchema.shape.groupName,
    color: hexColor,
    icon: z.enum(CATEGORY_ICON_NAMES).nullable(),
    isIncome: z.boolean(),
    flow: z.enum(CATEGORY_FLOW_VALUES).nullable(),
    isArchived: z.boolean(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, "No fields to update");

export const tagPatchSchema = z
  .object({ name: z.string().trim().min(1, "Enter a name").max(40), color: hexColor })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, "No fields to update");

export type CategoryInput = z.input<typeof categoryInputSchema>;
export type CategoryPatch = z.infer<typeof categoryPatchSchema>;
export type TagPatch = z.infer<typeof tagPatchSchema>;

export interface CategoryAdminRow {
  id: number;
  name: string;
  groupName: string | null;
  color: string;
  icon: string | null;
  isIncome: boolean;
  flow: CategoryFlowValue | null;
  sortOrder: number;
  isArchived: boolean;
  txnCount: number;
}

export interface TagAdminRow {
  id: number;
  name: string;
  color: string;
  txnCount: number;
}
