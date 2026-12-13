// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://www.khanhduy.com/"}
/**
 * Essential flow (privacy): watch is the site's only analytics. It keeps no cookie and nothing in localStorage (so no
 * consent banner is needed), and the product and contact links send their typed catalogue events.
 */
import { afterAll, expect, test } from "vitest";
import { kitWatch } from "@kit/watch/kit/browser";
import { linkEventOf, linkEvents } from "~/lib/link-events.ts";
import { initTelemetry } from "~/lib/telemetry.ts";
import { fakeIngest } from "./support/fake-ingest.ts";

const ingest = await fakeIngest();
afterAll(() => ingest.close());

const link = (key: string, href: string) => {
  const a = document.createElement("a");
  a.setAttribute("data-analytics-cta", key);
  a.setAttribute("href", href);
  a.innerHTML = "<span>label</span>";
  document.body.appendChild(a);
  return a;
};

test("a tracked link maps to its catalogue event only when key and href match", () => {
  expect(linkEventOf(link("owner_showcase:LofiHood", "https://lofihood.com").firstChild)).toEqual({
    name: "product_link_clicked",
    props: { item_id: "lofihood", content_type: "owner_product", placement: "owner_showcase" },
  });
  expect(linkEventOf(link("footer:Email", "mailto:khanhduyvt0101@gmail.com"))).toEqual({
    name: "contact_link_clicked",
    props: { method: "email", placement: "footer" },
  });
  expect(linkEventOf(link("owner_showcase:LofiHood", "https://example.com"))).toBeNull();
  expect(linkEventOf(link("unknown:Key", "https://lofihood.com"))).toBeNull();
});

test("production telemetry stores its anonymous id in sessionStorage and sets no cookie", async () => {
  initTelemetry({
    environment: "production",
    release: "test",
    siteUrl: "https://www.khanhduy.com",
    watch: { key: "pk_test", host: ingest.host },
  });
  const client = kitWatch();
  expect(client).not.toBeNull();
  await client?.flush();
  expect(document.cookie).toBe("");
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBeGreaterThan(0);
  expect(ingest.items.some((item) => item.name === "$pageview")).toBe(true);
});
