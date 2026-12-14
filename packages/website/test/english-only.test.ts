import { expect, test } from "vitest";
import { loader as llms } from "~/app/routes/llms-txt.ts";
import { exitLine, hero, homeApps } from "~/components/den/copy.ts";
import { ledWord } from "~/lib/leds.ts";
import { defaultSeoDescription, homeImageAlt, homeTitle, notFoundMeta, pageMeta } from "~/lib/seo.ts";

/**
 * Owner rule: every word on the page is English. A Vietnamese diacritic in the home copy (hero, bays, LED words,
 * exit line), the SEO tags or llms.txt fails the build. The em dash and "Duy" are fine.
 */
const vietnamese = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const offenders = (strings: readonly string[]) => strings.filter((s) => vietnamese.test(s));

test("the home copy is English only", () => {
  const copy = [
    hero.title,
    ...hero.lines,
    hero.sub,
    hero.cue,
    exitLine,
    ...Object.values(ledWord),
    ...homeApps.flatMap((app) => [app.label, app.platform, app.line]),
  ];
  expect(copy.length).toBeGreaterThan(20);
  expect(offenders(copy)).toEqual([]);
  expect(hero.lines.join(" ")).toBe(hero.title);
});

test("the SEO tags and llms.txt are English only", async () => {
  const meta = [
    ...pageMeta({ title: homeTitle, description: defaultSeoDescription, imageAlt: homeImageAlt, path: "/" }),
    ...notFoundMeta(),
  ].flatMap((tag) => Object.values(tag as Record<string, unknown>).map(String));
  expect(offenders(meta)).toEqual([]);
  const text = await llms().text();
  expect(text).toContain(hero.title);
  expect(offenders(text.split("\n"))).toEqual([]);
});

test("the check catches Vietnamese", () => {
  expect(offenders(["Hẻm KD", "quán cà phê", "Đèn"])).toHaveLength(3);
});
