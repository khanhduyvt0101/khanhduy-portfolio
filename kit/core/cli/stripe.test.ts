// kit stripe catalog: spec loading, key/mode refusals, plan/--check/apply against a stubbed Stripe API (no live calls).
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./src/run.ts";

const dirs: string[] = [];
const realFetch = globalThis.fetch;
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  globalThis.fetch = realFetch;
  delete process.env.STRIPE_SECRET_KEY;
});

const SPEC = `export const catalog = (mode) => ({
  tagKey: "acme",
  products: [{ tag: "pro", name: "Acme Pro", taxCode: "txcd_10103001", prices: [
    { lookupKey: "acme_pro_month", amount: 900, interval: "month" },
    { lookupKey: "acme_e2e", amount: 0, interval: "month", testOnly: true },
  ] }],
  webhook: { url: "https://api.acme.example/api/webhooks/stripe", events: ["invoice.paid"], apiVersion: "2026-01-28.clover" },
});
`;

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kit-stripe-"));
  dirs.push(dir);
  writeFileSync(join(dir, "stripe-catalog.ts"), SPEC);
  return dir;
}

/** A Stripe account holding the pro product and its monthly price; records every POST. */
function stub(withEndpoint: boolean) {
  const posts: string[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = init?.headers as Record<string, string>;
    if (headers["stripe-version"] !== "2026-01-28.clover")
      return Response.json({ error: { type: "x" } }, { status: 400 });
    if (init?.method === "POST") {
      posts.push(url.pathname);
      return Response.json({ id: `new_${posts.length}`, secret: "whsec_created" });
    }
    const data = url.pathname.endsWith("/products")
      ? [{ id: "prod_1", name: "Acme Pro", tax_code: "txcd_10103001", metadata: { acme: "pro" } }]
      : url.pathname.endsWith("/prices")
        ? [
            {
              id: "price_1",
              lookup_key: "acme_pro_month",
              unit_amount: 900,
              currency: "usd",
              recurring: { interval: "month", interval_count: 1 },
              product: "prod_1",
              tax_behavior: "exclusive",
            },
          ]
        : withEndpoint
          ? [
              {
                id: "we_1",
                url: "https://api.acme.example/api/webhooks/stripe",
                enabled_events: ["invoice.paid"],
                status: "enabled",
                api_version: "2026-01-28.clover",
              },
            ]
          : [];
    return Response.json({ data, has_more: false });
  }) as typeof fetch;
  return posts;
}

const kit = (dir: string, ...argv: string[]) => run(["stripe", "catalog", ...argv, "--dir", dir], true);

test("refuses without a key, with a publishable key, and on a mode mismatch", async () => {
  const dir = repo();
  expect((await kit(dir, "plan")).code).toBe(3);
  process.env.STRIPE_SECRET_KEY = "pk_live_x";
  expect((await kit(dir, "plan")).code).toBe(3);
  process.env.STRIPE_SECRET_KEY = "rk_test_x";
  const r = await kit(dir, "plan", "--mode", "live");
  expect(r.code).toBe(5);
  expect(r.reason).toContain("test key");
});

test("live plan of a matching account: 0 changes (test-only prices skipped); --check passes", async () => {
  const dir = repo();
  process.env.STRIPE_SECRET_KEY = "rk_live_x";
  const posts = stub(true);
  const r = await kit(dir, "plan", "--check");
  expect(r.code).toBe(0);
  expect(r.data).toMatchObject({ mode: "live", changes: [], prices: { acme_pro_month: "price_1" } });
  expect(posts).toEqual([]);
});

test("test plan lists the missing test-only price; --check fails; apply creates it, live apply needs --yes", async () => {
  const dir = repo();
  process.env.STRIPE_SECRET_KEY = "rk_test_x";
  const posts = stub(false);
  const plan = await kit(dir, "plan", "--check");
  expect(plan.code).toBe(5);
  expect((plan.data as { changes: string[] }).changes).toEqual([
    "create price acme_e2e (0 usd/month): missing",
    "create webhook endpoint https://api.acme.example/api/webhooks/stripe",
  ]);
  const secret = join(dir, "whsec");
  const out = join(dir, "ids.json");
  const applied = await kit(dir, "apply", "--webhook-secret-out", secret, "--out", out);
  expect(applied.code).toBe(0);
  expect(posts).toEqual(["/v1/prices", "/v1/webhook_endpoints"]);
  expect(readFileSync(secret, "utf8")).toBe("whsec_created");
  expect(statSync(secret).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ mode: "test", webhookEndpoint: "new_2" });
  expect(JSON.stringify(applied)).not.toContain("whsec_created");
  process.env.STRIPE_SECRET_KEY = "rk_live_x";
  stub(false);
  expect((await kit(dir, "apply")).code).toBe(4);
});

test("a missing spec is a checks failure naming the file", async () => {
  const dir = repo();
  process.env.STRIPE_SECRET_KEY = "rk_test_x";
  stub(true);
  const r = await kit(dir, "plan", "--spec", "nope.ts");
  expect(r.code).toBe(5);
  expect(r.reason).toContain("nope.ts");
});

test("apply refuses an existing secret file and leaves no empty secret file when no endpoint is created", async () => {
  const dir = repo();
  process.env.STRIPE_SECRET_KEY = "rk_test_x";
  stub(false);
  const existing = join(dir, "taken");
  writeFileSync(existing, "x");
  const r = await kit(dir, "apply", "--webhook-secret-out", existing);
  expect(r.code).toBe(5);
  expect(readFileSync(existing, "utf8")).toBe("x");
  expect((await kit(dir, "apply", "--webhook-secret-out", join(dir, "s"), "--out", join(dir, "s"))).code).toBe(5);
  stub(true);
  const fresh = join(dir, "fresh-secret");
  expect((await kit(dir, "apply", "--webhook-secret-out", fresh)).code).toBe(0);
  expect(existsSync(fresh)).toBe(false);
});
