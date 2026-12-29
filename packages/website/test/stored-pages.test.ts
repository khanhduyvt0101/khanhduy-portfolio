import { expect, test } from "vitest";
import type { Status } from "~/lib/status.ts";
import { answerWith, homeKey, MISSING, NONE, pageFor, type StoredPages } from "~/lib/stored-pages.ts";

/** Essential flow: every address gets the page that rendering would give, and what is not stored is rendered. */
const page = (file: string, status = 200) => ({
  status,
  headers: [["content-type", "text/html"]] as [string, string][],
  file,
});
const STATUS = { updatedAt: "2026-12-29T03:00:00Z" } as Status;
const ALL: StoredPages = {
  statusAt: STATUS.updatedAt,
  pages: {
    [homeKey("night", false)]: page("night"),
    [homeKey("night", true)]: page("night-old"),
    [homeKey("dusk", false)]: page("dusk"),
    "/robots.txt": page("robots"),
    [MISSING]: page("missing", 404),
  },
};
const NIGHT = Date.parse("2026-12-29T15:04:05.678Z");
const DAY = 86_400_000;
const ask = async (path: string, now = NIGHT, status: Status | null = STATUS, init: RequestInit = {}, all = ALL) =>
  (await pageFor(all, new Request(`https://x.test${path}`, init), now, async () => status))?.file ?? null;

test("the home page follows the time of day in Saigon and the age of the live status", async () => {
  expect(await ask("/?utm_source=x")).toBe("night");
  expect(await ask("/", Date.parse("2026-12-29T11:00:00Z"))).toBe("dusk");
  expect(await ask("/", NIGHT + DAY)).toBe("night-old");
  // a newer status, none at all, a chosen time of day, nothing stored: rendered
  expect(await ask("/", NIGHT, { ...STATUS, updatedAt: "2026-12-29T04:00:00Z" })).toBeNull();
  expect(await ask("/", NIGHT, null)).toBeNull();
  expect(await ask("/?part=day")).toBeNull();
  expect(await ask("/", NIGHT, null, {}, NONE)).toBeNull();
});

test("what a route may still answer is rendered, everything else is the stored 404", async () => {
  for (const path of [
    "/go/x",
    "/touch",
    "/healthz",
    "/api/contact",
    "/_.data",
    "/Robots.txt",
    "/robots.txt/",
    "/%72obots.txt",
  ])
    expect(await ask(path)).toBeNull();
  expect(await ask("/robots.txt")).toBe("robots");
  expect(await ask("/wp-login.php")).toBe("missing");
  expect(await ask("/wp-login.php", NIGHT, STATUS, { method: "POST" })).toBeNull();
});

test("the time is filled in; a file that is missing leaves the page to the renderer", async () => {
  const files = {
    fetch: async (url: URL) =>
      new Response("{{now}} {{iso}} {{clock}} {{year}}", { status: url.pathname === "/_p/a" ? 200 : 404 }),
  };
  const request = new Request("https://x.test/");
  expect(await (await answerWith(page("a"), request, NIGHT, files))?.text()).toBe(
    `${NIGHT} 2026-12-29T15:04:05.678Z 10:04 PM 2026`,
  );
  expect(await answerWith(page("b"), request, NIGHT, files)).toBeNull();
});
