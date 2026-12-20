import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type InstallOps, install, publishCopy, stripMaps } from "./product-release-cli.ts";
import {
  type Deps,
  type EnvState,
  fillVars,
  inFreeze,
  parseReleaseConfig,
  type ReleaseConfig,
  release,
  rollback,
  rollbackCheck,
  selectTargets,
  stages,
  verifyMatches,
  weekMinute,
} from "./src/product-release.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-product-release-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const CONFIG = {
  product: "acme",
  state: "/var/lib/acme-release",
  always: "^bun\\.lock$",
  artifact: { kind: "dir", build: "bun run build", out: "dist/acme-{commit}" },
  envs: [
    {
      id: "staging",
      noindex: true,
      verify: [{ url: "https://staging-api.acme.test/health", field: "release", targets: ["api"] }],
    },
    { id: "prod", ready: true },
  ],
  targets: [
    {
      id: "api",
      type: "slots",
      stage: 1,
      changed: "^packages/(server|core)/",
      slots: "ops/slots.json",
      component: "api",
      dir: "/srv/acme/{env}/releases/{commit}",
      before: "migrate {env} {dir}",
    },
    {
      id: "bot",
      type: "slots",
      stage: 1,
      changed: "^packages/(bot|core)/",
      slots: "ops/slots.json",
      component: "bot",
      dir: "/srv/acme/{env}/releases/{commit}",
      before: "migrate {env} {dir}",
    },
    {
      id: "website",
      type: "pages",
      stage: 2,
      changed: "^packages/website/",
      project: { staging: "acme-www-staging", prod: "acme-www" },
      site: "{artifact}/web/website-{env}",
    },
  ],
};
const cfg = (over: Partial<ReleaseConfig> = {}) =>
  ({ ...parseReleaseConfig(JSON.stringify(CONFIG)), ...over }) as ReleaseConfig;

interface World {
  live: Record<string, string>; // `${env}:${target}` -> id
  state: Record<string, EnvState>;
  log: string[];
  fail: Record<string, number>; // `${env}:${target}` -> exit
  restores: Record<string, boolean>; // the switch restores itself on failure
  changed: Record<string, string[] | null>; // from -> paths
  health: string;
  now: Date;
  touched: string[];
}
function deps(w: World, env: Record<string, string> = {}): Deps {
  return {
    now: () => w.now,
    log: (l) => w.log.push(l),
    run: async (cmd) => (w.log.push(`run ${cmd}`), 0),
    out: () => ({ code: 0, out: "" }),
    readState: (e) => structuredClone(w.state[e] ?? {}),
    writeState: (e, s) => {
      w.state[e] = structuredClone(s);
    },
    changed: (from) => (from === null ? null : (w.changed[from] ?? [])),
    artifact: async (_c, commit) => (w.log.push(`artifact ${commit}`), { artifact: `/state/artifacts/${commit}` }),
    liveId: async (_c, t, e) => w.live[`${e}:${t.id}`] ?? null,
    prepare: async () => 0,
    deploy: async (_c, t, e, v) => {
      const k = `${e}:${t.id}`;
      w.log.push(`deploy ${k}`);
      if (w.fail[k]) return w.fail[k] as number;
      w.live[k] = t.type === "pages" ? `dep-${v.sha7}` : (v.commit as string);
      return 0;
    },
    restore: async (_c, t, e, previous) => {
      w.live[`${e}:${t.id}`] = previous;
      w.log.push(`restore ${e}:${t.id} ${previous}`);
      return 0;
    },
    restorable: async () => true,
    fetch: async () => ({ status: 200, body: w.health, headers: {} }),
    sleep: async () => {},
    env: { KIT_COMMIT: "c".repeat(40), KIT_READY: "/ready", ...env },
    touch: (f) => w.touched.push(`${f}@${w.log.length}`),
  };
}
const C = "c".repeat(40);
const B = "b".repeat(40);
const world = (over: Partial<World> = {}): World => ({
  live: {
    "prod:api": B,
    "prod:bot": B,
    "prod:website": "dep-old",
    "staging:api": B,
    "staging:bot": B,
    "staging:website": "s-old",
  },
  state: {
    prod: {
      api: { commit: B, id: B, previous: null, at: "" },
      bot: { commit: B, id: B, previous: null, at: "" },
      website: { commit: B, id: "dep-old", previous: null, at: "" },
    },
  },
  log: [],
  fail: {},
  restores: {},
  changed: { [B]: ["packages/core/x.ts"] },
  health: JSON.stringify({ release: C }),
  now: new Date("2026-12-16T10:00:00Z"),
  touched: [],
  ...over,
});
let resultFile = "";
const withResult = async <T>(fn: () => Promise<T>): Promise<{ v: T; result: Record<string, unknown> }> => {
  resultFile = join(tmp, `result-${Math.random()}.json`);
  process.env.KIT_RESULT = resultFile;
  try {
    const v = await fn();
    return { v, result: JSON.parse(readFileSync(resultFile, "utf8")) };
  } finally {
    delete process.env.KIT_RESULT;
  }
};

