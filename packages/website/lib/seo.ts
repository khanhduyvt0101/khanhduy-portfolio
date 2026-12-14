import { hostsFor } from "@khanhduy-portfolio/util/hosts";
import type { MetaDescriptor } from "react-router";

/**
 * SEO of the portfolio, ported from the Next.js metadata (lib/seo.ts + app/layout.tsx): the same tags, values and
 * canonical origin (`https://www.khanhduy.com`; the apex redirects to it in `workers/app.ts`).
 */
export const siteUrl = hostsFor({ kind: "production" }).website;
export const siteName = "Khanh Duy";
/** Name first, then what he does: the query people type is the name. */
export const homeTitle = "Khanh Duy – Indie Mac & iPhone App Developer";
export const defaultSeoDescription =
  "I'm Khanh Duy, an indie developer in Ho Chi Minh City making small, calm apps for Mac, iPhone, Apple Watch and the web, like LofiHood, WakeArc and CommentVia.";

export const homeImageAlt =
  "Khanh Duy's desk at night in Saigon: glass app tiles beside a Mac mini that boots each app on its device";

export interface PageSeo {
  title: string;
  description: string;
  /** Path of the page (`/`): becomes the canonical URL on the production origin. */
  path: `/${string}`;
  imageAlt?: string;
}

/** Tags every page carries (the Next.js root layout's metadata). Canonical and robots are per page. */
export function siteMeta(): MetaDescriptor[] {
  return [
    { name: "theme-color", content: "#0b0c0e" },
    { name: "color-scheme", content: "dark light" },
    { name: "application-name", content: siteName },
    { tagName: "link", rel: "author", href: siteUrl },
    { name: "author", content: siteName },
    { name: "creator", content: siteName },
    { name: "publisher", content: siteName },
    { name: "format-detection", content: "telephone=no, address=no, email=no" },
    { property: "og:site_name", content: siteName },
    { property: "og:locale", content: "en_US" },
    { property: "og:type", content: "profile" },
    { property: "profile:first_name", content: "Khanh" },
    { property: "profile:last_name", content: "Duy" },
    { property: "profile:username", content: "khanhduyvt" },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "twitter:creator", content: "@khanhduyvt" },
  ];
}

/** Title, description, canonical, robots, Open Graph and Twitter tags of one indexable page. */
export function pageMeta({ title, description, path, imageAlt }: PageSeo): MetaDescriptor[] {
  const url = `${siteUrl}${path === "/" ? "" : path}`;
  const image = (name: string) => `${siteUrl}${path === "/" ? "" : path}/${name}`;
  const alt = imageAlt ?? title;
  return [
    { title },
    { name: "description", content: description },
    ...siteMeta(),
    { name: "robots", content: "index, follow" },
    {
      name: "googlebot",
      content: "index, follow, max-video-preview:-1, max-image-preview:large, max-snippet:-1",
    },
    { tagName: "link", rel: "canonical", href: url },
    { property: "og:title", content: title },
    { property: "og:description", content: description },
    { property: "og:url", content: url },
    { property: "og:image", content: image("opengraph-image") },
    { property: "og:image:width", content: "1200" },
    { property: "og:image:height", content: "630" },
    { property: "og:image:alt", content: alt },
    { name: "twitter:title", content: title },
    { name: "twitter:description", content: description },
    { name: "twitter:image", content: image("twitter-image") },
    { name: "twitter:image:alt", content: alt },
  ];
}

/** The 404 page: no canonical and noindex, so it never inherits the home page's (the fix of PR #8). */
export function notFoundMeta(): MetaDescriptor[] {
  return [
    { title: "Page not found – Khanh Duy" },
    { name: "description", content: "This page does not exist or has moved." },
    { name: "robots", content: "noindex" },
    ...siteMeta(),
    { property: "og:title", content: siteName },
    { property: "og:description", content: defaultSeoDescription },
    { property: "og:url", content: siteUrl },
    { property: "og:image", content: `${siteUrl}/opengraph-image` },
    { property: "og:image:type", content: "image/png" },
    { property: "og:image:width", content: "1200" },
    { property: "og:image:height", content: "630" },
    { property: "og:image:alt", content: homeImageAlt },
    { name: "twitter:title", content: siteName },
    { name: "twitter:description", content: defaultSeoDescription },
    { name: "twitter:image", content: `${siteUrl}/twitter-image` },
    { name: "twitter:image:alt", content: homeImageAlt },
    { name: "twitter:image:type", content: "image/png" },
    { name: "twitter:image:width", content: "1200" },
    { name: "twitter:image:height", content: "630" },
  ];
}

export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/** Public, indexable paths: the sitemap lists exactly these. */
export const sitemapPaths = ["/"] as const;
