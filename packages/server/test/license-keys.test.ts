import { env } from "cloudflare:workers";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { createApp } from "~/lib/create-app.ts";
import { POLAR_API_VERSION } from "~/lib/polar.ts";

/** Money path: a native app's license check goes to the provider with the pinned version, and only a definite
 * provider "no" reaches the app as a "no" (a removed version or an outage must never read as an invalid key). */
function provider(status: number, body: unknown) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return new Response(body === null ? null : JSON.stringify(body), { status });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const post = (action: string, body: unknown) =>
  createApp().request(`/api/license-keys/${action}`, { method: "POST", body: JSON.stringify(body) });

test("validate goes to the provider with the pinned version and this server's organization; answers id and status", async () => {
  Object.assign(env, { POLAR_ACCESS_TOKEN: "fixture-token" });
  const calls = provider(200, { id: "key_1", status: "granted", customer: { email: "a@b.c" } });
  const response = await post("validate", { key: "K-1", activation_id: "act_1", organization_id: "someone-else" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: "key_1", status: "granted" });
  expect(calls[0]?.url).toBe("https://sandbox-api.polar.sh/v1/license-keys/validate");
  expect(calls[0]?.headers["polar-version"]).toBe(POLAR_API_VERSION);
  expect(calls[0]?.body).toEqual({ key: "K-1", organization_id: "org_fixture", activation_id: "act_1" });
  // The constant is the SDK import's version: one pin for the whole server.
  expect(readFileSync(fileURLToPath(new URL("../lib/polar.ts", import.meta.url).href), "utf8")).toContain(
    `@polar-sh/sdk/${POLAR_API_VERSION}"`,
  );
});

test("without a token the public endpoint is used; activate answers the activation id", async () => {
  const calls = provider(200, { id: "act_9", license_key_id: "key_1" });
  const response = await post("activate", { key: "K-1", label: "Mac" });
  expect(await response.json()).toEqual({ id: "act_9" });
  expect(calls[0]?.url).toBe("https://sandbox-api.polar.sh/v1/customer-portal/license-keys/activate");
});

test("the provider's definite answers pass through; a removed version or an outage is 502, never a no", async () => {
  provider(404, { error: "ResourceNotFound", detail: "Not found" });
  expect((await post("validate", { key: "K-1" })).status).toBe(404);
  provider(403, { error: "NotPermitted", detail: "limit" });
  expect((await post("activate", { key: "K-1", label: "Mac" })).status).toBe(403);
  provider(404, { detail: "Not Found" });
  expect((await post("validate", { key: "K-1" })).status).toBe(502);
  provider(200, { detail: "changed shape" });
  expect((await post("validate", { key: "K-1" })).status).toBe(502);
  vi.stubGlobal("fetch", async () => {
    throw new Error("down");
  });
  expect((await post("validate", { key: "K-1" })).status).toBe(502);
  provider(204, null);
  expect((await post("deactivate", { key: "K-1", activation_id: "act_1" })).status).toBe(204);
});

test("no organization configured: 503, so the app asks the provider itself", async () => {
  Object.assign(env, { POLAR_ORGANIZATION_ID: "" });
  expect((await post("validate", { key: "K-1" })).status).toBe(503);
});
