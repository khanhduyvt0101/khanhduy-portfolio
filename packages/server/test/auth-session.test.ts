import { sessionSchema } from "@khanhduy-portfolio/util/api";
import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import { createApp } from "~/lib/create-app.ts";
import { outbox } from "~/lib/send-email.ts";
import worker from "~/lib/worker.ts";
import { fakeIngest } from "./support/fake-ingest.ts";
import { testEnv } from "./support/setup.ts";

const api = testEnv.API_URL;
const origin = testEnv.WEBSITE_URL;

/** `name=value` pairs of every Set-Cookie header, ready for a Cookie header. */
const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

test("magic link sign-in creates a session the API recognises", async () => {
  const app = createApp();

  const signedOut = await app.request(`${api}/api/session`);
  expect(sessionSchema.parse(await signedOut.json()).user).toBeNull();

  const asked = await app.request(`${api}/api/auth/sign-in/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: "ada@example.com", callbackURL: `${origin}/account` }),
  });
  expect(asked.status).toBe(200);

  // Outside production the email is captured, never sent.
  expect(outbox).toHaveLength(1);
  expect(outbox[0]).toMatchObject({ to: "ada@example.com", kind: "magic_link" });
  const link = outbox[0]?.text.match(/https:\/\/\S+\/api\/auth\/magic-link\/verify\S+/)?.[0];
  expect(link).toBeDefined();

  const verified = await app.request(String(link), { redirect: "manual" });
  expect(verified.status).toBe(302);
  expect(verified.headers.get("location")).toBe(`${origin}/account`);
  const cookie = cookiesOf(verified);
  expect(cookie).toContain("khanhduy-portfolio-test");

  const signedIn = await app.request(`${api}/api/session`, { headers: { cookie } });
  expect(sessionSchema.parse(await signedIn.json()).user).toMatchObject({ email: "ada@example.com", plan: "free" });

  // A checkout needs a session.
  const anonymous = await app.request(`${api}/api/billing/checkout`, {
    method: "POST",
    body: JSON.stringify({ plan: "pro" }),
  });
  expect(anonymous.status).toBe(401);
});

/**
 * The whole Worker (telemetry wrapper included) against a local fake ingest: sign-in events carry the user id, an
 * unhandled and a handled server error arrive with their context, and nothing at all is sent outside production.
 */
async function signInThroughWorker(appEnv: string) {
  const ingest = await fakeIngest();
  Object.assign(env, { APP_ENV: appEnv, APP_RELEASE: "rel-1", WATCH_KEY: "pk_fixture", WATCH_HOST: ingest.host });
  const pending: Promise<unknown>[] = [];
  const call = async (url: string, init?: RequestInit) => {
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} };
    const response = await worker.fetch(new Request(url, init), env as unknown as Env, ctx);
    await Promise.all(pending);
    return response;
  };
  await call(`${api}/api/auth/sign-in/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: "grace@example.com", callbackURL: `${origin}/account` }),
  });
  const link = outbox.at(-1)?.text.match(/https:\/\/\S+\/api\/auth\/magic-link\/verify\S+/)?.[0];
  const cookie = cookiesOf(await call(String(link), { redirect: "manual" }));
  const session = sessionSchema.parse(await (await call(`${api}/api/session`, { headers: { cookie } })).json());
  // Unhandled: checkout has no payment credentials in tests, so the route throws after the user is known.
  const failed = await call(`${api}/api/billing/checkout`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ plan: "pro" }),
  });
  expect(failed.status).toBe(500);
  // Handled: the webhook route reports its missing configuration from a catch-style branch.
  await call(`${api}/api/webhooks/polar`, { method: "POST", body: "{}" });
  await ingest.close();
  return { items: ingest.items, userId: session.user?.id };
}

test("production: sign-up, sign-in and server errors reach the ingest with release, environment, product and user", async () => {
  const { items, userId } = await signInThroughWorker("production");
  expect(userId).toBeDefined();
  const event = (name: string) => items.find((it) => it.type === "event" && it.name === name);
  expect(event("signed_up")).toMatchObject({
    distinct_id: userId,
    props: { method: "email" },
    environment: "production",
  });
  expect(event("signed_in")).toMatchObject({ distinct_id: userId, release: "rel-1" });
  expect(event("checkout_started")).toMatchObject({ distinct_id: userId, props: { plan: "pro" } });
  expect(JSON.stringify(items.filter((it) => it.type === "event"))).not.toContain("grace@example.com");

  const errors = items.filter((it) => it.type === "error");
  const thrown = (it: (typeof items)[number] | undefined) =>
    (
      it?.exception as { values: { type: string; value: string; stacktrace?: { frames: unknown[] } }[] } | undefined
    )?.values.at(-1);
  const unhandled = errors.find((it) => thrown(it)?.value.includes("POLAR_ACCESS_TOKEN"));
  expect(unhandled).toMatchObject({ release: "rel-1", environment: "production", distinct_id: userId });
  expect(unhandled?.tags).toMatchObject({ product: "khanhduy-portfolio", where: "worker_fetch" });
  expect(thrown(unhandled)?.type).toBe("Error");
  expect(thrown(unhandled)?.stacktrace?.frames.length).toBeGreaterThan(0);
  const handled = errors.find((it) => thrown(it)?.value.includes("POLAR_WEBHOOK_SECRET"));
  expect(handled).toMatchObject({ release: "rel-1", environment: "production" });
  expect(handled?.tags).toMatchObject({ product: "khanhduy-portfolio", where: "polar_webhook", handled: "true" });
});

test("preview, development and test send nothing, even with a key and a host", async () => {
  for (const appEnv of ["preview", "development", "test"]) {
    const { items } = await signInThroughWorker(appEnv);
    expect(items).toHaveLength(0);
  }
});
