#!/usr/bin/env bun
/**
 * The keyword queue of the `keywords` and `blog` jobs (standard `growth.md` rule 17, prompt `keywords.md`).
 *
 *   bun kit/core/autopilot/scripts/keywords.ts check  [--file docs/seo/keywords.json] [--need 2]   schema + duplicates, and
 *                                                       with `blog.weekly` the keyword rule of new items; exit 1 on a problem
 *                                                       (`--need N`: also when fewer than N new items can be written)
 *   bun kit/core/autopilot/scripts/keywords.ts status [--file ...]                      counts: todo refresh/new, stale, used;
 *                                                       `next_tool`: the free tool candidate to build next (`tools`)
 *   bun kit/core/autopilot/scripts/keywords.ts next   [--file ...] [--n 1]              the todo items the blog job takes next
 *   bun kit/core/autopilot/scripts/keywords.ts use <id> --by <post slug> [--file ...]   mark an item used (the blog job)
 *   bun kit/core/autopilot/scripts/keywords.ts suggest --lang vi [--market VN] <keyword>...           free autocomplete
 *   bun kit/core/autopilot/scripts/keywords.ts data ideas|volume|serp --lang en [--market US] [--limit 50] <keyword>...
 *   bun kit/core/autopilot/scripts/keywords.ts spend [--add <usd> --op <what>]         this week's paid data spend and cap;
 *                                                       --add books a call made through the host's data tool
 *
 * `data` runs the host's keyword data command (`KIT_KEYWORD_DATA`, in the environment or /etc/kit/host.env) under a
 * weekly cap per product (`KIT_KEYWORD_DATA_CAP_USD`, default 1 USD) with a cache; none set = it says so and the job
 * works from the search numbers and `suggest`. Output is JSON on stdout. Exit 2 = bad usage.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { weekStart } from "../src/blog-week.ts";
import { loadSettings } from "../src/config.ts";
import {
  addSpend,
  DATA_OPS,
  type DataOp,
  keywordData,
  newItems,
  nextItems,
  nextTool,
  QUEUE_FILE,
  queueStatus,
  readQueue,
  usedPostSlugProblem,
  useItem,
  weekSpend,
} from "../src/keywords.ts";

const args = process.argv.slice(2);
const cmd = args.shift() ?? "";
const flag = (name: string, fallback?: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};

function repoRoot(): string {
  let dir = resolve(".");
  for (;;) {
    if (existsSync(join(dir, ".kit", "manifest.json")) || existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return resolve(".");
    dir = up;
  }
}

function productId(root: string): string {
  const given = flag("product") ?? process.env.KIT_KEYWORD_PRODUCT;
  if (given) return given;
  try {
    const m = JSON.parse(readFileSync(join(root, ".kit", "manifest.json"), "utf8")) as { product?: { id?: string } };
    if (m.product?.id) return m.product.id;
  } catch {}
  return "product";
}

const print = (v: unknown) => console.log(JSON.stringify(v, null, 1));
const usage = () => {
  console.error("usage: keywords.ts check|status|next|use|suggest|data|spend (see the header of this file)");
  process.exit(2);
};

const root = repoRoot();
const file = resolve(root, flag("file") ?? QUEUE_FILE);
const product = productId(root);
/** The product's difficulty cap for new posts, or undefined without `autopilot.blog.weekly`. */
const cap = async (): Promise<number | undefined> =>
  existsSync(join(root, "kit.config.ts")) ? (await loadSettings(root)).blogWeekly?.maxDifficulty : undefined;

if (cmd === "check") {
  const need = Number(flag("need", "0")) || 0;
  const { queue, errors } = readQueue(file);
  const max = await cap();
  if (queue && max !== undefined) {
    const start = weekStart(Date.now());
    for (const it of queue.items) {
      if (Date.parse(it.used_at ?? "") < start) continue;
      const problem = usedPostSlugProblem(it);
      if (problem) errors.push(problem);
    }
  }
  const open = queue && max !== undefined ? newItems(queue, max) : null;
  if (open) {
    for (const r of open.refused)
      errors.push(`${r.id}: ${r.why} (skip it, or \`below_threshold\` when nothing passes)`);
    const usable = open.passing.length + open.below.length;
    if (usable < need) errors.push(`${usable} new item(s) can be written, needs ${need}`);
  }
  print({
    file,
    ok: !errors.length,
    items: queue?.items.length ?? 0,
    ...(open ? { max_difficulty: max, new_passing: open.passing.length, new_below_threshold: open.below.length } : {}),
    errors: errors.slice(0, 50),
  });
  process.exit(errors.length ? 1 : 0);
} else if (cmd === "status") {
  const { queue, errors } = readQueue(file);
  if (!queue) {
    print({ file, ok: false, errors: errors.slice(0, 20) });
    process.exit(1);
  }
  print({ file, ok: true, ...queueStatus(queue), next_tool: nextTool(queue) });
} else if (cmd === "next") {
  const n = Number(flag("n", "1")) || 1;
  const { queue, errors } = readQueue(file);
  if (!queue) {
    print({ file, ok: false, errors: errors.slice(0, 20) });
    process.exit(1);
  }
  print(nextItems(queue, await cap()).slice(0, n));
} else if (cmd === "use") {
  const by = flag("by");
  const id = args[0];
  if (!id || !by) usage();
  const { queue, errors } = readQueue(file);
  if (!queue) {
    print({ file, ok: false, errors: errors.slice(0, 20) });
    process.exit(1);
  }
  try {
    const updated = useItem(queue, id as string, by as string);
    const used = updated.items.find((it) => it.id === id);
    if (used && (await cap()) !== undefined) {
      const problem = usedPostSlugProblem(used);
      if (problem) throw new Error(problem);
    }
    writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`);
  } catch (e) {
    print({ ok: false, error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  }
  print({ ok: true, used: id, by });
} else if (cmd === "suggest" || cmd === "data") {
  const op = (cmd === "suggest" ? "suggest" : args.shift()) as DataOp;
  if (op !== "suggest" && !DATA_OPS.includes(op as (typeof DATA_OPS)[number])) usage();
  const lang = flag("lang");
  const market = flag("market");
  const limit = flag("limit");
  if (!lang || !args.length) usage();
  const answer = await keywordData(
    {
      op,
      keywords: args,
      lang: lang as string,
      ...(market ? { market } : {}),
      ...(limit ? { limit: Number(limit) } : {}),
    },
    { product },
  );
  print(answer);
} else if (cmd === "spend") {
  const add = flag("add");
  const op = flag("op") ?? "tool";
  if (add !== undefined) {
    const usd = Number(add);
    if (!Number.isFinite(usd) || usd < 0) usage();
    addSpend({ product }, op, usd);
  }
  print(weekSpend({ product }));
} else usage();
