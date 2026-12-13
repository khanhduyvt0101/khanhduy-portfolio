import { expect, test } from "vitest";
import { createApi } from "../src/lib/api.ts";
import { configFor } from "../src/lib/config.ts";

test("each origin finds its API: production, a preview slot, local development", () => {
  expect(configFor("https://app.khanhduy.com")).toMatchObject({
    apiUrl: "https://api.khanhduy.com",
    environment: "production",
  });
  expect(configFor("https://staging-app.khanhduy.com")).toMatchObject({
    apiUrl: "https://staging-api.khanhduy.com",
    environment: "preview",
  });
  expect(configFor("http://localhost:5174").environment).toBe("development");
});

test("procedures go to /rpc with the session cookie and come back typed", async () => {
  const calls: { url: string; credentials?: RequestCredentials | undefined }[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), credentials: init?.credentials });
    const json = [{ id: "n1", text: "hello", createdAt: 1 }];
    return new Response(JSON.stringify({ json }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const notes = await createApi("https://api.khanhduy.com", fakeFetch).notes.list();
  expect(notes[0]?.text).toBe("hello");
  expect(calls[0]?.url).toContain("https://api.khanhduy.com/rpc/notes/list");
  expect(calls[0]?.credentials).toBe("include");
});
