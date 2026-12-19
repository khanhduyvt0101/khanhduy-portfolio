// A posted gate verdict must cover the change (note 0.2.0-gate-no-false-green). Two merges went green unchecked:
// an `--affected` gate on a `master` repo diffed against a stale `main`, ran 0 steps and posted success; a gate whose
// native lanes need a declared capability (`buildq`) the build-queue job lacks passed "incomplete" and posted success.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../gates/src/git-env.ts";
import { changedFiles, type GateOutcome, placedCaps, type ResolvedStep, skippedRequired } from "../gates/src/index.ts";
import {
  callerSteps,
  coverage,
  docsOnly,
  forwardedArgs,
  noteJobSummary,
  OUTSIDE_SANDBOX,
  offloadGate,
  outsideSandbox,
  selectedSteps,
} from "./src/commands/gate.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kit-gate-coverage-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const NO_HOST = { KIT_HOST_ENV: "/nonexistent/kit-host.env" };

const g = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@example.test", "-c", "user.name=t", ...args], {
    cwd,
    env: gitEnv(),
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const put = (dir: string, rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

const outcome = (results: GateOutcome["results"], needs: string[] = []): GateOutcome => ({
  ok: results.every((r) => r.status !== "failed"),
  results,
  incomplete: needs.length > 0,
  needs,
});

describe("coverage: when a pass may be posted", () => {
  test("a step that ran or hit the cache proves the change", () => {
    expect(coverage(outcome([{ id: "a", status: "ok", seconds: 1 }]), ["src/a.ts"])).toEqual({
      state: "success",
      docsOnly: false,
    });
    expect(coverage(outcome([{ id: "a", status: "cached", seconds: 0 }]), null).state).toBe("success");
  });
  test("0 steps for a code change is a failure; for docs only it passes as docs-only", () => {
    const none = outcome([{ id: "ios:test", status: "skipped", seconds: 0, reason: "unaffected" }]);
    expect(coverage(none, ["apps/ios/App.swift", "README.md"])).toMatchObject({
      state: "failure",
      why: "no-steps",
      detail: expect.stringContaining("apps/ios/App.swift"),
    });
    expect(coverage(none, [])).toMatchObject({ state: "failure", why: "no-steps" });
    expect(coverage(none, null)).toMatchObject({ state: "failure", why: "no-steps" });
    expect(coverage(none, ["README.md", "docs/a.png", "apps/x/CHANGELOG.md"])).toEqual({
      state: "success",
      docsOnly: true,
    });
    // the caller runs the rest (an offloaded part with build-queue clients left to it)
    expect(coverage(none, ["apps/ios/App.swift"], true).state).toBe("success");
  });
  test("passed, incomplete (a step skipped for a capability) is never a pass to post", () => {
    const skipped = outcome(
      [
        { id: "web:test", status: "ok", seconds: 3 },
        { id: "ios:test", status: "skipped", seconds: 0, reason: "needs host: buildq", needs: ["buildq"] },
      ],
      ["buildq"],
    );
    expect(coverage(skipped, ["apps/ios/App.swift"])).toMatchObject({
      state: "failure",
      why: "incomplete",
      detail: "not run (needs buildq, missing on this machine): ios:test",
    });
  });
  test("the docs-only list is strict: content a site builds and repo config are code", () => {
    expect(docsOnly(["README.md", "docs/guide/x.svg", "LICENSE", ".gitignore"])).toBe(true);
    for (const f of ["apps/web/src/content/post.mdx", "package.json", "bun.lock", "kit.config.ts", "a.json"])
      expect(docsOnly([f])).toBe(false);
    expect(docsOnly([])).toBe(false);
    expect(docsOnly(null)).toBe(false);
  });
});

describe("affected lanes", () => {
  const step = (id: string, inputs?: string[]): ResolvedStep => ({
    id,
    run: "true",
    cwd: ".",
    from: "full",
    ...(inputs ? { inputs } : {}),
  });
  const steps = [step("ios", ["apps/ios/**"]), step("web", ["apps/web/**"])];
  test("a lane is selected by its own inputs, kit.config and the root lockfile; Kit code only where it reaches", () => {
    expect(selectedSteps(steps, ["apps/ios/A.swift"]).map((s) => s.id)).toEqual(["ios"]);
    for (const shared of ["kit.config.ts", "bun.lock", "package-lock.json"])
      expect(selectedSteps(steps, [shared]).map((s) => s.id)).toEqual(["ios", "web"]);
    // neither lane reads Kit code or runs the pin here (host/gates/kit-reach.test.ts covers lanes that do) ...
    expect(selectedSteps(steps, [".kit/manifest.json"])).toEqual([]);
    // ... but a Kit file that is gone could have been read by any lane
    expect(selectedSteps(steps, ["kit/core/x/a.ts"]).map((s) => s.id)).toEqual(["ios", "web"]);
    expect(selectedSteps(steps, ["README.md"])).toEqual([]);
    expect(selectedSteps([...steps, step("always")], ["README.md"]).map((s) => s.id)).toEqual(["always"]);
    expect(selectedSteps(steps, null)).toHaveLength(2);
  });
  test("a declared-only capability (buildq) stays with the calling machine that has it", () => {
    const native = [step("web", ["apps/web/**"]), { ...step("ios:test", ["apps/ios/**"]), host: "buildq" }];
    expect(callerSteps(native, ["linux", "buildq"], false)).toEqual(["ios:test"]);
    expect(callerSteps(native, ["linux"], false)).toEqual([]); // nobody here has it: skipped -> incomplete -> red
  });
});

describe("changedFiles", () => {
  test("a master repo with a stale local main diffs against the remote's default branch", () => {
    const dir = join(tmp, "master-repo");
    mkdirSync(dir);
    g(dir, "init", "-q", "-b", "master");
    put(dir, "apps/web/index.ts", "1\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "base");
    g(dir, "update-ref", "refs/remotes/origin/master", "HEAD");
    g(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
    g(dir, "checkout", "-q", "-b", "feat");
    put(dir, "apps/ios/App.swift", "x\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "native change");
    g(dir, "branch", "main", "HEAD"); // the stale/odd `main` the old order picked first: merge-base = HEAD, no diff
    expect(changedFiles(dir)).toEqual(["apps/ios/App.swift"]);
  });
  test("a clean head already in the base (a job's clone named main) is an unknown change: check everything", () => {
    const dir = join(tmp, "job-clone");
    mkdirSync(dir);
    g(dir, "init", "-q", "-b", "main");
    put(dir, "a.ts", "1\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "only");
    expect(changedFiles(dir)).toBeNull();
    put(dir, "a.ts", "2\n"); // an uncommitted edit on main is still the change (fast gate while editing)
    expect(changedFiles(dir)).toEqual(["a.ts"]);
  });
});

test("the build-queue job repeats the gate, never the caller's command or its local --dir", () => {
  expect(forwardedArgs(["gate", "full", "--dir", "/home/x/app", "--json"], "full")).toEqual(["gate", "full", "--json"]);
  expect(forwardedArgs(["gate", "full", "--dir=/home/x", "--affected"], "full")).toEqual([
    "gate",
    "full",
    "--affected",
  ]);
  expect(forwardedArgs(["forge", "pr", "merge", "https://f/acme/app/pulls/3"], "full")).toEqual(["gate", "full"]);
});

describe("offloaded proofs", () => {
  test("a pass recorded without the coverage rule is not reused for a posted verdict; --no-cache runs again", async () => {
    const dir = join(tmp, "proof");
    mkdirSync(dir);
    g(dir, "init", "-q");
    put(dir, "a.txt", "one\n");
    const argv1 = process.argv[1];
    process.argv[1] = join(dir, "core/cli/src/main.ts");
    try {
      const env = { ...NO_HOST, KIT_GATE_OFFLOAD_CHECK: "false" };
      expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 0" })).toBe(0); // plain pass (pre-push)
      expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 9" }, [], false, {})).toMatchObject({
        data: { reused: true },
      });
      expect(
        await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 9" }, [], false, { complete: true }),
      ).toBe(9);
      // the job is told to apply the rule
      const strict = 'case {cmd} in *"KIT_GATE_REQUIRE_COMPLETE=1"*) exit 0;; esac; exit 8';
      expect(await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: strict }, [], false, { complete: true })).toBe(
        0,
      );
      expect(
        await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 9" }, [], false, { complete: true }),
      ).toMatchObject({ data: { reused: true } });
      expect(
        await offloadGate(dir, "full", { ...env, KIT_GATE_OFFLOAD: "exit 9" }, [], false, {
          complete: true,
          noCache: true,
        }),
      ).toBe(9);
    } finally {
      process.argv[1] = argv1 ?? "";
    }
  });
});

/** A fixture product on `master` with an iOS lane (declared `buildq`) and a web lane, a fake forge behind origin. */
function product(name: string, port: number) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, ".kit"), { recursive: true });
  g(dir, "init", "-q", "-b", "master");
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
  writeFileSync(
    join(dir, "kit.config.ts"),
    `export default { gates: { full: [
      { id: "web", run: "true", inputs: ["apps/web/**"] },
      { id: "ios", run: "true", inputs: ["apps/ios/**"], host: "buildq" },
    ] } };\n`,
  );
  put(dir, "apps/web/index.ts", "1\n");
  put(dir, "apps/ios/App.swift", "1\n");
  put(dir, "README.md", "x\n");
  g(dir, "remote", "add", "origin", `http://127.0.0.1:${port}/acme/app.git`);
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "base");
  g(dir, "update-ref", "refs/remotes/origin/master", "HEAD");
  g(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
  g(dir, "checkout", "-q", "-b", "feat");
  const change = (rel: string) => {
    put(dir, rel, `${Math.random()}\n`);
    g(dir, "add", "-A");
    g(dir, "commit", "-qm", `change ${rel}`);
    g(dir, "update-ref", "refs/remotes/origin/feat", "HEAD");
    return g(dir, "rev-parse", "HEAD");
  };
  return { dir, change };
}

