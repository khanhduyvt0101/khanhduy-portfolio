import { product } from "@khanhduy-portfolio/util/product";
import { pageMeta } from "~/lib/seo.ts";

export const meta = () =>
  pageMeta({
    title: "Terms of Service",
    description: `The terms that apply when you use ${product.name}.`,
    path: "/terms",
  });

/** Placeholder text: have the final wording reviewed before launch. */
export default function TermsofService() {
  return (
    <article className="flex max-w-2xl flex-col gap-4">
      <h1 className="text-3xl font-semibold tracking-tight">Terms of Service</h1>
      <p>
        By using {product.name} you agree to these terms. The service is provided by {product.company} as is, without
        warranty, to the extent the law allows.
      </p>
      <p>
        Paid plans renew until cancelled. You can cancel at any time; access continues until the end of the paid period.
        Refunds follow the law that applies to you.
      </p>
      <p>
        Do not misuse the service: no unlawful content, no attempts to break or overload it. We may suspend accounts
        that do. Questions: legal@{product.domain}.
      </p>
    </article>
  );
}
