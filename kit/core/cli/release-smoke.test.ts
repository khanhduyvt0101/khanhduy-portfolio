/**
 * Post-release critical-flow smoke (release/smoke.ts, release-contract.md rule 9): plan checks, the Turnstile smoke
 * token both ends agree on, a real headless-Chrome flow against a local sign-in page (passes; a broken sign-in fails),
 * and `kit release run` rolling a released version back when a flow fails (exit 5 `rolled_back`, not a hold).
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validSmokeToken, verifyTurnstile } from "../../core/security/src/turnstile.ts";
import { runRelease } from "./src/release/frame.ts";
import { findChrome, resolveValue, runSmoke, type SmokeConfig, smokeErrors, smokeToken } from "./src/release/smoke.ts";

const base = mkdtempSync(join(tmpdir(), "kit-smoke-"));
process.env.KIT_AUTOPILOT_STATE = join(base, "state");
process.env.KIT_AUTOPILOT_ENV = "";
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("plan: 1-3 flows, one key per step, known hosts, and a rollback to run", () => {
  const flows = [{ id: "sign-in", steps: [{ goto: "{app}/sign-in" }, { text: "Welcome" }] }];
  expect(smokeErrors(undefined, undefined)).toEqual([]);
  expect(smokeErrors({ hosts: { app: "https://a" }, flows }, "sh rollback.sh")).toEqual([]);
  expect(smokeErrors({ hosts: { app: "https://a" }, flows }, "")[0]).toContain("needs release.rollback");
  expect(smokeErrors({ flows }, "r").join()).toContain("{app} is not in release.smoke.hosts");
  expect(smokeErrors({ hosts: { app: "x" }, flows: [...flows, ...flows] }, "r").join()).toContain("unique");
  const four = [1, 2, 3, 4].map((i) => ({ id: `f${i}`, steps: [{ goto: "{app}" }] }));
  expect(smokeErrors({ hosts: { app: "x" }, flows: four }, "r").join()).toContain("1-3 critical flows");
  expect(
    smokeErrors({ hosts: { app: "x" }, flows: [{ id: "a", steps: [{ goto: "x", click: "y" } as never] }] }, "r")[0],
  ).toContain("is not one of");
});

test("values: {host}, {run} and $VAR from the env; a missing secret is named", () => {
  const missing = new Set<string>();
  expect(
    resolveValue("{app}/x?u=smoke+{run}@a.test&p=$PASS", { app: "https://a" }, { PASS: "s3" }, "r1", missing),
  ).toBe("https://a/x?u=smoke+r1@a.test&p=s3");
  resolveValue("$NOPE", {}, {}, "r", missing);
  expect([...missing]).toEqual(["NOPE"]);
});

test("turnstile: the release's smoke token passes verifyTurnstile only with the key, through siteverify", async () => {
  const token = smokeToken("k1");
  expect(await validSmokeToken(token, "k1")).toBe(true);
  expect(await validSmokeToken(token, "k2")).toBe(false);
  expect(await validSmokeToken(smokeToken("k1", Date.now() - 20 * 60_000), "k1")).toBe(false);
  expect(await validSmokeToken(smokeToken("k1", Date.now(), 60 * 60_000), "k1")).toBe(false);
  const sent: string[] = [];
  const fetcher = (async (_url: string, init: { body: URLSearchParams }) => {
    sent.push(String(init.body));
    return new Response(JSON.stringify({ success: true, hostname: "example.com" }));
  }) as unknown as typeof fetch;
  const opts = { secret: "real", hostname: "app.acme.test", fetch: fetcher };
  expect(await verifyTurnstile(token, { ...opts, smokeKey: "k1" })).toBe(true);
  // the smoke path proves the transport with Cloudflare's test secret, never the product's secret
  expect(sent[0]).toContain("secret=1x0000000000000000000000000000000AA");
  expect(await verifyTurnstile(token, opts)).toBe(false);
  expect(await verifyTurnstile(token, { ...opts, smokeKey: "other" })).toBe(false);
  expect(sent).toHaveLength(1);
  // a real token keeps the hostname check
  expect(await verifyTurnstile("real-token", opts)).toBe(false);
});

/** A sign-in page with a Turnstile-style widget: the button stays disabled until the widget's callback fires. */
function signInSite(broken: { value: boolean }) {
  const widget = `window.turnstile = { render(el, o) { el.textContent = 'widget'; return 'w1'; }, remove() {}, reset() {} };`;
  return Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api.js") return new Response(widget, { headers: { "content-type": "text/javascript" } });
      if (url.pathname === "/session" && req.method === "POST")
        return req
          .json()
          .then((b: { email?: string; password?: string; token?: string }) =>
            !broken.value && b.password === "pw-1" && b.token?.startsWith("kit-smoke.")
              ? new Response("{}", { headers: { "set-cookie": "s=1; Path=/" } })
              : new Response("no", { status: 401 }),
          );
      if (url.pathname === "/home")
        return new Response("<p>Welcome back</p>", { headers: { "content-type": "text/html" } });
      return new Response(
        `<form id=f><input name=email><input name=password type=password><div id=w></div><button disabled>Sign in</button></form>
<p id=err></p><script>
let token = '';
const s = document.createElement('script'); s.src = '/api.js';
s.addEventListener('load', () => turnstile.render(document.getElementById('w'), { callback: (t) => { token = t; document.querySelector('button').disabled = false; } }));
document.head.append(s);
document.getElementById('f').onsubmit = async (e) => { e.preventDefault();
  const r = await fetch('/session', { method: 'POST', body: JSON.stringify({ email: f.email.value, password: f.password.value, token }) });
  if (r.ok) location.href = '/home'; else document.getElementById('err').textContent = 'Sign-in failed'; };
</script>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
}

const flowFor = (port: number): SmokeConfig => ({
  hosts: { app: `http://127.0.0.1:${port}` },
  flows: [
    {
      id: "sign-in",
      timeoutMs: 8000,
      steps: [
        { goto: "{app}/sign-in" },
        { fill: "input[name=email]", value: "smoke+{run}@acme.test" },
        { fill: "input[name=password]", value: "$SMOKE_PASSWORD" },
        { click: "text=Sign in" },
        { url: "/home$" },
        { text: "Welcome back" },
      ],
    },
  ],
});

