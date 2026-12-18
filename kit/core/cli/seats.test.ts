// Seats (seat-session.ts, commands/login.ts): off without the pin (no header, no command); with it, kit login asks a
// code and stores the session in the credential store (a 0600 file here), requests to the pinned origin carry
// x-kit-protocol 2 and the access token, an expired access token is refreshed (rotated), a refused refresh forgets
// the session, the login hint shows once, and kit seats talks to the seat API with the session.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { login, loginIo, logout, seats } from "./src/commands/login.ts";
import type { Ctx } from "./src/ctx.ts";
import { licenceTrustDeps } from "./src/licence-trust.ts";
import { loadSession, saveSession, seatDeps, seatHeaders, seatHint } from "./src/seat-session.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-seats-"));
const home = join(tmp, "home");
const store = join(tmp, "seat-session.json");
let now = 1_800_000_000_000;
type Seen = { path: string; headers: Record<string, string>; body: Record<string, unknown> | null };
let seen: Seen[] = [];
let refreshStatus = 200;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body =
      request.method === "POST" ? ((await request.json().catch(() => null)) as Record<string, unknown>) : null;
    seen.push({ path, headers: Object.fromEntries(request.headers), body });
    const session = (n: number) => ({
      access_token: `kit_at_access${n}`,
      access_expires_in: 900,
      refresh_token: `kit_rt_refresh${n}`,
      refresh_expires_in: 2_592_000,
      seat: { id: "seat_1", email: "ada@example.com", role: "owner" },
      order: "pi_1",
      key_id: "key_1",
    });
    if (path === "/api/kit/login/start") return Response.json({ challenge: "chal_1", expires_in: 600 });
    if (path === "/api/kit/login/verify")
      return body?.code === "123456"
        ? Response.json(session(1))
        : Response.json({ error: "invalid_code" }, { status: 400 });
    if (path === "/api/kit/session/refresh")
      return refreshStatus === 200
        ? Response.json(session(2))
        : Response.json({ error: "invalid_session" }, { status: 401 });
    if (path === "/api/kit/logout") return Response.json({ ok: true });
    if (path === "/api/kit/seats") return Response.json({ plan: "solo", seats_used: 1, seats_total: 1, seats: [] });
    if (path === "/api/kit/seats/checkout")
      return Response.json({
        checkout_url: "https://checkout.stripe.com/x",
        amount_cents: 70000,
        credit_cents: 19900,
        seats: 0,
      });
    if (path === "/api/kit/feedback") return Response.json({ ok: true }, { headers: { "x-kit-seat": "login" } });
    return Response.json({ error: "not_found" }, { status: 404 });
  },
});
const BASE = `http://127.0.0.1:${server.port}/api/kit`;
const origin = new URL(BASE).origin;
const saved = {
  ...seatDeps,
  trust: { ...licenceTrustDeps },
  key: process.env.KIT_LICENSE_KEY,
  store: process.env.KIT_SEAT_STORE,
};

const ctx = (...argv: string[]): Ctx => ({
  args: parseArgs(argv),
  json: argv.includes("--json"),
  yes: argv.includes("--yes"),
  dryRun: argv.includes("--dry-run"),
  offline: false,
  print: () => {},
});

afterAll(() => {
  Object.assign(seatDeps, saved);
  Object.assign(licenceTrustDeps, saved.trust);
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
  if (saved.key === undefined) delete process.env.KIT_LICENSE_KEY;
  else process.env.KIT_LICENSE_KEY = saved.key;
  if (saved.store === undefined) delete process.env.KIT_SEAT_STORE;
  else process.env.KIT_SEAT_STORE = saved.store;
});
beforeEach(() => {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(join(home, ".config", "kit"), { recursive: true });
  writeFileSync(join(home, ".config", "kit", "licence.json"), JSON.stringify({ origins: [origin] }), { mode: 0o600 });
  rmSync(store, { force: true });
  licenceTrustDeps.home = () => home;
  licenceTrustDeps.pinned = () => [];
  seatDeps.home = () => home;
  seatDeps.now = () => now;
  seatDeps.seatsUrl = () => BASE;
  process.env.KIT_SEAT_STORE = `file:${store}`;
  process.env.KIT_LICENSE_KEY = "APK-AAAA-BBBB-CCCC-DDDD";
  loginIo.ask = async () => null;
  seen = [];
  refreshStatus = 200;
});

test("without the pin: no seat header at all and kit login says it is not configured", async () => {
  seatDeps.seatsUrl = () => "";
  expect(await seatHeaders(`${BASE}/feedback`)).toEqual({});
  const result = await login(ctx("login", "--email", "ada@example.com"));
  expect(result.status).toBe("error");
  expect(result.reason).toContain("not configured");
  expect(seen).toHaveLength(0);
});

