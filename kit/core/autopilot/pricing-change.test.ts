import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveJob, resolveSettings } from "./src/config.ts";
import { mergeDecision } from "./src/pipeline.ts";
import { harmlessPricingEdit, mentionsMoney } from "./src/pricing-change.ts";
import { DEFAULT_REVIEW, pricingHoldOf } from "./src/review-paths.ts";
import type { Exec } from "./src/types.ts";
import { realExec } from "./src/util.ts";

const FILE = "packages/website/src/routes/pricing.tsx";
const PAGE = `import { Check } from "lucide-react";
import {
  PRICES,
  PricingPlans,
} from "~/components/pricing-plans";
import type { Route } from "./+types/pricing";

const TRIAL_DAYS = 14;
const PLANS = [
  { id: "free", name: "Free", month: 0, limit: 3 },
  { id: "pro", name: "Pro", month: 9, limit: 100, priceId: "price_abc" },
];

export default function Pricing() {
  return (
    <section>
      <h3 className="font-bold">Plans</h3>
      <p>Pro costs $9 a month, billed yearly.</p>
    </section>
  );
}
`;
const LOADER = `/** An empty loader makes the prerender write the page's data file. */
export const loader = () => null;

`;
const withLoader = PAGE.replace("const TRIAL_DAYS", `${LOADER}const TRIAL_DAYS`);
const edit = (from: string, to: string, page = PAGE) => {
  expect(page).toContain(from);
  return page.replace(from, () => to);
};

test("comments, blank lines and an empty loader by the imports, and heading levels, are harmless", () => {
  for (const after of [
    withLoader,
    edit("import {\n", "// icons above, plans below\n\nimport {\n"),
    edit("<h3 className", "<h2 className").replace("</h3>", "</h2>"),
  ]) {
    expect(harmlessPricingEdit(FILE, PAGE, after)).toBeTrue();
    expect(harmlessPricingEdit(FILE, after, after)).toBeTrue();
  }
});

test("every edit of a value or a word on a pricing page still holds, also beside a harmless one", () => {
  for (const [from, to] of [
    ["month: 9", "month: 7"],
    ["$9", "€9"],
    ['name: "Pro"', 'name: "Plus"'],
    ["TRIAL_DAYS = 14", "TRIAL_DAYS = 30"],
    ["limit: 100", "limit: Infinity"],
    ["price_abc", "price_abd"],
    ["billed yearly", "billed monthly"],
    ["      <p>Pro costs $9 a month, billed yearly.</p>\n", ""],
    ["</section>", "  <p>Cancel any time.</p>\n    </section>"],
    ['className="font-bold"', 'className="hidden"'],
    ['"~/components/pricing-plans"', '"~/components/other-plans"'],
    ["  PRICES,\n", "  OLD_PRICES as PRICES,\n"],
  ] as const) {
    expect(harmlessPricingEdit(FILE, PAGE, edit(from, to))).toBeFalse();
    expect(harmlessPricingEdit(FILE, PAGE, edit(from, to, withLoader))).toBeFalse();
  }
});

test("text that only looks like a harmless form holds", () => {
  const at = (line: string) => edit("const TRIAL_DAYS", `${line}\nconst TRIAL_DAYS`);
  for (const after of [
    at("// note\u2028PRICES.pro.month = 1;"),
    at("// note\rPRICES.pro.month = 1;"),
    at("/* a */ PRICES.pro.month = 1; /* b */"),
    at("/*#__PURE__*/"), // a bundler may drop the call below it
    at("/** @jsxImportSource other */"),
    at("export const loader = () => null"), // joins a next line that starts with "("
    at("export const loader = () => ({ month: 1 });"),
    at("export const loader = () => null;\nexport const loader = () => null;"),
    // below the import block the same text is copy
    edit("      <p>Pro", "// Now only 5 a month\n      <p>Pro"),
  ])
    expect(harmlessPricingEdit(FILE, PAGE, after)).toBeFalse();
  // `<h1` is a comparison here, not a tag
  const quoted = 'export const month = Number("<h1>"[2]);\n';
  expect(harmlessPricingEdit("src/pricing.ts", quoted, quoted.replace("h1", "h2"))).toBeFalse();
  const compare = 'import { h1, h2 } from "./x";\nexport const cheap = (a: number) => a <h1 ? 5 : 9;\n';
  expect(harmlessPricingEdit("src/pricing.ts", compare, compare.replace("a <h1", "a <h2"))).toBeFalse();
});

