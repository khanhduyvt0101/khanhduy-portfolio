import { formatPrice, plans } from "@khanhduy-portfolio/util/plans";
import { product } from "@khanhduy-portfolio/util/product";
import { Link } from "react-router";
import { Button } from "~/components/ui/button.tsx";
import { Card, CardDescription, CardTitle } from "~/components/ui/card.tsx";
import { pageMeta } from "~/lib/seo.ts";

export const meta = () =>
  pageMeta({
    title: "Pricing",
    description: `Plans and prices of ${product.name}. Start free, upgrade when you need more.`,
    path: "/pricing",
  });

export default function Pricing() {
  return (
    <div className="flex flex-col gap-8">
      <h1 className="text-3xl font-semibold tracking-tight">Pricing</h1>
      <div className="grid gap-6 sm:grid-cols-2">
        {plans.map((plan) => (
          <Card key={plan.id}>
            <CardTitle>{plan.name}</CardTitle>
            <CardDescription>
              <span className="text-3xl font-semibold text-foreground">{formatPrice(plan.priceCents)}</span>
              {plan.priceCents > 0 ? ` / ${plan.interval}` : ""}
            </CardDescription>
            <ul className="flex flex-col gap-1 text-sm">
              {plan.features.map((feature) => (
                <li key={feature}>{feature}</li>
              ))}
            </ul>
            <Button asChild variant={plan.priceCents > 0 ? "default" : "outline"}>
              <Link to={plan.priceCents > 0 ? `/account?plan=${plan.id}` : "/sign-in"}>
                {plan.priceCents > 0 ? `Get ${plan.name}` : "Start free"}
              </Link>
            </Button>
          </Card>
        ))}
      </div>
    </div>
  );
}