describe("product release: config + pure parts", () => {
  test("config errors name the field", () => {
    expect(() => parseReleaseConfig(JSON.stringify({ ...CONFIG, state: "rel" }))).toThrow(/state/);
    const bad = structuredClone(CONFIG) as typeof CONFIG;
    (bad.targets[0] as Record<string, unknown>).dir = "/srv/acme/{env}/current";
    expect(() => parseReleaseConfig(JSON.stringify(bad))).toThrow(/dir must end in \{commit\}/);
    const nop = structuredClone(CONFIG) as typeof CONFIG;
    (nop.targets[2] as Record<string, unknown>).project = { prod: "x" };
    expect(() => parseReleaseConfig(JSON.stringify(nop))).toThrow(/no project for staging/);
  });
  test("fillVars leaves unknown placeholders; quotes on demand", () => {
    expect(fillVars("a {env} {x} {y}", { env: "prod", x: "it's" })).toBe("a prod it's {y}");
    expect(fillVars("{x}", { x: "it's" }, true)).toBe("'it'\\''s'");
  });
  test("selection is per target from its own last commit; unknown base or `always` selects", () => {
    const c = cfg();
    const sel = (m: Record<string, string[] | null>) =>
      selectTargets(c, (t) => (t.id in m ? (m[t.id] as string[] | null) : [])).map((t) => t.id);
    expect(sel({ api: ["packages/server/a.ts"], bot: ["packages/server/a.ts"] })).toEqual(["api"]);
    expect(sel({ website: null })).toEqual(["website"]);
    expect(sel({ bot: ["bun.lock"] })).toEqual(["bot"]);
    expect(selectTargets(c, () => [], null).map((t) => t.id)).toEqual(["api", "bot", "website"]);
  });
  test("stages group neighbours with the same stage", () => {
    expect(stages(cfg().targets).map((g) => g.map((t) => t.id))).toEqual([["api", "bot"], ["website"]]);
  });
  test("freeze window wraps the week end, in its time zone", () => {
    const f = { tz: "Asia/Ho_Chi_Minh", from: "6 18:00", to: "1 08:00" };
    expect(weekMinute(new Date("2026-12-14T00:30:00Z"), f.tz)).toBe(7 * 60 + 30); // Mon 07:30 VN
    expect(inFreeze(f, new Date("2026-12-19T11:00:00Z"))).toBe(true); // Sat 18:00 VN
    expect(inFreeze(f, new Date("2026-12-20T12:00:00Z"))).toBe(true); // Sun
    expect(inFreeze(f, new Date("2026-12-14T00:59:00Z"))).toBe(true); // Mon 07:59 VN
    expect(inFreeze(f, new Date("2026-12-14T01:00:00Z"))).toBe(false); // Mon 08:00 VN
    expect(inFreeze(f, new Date("2026-12-19T10:59:00Z"))).toBe(false); // Sat 17:59 VN
  });
  test("verify: status, JSON field, headers", () => {
    const v = { url: "u", field: "release", headers: { "x-frame-options": "deny" } };
    expect(verifyMatches(v, 200, '{"release":"c"}', { "x-frame-options": "DENY" }, { commit: "c" })).toBeNull();
    expect(verifyMatches(v, 200, '{"release":"b"}', { "x-frame-options": "DENY" }, { commit: "c" })).toMatch(
      /release is b/,
    );
    expect(verifyMatches(v, 200, '{"release":"c"}', {}, { commit: "c" })).toMatch(/x-frame-options/);
    expect(verifyMatches({ url: "u" }, 503, "", {}, {})).toBe("status 503");
    expect(
      verifyMatches(
        { url: "u", field: "version", equals: "{version}" },
        200,
        '{"version":"v1-c"}',
        {},
        { version: "v1-c" },
      ),
    ).toBeNull();
  });
});

