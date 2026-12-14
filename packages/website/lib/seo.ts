import { hostsFor } from "@khanhduy-portfolio/util/hosts";
import type { MetaDescriptor } from "react-router";
import { appLinks, webProducts } from "./profile.ts";

/**
 * SEO of the portfolio, ported from the Next.js metadata (lib/seo.ts + app/layout.tsx): the same tags, values and
 * canonical origin (`https://www.khanhduy.com`; the apex redirects to it in `workers/app.ts`).
 */
export const siteUrl = hostsFor({ kind: "production" }).website;
export const siteName = "Khanh Duy";
/** The home page URL with its trailing slash: canonical, og:url, sitemap and JSON-LD agree on it. */
export const homeUrl = `${siteUrl}/`;
/** Name first, then what he does: the query people type is the name. */
export const homeTitle = "Khanh Duy - Indie hacker";
/** 140-160 characters and no platform names (owner rule): what he does, not where it runs. */
export const defaultSeoDescription =
  "Khanh Duy is an indie hacker in Ho Chi Minh City who designs, builds and ships his own small, calm apps, from the first sketch to launch day and beyond.";

export const homeImageAlt =
  "Khanh Duy's desk at night in Ho Chi Minh City: seven glass app tiles on a desk mat beside a Mac mini and a display";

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
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "twitter:creator", content: "@khanhduyvt" },
  ];
}

/** Title, description, canonical, robots, Open Graph and Twitter tags of one indexable page. */
export function pageMeta({ title, description, path, imageAlt }: PageSeo): MetaDescriptor[] {
  const url = `${siteUrl}${path}`;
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
    { title: "Page not found - Khanh Duy" },
    { name: "description", content: "This page does not exist or has moved." },
    { name: "robots", content: "noindex" },
    ...siteMeta(),
    { property: "og:title", content: siteName },
    { property: "og:description", content: defaultSeoDescription },
    { property: "og:url", content: `${siteUrl}/` },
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

/**
 * schema.org facts of each app for the JSON-LD ItemList: category and operating systems. `offers` only where the
 * price is known: free apps (and free apps with a Pro upgrade) cost 0; the paid app's price and the invite-only beta
 * are left out rather than guessed.
 */
const appFacts: Record<string, { category: string; os: string }> = {
  LofiHood: { category: "MultimediaApplication", os: "macOS" },
  CafeSignal: { category: "UtilitiesApplication", os: "macOS" },
  CampusCue: { category: "EducationalApplication", os: "iOS" },
  SpotterFuel: { category: "HealthApplication", os: "iOS" },
  WakeArc: { category: "HealthApplication", os: "iOS, watchOS" },
  MoveHalo: { category: "HealthApplication", os: "iOS" },
  CommentVia: { category: "BusinessApplication", os: "Web" },
};

export function softwareApplications() {
  return [...appLinks, ...webProducts].map((app, index) => {
    const facts = appFacts[app.label] ?? { category: "UtilitiesApplication", os: app.platform };
    const free = app.price === "FREE" || app.price === "FREE + PRO";
    return {
      "@type": "ListItem",
      position: index + 1,
      item: {
        "@type": "SoftwareApplication",
        name: app.label,
        url: app.href,
        description: app.description,
        applicationCategory: facts.category,
        operatingSystem: facts.os,
        author: { "@id": `${siteUrl}/#person` },
        ...(free ? { offers: { "@type": "Offer", price: "0", priceCurrency: "USD" } } : {}),
      },
    };
  });
}

/**
 * A machine twin: a file for crawlers and assistants, not a page (llms.txt, `.md` twins, RSS/Atom/JSON feeds, React
 * Router's `/__manifest`). robots.txt and sitemaps stay indexable. Kit change 0.2.0-web-machine-twins-noindex.
 */
export function isMachineTwin(pathname: string): boolean {
  if (pathname === "/__manifest") return true;
  if (/^\/(robots\.txt|sitemap[^/]*\.xml)$/.test(pathname)) return false;
  return /\.(md|txt|xml|json)$/i.test(pathname);
}

/** The response with `X-Robots-Tag: noindex` added when the request is for a machine twin (the Worker's last step). */
export function noindexTwins(request: Request, response: Response): Response {
  if (!isMachineTwin(new URL(request.url).pathname) || response.headers.has("x-robots-tag")) return response;
  const headers = new Headers(response.headers);
  headers.set("x-robots-tag", "noindex");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
