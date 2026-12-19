/** Compat replay (src/compat.ts): recorded requests of shipped clients against candidate servers. */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, loadRecorded, pick, releaseSha, runCompat } from "./src/compat.ts";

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

test("releaseSha reads <name>@<sha>, a sha or nothing", () => {
  expect(releaseSha("api@a9b9962c6411")).toBe("a9b9962c6411");
  expect(releaseSha("A9B9962C6411")).toBe("a9b9962c6411");
  expect(releaseSha("api@main")).toBe("");
  expect(releaseSha(null)).toBe("");
});

/**
 * The previous target serves the LIVE commit's tree: with history from the checkout, without history (a gate copy)
 * shallow-fetched from the repo; an unreadable release or a missing commit fails, never the current tree.
 */
test("previous runs the live commit's server, fetched when the checkout lacks it; unavailable fails", async () => {
  const sh = (cmd: string, cwd: string) => {
    const r = spawnSync("/bin/sh", ["-c", cmd], { cwd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const repo = join(dir, "repo");
  fixtures(join(repo, "compat"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = (field: string) =>
    `Bun.serve({port:Number(process.env.P),hostname:"127.0.0.1",fetch:(r)=>new URL(r.url).pathname==="/healthz"?new Response("ok"):Response.json({${field}:[{name:"a"}],got:{a:1}})});\n`;
  writeFileSync(join(repo, "server.ts"), server("items"));
  sh("git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm old", repo);
  const old = sh("git rev-parse HEAD", repo);
  writeFileSync(join(repo, "server.ts"), server("entries"));
  sh("git -c user.email=t@t -c user.name=t commit -qam new", repo);
  let release = `api@${old.slice(0, 12)}`;
  const live = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => (release ? Response.json({ release }) : new Response("down", { status: 503 })),
  });
  const config = (extra: Record<string, unknown>) =>
    JSON.stringify({
      targets: [
        {
          name: "previous",
          previous: { live: `http://127.0.0.1:${live.port}/health`, ...extra },
          serve: `P=${port} exec bun server.ts`,
          url: `http://127.0.0.1:${port}`,
          ready: "/healthz",
          readyS: 20,
        },
      ],
    });
  const cwd = process.cwd();
  const prevEnv = process.env.KIT_COMPAT_PREVIOUS;
  delete process.env.KIT_COMPAT_PREVIOUS;
  process.env.COMPAT_TOKEN = "t0k";
  try {
    // 1. with history: the old commit's server (items) serves app@1.0; the new tree (entries) would not
    writeFileSync(join(repo, "compat", "compat.json"), config({}));
    process.chdir(repo);
    expect((await runCompat(join(repo, "compat", "compat.json"))).failures).toEqual([]);
    // 2. a copy without history: shallow-fetched from the repo
    const copy = join(dir, "copy");
    sh(`mkdir -p ${copy} && git -C ${repo} archive HEAD | tar -x -C ${copy}`, dir);
    writeFileSync(join(copy, "compat", "compat.json"), config({ repo }));
    process.chdir(copy);
    expect((await runCompat(join(copy, "compat", "compat.json"))).failures).toEqual([]);
    // 3. no repo to fetch from: fails (the copy's own tree never stands in)
    writeFileSync(join(copy, "compat", "compat.json"), config({}));
    const noRepo = await runCompat(join(copy, "compat", "compat.json"));
    expect(noRepo.failures.map((f) => f.target)).toEqual(["previous"]);
    expect(noRepo.failures[0]?.why).toContain("no repo to fetch it from");
    // 4. a live release that is not a commit of the repo, and an unreadable live release: both fail
    writeFileSync(join(copy, "compat", "compat.json"), config({ repo }));
    release = "api@0123456789ab";
    expect((await runCompat(join(copy, "compat", "compat.json"))).failures[0]?.why).toContain("not a commit");
    release = "";
    expect((await runCompat(join(copy, "compat", "compat.json"))).failures[0]?.why).toContain("unreadable");
  } finally {
    process.chdir(cwd);
    if (prevEnv !== undefined) process.env.KIT_COMPAT_PREVIOUS = prevEnv;
    live.stop(true);
  }
}, 60_000);
