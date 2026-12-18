import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dropGitHookEnv } from "../gates/src/git-env.ts";
import { loadKit, serviceModule } from "./src/kitsource.ts";

const kitRoot = resolve(import.meta.dir, "..", "..");
const main = join(import.meta.dir, "src", "main.ts");
const tmp = mkdtempSync(join(tmpdir(), "kit-service-modules-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function kit(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  dropGitHookEnv(env);
  const run = Bun.spawnSync(["bun", main, ...args, "--json"], { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, ...(JSON.parse(run.stdout.toString()) as { data: Record<string, unknown> }) };
}

const KIT = loadKit(kitRoot);
const SERVICES = Object.keys(KIT.installable).filter((id) => id.endsWith("-server"));

test("every service module installs under kit/services and declares known needs and pack-shaped gate steps", () => {
  const known = KIT.modules;
  expect(SERVICES.sort()).toEqual([
    "buildq-server",
    "cashbook-server",
    "feedback-server",
    "hub-server",
    "watch-server",
  ]);
  for (const id of SERVICES) {
    expect(KIT.installable[id]?.to).toBe(`kit/${KIT.installable[id]?.from}`);
    const spec = serviceModule(KIT, id);
    expect(spec?.gates?.full?.length).toBeGreaterThan(0);
    for (const need of spec?.requires?.modules ?? []) expect(known).toContain(need);
    for (const step of Object.values(spec?.gates ?? {}).flat()) {
      expect(step.id && step.run).toBeTruthy();
      expect(`${step.run} ${step.cwd} ${(step.inputs ?? []).join(" ")}`.match(/\{(?!dir\})[^}]*\}/)).toBeNull();
    }
  }
});

test("service module steps never race an install: one step installs a package dir, the steps reading it run after it", () => {
  for (const id of SERVICES) {
    const dir = KIT.installable[id]?.from ?? "";
    for (const [gate, steps] of Object.entries(serviceModule(KIT, id)?.gates ?? {})) {
      const at = (p: string) => p.replaceAll("{dir}", dir);
      const installers = steps.filter((s) => s.run.includes("bun install"));
      const installed = new Map<string, string>();
      for (const s of installers)
        for (const out of s.outputs ?? []) {
          expect({ gate, id, dir: out, twice: installed.get(out) }).toEqual({ gate, id, dir: out, twice: undefined });
          installed.set(out, s.id);
        }
      // a step in a package with runtime dependencies (its tests import them) installs them itself or runs after the
      // step that does: an install another step runs beside it, or one a cached/offloaded split left out, is not its
      for (const s of steps) {
        const cwd = at(s.cwd ?? ".");
        const pkg = join(kitRoot, cwd, "package.json");
        if (s.run.includes("bun install") || !existsSync(pkg)) continue;
        const deps = JSON.parse(readFileSync(pkg, "utf8")) as { dependencies?: object };
        if (!Object.keys(deps.dependencies ?? {}).length) continue;
        const by = installed.get(`{dir}${cwd.slice(dir.length)}/node_modules`);
        expect({ gate, id, step: s.id, after: by && s.after?.includes(by) }).toEqual({
          gate,
          id,
          step: s.id,
          after: true,
        });
      }
    }
  }
});

test("Platform: no service module = no gate steps; added ones bring their core needs and their gate steps", () => {
  const platform = join(tmp, "platform");
  const init = ["init", "platform", "--company", "acme", "--name", "Acme", "--domain", "acme.test", "--dir", platform];
  expect(kit(tmp, ...init, "--upstream", kitRoot).code).toBe(0);
  expect(kit(platform, "gate", "full", "--plan").data.steps).toEqual([]);
  const added = kit(platform, "add", "modules", "cashbook-server", "buildq-server");
  expect(added.code).toBe(0);
  expect(added.data.added).toEqual(["watch", "watch/js", "cashbook-server", "buildq-server"]);
  expect(existsSync(join(platform, "kit/services/cashbook/server/src/main.ts"))).toBe(true);
  const plan = kit(platform, "gate", "full", "--plan").data.steps as { id: string; cwd: string; host?: string }[];
  expect(plan.map((s) => s.id)).toEqual(["buildq-server:gate", "cashbook-server:typecheck", "cashbook-server:test"]);
  expect(plan[1]?.cwd).toBe("kit/services/cashbook/server");
  expect(plan[0]?.host).toBe("go");
}, 120_000); // renders a platform and runs its gate as subprocesses: duration scales with host load, not a wait

test("installable modules come from kit.json data: host-runner is added to a platform that lacks it and tracked", () => {
  expect(KIT.installable["host-runner"]).toEqual({
    from: "host/templates/platform/infra/host-runner",
    to: "infra/host-runner",
  });
  expect(KIT.modules).toContain("host-runner");
  const platform = join(tmp, "runner");
  const init = ["init", "platform", "--company", "acme", "--name", "Acme", "--domain", "acme.test", "--dir", platform];
  expect(kit(tmp, ...init, "--upstream", kitRoot).code).toBe(0);
  // the template already scaffolds it: a hand copy is left alone
  expect(kit(platform, "add", "modules", "host-runner").data.present).toEqual(["host-runner"]);
  rmSync(join(platform, "infra/host-runner"), { recursive: true, force: true });
  const added = kit(platform, "add", "modules", "host-runner");
  expect(added.code).toBe(0);
  expect(added.data.added).toEqual(["host-runner"]);
  expect(existsSync(join(platform, "infra/host-runner/kit-runner-sync"))).toBe(true);
  const manifest = JSON.parse(readFileSync(join(platform, ".kit/manifest.json"), "utf8"));
  expect(Object.keys(manifest.modules["host-runner"].files)).toContain("infra/host-runner/kit-fleet.ts");
  expect(kit(platform, "gate", "full", "--plan").data.steps).toEqual([]);
}, 120_000); // renders a platform as subprocesses: duration scales with host load

test("a manifest of kind hq (pre-rename) is read as platform; update --apply-pristine rewrites it once", async () => {
  const platform = join(tmp, "legacy");
  const init = ["init", "platform", "--company", "acme", "--name", "Acme", "--dir", platform, "--upstream", kitRoot];
  expect(kit(tmp, ...init).code).toBe(0);
  const file = join(platform, ".kit", "manifest.json");
  await Bun.write(file, (await Bun.file(file).text()).replace('"kind": "platform"', '"kind": "hq"'));
  expect(kit(platform, "update", "--plan", "--kit", kitRoot).data.migrated).toEqual(["kind: hq -> platform"]);
  expect((await Bun.file(file).json()).kind).toBe("hq");
  kit(platform, "update", "--apply-pristine", "--kit", kitRoot);
  expect((await Bun.file(file).json()).kind).toBe("platform");
  expect(kit(platform, "update", "--plan", "--kit", kitRoot).data.migrated).toBeUndefined();
});
