import { healthSchema } from "@khanhduy-portfolio/util/api";
import { expect, test, vi } from "vitest";
import { createApp } from "~/lib/create-app.ts";
import * as db from "~/lib/get-db.ts";

test("GET /healthz answers 200 with the identity (product, environment, release) and the D1 check, never cached", async () => {
  const response = await createApp().request("/healthz");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-robots-tag")).toBe("noindex");
  expect(healthSchema.parse(await response.json())).toMatchObject({
    ok: true,
    product: "khanhduy-portfolio",
    env: "test",
    release: "test",
    checks: { d1: true },
  });
});

test("GET /healthz answers 503 when D1 is unreachable", async () => {
  vi.spyOn(db, "getDb").mockImplementation(() => {
    throw new Error("D1 is down");
  });
  const response = await createApp().request("/healthz");
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ ok: false, checks: { d1: false } });
});