describe("product release: run", () => {
  test("staging first, verify, KIT_READY, then prod; per-target markers; result = prod ids", async () => {
    const w = world();
    const { v, result } = await withResult(() => release(cfg(), deps(w)));
    expect(v.exit).toBe(0);
    const order = w.log.filter((l) => l.startsWith("deploy") || l.startsWith("run migrate"));
    expect(order).toEqual([
      `run migrate staging /srv/acme/staging/releases/${C}`,
      "deploy staging:api",
      "deploy staging:bot",
      `run migrate prod /srv/acme/prod/releases/${C}`,
      "deploy prod:api",
      "deploy prod:bot",
    ]); // website unchanged; the shared migrate hook ran once per env
    const readyAt = Number(w.touched[0]?.split("@")[1]);
    expect(w.log.slice(0, readyAt).some((l) => l === "deploy prod:api")).toBe(false);
    expect(w.log.slice(0, readyAt).some((l) => l.includes("verified"))).toBe(true);
    expect(w.state.prod?.api).toMatchObject({ commit: C, id: C, previous: B, previousCommit: B });
    expect(w.state.prod?.website?.commit).toBe(B); // not released: its marker stays
    expect(result).toMatchObject({
      state: "live",
      targets: [
        { id: "api", previous: B, current: C },
        { id: "bot", previous: B, current: C },
      ],
    });
  });

  test("a site-only change: only the site goes out; the api's verify is skipped", async () => {
    const w = world({ changed: { [B]: ["packages/website/a.astro"] }, health: JSON.stringify({ release: B }) });
    const { v, result } = await withResult(() => release(cfg(), deps(w)));
    expect(v.exit).toBe(0);
    expect(w.log.filter((l) => l.startsWith("deploy"))).toEqual(["deploy staging:website", "deploy prod:website"]);
    expect(result).toMatchObject({
      targets: [{ id: "website", previous: "dep-old", current: `dep-${C.slice(0, 7)}` }],
    });
  });

  test("nothing changed since each target's marker: noop, no build", async () => {
    const w = world({ changed: { [B]: ["docs/x.md"] } });
    const { v, result } = await withResult(() => release(cfg(), deps(w)));
    expect(v.exit).toBe(0);
    expect(result.state).toBe("noop");
    expect(w.log.some((l) => l.startsWith("artifact"))).toBe(false);
  });

  test("staging verify fails: 4 unchanged, production untouched, no KIT_READY", async () => {
    const w = world({ health: JSON.stringify({ release: B }) });
    const { v, result } = await withResult(() => release(cfg(), deps(w)));
    expect(v.exit).toBe(4);
    expect(result.state).toBe("unchanged");
    expect(w.log.some((l) => l.startsWith("deploy prod"))).toBe(false);
    expect(w.touched).toEqual([]);
  });

  test("prod switch rolls itself back (slots exit 5, ids back): 5 restored", async () => {
    const w = world({ fail: { "prod:bot": 5 } });
    const d = deps(w);
    const deploy = d.deploy;
    d.deploy = async (c, t, e, v) => {
      const rc = await deploy(c, t, e, v);
      if (e === "prod" && t.id === "api") w.live["prod:api"] = B; // the api switch was undone by the failing group
      return rc;
    };
    const { v, result } = await withResult(() => release(cfg(), d));
    expect(v.exit).toBe(5);
    expect(result).toMatchObject({
      state: "restored",
      targets: [
        { id: "api", restored: B },
        { id: "bot", restored: B },
      ],
    });
  });

  test("a site upload fails after the server switched: 1 held (partial, no second undo)", async () => {
    const w = world({
      changed: { [B]: ["packages/core/x.ts", "packages/website/a.astro"] },
      fail: { "prod:website": 1 },
    });
    const { v, result } = await withResult(() => release(cfg(), deps(w)));
    expect(v.exit).toBe(1);
    expect(String(result.note)).toMatch(/PARTIAL/);
    expect(w.log.some((l) => l.startsWith("restore"))).toBe(false);
  });

  test("freeze defers the target in production only; a job never lifts it", async () => {
    const c = cfg();
    for (const t of c.targets)
      if (t.type === "slots") t.freeze = { tz: "UTC", from: "6 18:00", to: "1 08:00", override: "true" };
    const w = world({ now: new Date("2026-12-19T20:00:00Z") });
    const { v, result } = await withResult(() => release(c, deps(w, { KIT_JOB: "release" })));
    expect(v.exit).toBe(4);
    expect(result.note).toMatch(/deferred: api bot/);
    expect(w.log.filter((l) => l.startsWith("deploy"))).toEqual(["deploy staging:api", "deploy staging:bot"]);
    expect(w.state.prod?.api?.commit).toBe(B); // the next release picks it up
    const w2 = world({ now: new Date("2026-12-19T20:00:00Z") });
    const { v: v2 } = await withResult(() => release(c, deps(w2)));
    expect(v2.exit).toBe(0); // a person, override exit 0
  });

  test("a failing staging check (critical flows) stops before production", async () => {
    const c = cfg();
    (c.envs[0] as { check?: string }).check = "smoke --staging";
    const w = world();
    const d = deps(w);
    d.run = async (cmd) => (w.log.push(`run ${cmd}`), cmd.startsWith("smoke") ? 1 : 0);
    const { v, result } = await withResult(() => release(c, d));
    expect(v.exit).toBe(4);
    expect(result.note).toMatch(/staging: check exit 1/);
    expect(w.log.some((l) => l.startsWith("deploy prod"))).toBe(false);
  });

  test("artifact failure: 4 unchanged before anything moved", async () => {
    const w = world();
    const d = deps(w);
    d.artifact = async () => {
      throw new Error("build exit 1");
    };
    const { v, result } = await withResult(() => release(cfg(), d));
    expect(v.exit).toBe(4);
    expect(result.note).toMatch(/artifact: build exit 1/);
    expect(w.log.some((l) => l.startsWith("deploy"))).toBe(false);
  });
});

