import { z } from "zod";

export const planIdSchema = z.enum(["free", "pro"]);
export type PlanId = z.infer<typeof planIdSchema>;

/** Plans a checkout can be opened for. */
export const paidPlanIdSchema = planIdSchema.exclude(["free"]);
export type PaidPlanId = z.infer<typeof paidPlanIdSchema>;

export interface Plan {
  id: PlanId;
  name: string;
  /** Price in USD cents per `interval`; 0 = free. */
  priceCents: number;
  interval: "month" | "year" | "once";
  features: string[];
}

/** The catalogue: the pricing page renders it, the API only opens checkouts for ids in it. */
export const plans: readonly Plan[] = [
  { id: "free", name: "Free", priceCents: 0, interval: "month", features: ["Core features", "Community support"] },
  {
    id: "pro",
    name: "Pro",
    priceCents: 900,
    interval: "month",
    features: ["Everything in Free", "Higher limits", "Email support"],
  },
];

export const planById = (id: PlanId): Plan | undefined => plans.find((plan) => plan.id === id);

/** `$9` or `$9.50`. */
export function formatPrice(cents: number): string {
  const dollars = cents / 100;
  return `$${Number.isInteger(dollars) ? dollars : dollars.toFixed(2)}`;
}
