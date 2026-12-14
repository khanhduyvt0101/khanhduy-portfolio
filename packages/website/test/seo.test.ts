import { expect, test } from "vitest";
import { loader as llms } from "~/app/routes/llms-txt.ts";
import { loader as robots } from "~/app/routes/robots-txt.ts";
import { loader as sitemap } from "~/app/routes/sitemap-xml.ts";
import { meta as homeMeta } from "~/app/routes/home.tsx";
import { defaultSeoDescription, homeTitle, notFoundMeta, pageMeta, siteUrl, softwareApplications } from "~/lib/seo.ts";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { Mini } from "~/components/mini/mini-page.tsx";
import { parseStatus } from "~/lib/status.ts";
import { env } from "./support/cloudflare-workers.ts";

/**
 * Essential flow: search engines and AI assistants see the portfolio as before the move (canonical www origin, the
 * same tags, robots, sitemap and llms.txt), and the 404 page never claims the home page's canonical (bug fixed in #8).
 */
const tag = (tags: ReturnType<typeof pageMeta>, key: string) =>
  tags.find(
    (t) =>
      (t as Record<string, string>).name === key ||
      (t as Record<string, string>).property === key ||
      (t as Record<string, string>).rel === key,
  ) as Record<string, string> | undefined;

test("the home page is canonical on www with a website Open Graph and large Twitter card", () => {
  const tags = pageMeta({ title: "T", description: "D", path: "/", imageAlt: "A" });
  expect(siteUrl).toBe("https://www.khanhduy.com");
  expect(tag(tags, "canonical")?.href).toBe("https://www.khanhduy.com/");
  expect(tag(tags, "og:url")?.content).toBe("https://www.khanhduy.com/");
  expect(tag(tags, "og:image")?.content).toBe("https://www.khanhduy.com/opengraph-image");
  expect(tag(tags, "og:type")?.content).toBe("website");
  expect(tag(tags, "twitter:card")?.content).toBe("summary_large_image");
  expect(tag(tags, "robots")?.content).toBe("index, follow");
});

test("the home title is the owner's, and the description names no platform", () => {
  const tags = homeMeta();
  expect(homeTitle).toBe("Khanh Duy - Indie hacker");
  expect(tags.find((t) => "title" in t)).toEqual({ title: "Khanh Duy - Indie hacker" });
  expect(tag(tags, "og:title")?.content).toBe(homeTitle);
  expect(tag(tags, "twitter:title")?.content).toBe(homeTitle);
  for (const key of ["description", "og:description", "twitter:description"]) {
    const text = tag(tags, key)?.content ?? "";
    expect(text).toBe(defaultSeoDescription);
    expect(text.length).toBeGreaterThanOrEqual(140);
    expect(text.length).toBeLessThanOrEqual(160);
    expect(text).not.toMatch(/\b(mac|macos|iphone|ios|ipad|watch|watchos|web app|android)\b/i);
  }
  expect(notFoundMeta().find((t) => "title" in t)).toEqual({ title: "Page not found - Khanh Duy" });
});

test("the JSON-LD lists the seven apps as software, with a price only where it is known", () => {
  const apps = softwareApplications().map((entry) => entry.item);
  expect(apps).toHaveLength(7);
  for (const app of apps) {
    expect(app.name).toBeTruthy();
    expect(app.url).toMatch(/^https:\/\//);
    expect(app.applicationCategory).toMatch(/Application$/);
    expect(app.operatingSystem).toBeTruthy();
  }
  const offer = (name: string) => apps.find((a) => a.name === name)?.offers;
  expect(offer("CafeSignal")).toEqual({ "@type": "Offer", price: "0", priceCurrency: "USD" });
  expect(offer("LofiHood")).toBeUndefined();
  expect(offer("CommentVia")).toBeUndefined();
});

test("the home page reveals no infrastructure: no uptime, no last report, nothing hosted on the desk", () => {
  const status = parseStatus({
    updatedAt: "2026-12-13T16:59:00Z",
    uptimeDays: 3,
    releasesThisMonth: 2,
    apps: [{ id: "kd-01", status: "up", version: "1.5.0" }],
  });
  const at = Date.parse("2026-12-13T17:00:00Z");
  for (const now of [at, at + 3 * 24 * 60 * 60 * 1000]) {
    const html = renderToString(createElement(Mini, { status, now, part: "night" }));
    expect(html).toContain("Hi, I&#x27;m Duy.");
    expect(html).not.toMatch(/uptime|last report|\bICT\b|self-host|own hardware/i);
    expect(html).not.toMatch(/Mac mini (is running|up \d)|running (from|on) the Mac mini/i);
  }
});

test("the 404 page is noindex and has no canonical", () => {
  const tags = notFoundMeta();
  expect(tag(tags, "robots")?.content).toBe("noindex");
  expect(tag(tags, "canonical")).toBeUndefined();
});

test("robots.txt allows crawling with the sitemap in production and disallows everything elsewhere", async () => {
  env.APP_ENV = "production";
  expect(await robots().text()).toBe(
    "User-Agent: *\nAllow: /\n\nHost: https://www.khanhduy.com\nSitemap: https://www.khanhduy.com/sitemap.xml\n",
  );
  env.APP_ENV = "preview";
  expect(await robots().text()).toContain("Disallow: /");
  env.APP_ENV = "production";
});

test("sitemap.xml lists the home page with the portrait; llms.txt lists every product", async () => {
  const xml = await sitemap().text();
  expect(xml).toContain("<loc>https://www.khanhduy.com/</loc>");
  expect(xml).toMatch(/<lastmod>\d{4}-\d{2}-\d{2}T/);
  expect(xml).toContain("<image:loc>https://www.khanhduy.com/avatar.webp</image:loc>");
  const text = await llms().text();
  expect(text).toMatch(/^# Khanh Duy\n/);
  for (const product of ["LofiHood", "WakeArc", "CommentVia", "PDF Vector"]) expect(text).toContain(`[${product}](`);
  for (const gone of ["Clawdrobe", "Voxy", "Heartongue", "PhotoDay", "Discord"]) expect(text).not.toContain(gone);
});
