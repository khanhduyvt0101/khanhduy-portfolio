/**
 * `bun scripts/store-pages.ts <config>` (from `packages/website`, after the build): asks the finished Worker for its pages and keeps the answers
 * beside the browser's files (`lib/stored-pages.ts`). `<config>` is the release's own (`writeWorkerConfig`): its vars stand in the pages,
 * and the live status is read from its KV namespace. `deploy.ts` and `preview.ts` call this.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { windowPartAt } from "../components/mini/layout.ts";
import { isStale, parseStatus, STATUS_KEY } from "../lib/status.ts";
import { clockWords, homeKey, MISSING, STORE, type StoredPage, type StoredPages } from "../lib/stored-pages.ts";
import { run } from "./lib/run.ts";

const HOUR = 3_600_000;
const config = process.argv[2];
if (!config) throw new Error("usage: bun scripts/store-pages.ts <build/server/wrangler.*.gen.json>");
const server = dirname(config);
const { vars, compatibility_date, compatibility_flags, main, kv_namespaces } = JSON.parse(
  readFileSync(config, "utf8"),
) as {
  vars: Record<string, string>;
  compatibility_date: string;
  compatibility_flags: string[];
  main: string;
  kv_namespaces: { binding: string; id: string }[];
};
const origin = vars.WEBSITE_URL;
const kv = kv_namespaces.find(({ binding }) => binding === "STATUS")?.id;
if (!origin || !kv) throw new Error(`${config} has no WEBSITE_URL or no STATUS`);
const folder = join(server, "../client", STORE);
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });

const raw = run([
  "bunx",
  "wrangler",
  "kv",
  "key",
  "get",
  STATUS_KEY,
  "--namespace-id",
  kv,
  "--remote",
  "-c",
  config,
]).stdout;
const status = parseStatus(JSON.parse(raw));
if (!status) throw new Error("the live status cannot be read");

// ---- the finished Worker in the same runtime as at Cloudflare, without a network, with a clock that can be set
interface Runtime {
  ready: Promise<URL>;
  getKVNamespace(name: string): Promise<{ put(key: string, value: string): Promise<void> }>;
  dispose(): Promise<void>;
}
// the one that this wrangler deploys and tests with
const {
  Miniflare,
  convertV4MiniflareOptions,
  Response: Answer,
} = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"))("miniflare") as {
  Miniflare: new (options: object) => Runtime;
  convertV4MiniflareOptions?: (options: object) => object;
  Response: typeof Response;
};
const CLOCK = `import worker from "./${main}";
const Real = Date;
let now;
globalThis.Date = class Date extends Real {
  constructor(...parts) { parts.length ? super(...parts) : super(Date.now()); }
  static now() { return now ?? Real.now(); }
};
export default { fetch(request, env, ctx) {
  const { pathname, search } = new URL(request.url);
  now = Number(request.headers.get("x-store-at"));
  return worker.fetch(new Request("${origin}" + pathname + search, request), env, ctx);
} };`;
const KINDS: Record<string, string> = { js: "ESModule", wasm: "CompiledWasm", bin: "Data", txt: "Text" };
const built = readdirSync(server, { recursive: true, encoding: "utf8" }).flatMap((name) => {
  const type = KINDS[name.split(".").at(-1) ?? ""];
  return type && name !== "store-clock.js" ? [{ type, path: join(server, name) }] : [];
});
const lists = built.filter(({ path }) => /\/pages-[\w-]+\.txt$/.test(path)).map(({ path }) => path);
const [list] = lists;
if (!list || lists.length > 1) throw new Error(`expected one list of pages in ${server}, found ${lists.length}`);
writeFileSync(list, "");
const options = {
  modulesRoot: server,
  modules: [{ type: "ESModule", path: join(server, "store-clock.js"), contents: CLOCK }, ...built],
  compatibilityDate: compatibility_date,
  compatibilityFlags: compatibility_flags,
  bindings: { ...vars, CF_VERSION_METADATA: { id: "", tag: "", timestamp: "" } },
  kvNamespaces: ["STATUS"],
  outboundService: () => new Answer(null, { status: 503 }),
  cf: false,
};
const runtime = new Miniflare(convertV4MiniflareOptions?.(options) ?? options);
const local = await runtime.ready;
await (await runtime.getKVNamespace("STATUS")).put(STATUS_KEY, raw);

/** Not the page's own, or added anew by the server that gives it out. */
const DROP = new Set(["date", "content-length", "transfer-encoding", "connection", "keep-alive", "content-encoding"]);
async function store(path: string, wanted: number, at: number, isHome = false): Promise<StoredPage> {
  // a plain `fetch` of the local address: `dispatchFetch` under Bun asks the real one. A crawler gets the whole page at once
  const answer = await fetch(new URL(path, local), {
    redirect: "manual",
    headers: { "user-agent": "Googlebot/2.1", accept: "*/*", "accept-encoding": "identity", "x-store-at": String(at) },
  });
  let body = await answer.text();
  if (answer.status !== wanted) throw new Error(`${path}: ${answer.status} instead of ${wanted}`);
  if (answer.headers.has("set-cookie")) throw new Error(`${path}: a stored page must not set a cookie`);
  if (body.includes("{{")) throw new Error(`${path}: "{{" stands in the page already`);
  if (isHome) {
    // each of these words stands once, in a place we know; anything else means the page was changed
    const places = [
      (word: string) => `"now\\",${word},`,
      (word: string) => `<time dateTime="${word}">`,
      (word: string) => `">${word}</time>`,
      (word: string) => `© <!-- -->${word}<!-- --> Khanh Duy`,
    ];
    for (const [i, [mark, word]] of clockWords(at).entries()) {
      const place = places[i];
      if (!place || body.split(place(word)).length !== 2) throw new Error(`${path}: ${mark} is not where it was`);
      body = body.replace(place(word), () => place(mark));
    }
    if (body.includes(String(at)) || body.includes(new Date(at).toISOString()))
      throw new Error(`${path}: the time stands in one more place`);
  }
  const headers = [...answer.headers].filter(([name]) => !DROP.has(name)) as [string, string][];
  const file = `${Bun.hash(body).toString(36)}.txt`;
  writeFileSync(join(folder, file), body);
  return { status: wanted, headers, file };
}

const pages: StoredPages["pages"] = {};
// two days from the status on: every time of day while it is fresh and when it is old
const from = Date.parse(status.updatedAt) + 1234;
for (let at = from; at < from + 48 * HOUR; at += HOUR / 2) {
  const key = homeKey(windowPartAt(at), isStale(status, at));
  pages[key] ??= await store("/", 200, at, true);
}
if (Object.keys(pages).length !== 6) throw new Error(`the home page has ${Object.keys(pages)} instead of 6 kinds`);
const now = Date.now();
for (const path of ["/robots.txt", "/sitemap.xml", "/llms.txt"]) pages[path] = await store(path, 200, now);
pages["/indexnow.txt"] = await store("/indexnow.txt", vars.INDEXNOW_KEY ? 200 : 404, now);
pages[MISSING] = await store("/no-page", 404, now);
await runtime.dispose();
writeFileSync(list, JSON.stringify({ statusAt: status.updatedAt, pages } satisfies StoredPages));
console.log(`stored ${Object.keys(pages).length} answers in ${folder}`);
