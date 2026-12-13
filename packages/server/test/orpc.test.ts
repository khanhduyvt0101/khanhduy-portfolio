import { env } from "cloudflare:workers";
import { createORPCClient, ORPCError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { expect, test, vi } from "vitest";
import { createApp } from "~/lib/create-app.ts";
import type { Router } from "~/lib/router.ts";
import { outbox } from "~/lib/send-email.ts";
import { testEnv } from "./support/setup.ts";

// The cashbook guard runs the paid call as is: these tests are about auth and oRPC, not cost reporting.
vi.mock("~/lib/cashbook.ts", () => ({
  cashbook: () => ({ guard: (_cost: unknown, run: () => unknown) => run(), setWaitUntil() {} }),
  resetCashbook() {},
}));

const api = testEnv.API_URL;
const origin = testEnv.APP_URL;
const linkPattern = /https:\/\/\S+\/api\/auth\/magic-link\/verify\S+/;

/** `name=value` pairs of every Set-Cookie header, ready for a Cookie header. */
const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

/** Asks for a magic link from the signed-in app's origin; returns the link from the email `read` finds. */
async function signIn(app: ReturnType<typeof createApp>, email: string, read: () => string | undefined) {
  const asked = await app.request(`${api}/api/auth/sign-in/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, callbackURL: `${origin}/` }),
  });
  expect(asked.status).toBe(200);
  const link = read()?.match(linkPattern)?.[0];
  expect(link).toBeDefined();
  const verified = await app.request(String(link), { redirect: "manual" });
  expect(verified.headers.get("location")).toBe(`${origin}/`);
  return cookiesOf(verified);
}

/**
 * The same client the app package builds (`client/src/lib/api.ts`), with the Worker in place of the network.
 * `statuses` records the HTTP status of every answer.
 */
function clientFor(app: ReturnType<typeof createApp>, cookie = "") {
  const statuses: number[] = [];
  const link = new RPCLink({
    url: `${api}/rpc`,
    fetch: async (request, init) => {
      const headers = new Headers(request.headers);
      headers.set("origin", origin);
      if (cookie) headers.set("cookie", cookie);
      const response = await app.request(new Request(request, { ...init, headers }));
      statuses.push(response.status);
      return response;
    },
  });
  const client: RouterClient<Router> = createORPCClient(link);
  return { client, statuses };
}

const codeOf = (error: unknown) => (error instanceof ORPCError ? error.code : String(error));

test("the client calls the server through oRPC: signed out 401, bad input 400, signed in adds and lists", async () => {
  const app = createApp();
  const anonymous = clientFor(app);
  expect(await anonymous.client.me()).toBeNull();
  const refused = await anonymous.client.notes.list().catch((error: unknown) => error);
  expect(codeOf(refused)).toBe("UNAUTHORIZED");
  expect(anonymous.statuses).toEqual([200, 401]);

  const cookie = await signIn(app, "ada@example.com", () => outbox.at(-1)?.text);
  const { client, statuses } = clientFor(app, cookie);
  expect(await client.me()).toMatchObject({ email: "ada@example.com", plan: "free" });
  await client.notes.add({ text: "  first note  " });
  const [listed] = await client.notes.list();
  expect(listed).toMatchObject({ text: "first note" });

  // Inputs are checked with the shared schema before the procedure runs.
  const invalid = await client.notes.add({ text: "" }).catch((error: unknown) => error);
  expect(codeOf(invalid)).toBe("BAD_REQUEST");
  expect(statuses).toEqual([200, 200, 200, 400]);
});

test("production: the magic link goes out through the EMAIL binding and signs the user in", async () => {
  const sent: { to: string; subject: string; text: string }[] = [];
  Object.assign(env, {
    APP_ENV: "production",
    EMAIL: { send: async (mail: { to: string; subject: string; text: string }) => void sent.push(mail) },
  });
  const app = createApp();
  const cookie = await signIn(app, "grace@example.com", () => sent.at(-1)?.text);
  expect(outbox).toHaveLength(0);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: "grace@example.com" });
  expect(await clientFor(app, cookie).client.me()).toMatchObject({ email: "grace@example.com" });
});

test("service procedures: the bot's token is accepted; no token, a wrong one or no secret configured is 401", async () => {
  const app = createApp();
  const service = (token?: string) => {
    const link = new RPCLink({
      url: `${api}/rpc`,
      headers: token ? { "x-service-token": token } : {},
      fetch: async (request, init) => app.request(new Request(request, init)),
    });
    const client: RouterClient<Router> = createORPCClient(link);
    return client;
  };
  const token = "fixture-service-token";
  expect(
    codeOf(
      await service(token)
        .status()
        .catch((error: unknown) => error),
    ),
  ).toBe("UNAUTHORIZED");
  Object.assign(env, { SERVICE_TOKEN: token });
  expect(
    codeOf(
      await service()
        .status()
        .catch((error: unknown) => error),
    ),
  ).toBe("UNAUTHORIZED");
  expect(
    codeOf(
      await service("wrong")
        .status()
        .catch((error: unknown) => error),
    ),
  ).toBe("UNAUTHORIZED");
  expect(await service(token).status()).toEqual({ ok: true, notes: 0 });
});
