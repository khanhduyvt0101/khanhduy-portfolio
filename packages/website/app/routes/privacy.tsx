import { product } from "@khanhduy-portfolio/util/product";
import { TrackingSwitch } from "~/components/tracking-switch.tsx";
import { pageMeta } from "~/lib/seo.ts";

export const meta = () =>
  pageMeta({
    title: "Privacy Policy",
    description: `How ${product.name} collects, uses and protects personal data.`,
    path: "/privacy",
  });

/** Placeholder text: have the final wording reviewed before launch. */
export default function PrivacyPolicy() {
  return (
    <article className="flex max-w-2xl flex-col gap-4">
      <h1 className="text-3xl font-semibold tracking-tight">Privacy Policy</h1>
      <p>
        {product.name} is operated by {product.company}. We store the email address you sign in with, the data you
        create in the product and, when you pay, the order record our payment provider sends us. Card details never
        reach our servers.
      </p>
      <p>
        We measure usage and errors with our own first-party analytics to keep the product working. We do not sell
        personal data and we do not run third-party advertising trackers. We honour your browser's Do Not Track
        setting, and you can switch usage analytics off here:
      </p>
      <TrackingSwitch />
      <p>To access, export or delete your data, write to privacy@{product.domain}. We answer within 30 days.</p>
    </article>
  );
}