describe("kit gate full posts kit/gate-full only for a covered change", () => {
  test("0-step and incomplete gates post failure; docs-only and complete gates post success", async () => {
    const statuses: { sha?: string; state?: string; description?: string }[] = [];
    const posted: string[] = []; // copies: bun's toMatchObject writes matchers into the objects it compared
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (req.method === "POST" && path.startsWith("/api/v1/repos/acme/app/statuses/")) {
          const body = (await req.json()) as Record<string, string>;
          statuses.push({ sha: path.split("/").pop(), ...body });
          posted.push(`${body.state} ${body.description}`);
          return Response.json({}, { status: 201 });
        }
        return Response.json({ message: "not found" }, { status: 404 });
      },
    });
    try {
      const { dir, change } = product("fleet-app", server.port ?? 0);
      const gate = async (caps: string, ...flags: string[]) => {
        const p = Bun.spawn([process.execPath, "kit.ts", "gate", "full", "--json", ...flags], {
          cwd: dir,
          env: {
            ...gitEnv(),
            ...NO_HOST,
            KIT_HOST_CAPS: caps,
            KIT_GATE_OFFLOADED: "",
            KIT_GATE_REQUIRE_COMPLETE: "",
            KIT_GATE_STATUS: "",
            KIT_GATE_STATUS_URL: "",
            KIT_GATE_OFFLOAD: "",
            KIT_GATE_OFFLOAD_CHECK: "",
            RUN_HEAVY: "",
            BUILDQ_JOB: "",
            KIT_FORGE_TOKEN: "tk",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
        return { code, json: JSON.parse(out) as { status: string; reason: string } };
      };
      const last = () => statuses[statuses.length - 1];

      // Incident 1: a native change, a gate whose lanes do not cover it -> no success. Here the web lane is the
      // only one this machine runs and the iOS lane is out of scope (declared capability missing): incomplete.
      let sha = change("apps/ios/App.swift");
      let r = await gate("linux", "--affected");
      expect(r).toMatchObject({ code: 5, json: { status: "error", reason: expect.stringContaining("incomplete") } });
      expect(last()).toMatchObject({ sha, state: "failure", description: expect.stringContaining("needs buildq") });

      // The machine that declares buildq runs the native lane: covered, success.
      r = await gate("linux,buildq", "--affected");
      expect(r).toMatchObject({ code: 0, json: { status: "ok" } });
      expect(last()).toMatchObject({ sha, state: "success", description: expect.stringContaining("1 ran") });

      // Incident 2: a change no lane's inputs cover -> 0 steps -> failure, never "passed; 0 ran".
      g(dir, "checkout", "-q", "-B", "ops", "master");
      sha = change("ops/release.sh");
      r = await gate("linux,buildq", "--affected");
      expect(r).toMatchObject({ code: 5, json: { reason: expect.stringContaining("checked nothing") } });
      expect(last()).toMatchObject({ sha, state: "failure", description: expect.stringContaining("ops/release.sh") });

      // Docs only (diff vs master = the docs commit only): success that says docs-only.
      g(dir, "checkout", "-q", "-B", "docs", "master");
      sha = change("README.md");
      r = await gate("linux", "--affected");
      expect(r).toMatchObject({ code: 0, json: { status: "ok" } });
      expect(last()).toMatchObject({ sha, state: "success", description: expect.stringContaining("docs-only") });
      expect(posted.filter((d) => d.startsWith("success") && !/[1-9] ran|docs-only/.test(d))).toEqual([]);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("a split gate (build-queue job + this machine's steps) posts both parts' counts; two empty halves fail", async () => {
    const posted: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (req.method === "POST" && path.startsWith("/api/v1/repos/acme/app/statuses/")) {
          const body = (await req.json()) as Record<string, string>;
          posted.push(`${body.state} ${body.description}`);
          return Response.json({}, { status: 201 });
        }
        return Response.json({ message: "not found" }, { status: 404 });
      },
    });
    try {
      const { dir, change } = product("split-app", server.port ?? 0);
      // The job's part is faked: it prints the summary line a real job prints (people's mode, no --json).
      const gate = async (jobSummary: string) => {
        const p = Bun.spawn([process.execPath, "kit.ts", "gate", "full", "--affected"], {
          cwd: dir,
          env: {
            ...gitEnv(),
            ...NO_HOST,
            KIT_HOST_CAPS: "linux,buildq",
            KIT_GATE_OFFLOADED: "",
            KIT_GATE_REQUIRE_COMPLETE: "",
            KIT_GATE_STATUS: "",
            KIT_GATE_STATUS_URL: "",
            KIT_GATE_OFFLOAD_CHECK: "false",
            KIT_GATE_OFFLOAD: `case {cmd} in *KIT_GATE_CALLER_STEPS=*ios*) printf '%s\\n' '${jobSummary}'; exit 0;; esac; exit 9`,
            RUN_HEAVY: "",
            BUILDQ_JOB: "",
            KIT_FORGE_TOKEN: "tk",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
        return { code, out };
      };
      // A website change: the job ran the web lane, the native lane here was unaffected. The status used to read
      // "passed; 0 ran, 0 cached, 1 skipped" (this machine's part only) and looked like a false green in audits.
      change("apps/web/index.ts");
      let r = await gate("gate full: passed; 1 ran, 0 cached, 0 skipped, 0.1s");
      expect(r.code).toBe(0);
      expect(r.out).toContain("gate full: passed; 1 ran, 0 cached, 0 skipped"); // the job's output still shows
      expect(posted.at(-1)).toMatch(
        /^success gate full passed; build queue: 1 ran, 0 cached, 0 skipped; here: 0 ran, 0 cached, 1 skipped/,
      );
      // Both halves left the work to the other: no pass to post.
      change("apps/web/index.ts");
      r = await gate("gate full: passed; 0 ran, 0 cached, 1 skipped, 0.1s");
      expect(r.code).toBe(5);
      expect(posted.at(-1)).toMatch(
        /^failure gate full checked nothing: 0 steps ran for a change outside docs \(apps\/web\/index.ts/,
      );
    } finally {
      server.stop(true);
    }
  }, 60_000);
});

describe("a skipped required step fails the gate", () => {
  test("placedCaps reads the job's caps and the explicit list, without version suffixes", () => {
    expect(placedCaps({ BUILDQ_CAPS: "chrome,node>=24", KIT_GATE_REQUIRE_CAPS: "linux chrome" })).toEqual([
      "chrome",
      "node",
      "linux",
    ]);
    expect(placedCaps({})).toEqual([]);
  });
  test("a step skipped for a capability the run was placed for is required; others stay incomplete only", () => {
    const results: GateOutcome["results"] = [
      { id: "ext:smoke", status: "skipped", seconds: 0, reason: "needs host: chrome", needs: ["chrome"] },
      { id: "ext:after", status: "skipped", seconds: 0, reason: "after ext:smoke: skipped", needs: ["chrome"] },
      { id: "ios:test", status: "skipped", seconds: 0, reason: "needs host: xcode", needs: ["xcode"] },
      { id: "web", status: "ok", seconds: 1 },
    ];
    expect(skippedRequired(results, { BUILDQ_CAPS: "chrome" }).map((r) => r.id)).toEqual(["ext:smoke", "ext:after"]);
    expect(skippedRequired(results, {})).toEqual([]);
  });
  test("kit gate full in a job placed for chrome on a machine without it exits 5; an unplaced job passes incomplete", async () => {
    const dir = join(tmp, "ext-app");
    mkdirSync(join(dir, ".kit"), { recursive: true });
    g(dir, "init", "-q", "-b", "main");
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
    writeFileSync(
      join(dir, "kit.config.ts"),
      `export default { gates: { full: [
      { id: "unit", run: "true" },
      { id: "smoke", run: "true", host: "chrome", after: ["unit"] },
    ] } };\n`,
    );
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "base");
    const gate = async (extra: Record<string, string>) => {
      const p = Bun.spawn([process.execPath, "kit.ts", "gate", "full", "--json", "--no-cache"], {
        cwd: dir,
        env: {
          ...gitEnv(),
          ...NO_HOST,
          KIT_HOST_CAPS: "macos",
          KIT_GATE_OFFLOADED: "",
          KIT_GATE_REQUIRE_COMPLETE: "",
          KIT_GATE_REQUIRE_CAPS: "",
          KIT_GATE_STATUS: "",
          KIT_GATE_OFFLOAD: "",
          KIT_GATE_OFFLOAD_CHECK: "",
          RUN_HEAVY: "",
          BUILDQ_JOB: "",
          BUILDQ_CAPS: "",
          BUILDQ_OUT: "",
          ...extra,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return { code, json: JSON.parse(out) as { status: string; reason?: string; data?: { required?: string[] } } };
    };
    // the incident: a queue lane that lists chrome but whose machine has none skipped the smoke and exited 0
    const placed = await gate({ BUILDQ_JOB: "j1", BUILDQ_CAPS: "chrome" });
    expect(placed).toMatchObject({
      code: 5,
      json: {
        status: "error",
        reason: expect.stringContaining("required step not run"),
        data: { required: ["smoke"] },
      },
    });
    expect((await gate({ KIT_GATE_REQUIRE_CAPS: "chrome" })).code).toBe(5);
    // a job nobody placed for chrome (a pre-push wrapped in a queue job) still passes as "incomplete", posts nothing
    const plain = await gate({ BUILDQ_JOB: "j2" });
    expect(plain).toMatchObject({ code: 0, json: { status: "ok" } });
  }, 60_000);
});

describe("outsideSandbox: steps the autopilot's box never runs (security.md rule 13)", () => {
  const steps: ResolvedStep[] = [
    { id: "unit", run: "bun test", cwd: ".", from: "full" },
    { id: "ops", run: "sh ops/test.sh", cwd: ".", host: "linux", dispatch: true, from: "full" },
  ];
  test("a listed step needs a capability no machine declares; nothing else changes", () => {
    expect(outsideSandbox(steps, {})).toBe(steps);
    const boxed = outsideSandbox(steps, { KIT_GATE_HOST_STEPS: "ops,unknown" });
    expect(boxed[0]).toBe(steps[0]);
    expect(boxed[1]).toMatchObject({ host: ["linux", OUTSIDE_SANDBOX], dispatch: false });
  });
});

test("changedFiles names both sides of a rename (a file moved out of a step's inputs changes that step)", () => {
  const dir = join(tmp, "rename");
  mkdirSync(dir);
  g(dir, "init", "-q", "-b", "main");
  put(dir, "ops/box/run.sh", "echo one two three four five six seven eight nine ten\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "base");
  g(dir, "branch", "base");
  mkdirSync(join(dir, "scripts"));
  g(dir, "mv", "ops/box/run.sh", "scripts/run.sh");
  g(dir, "commit", "-q", "-m", "move");
  expect(changedFiles(dir, "base")).toEqual(["ops/box/run.sh", "scripts/run.sh"]);
});

// buildq f309: inside a job the first failed gate leaves its step + exit as the job summary; later ones keep it.
describe("noteJobSummary", () => {
  test("writes the first failure into $BUILDQ_OUT once, nothing outside a job", () => {
    const out = mkdtempSync(join(tmpdir(), "kit-summary-"));
    try {
      noteJobSummary("fast", "typecheck", 1, ["typecheck"], {});
      noteJobSummary("fast", "typecheck", 1, ["typecheck", "lint"], { BUILDQ_OUT: out });
      noteJobSummary("full", "test", 1, ["test"], { BUILDQ_OUT: out });
      const got = JSON.parse(readFileSync(join(out, ".buildq-summary.json"), "utf8"));
      expect(got).toEqual({ step: "gate fast: typecheck", exit: 1, note: "gate fast failed: typecheck, lint" });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
