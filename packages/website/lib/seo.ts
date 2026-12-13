import { product } from "@khanhduy-portfolio/util/product";
import type { MetaDescriptor } from "react-router";

export interface PageSeo {
  title: string;
  description: string;
  /** Path of the page (`/pricing`): becomes the canonical URL on the production domain. */
  path: string;
  /** Keep the page out of search results (account, sign-in). */
  noindex?: boolean;
}

export const siteUrl = `https://${product.domain}`;

/** Title, description, canonical, robots and social tags of one page. Use in every route's `meta` export. */
export function pageMeta(page: PageSeo): MetaDescriptor[] {
  const title = page.path === "/" ? page.title : `${page.title} | ${product.name}`;
  const url = `${siteUrl}${page.path === "/" ? "" : page.path}`;
  return [
    { title },
    { name: "description", content: page.description },
    { tagName: "link", rel: "canonical", href: url },
    { name: "robots", content: page.noindex ? "noindex, nofollow" : "index, follow" },
    { property: "og:type", content: "website" },
    { property: "og:site_name", content: product.name },
    { property: "og:title", content: title },
    { property: "og:description", content: page.description },
    { property: "og:url", content: url },
    { name: "twitter:card", content: "summary" },
  ];
}

/** Public, indexable paths: the sitemap lists exactly these. */
export const sitemapPaths = ["/", "/pricing", "/privacy", "/terms"] as const;
