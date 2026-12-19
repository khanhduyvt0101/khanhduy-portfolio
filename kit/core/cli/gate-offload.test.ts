import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../gates/src/git-env.ts";
import { type ResolvedStep, runGate } from "../gates/src/index.ts";
import {
  callerDeps,
  callerSteps,
  capableHere,
  compatHasPrevious,
  notInThisJob,
  offloadEnv,
  offloadGate,
  onlySteps,
} from "./src/commands/gate.ts";

// Host-load offload of `kit gate` (KIT_GATE_OFFLOAD_CHECK / KIT_GATE_OFFLOAD, note 0.1.0-gate-host-offload).
const NO_HOST = { KIT_HOST_ENV: "/nonexistent/kit-host.env" };

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kit-offload-"));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir, env: gitEnv() });
  writeFileSync(join(dir, "a.txt"), "one\n");
  return dir;
}

async function asKit<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const argv1 = process.argv[1];
  process.argv[1] = join(root, "core/cli/src/main.ts");
  try {
    return await fn();
  } finally {
    process.argv[1] = argv1 ?? "";
  }
}

test("the JSON CLI contract holds for fresh, reused and failed offloads", () => {
  const dir = repo();
  try {
    mkdirSync(join(dir, ".kit"));
    writeFileSync(
      join(dir, ".kit/manifest.json"),
      JSON.stringify({
        schema: 1,
        kit: { version: "0.2.0", upstream: "", tagPrefix: "kit@", commit: "" },
        product: { id: "fixture", name: "Fixture" },
        platforms: {},
        modules: {},
        changes: { applied: [], skipped: {} },
      }),
    );
    writeFileSync(join(dir, "kit.ts"), `import ${JSON.stringify(join(import.meta.dir, "src/main.ts"))};\n`);
    writeFileSync(join(dir, "kit.config.ts"), 'export default { gates: { full: [{ id: "verify", run: "true" }] } };\n');
    const invoke = (template: string) =>
      Bun.spawnSync([process.execPath, "kit.ts", "gate", "full", "--json", "--no-status"], {
        cwd: dir,
        env: {
          ...gitEnv(),
          ...NO_HOST,
          KIT_GATE_OFFLOADED: "",
          RUN_HEAVY: "",
          BUILDQ_JOB: "",
          KIT_GATE_OFFLOAD_CHECK: "false",
          KIT_GATE_OFFLOAD: template,
        },
      });
    const template = "printf 'queue progress\\n'; sh -c {cmd}; code=$?; printf 'queue finished\\n'; exit $code";
    const fresh = invoke(template);
    expect({ code: fresh.exitCode, err: fresh.stderr.toString() }).toMatchObject({ code: 0 });
    expect(JSON.parse(fresh.stdout.toString())).toMatchObject({
      status: "ok",
      data: { steps: [{ id: "verify", status: "ok" }] },
    });
    const reused = invoke("exit 7");
    expect(reused.exitCode).toBe(0);
    expect(JSON.parse(reused.stdout.toString())).toMatchObject({ status: "ok", data: { gate: "full", reused: true } });
    writeFileSync(
      join(dir, "kit.config.ts"),
      'export default { gates: { full: [{ id: "verify", run: "false" }] } };\n',
    );
    const failed = invoke(template);
    expect(failed.exitCode).toBe(5);
    expect(JSON.parse(failed.stdout.toString())).toMatchObject({
      status: "error",
      data: { steps: [{ id: "verify", status: "failed" }] },
    });
    const unavailable = invoke("exit 75");
    expect(unavailable.exitCode).toBe(75);
    expect(JSON.parse(unavailable.stdout.toString())).toMatchObject({
      status: "error",
      reason: expect.stringContaining("75"),
    });
    expect(invoke("exit 0").exitCode).toBe(1);
    expect(invoke(template).exitCode).toBe(5); // a zero exit without JSON did not record a pass
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A committed fixture product whose full gate is one step, its commit on `origin` (remote-tracking ref). */
function product(
  dir: string,
  origin: string,
  config = 'export default { gates: { full: [{ id: "verify", run: "true" }] } };\n',
): string {
  const g = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, env: gitEnv() });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  mkdirSync(join(dir, ".kit"));
  writeFileSync(
    join(dir, ".kit/manifest.json"),
    JSON.stringify({
      schema: 1,
      kit: { version: "0.2.0", upstream: "", tagPrefix: "kit@", commit: "" },
      product: { id: "fixture", name: "Fixture" },
      platforms: {},
      modules: {},
      changes: { applied: [], skipped: {} },
    }),
  );
  writeFileSync(join(dir, "kit.ts"), `import ${JSON.stringify(join(import.meta.dir, "src/main.ts"))};\n`);
  writeFileSync(join(dir, "kit.config.ts"), config);
  g("remote", "add", "origin", origin);
  g("add", "-A");
  g("-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "one");
  g("update-ref", "refs/remotes/origin/main", "HEAD");
  return g("rev-parse", "HEAD");
}

test("an unaffected fast gate stays local on a busy host", async () => {
  const dir = repo();
  try {
    product(
      dir,
      "https://example.test/acme/app.git",
      'export default { gates: { fast: [{ id: "verify", run: "false", inputs: ["src/**"] }] } };\n',
    );
    mkdirSync(join(dir, "docs/seo"), { recursive: true });
    writeFileSync(join(dir, "docs/seo/keywords.json"), "[]\n");
    const invoke = (...flags: string[]) =>
      Bun.spawnSync([process.execPath, "kit.ts", "gate", "fast", "--json", "--no-status", ...flags], {
        cwd: dir,
        env: {
          ...gitEnv(),
          ...NO_HOST,
          KIT_GATE_OFFLOADED: "",
          RUN_HEAVY: "",
          BUILDQ_JOB: "",
          KIT_GATE_REQUIRE_COMPLETE: "",
          KIT_GATE_OFFLOAD_CHECK: "false",
          KIT_GATE_OFFLOAD: "exit 79",
        },
      });
    const local = invoke();
    expect(local.exitCode).toBe(0);
    expect(JSON.parse(local.stdout.toString())).toMatchObject({
      status: "ok",
      data: { counts: { ok: 0, cached: 0, skipped: 1 }, steps: [{ id: "verify", reason: "unaffected" }] },
    });
    expect(invoke("--all").exitCode).toBe(79);
    expect(invoke("--base", "missing-base").exitCode).toBe(79);
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/app.ts"), "export {};\n");
    expect(invoke().exitCode).toBe(79);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("posting kit/gate-full (or failing to) never puts a line on --json stdout: fresh, reused, no forge", async () => {
  const statuses: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path.startsWith("/api/v1/repos/acme/app/statuses/")) {
        statuses.push({ sha: path.split("/").pop(), ...((await req.json()) as Record<string, unknown>) });
        return Response.json({}, { status: 201 });
      }
      return Response.json({ message: "not found" }, { status: 404 });
    },
  });
  const dir = repo();
  try {
    const sha = product(dir, `http://127.0.0.1:${server.port}/acme/app.git`);
    const invoke = async (template: string) => {
      const p = Bun.spawn([process.execPath, "kit.ts", "gate", "full", "--json"], {
        cwd: dir,
        env: {
          ...gitEnv(),
          ...NO_HOST,
          KIT_GATE_OFFLOADED: "",
          KIT_GATE_STATUS: "",
          KIT_GATE_STATUS_URL: "",
          RUN_HEAVY: "",
          BUILDQ_JOB: "",
          KIT_FORGE_TOKEN: "tk",
          KIT_GATE_OFFLOAD_CHECK: "false",
          KIT_GATE_OFFLOAD: template,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      // Exactly one line on stdout, and it is the result object.
      expect({ code, lines: out.trim().split("\n").length, err }).toMatchObject({ code: 0, lines: 1 });
      return { json: JSON.parse(out) as Record<string, unknown>, err };
    };
    // Offloaded pass: the queue's chatter and the child's JSON stay off stdout; the caller posts the status.
    const fresh = await invoke("printf 'queue progress\\n'; sh -c {cmd}");
    expect(fresh.json).toMatchObject({
      status: "ok",
      data: { steps: [{ id: "verify", status: "ok" }], status: { sha, context: "kit/gate-full", posted: true } },
    });
    expect(fresh.err).toContain(`posted kit/gate-full success on ${sha.slice(0, 12)}`);
    // Reused pass of the same tree (the runner's gate after the agent's): JSON, and the status posted again.
    const reused = await invoke("exit 7");
    expect(reused.json).toMatchObject({ status: "ok", data: { reused: true, status: { posted: true } } });
    expect(reused.err).toContain("reusing the offloaded pass of this exact tree");
    expect(statuses.map((x) => [x.sha, x.state, x.context])).toEqual([
      [sha, "success", "kit/gate-full"],
      [sha, "success", "kit/gate-full"],
    ]);
    // No forge behind origin: a warning on stderr, the gate still passes with its JSON.
    Bun.spawnSync(["git", "remote", "set-url", "origin", join(dir, "no-such-forge.git")], { cwd: dir, env: gitEnv() });
    const noForge = await invoke("exit 7");
    expect(noForge.json).toMatchObject({ status: "ok", data: { reused: true, status: { posted: false } } });
    expect(noForge.err).toContain("warning: status kit/gate-full not posted");
    expect(statuses).toHaveLength(2);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("offloadGate", () => {
  const root = repo();
  test("off unless both settings are set", async () => {
    expect(await offloadGate(root, "full", { ...NO_HOST })).toBeNull();
    expect(await offloadGate(root, "full", { ...NO_HOST, KIT_GATE_OFFLOAD: "exit 7" })).toBeNull();
  });
  test("room here: runs here", async () => {
    expect(
      await offloadGate(root, "full", { ...NO_HOST, KIT_GATE_OFFLOAD: "exit 7", KIT_GATE_OFFLOAD_CHECK: "true" }),
    ).toBeNull();
  });
  test("busy: the template runs the same kit call and its exit code is the gate's", async () => {
    const dir = repo();
    try {
      await asKit(dir, async () => {
        const env = { ...NO_HOST, KIT_GATE_OFFLOAD_CHECK: "false" };
        expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 7" })).toBe(7);
        const template = 'case {cmd} in *"KIT_GATE_OFFLOADED=1"*"core/cli/src/main.ts"*) exit 0;; esac; exit 9';
        expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: template })).toBe(0);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("an offloaded pass is reused for the same tree (pre-push after the agent's gate), not after a change", async () => {
    const dir = repo();
    try {
      await asKit(dir, async () => {
        const env = { ...NO_HOST, KIT_GATE_OFFLOAD_CHECK: "false" };
        expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 0" })).toBe(0);
        expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 9" })).toMatchObject({
          code: 0,
          data: { reused: true },
        });
        expect(await offloadGate(dir, "fast", { ...env, KIT_GATE_OFFLOAD: "exit 9" })).toMatchObject({
          code: 0,
          data: { reused: true },
        });
        expect(await offloadGate(dir, "extended", { ...env, KIT_GATE_OFFLOAD: "exit 9" })).toBe(9); // other gate: runs
        writeFileSync(join(dir, "a.txt"), "two\n");
        expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 9" })).toBe(9); // changed tree: runs
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("the deploy gate always runs here: the release ships the builds it makes in this checkout", async () => {
    const dir = repo();
    try {
      await asKit(dir, async () => {
        const env = { ...NO_HOST, KIT_GATE_OFFLOAD_CHECK: "false" };
        expect(await offloadGate(dir, "deploy", { ...env, KIT_GATE_OFFLOAD: "exit 0" })).toBeNull(); // busy host: here
        expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 0" })).toBe(0); // full still offloads
        expect(await offloadGate(dir, "deploy", { ...env, KIT_GATE_OFFLOAD: "exit 9" })).toBeNull(); // no reused pass either
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("never nested", async () => {
    for (const guard of ["KIT_GATE_OFFLOADED", "RUN_HEAVY", "BUILDQ_JOB"])
      expect(
        await offloadGate(root, "full", {
          ...NO_HOST,
          KIT_GATE_OFFLOAD: "exit 7",
          KIT_GATE_OFFLOAD_CHECK: "false",
          [guard]: "1",
        }),
      ).toBeNull();
  });
  test("host file supplies the settings, the environment wins", () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-host-"));
    const file = join(dir, "host.env");
    writeFileSync(
      file,
      "# host policy\nKIT_GATE_OFFLOAD_CHECK=run-heavy --check\nKIT_GATE_OFFLOAD='x {cmd}'\nOTHER=1\n",
    );
    try {
      const env = offloadEnv({ KIT_HOST_ENV: file, KIT_GATE_OFFLOAD: "y {cmd}" });
      expect(env.KIT_GATE_OFFLOAD_CHECK).toBe("run-heavy --check");
      expect(env.KIT_GATE_OFFLOAD).toBe("y {cmd}");
      expect(env.OTHER).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("build-queue clients stay with the caller: left out of the job, run here after it passed", async () => {
    const dir = repo();
    try {
      await asKit(dir, async () => {
        const env = { ...NO_HOST, KIT_GATE_OFFLOAD_CHECK: "false" };
        const template = "case {cmd} in *KIT_GATE_CALLER_STEPS=*mac:test,mac:app*) exit 0;; esac; exit 9";
        const left = await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: template }, ["mac:test", "mac:app"]);
        expect(left).toMatchObject({ callerSteps: ["mac:test", "mac:app"] });
        // no proof yet: the caller's steps have not run
        expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 9" }, ["mac:test"])).toBe(9);
        // the job's failure is the gate's, nothing left to run here
        expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 5" }, ["mac:test"])).toBe(5);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("callerSteps", () => {
  const step = (id: string, extra: Partial<ResolvedStep> = {}): ResolvedStep => ({
    id,
    run: "true",
    cwd: ".",
    from: "full",
    ...extra,
  });
  const steps = [
    step("typecheck"),
    step("mac:test", { host: "xcode" }),
    step("mac:app", { host: ["xcode"], after: ["mac:test"] }),
    step("ios:unit", { dispatch: true }),
    step("report", { after: ["ios:unit", "typecheck"] }),
    step("docker:it", { host: "docker" }),
  ];
  test("remote dispatch for missing caps, product-placed jobs and the steps ordered after them", () => {
    // docker:it too: no docker here, so gates.remote sends it to a build host with that cap ({needs} = docker)
    expect(callerSteps(steps, ["linux"], true)).toEqual(["mac:test", "mac:app", "ios:unit", "report", "docker:it"]);
  });
  test("without gates.remote a missing capability is a skip anywhere: the job keeps it", () => {
    expect(callerSteps(steps, ["linux"], false)).toEqual(["ios:unit", "report"]);
  });
  test("a tool step (docker) the caller has runs on the caller: the build-queue lane may not have it", () => {
    expect(callerSteps(steps, ["linux", "docker"], true)).toEqual([
      "mac:test",
      "mac:app",
      "ios:unit",
      "report",
      "docker:it",
    ]);
    expect(callerSteps(steps, ["linux", "docker"], false)).toEqual(["ios:unit", "report", "docker:it"]);
    expect(capableHere(steps, ["linux", "docker"])).toEqual(["docker:it"]);
    // an OS capability alone is the offload command's choice, not a reason to stay here
    expect(capableHere([step("linux-only", { host: "linux" })], ["linux"])).toEqual([]);
    // inside a job the caller wrapped around the whole gate, the job's machine has the tool: it runs there
    expect(notInThisJob(steps, ["linux", "docker"], false, { BUILDQ_JOB: "j1" })).toEqual(["ios:unit", "report"]);
  });
  test("a step that calls docker without declaring it (wants) is placed like one, never skipped for it", () => {
    const wants = [
      step("build", { outputs: ["dist/app.js"] }),
      step("db:test", { wants: ["docker"], after: ["build"] }),
    ];
    expect(callerSteps(wants, ["linux", "docker"], false)).toEqual(["db:test"]);
    expect(callerSteps(wants, ["linux"], false)).toEqual([]); // no docker here: the job runs it (and says so if red)
    // the build it reads stays on the build machine: the caller builds it again (the job still runs it too)
    expect(callerDeps(wants, ["linux", "docker"], ["db:test"])).toEqual(["build"]);
    expect(callerDeps(wants, ["linux"], [])).toEqual([]);
    // only dependencies that produce outputs; ordering-only ones stay proven by the job
    const ordered = [step("lint"), step("db:test", { wants: ["docker"], after: ["lint"] })];
    expect(callerDeps(ordered, ["docker"], ["db:test"])).toEqual([]);
  });
  test("onlySteps drops ordering on steps proven elsewhere", () => {
    const left = onlySteps(steps, ["ios:unit", "report"]);
    expect(left.map((s) => [s.id, s.after ?? []])).toEqual([
      ["ios:unit", []],
      ["report", ["ios:unit"]],
    ]);
    expect(steps[4]?.after).toEqual(["ios:unit", "typecheck"]); // input untouched
  });
});

// Speed: a build-queue step never waits for the local steps of its directory, and an offloaded gate runs the
// caller's steps beside its job and keeps the job's passes (deploy gate, re-gate after a rebase).
const WAIT_FOR_MARK = 'for i in $(seq 100); do [ -f "$MARK" ] && exit 0; sleep 0.1; done; exit 1';

test("a build-queue step runs beside the local steps of its directory, even with one job", async () => {
  const dir = repo();
  const mark = join(dir, "mark");
  try {
    const outcome = await runGate({
      root: dir,
      gate: "full",
      steps: [
        { id: "unit", run: WAIT_FOR_MARK.replaceAll("$MARK", mark), cwd: ".", from: "full" },
        { id: "ios", run: `touch ${mark}`, cwd: ".", host: "buildq", from: "full" },
      ],
      files: ["a.txt"],
      changed: null,
      useCache: false,
      jobs: 1,
      hosts: ["linux", "buildq"],
    });
    expect(outcome.results.map((r) => [r.id, r.status])).toEqual([
      ["unit", "ok"],
      ["ios", "ok"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an offloaded gate: caller steps beside the job, the job's passes kept for the deploy gate and a re-gate", async () => {
  const dir = repo();
  try {
    product(
      dir,
      "https://example.test/acme/app.git",
      `export default { gates: { full: [
        { id: "lint", run: "sh lint.sh", inputs: ["src/**", "lint.sh"] },
        { id: "ios", run: "sh ios.sh", inputs: ["src/**", "ios.sh"], host: "buildq" },
      ] } };\n`,
    );
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/app.ts"), "export {};\n");
    writeFileSync(join(dir, "lint.sh"), `${WAIT_FOR_MARK}\n`);
    writeFileSync(join(dir, "ios.sh"), 'touch "$MARK"\n');
    const gate = (name: string, template: string, ...flags: string[]) =>
      Bun.spawnSync([process.execPath, "kit.ts", "gate", name, "--no-status", ...flags], {
        cwd: dir,
        env: {
          ...gitEnv(),
          ...NO_HOST,
          MARK: join(dir, "mark"),
          KIT_HOST_CAPS: "linux,buildq",
          KIT_GATE_OFFLOADED: "",
          RUN_HEAVY: "",
          BUILDQ_JOB: "",
          KIT_GATE_REQUIRE_COMPLETE: "",
          KIT_GATE_OFFLOAD_CHECK: "false",
          KIT_GATE_OFFLOAD: template,
        },
      });
    // The job runs in its own copy of the tree (its passes stay there), like a build-queue host's checkout. Its lint
    // waits for the mark the caller's ios step writes: it passes only when both run at the same time.
    const job = 'd=$(mktemp -d) && cp -R . "$d" && cd "$d" && sh -c {cmd}';
    const first = gate("full", job);
    expect({ code: first.exitCode, err: first.stderr.toString() }).toMatchObject({
      code: 0,
      err: expect.stringContaining("ran here beside it: ios"),
    });
    // A change outside every step's inputs (a rebase onto docs): nothing left for a job, no queue at all.
    writeFileSync(join(dir, "README.md"), "docs\n");
    rmSync(join(dir, "mark"), { force: true });
    const regate = gate("full", "exit 9", "--json");
    expect(regate.exitCode).toBe(0);
    expect(JSON.parse(regate.stdout.toString())).toMatchObject({
      data: { counts: { ok: 0, cached: 2 } },
    });
    // The deploy gate (always here) reuses the job's pass of lint.
    const deploy = gate("deploy", "exit 9", "--json");
    expect(deploy.exitCode).toBe(0);
    expect(JSON.parse(deploy.stdout.toString())).toMatchObject({
      data: {
        steps: [
          { id: "lint", status: "cached" },
          { id: "ios", status: "cached" },
        ],
      },
    });
    // A lint change: only lint goes to the job (ios stays a cache hit here).
    writeFileSync(join(dir, "lint.sh"), `true\n`);
    const onlyLint = gate(
      "full",
      `case {cmd} in *CALLER_STEPS=*lint*) exit 9;; *CALLER_STEPS=*) ${job};; *) exit 9;; esac`,
    );
    expect({ code: onlyLint.exitCode, err: onlyLint.stderr.toString() }).toMatchObject({ code: 0 });
    // The job fails while a caller step runs beside it: that step is stopped, the gate ends with the job's code.
    writeFileSync(join(dir, "ios.sh"), "sleep 30\n");
    writeFileSync(join(dir, "lint.sh"), "true # again\n");
    const started = Date.now();
    const failed = gate("full", "sleep 1; exit 7");
    expect(failed.exitCode).toBe(7);
    expect(Date.now() - started).toBeLessThan(20_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a compat.json with a previous target makes kit:compat-replay a calling-machine step (the copy has no git)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-compat-prev-"));
  try {
    const f = join(dir, "compat.json");
    writeFileSync(f, JSON.stringify({ targets: [{ name: "candidate", url: "http://x" }] }));
    expect(compatHasPrevious(f)).toBe(false);
    writeFileSync(
      f,
      JSON.stringify({ targets: [{ name: "p", url: "http://x", previous: { live: "https://a/health" } }] }),
    );
    expect(compatHasPrevious(f)).toBe(true);
    writeFileSync(f, "{");
    expect(compatHasPrevious(f)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
