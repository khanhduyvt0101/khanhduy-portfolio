import { product } from "@khanhduy-portfolio/util/product";
import { Link } from "react-router";
import { Button } from "~/components/ui/button.tsx";
import { pageMeta } from "~/lib/seo.ts";

const description = `${product.name}: replace this sentence with what the product does and who it is for.`;

export const meta = () => pageMeta({ title: product.name, description, path: "/" });

export default function Home() {
  return (
    <div className="flex flex-col gap-16">
      <section className="flex flex-col items-start gap-6 py-12">
        <h1 className="max-w-2xl text-4xl font-semibold tracking-tight sm:text-5xl">{product.name}</h1>
        <p className="max-w-xl text-lg text-muted-foreground">{description}</p>
        <div className="flex gap-3">
          <Button asChild size="lg">
            <Link to="/sign-in">Get started</Link>
          </Button>
          <Button asChild size="lg" variant="outline">
            <Link to="/pricing">See pricing</Link>
          </Button>
        </div>
      </section>
    </div>
  );
}