test.if(findChrome() !== null)(
  "browser: the sign-in flow passes on a working site and fails (with a screenshot) on a broken one",
  async () => {
    const broken = { value: false };
    const site = signInSite(broken);
    try {
      const env = { SMOKE_PASSWORD: "pw-1", KIT_SMOKE_KEY: "k1" };
      const good = await runSmoke(flowFor(site.port as number), { env, evidenceDir: join(base, "ev") });
      expect(good.flows[0]?.why).toBe("");
      expect(good.ok && good.ran).toBe(true);
      broken.value = true;
      const bad = await runSmoke(flowFor(site.port as number), { env, evidenceDir: join(base, "ev") });
      expect(bad.ok).toBe(false);
      expect(bad.why).toContain("/home$");
      expect(bad.flows[0]?.screenshot).toBeTruthy();
      // a missing secret skips the flow: never a rollback
      const skipped = await runSmoke(flowFor(site.port as number), { env: { KIT_SMOKE_KEY: "k1" } });
      expect([skipped.ok, skipped.ran, skipped.flows[0]?.state]).toEqual([true, false, "skipped"]);
    } finally {
      site.stop(true);
    }
  },
  60_000,
);

/** A tier B product whose release goes live, then the smoke decides; `rollback.sh` records that it ran. */
function product(rollbackExit: number): string {
  const dir = join(base, `p-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(
    join(dir, "kit.config.ts"),
    `export default { autopilot: { product: "acme", jobs: [{ id: "release", kind: "release", deploy: { run: "sh scripts/release.sh", timeoutS: 30, reason: "x", proof: "app" } }] },
  release: { rollback: "sh scripts/rollback.sh", smoke: { hosts: { app: "http://127.0.0.1:1" }, flows: [{ id: "sign-in", steps: [{ goto: "{app}/" }] }] } } };\n`,
  );
  writeFileSync(
    join(dir, "scripts/release.sh"),
    `printf '{"state":"live","targets":[{"id":"api","previous":"v1","current":"v2"}]}' > "$KIT_RESULT"\n`,
  );
  writeFileSync(
    join(dir, "scripts/rollback.sh"),
    `printf '%s %s' "$KIT_SMOKE_FAILED" "$KIT_ROLLBACK_TARGETS" > ${dir}/rolled\nexit ${rollbackExit}\n`,
  );
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: dir, stdout: "ignore", stderr: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "one");
  return dir;
}

const failing: typeof runSmoke = async () => ({
  ok: false,
  ran: true,
  flows: [{ id: "sign-in", state: "failed", why: "click text=Sign in: timed out", seconds: 1 }],
  why: "sign-in: click text=Sign in: timed out",
});

test("kit release run: a failing flow rolls the release back (exit 5 rolled_back); a failed rollback holds", async () => {
  const dir = product(0);
  const r = await runRelease({ root: dir, dryRun: false, smoke: failing, env: { PATH: process.env.PATH } });
  expect([r.code, r.outcome, r.hold]).toEqual([5, "rolled_back", false]);
  expect(r.why).toContain("smoke failed, rolled back");
  expect(await Bun.file(join(dir, "rolled")).text()).toBe('sign-in [{"id":"api","previous":"v1","current":"v2"}]');
  expect(r.result?.state).toBe("restored");
  expect(r.result?.targets?.[0]?.restored).toBe("v1");
  const passing: typeof runSmoke = async () => ({ ok: true, ran: true, flows: [], why: "" });
  const ok = await runRelease({ root: dir, dryRun: false, smoke: passing, env: { PATH: process.env.PATH } });
  expect([ok.code, ok.outcome]).toEqual([0, "released"]);
  const stuck = product(1);
  const h = await runRelease({ root: stuck, dryRun: false, smoke: failing, env: { PATH: process.env.PATH } });
  expect([h.code, h.hold]).toEqual([1, true]);
  expect(h.why).toContain("release.rollback exited 1");
}, 30_000);