test("kit login without a terminal: code sent, then --code finishes; the session is stored 0600, not the key", async () => {
  const started = await login(ctx("login", "--email", "ada@example.com"));
  expect(started.status).toBe("ok");
  expect(started.data.state).toBe("code-sent");
  expect(seen[0]?.headers["x-license-key"]).toBe("APK-AAAA-BBBB-CCCC-DDDD");
  expect(seen[0]?.headers["x-kit-protocol"]).toBe("2");
  expect((await login(ctx("login", "--code", "000000"))).status).toBe("error");
  const done = await login(ctx("login", "--code", "123456"));
  expect(done.status).toBe("ok");
  expect(done.data).toMatchObject({ state: "logged-in", email: "ada@example.com", role: "owner" });
  expect(statSync(store).mode & 0o777).toBe(0o600);
  const text = readFileSync(store, "utf8");
  expect(text).toContain("kit_at_access1");
  expect(text).not.toContain("APK-AAAA");
  expect(await seatHeaders(`${BASE}/feedback`)).toEqual({ "x-kit-protocol": "2", "x-kit-session": "kit_at_access1" });
  // Never to another origin.
  expect(await seatHeaders("https://elsewhere.example/api")).toEqual({ "x-kit-protocol": "2" });
});

test("a terminal login asks the code inline; expired access is refreshed; a refused refresh forgets the session", async () => {
  loginIo.ask = async () => "123456";
  expect((await login(ctx("login", "--email", "ada@example.com"))).data.state).toBe("logged-in");
  now += 16 * 60_000;
  expect((await seatHeaders(`${BASE}/x`))["x-kit-session"]).toBe("kit_at_access2");
  expect(seen.at(-1)?.body).toEqual({ refresh_token: "kit_rt_refresh1" });
  now += 16 * 60_000;
  refreshStatus = 401;
  expect((await seatHeaders(`${BASE}/x`))["x-kit-session"]).toBeUndefined();
  expect(loadSession(origin)).toBeNull();
  now = 1_800_000_000_000;
});

test("kit login --json or --yes never prompts, even on a terminal; --dry-run sends nothing and writes nothing", async () => {
  let asked = 0;
  loginIo.ask = async () => {
    asked++;
    return "123456";
  };
  for (const flag of ["--json", "--yes"]) {
    const r = await login(ctx("login", "--email", "ada@example.com", flag));
    expect(r.data.state).toBe("code-sent");
  }
  expect(asked).toBe(0);
  rmSync(join(home, ".config", "kit", "seat-login.json"), { force: true });
  seen = [];
  const dry = await login(ctx("login", "--email", "ada@example.com", "--dry-run"));
  expect(dry.data).toMatchObject({ state: "dry-run", plan: [{ action: "send-code", target: "ada@example.com" }] });
  expect(seen).toHaveLength(0);
  expect(existsSync(join(home, ".config", "kit", "seat-login.json"))).toBe(false);
  expect(asked).toBe(0);
});

test("kit seats lists and opens the upgrade checkout with the session; logout ends it", async () => {
  expect((await seats(ctx("seats"))).status).toBe("error"); // not logged in
  loginIo.ask = async () => "123456";
  await login(ctx("login", "--email", "ada@example.com"));
  const list = await seats(ctx("seats"));
  expect(list.data).toMatchObject({ plan: "solo", seats_total: 1 });
  expect(seen.at(-1)?.headers["x-kit-session"]).toBe("kit_at_access1");
  const upgrade = await seats(ctx("seats", "upgrade"));
  expect(upgrade.human).toContain("$700.00");
  expect(upgrade.human).toContain("$199.00");
  expect((await logout(ctx("logout"))).status).toBe("ok");
  expect(seen.at(-1)?.body).toEqual({ refresh_token: "kit_rt_refresh1" });
  expect(loadSession(origin)).toBeNull();
});

test("the login hint shows once per origin", async () => {
  const response = () => new Response("{}", { headers: { "x-kit-seat": "login" } });
  expect(seatHint(`${BASE}/feedback`, response())).toContain("kit login");
  expect(seatHint(`${BASE}/feedback`, response())).toBeNull();
  expect(seatHint(`${BASE}/feedback`, new Response("{}"))).toBeNull();
});

test("macOS Keychain: the session goes to `security -i` on stdin (hex), never into the command line", async () => {
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  const run = seatDeps.run;
  const platform = seatDeps.platform;
  seatDeps.platform = () => "darwin";
  seatDeps.run = ((cmd: string, args: string[], input?: string) => {
    calls.push({ cmd, args, input });
    return { status: 0, stdout: "", stderr: "" } as never;
  }) as typeof seatDeps.run;
  try {
    const session = {
      seatsUrl: BASE,
      email: "ada@example.com",
      role: "owner",
      order: "o1",
      keyId: "k1",
      access: "kit_at_secret_access",
      accessExpiresAt: now + 1,
      refresh: "kit_rt_secret_refresh",
      refreshExpiresAt: now + 2,
    };
    saveSession(origin, session, {});
    const add = calls.find((c) => c.cmd === "security");
    expect(add?.args).toEqual(["-i"]);
    expect(JSON.stringify(add?.args)).not.toContain("secret");
    const hex = /-X ([0-9a-f]+)\n$/.exec(add?.input ?? "")?.[1] ?? "";
    expect(JSON.parse(Buffer.from(hex, "hex").toString())).toEqual(session);
  } finally {
    seatDeps.run = run;
    seatDeps.platform = platform;
  }
});
