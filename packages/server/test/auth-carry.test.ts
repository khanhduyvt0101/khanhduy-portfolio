import { serializeTouch } from "@khanhduy-portfolio/util/attribution";
import { env } from "cloudflare:workers";
import { expect, test, vi } from "vitest";
import { resetAuth } from "~/lib/create-auth.ts";
import { outbox } from "~/lib/send-email.ts";
import worker from "~/lib/worker.ts";
import { fakeIngest } from "./support/fake-ingest.ts";
import { testEnv } from "./support/setup.ts";

const api = testEnv.API_URL;
const origin = testEnv.WEBSITE_URL;
const touch = serializeTouch({
  channel: "youtube",
  campaign: "launch",
  content: "dQw4w9WgXcQ",
  landing: "/",
  at: 1_764_547_200,
});
const touchCookie = `first_touch=${touch}; last_touch=${touch}`;

/** `name=value` pairs of every Set-Cookie header, ready for a Cookie header. */
const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

/** The whole Worker in production against a local fake ingest, so the events are the ones a real sign-in sends. */
async function production() {
  const ingest = await fakeIngest();
  Object.assign(env, { APP_ENV: "production", APP_RELEASE: "rel-1", WATCH_KEY: "pk_fixture", WATCH_HOST: ingest.host });
  const pending: Promise<unknown>[] = [];
  const call = async (url: string, init?: RequestInit) => {
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} };
    const response = await worker.fetch(new Request(url, init), env as unknown as Env, ctx);
    await Promise.all(pending);
    return response;
  };
  const events = async () => {
    await ingest.close();
    return ingest.items.filter((it) => it.type === "event");
  };
  return { call, events };
}

// tracking.md rule 11: the touch rides through every sign-in redirect, so a sign-up whose browser lost the touch
// cookies on the way (mail link opened elsewhere, OAuth return without cookies) still knows where the person came from.
test("magic link opened in a browser without touch cookies: signed_up keeps first_touch, cookies come back", async () => {
  const { call, events } = await production();
  await call(`${api}/api/auth/sign-in/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, cookie: touchCookie },
    body: JSON.stringify({ email: "lin@example.com", callbackURL: `${origin}/account` }),
  });
  const link = outbox.at(-1)?.text.match(/https:\/\/\S+\/api\/auth\/magic-link\/verify\S+/)?.[0];
  expect(link).toContain("kt%3D");
  const verified = await call(String(link), { redirect: "manual" });
  expect(verified.status).toBe(302);
  expect(verified.headers.get("location")).toBe(`${origin}/account`);
  const set = verified.headers.getSetCookie();
  expect(set.find((c) => c.startsWith("first_touch="))).toContain(`first_touch=${touch}; Max-Age=7776000`);
  expect(set.find((c) => c.startsWith("last_touch="))).toContain("HttpOnly");

  const sent = await events();
  const signedUp = sent.find((it) => it.name === "signed_up");
  expect(signedUp?.props).toMatchObject({
    method: "email",
    first_touch_channel: "youtube",
    first_touch_campaign: "launch",
    first_touch_content: "dQw4w9WgXcQ",
  });
  expect(sent.find((it) => it.name === "signed_in")?.props).toMatchObject({
    method: "email",
    first_touch_channel: "youtube",
  });
  expect(JSON.stringify(sent)).not.toContain("lin@example.com");
});

test("OAuth (Google) round trip with the touch cookies cleared: signed_up and signed_in keep first_touch", async () => {
  const { call, events } = await production();
  Object.assign(env, { GOOGLE_CLIENT_ID: "client-fixture", GOOGLE_CLIENT_SECRET: "secret-fixture" });
  resetAuth();
  const started = await call(`${api}/api/auth/sign-in/social`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, cookie: touchCookie },
    body: JSON.stringify({ provider: "google", callbackURL: `${origin}/account` }),
  });
  expect(started.status).toBe(200);
  const { url } = (await started.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  expect(state).toBeTruthy();
  // Better Auth's own state cookie stays; the touch cookies are gone when the provider sends the visitor back.
  const authCookies = cookiesOf(started);
  expect(authCookies).not.toContain("first_touch");

  const idToken = [
    btoa(JSON.stringify({ alg: "none", typ: "JWT" })),
    btoa(
      JSON.stringify({
        sub: "g-123",
        email: "kim@example.com",
        email_verified: true,
        name: "Kim",
        aud: "client-fixture",
      }),
    ),
    "",
  ]
    .map((part) => part.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"))
    .join(".");
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    if (target.startsWith("https://oauth2.googleapis.com/token"))
      return Response.json({ access_token: "at-fixture", id_token: idToken, token_type: "Bearer", expires_in: 3600 });
    return realFetch(input, init);
  });
  const back = await call(
    `${api}/api/auth/callback/google?code=code-fixture&state=${encodeURIComponent(String(state))}`,
    {
      headers: { cookie: authCookies },
      redirect: "manual",
    },
  );
  expect(back.status).toBe(302);
  expect(back.headers.get("location")).toBe(`${origin}/account`);
  expect(back.headers.getSetCookie().some((c) => c.startsWith(`first_touch=${touch};`))).toBe(true);

  const sent = await events();
  expect(sent.find((it) => it.name === "signed_up")?.props).toMatchObject({
    method: "google",
    first_touch_channel: "youtube",
    first_touch_content: "dQw4w9WgXcQ",
  });
  expect(sent.find((it) => it.name === "signed_in")?.props).toMatchObject({
    method: "google",
    first_touch_channel: "youtube",
  });
});

test("a sign-in with no touch carries nothing and a declined visitor gets no touch cookie back", async () => {
  const { call } = await production();
  await call(`${api}/api/auth/sign-in/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: "ola@example.com", callbackURL: `${origin}/account` }),
  });
  expect(outbox.at(-1)?.text).not.toContain("kt%3D");
  await call(`${api}/api/auth/sign-in/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, cookie: touchCookie },
    body: JSON.stringify({ email: "eve@example.com", callbackURL: `${origin}/account` }),
  });
  const link = outbox.at(-1)?.text.match(/https:\/\/\S+\/api\/auth\/magic-link\/verify\S+/)?.[0];
  const verified = await call(String(link), { redirect: "manual", headers: { "sec-gpc": "1" } });
  expect(verified.headers.get("location")).toBe(`${origin}/account`);
  expect(verified.headers.getSetCookie().some((c) => c.includes("_touch="))).toBe(false);
});