describe("product release: refused switch", () => {
  test("a draining slot (exit 4, deferOnRefuse) waits for the next release; the rest goes live", async () => {
    const c = cfg();
    (c.targets[1] as { deferOnRefuse?: boolean }).deferOnRefuse = true;
    const w = world({ fail: { "prod:bot": 4 } });
    const { v, result } = await withResult(() => release(c, deps(w)));
    expect(v.exit).toBe(0);
    expect(result).toMatchObject({ state: "live", targets: [{ id: "api", current: C }] });
    expect((result.targets as unknown[]).length).toBe(1);
    expect(w.state.prod?.bot?.commit).toBe(B);
    expect(w.state.prod?.api?.commit).toBe(C);
  });
});

describe("product release: tier A", () => {
  test("rollback restores every target whose live id moved past its recorded previous", async () => {
    const w = world({
      live: { "prod:api": C, "prod:bot": B, "prod:website": "dep-new" },
      state: {
        prod: {
          api: { commit: C, id: C, previous: B, at: "" },
          bot: { commit: B, id: B, previous: B, at: "" },
          website: { commit: C, id: "dep-new", previous: "dep-old", previousCommit: B, at: "" },
        },
      },
    });
    expect(await rollback(cfg(), deps(w))).toBe(0);
    expect(w.log.filter((l) => l.startsWith("restore"))).toEqual([
      `restore prod:api ${B}`,
      "restore prod:website dep-old",
    ]);
    expect(w.live["prod:website"]).toBe("dep-old");
    // the marker goes back with the id: website to its recorded commit, api (no record) to unknown = selected next time
    expect(w.state.prod?.api).toMatchObject({ id: B, commit: "", previous: null });
    expect(w.state.prod?.website).toMatchObject({ id: "dep-old", commit: B });
  });
  test("rollback without a recorded release fails; check needs every live id restorable", async () => {
    const w = world({ state: {} });
    expect(await rollback(cfg(), deps(w))).toBe(1);
    const d = deps(world());
    expect(await rollbackCheck(cfg(), d)).toBe(0);
    d.restorable = async (_c, t) => t.id !== "bot";
    expect(await rollbackCheck(cfg(), d)).toBe(1);
  });
});