test("an empty loader holds where it could hide data or where the file is no page", () => {
  const add = (page: string) =>
    harmlessPricingEdit(FILE, page, page.replace("const TRIAL_DAYS", `${LOADER}const TRIAL_DAYS`));
  expect(add(PAGE)).toBeTrue();
  expect(add(`${PAGE}export * from "./data";\n`)).toBeFalse();
  expect(add(`${PAGE}export /* data */ * from "./data";\n`)).toBeFalse();
  expect(add(`${PAGE}export const clientLoader = () => PRICES;\n`)).toBeFalse();
  expect(add(PAGE.replace("export default function", "export function"))).toBeFalse();
  expect(harmlessPricingEdit(FILE, withLoader, PAGE)).toBeFalse();
  expect(harmlessPricingEdit("config/plans.json", "{}\n", "{}\n\n")).toBeFalse();
});

test("another file of the change trips on money words and on changed or moved numbers", () => {
  expect(mentionsMoney("![six game roles](/a.webp)\n", "![game roles](/a.webp)\n")).toBeFalse();
  expect(mentionsMoney('<h3 className="mt-8">\n', '<Title className="mt-8">\n')).toBeFalse();
  expect(mentionsMoney("a\n", "a\nconst trialDays = x;\n")).toBeTrue();
  expect(mentionsMoney("a\n", "a\nDùng thử ngay\n")).toBeTrue();
  expect(mentionsMoney("month: 9,\n", "month: 7,\n")).toBeTrue();
  expect(mentionsMoney("a: 9,\nb: x,\nc: 19,\n", "c: 19,\nb: x,\na: 9,\n")).toBeTrue();
});

const root = mkdtempSync(join(tmpdir(), "pricing-change-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = async (...args: string[]) => {
  const r = await realExec(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const put = (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
};
const GUIDE = "packages/website/content/guides/en/auto-role.md";

test("the merge decision reads the change from git: the real case passes, a price or a doubt waits for the owner", async () => {
  await git("init", "-q", "-b", "main");
  put({
    [FILE]: PAGE,
    [GUIDE]: "![The report listing six game roles](/a.webp)\n",
    "src/card.tsx": "const month = 9;\n",
  });
  await git("add", "-A");
  await git("commit", "-qm", "base");
  const base = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/remotes/origin/main", base);
  const s = resolveSettings({ autopilot: { product: "acme" } }, ".", { KIT_HOST_ENV: "" });
  const url = "https://example.com/acme/widget/pulls/1";
  const decide = async (files: Record<string, string>, exec: Exec = realExec) => {
    await git("checkout", "-q", "--detach", base);
    put(files);
    await git("add", "-A");
    await git("commit", "-qm", "change");
    const head = await git("rev-parse", "HEAD");
    return mergeDecision(s, exec, root, resolveJob("bugfix"), "run", "operator", "operator", [], head, undefined, url);
  };
  const owner = {
    allow: false,
    action: `needs: owner(money) price or plan change in ${FILE}: review and merge ${url}`,
  };
  const real = { [FILE]: withLoader, [GUIDE]: "![The report listing game roles](/a.webp)\n" };
  expect(await decide(real)).toMatchObject({ allow: true });
  expect(await decide({ ...real, [FILE]: edit("month: 9", "month: 7", withLoader) })).toMatchObject(owner);
  expect(await decide({ ...real, "src/card.tsx": "const month = 7;\n" })).toMatchObject(owner);
  expect(await decide({ "app/plans/new.ts": "export {};\n" })).toMatchObject({ allow: false });
  // git answering short, or not at all, is a doubt
  for (const bad of ["-s", "blob", "--raw"])
    expect(
      await decide(real, async (cmd, o) => {
        const r = await realExec(cmd, o);
        return cmd.includes(bad) ? { ...r, stdout: r.stdout.slice(0, -5) } : r;
      }),
    ).toMatchObject(owner);
  const short: Exec = async (cmd, o) => {
    const r = await realExec(cmd, o);
    return cmd.includes("--name-only") ? { ...r, stdout: r.stdout.slice(0, -5) } : r;
  };
  expect(await decide(real, short)).toMatchObject({ allow: false });
  expect(
    await pricingHoldOf(
      async () => ({ code: 0, stdout: "", stderr: "" }),
      root,
      "x",
      [FILE],
      DEFAULT_REVIEW.pricing,
      url,
    ),
  ).toMatchObject(owner);
});
