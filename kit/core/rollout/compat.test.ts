/** Compat replay (src/compat.ts): recorded requests of shipped clients against candidate servers. */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, loadRecorded, pick, runCompat } from "./src/compat.ts";

const dir = mkdtempSync(join(tmpdir(), "kit-compat-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Old server answers `items`; the candidate renamed it to `entries` (breaks the 1.0 client). */
const serve = (field: string) =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/healthz") return new Response("ok");
      if (url.pathname === "/v1/list" && req.headers.get("authorization") === "Bearer t0k")
        return Response.json({ [field]: [{ name: "a" }], version: 2 });
      if (url.pathname === "/v1/echo" && req.method === "POST") return Response.json({ got: await req.json() });
      return new Response("no", { status: 404 });
    },
  });

function fixtures(root: string): void {
  mkdirSync(join(root, "clients", "app@1.0"), { recursive: true });
  mkdirSync(join(root, "clients", "app@2.3"), { recursive: true });
  writeFileSync(
    join(root, "clients", "app@1.0", "list.json"),
    JSON.stringify({
      path: "/v1/list",
      headers: { authorization: "Bearer $COMPAT_TOKEN" },
      expect: { status: 200, keys: ["items.0.name"] },
    }),
  );
  writeFileSync(
    join(root, "clients", "app@2.3", "echo.json"),
    JSON.stringify({ path: "/v1/echo", json: { a: 1 }, expect: { status: [200, 201], json: { "got.a": 1 } } }),
  );
}

test("check and pick", () => {
  expect(pick({ a: [{ b: 2 }] }, "a.0.b")).toBe(2);
  expect(check({ status: 200 }, 404, "")).toContain("status 404");
  expect(check({ status: [200, 204], keys: ["x"] }, 200, "{}")).toBe("answer lacks x");
  expect(check({ status: 200, json: { v: 2 } }, 200, '{"v":3}')).toContain("client needs 2");
  expect(check({ status: 200, keys: ["x"] }, 200, "<html>")).toBe("answer is not JSON");
  expect(check({ status: 200, json: { v: 2 } }, 200, '{"v":2}')).toBe("");
});

test("a server that renamed a field breaks the old client; the previous server serves both", async () => {
  const root = join(dir, "compat");
  fixtures(root);
  process.env.COMPAT_TOKEN = "t0k";
  const candidate = serve("entries");
  const previous = serve("items");
  try {
    writeFileSync(
      join(root, "compat.json"),
      JSON.stringify({
        targets: [
          { name: "candidate", url: `http://127.0.0.1:${candidate.port}`, ready: "/healthz" },
          { name: "previous", url: `http://127.0.0.1:${previous.port}`, ready: "/healthz" },
        ],
      }),
    );
    const r = await runCompat(join(root, "compat.json"));
    expect(r.clients).toEqual(["app@1.0", "app@2.3"]);
    expect(r.requests).toBe(2);
    expect(r.failures).toEqual([
      { target: "candidate", client: "app@1.0", file: "list.json", why: "answer lacks items.0.name" },
    ]);
  } finally {
    candidate.stop(true);
    previous.stop(true);
  }
});

test("serve starts the server and stops it; bad fixtures and a dead server fail", async () => {
  const root = join(dir, "served");
  fixtures(root);
  writeFileSync(join(root, "clients", "app@1.0", "broken.json"), "{");
  mkdirSync(join(root, "clients", "noversion"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = `Bun.serve({port:${port},hostname:"127.0.0.1",fetch:()=>Response.json({items:[{name:"a"}],got:{a:1}})})`;
  writeFileSync(join(root, "server.ts"), `${server};\n`);
  writeFileSync(
    join(root, "compat.json"),
    JSON.stringify({
      targets: [
        {
          name: "candidate",
          serve: `exec bun ${join(root, "server.ts")}`,
          url: `http://127.0.0.1:${port}`,
          readyS: 20,
        },
        { name: "dead", url: "http://127.0.0.1:9", readyS: 1 },
      ],
    }),
  );
  const { bad } = loadRecorded(root);
  expect(bad.map((b) => b.client).sort()).toEqual(["app@1.0", "noversion"]);
  const r = await runCompat(join(root, "compat.json"));
  expect(r.failures.filter((f) => f.target === "candidate")).toEqual([]);
  expect(r.failures.some((f) => f.target === "dead" && /never answered/.test(f.why))).toBe(true);
  // the served server is gone
  expect(
    await fetch(`http://127.0.0.1:${port}/`).then(
      () => "up",
      () => "down",
    ),
  ).toBe("down");
}, 40_000);