describe("product release: host pieces", () => {
  test("publish copy refuses a staging build without noindex; maps never go out", () => {
    const site = join(tmp, "site");
    mkdirSync(join(site, "assets"), { recursive: true });
    writeFileSync(join(site, "index.html"), "<html>");
    writeFileSync(join(site, "assets/a.js"), "x()\n//# sourceMappingURL=a.js.map\n");
    writeFileSync(join(site, "assets/w.js"), "const w=`y()//# sourceMappingURL=w.js.map`;\n");
    writeFileSync(join(site, "assets/a.js.map"), "{}");
    expect(() => publishCopy(site, join(tmp, "p1"), true)).toThrow(/noindex/);
    writeFileSync(join(site, "robots.txt"), "User-agent: *\nDisallow: /\n");
    publishCopy(site, join(tmp, "p2"), true);
    stripMaps(join(tmp, "p2"));
    expect(existsSync(join(tmp, "p2/assets/a.js.map"))).toBe(false);
    expect(readFileSync(join(tmp, "p2/assets/a.js"), "utf8")).not.toContain("sourceMappingURL");
    expect(readFileSync(join(tmp, "p2/assets/w.js"), "utf8")).not.toContain("sourceMappingURL");
    expect(existsSync(join(site, "assets/a.js.map"))).toBe(true); // the artifact itself is never changed
  });

  test("install writes units, files, links; retires; --check reports drift then clean", () => {
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "ops/systemd/acme-api@prod.service.d"), { recursive: true });
    writeFileSync(join(repo, "ops/systemd/acme-api@.service"), "[Service]\n");
    writeFileSync(join(repo, "ops/systemd/acme-api@prod.service.d/slice.conf"), "[Service]\nSlice=prod-acme.slice\n");
    writeFileSync(join(repo, "ops/systemd/acme-backup.timer"), "[Timer]\n");
    mkdirSync(join(repo, "ops/bin"), { recursive: true });
    writeFileSync(join(repo, "ops/bin/acme-run"), "#!/bin/sh\n");
    const fs: Record<string, Buffer> = { "/units/acme-old.timer": Buffer.from("x") };
    const links: Record<string, string> = {};
    const calls: string[] = [];
    const ops: InstallOps = {
      // Only sources in the fixture checkout are real files, even when TMPDIR is under /srv.
      read: (p) => fs[p] ?? (p.startsWith(repo + sep) && existsSync(p) ? readFileSync(p) : null),
      write: (p, d) => {
        fs[p] = d;
      },
      remove: (p) => {
        delete fs[p];
      },
      link: (p) => links[p] ?? null,
      setLink: (p, to) => {
        links[p] = to;
      },
      systemctl: (a) => (
        calls.push(a.join(" ")),
        a[0] === "is-enabled" ? (calls.includes("enable --now --quiet acme-backup.timer") ? 0 : 1) : 0
      ),
      exec: () => 0,
      mkdir: () => {},
      log: () => {},
      unitDir: "/units",
      releaseRoot: "/opt",
    };
    const c = cfg({
      host: {
        units: "ops/systemd",
        files: [{ from: "ops/bin/acme-run", to: "/srv/acme/bin/acme-run", mode: "755" }],
        links: [{ link: "/usr/local/sbin/acme", to: "/opt/acme/current/ops/acme.sh" }],
        enable: ["acme-backup.timer"],
        retired: ["acme-old.timer"],
      },
    });
    expect(install(c, repo, "check", ops)).toBe(1);
    expect(Object.keys(fs)).toEqual(["/units/acme-old.timer"]); // check writes nothing
    expect(install(c, repo, "install", ops)).toBe(0);
    expect(Object.keys(fs).sort()).toEqual([
      "/srv/acme/bin/acme-run",
      "/units/acme-api@.service",
      "/units/acme-api@prod.service.d/slice.conf",
      "/units/acme-backup.timer",
    ]);
    expect(calls).toContain("disable --now --quiet acme-old.timer");
    expect(calls).toContain("daemon-reload");
    expect(install(c, repo, "check", ops)).toBe(0);
  });
});
