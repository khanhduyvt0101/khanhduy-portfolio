import { expect, test } from "vitest";
import { checkContact, contactFailure, contactUserId, feedbackMeta, isAllowedOrigin } from "~/lib/contact.ts";

/** Essential flow: the contact form forwards real messages only, with the form's limits, and bots learn nothing. */

const valid = {
  name: "Ada",
  email: "ada@example.com",
  topic: "Project idea",
  message: "Hello there, I have an idea.",
  website: "",
  elapsed_ms: 5000,
};

test("a valid message passes, trimmed", () => {
  expect(checkContact({ ...valid, name: "  Ada  " })).toEqual({
    kind: "ok",
    data: { name: "Ada", email: "ada@example.com", topic: "Project idea", message: "Hello there, I have an idea." },
  });
});

test("the honeypot and a too-fast send are bots, before any field error", () => {
  expect(checkContact({ ...valid, website: "https://spam.test" })).toEqual({ kind: "bot" });
  expect(checkContact({ ...valid, elapsed_ms: 1999 })).toEqual({ kind: "bot" });
  expect(checkContact({ ...valid, elapsed_ms: undefined })).toEqual({ kind: "bot" });
  expect(checkContact({ ...valid, website: "x", email: "nope" })).toEqual({ kind: "bot" });
});

test("fields keep the form's limits", () => {
  const field = (patch: Record<string, unknown>) => {
    const r = checkContact({ ...valid, ...patch });
    return r.kind === "invalid" ? r.field : r.kind;
  };
  expect(field({ name: "" })).toBe("name");
  expect(field({ name: "a".repeat(101) })).toBe("name");
  expect(field({ name: "a".repeat(100) })).toBe("ok");
  expect(field({ email: "not-an-email" })).toBe("email");
  expect(field({ topic: "Spam" })).toBe("topic");
  expect(field({ message: "too short" })).toBe("message");
  expect(field({ message: `   ${"a".repeat(9)}   ` })).toBe("message");
  expect(field({ message: "a".repeat(4001) })).toBe("message");
  expect(field({ message: "a".repeat(4000) })).toBe("ok");
  expect(checkContact(null).kind).toBe("invalid");
  expect(checkContact([1]).kind).toBe("invalid");
});

test("only the site's own origin may post", () => {
  expect(
    isAllowedOrigin("https://www.khanhduy.com", "https://www.khanhduy.com/api/contact", "https://www.khanhduy.com"),
  ).toBe(true);
  const preview = "https://khanhduy-portfolio-web-mini.khanhduyvt0101.workers.dev";
  expect(isAllowedOrigin(preview, `${preview}/api/contact`, preview)).toBe(true);
  expect(isAllowedOrigin("https://evil.test", "https://www.khanhduy.com/api/contact", "https://www.khanhduy.com")).toBe(
    false,
  );
  expect(isAllowedOrigin(null, "https://www.khanhduy.com/api/contact", "https://www.khanhduy.com")).toBe(false);
});

test("the feedback report carries the fields the service and the owner's forward need", async () => {
  const data = { name: "Ada", email: "Ada@Example.com", topic: "Collaboration" as const, message: "Hello there!" };
  const meta = feedbackMeta(data, { APP_ENV: "production", APP_RELEASE: "r1" }, "id-1");
  expect(meta).toMatchObject({
    id: "id-1",
    app_id: "khanhduy-portfolio",
    platform: "web",
    kind: "question",
    app_version: "r1",
    os_version: "web",
    locale: "en",
    source: "other",
    contact_email: "Ada@Example.com",
    internal: false,
    distribution: "production",
    diagnostics: { name: "Ada", topic: "Collaboration" },
  });
  expect(feedbackMeta(data, { APP_ENV: "preview" }, "id-2")).toMatchObject({ internal: true, app_version: "web" });
  const id = await contactUserId("Ada@Example.com");
  expect(id).toMatch(/^web:[0-9a-f]{24}$/);
  expect(await contactUserId("ada@example.com")).toBe(id);
});

test("service errors map to friendly messages", () => {
  expect(contactFailure(201)).toBeNull();
  expect(contactFailure(429)?.message).toBe("Too many messages, try again later.");
  expect(contactFailure(500)?.message).toContain("email me instead");
  expect(contactFailure(401)?.status).toBe(502);
});
