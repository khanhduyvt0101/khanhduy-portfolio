import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "./src/git-env.ts";
import {
  declaredOnly,
  hostCaps,
  listFiles,
  type ResolvedStep,
  runGate,
  stepKey,
  trimTail,
  unproven,
  verdict,
} from "./src/index.ts";

test("a failed first command in a chain keeps its stderr in the gate verdict and log", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-gates-"));
  try {
    writeFileSync(
      join(root, "install.ts"),
      'console.log("installer banner"); console.error("install diagnostic"); process.exit(3);',
    );
    const outcome = await runGate({
      root,
      gate: "full",
      steps: [{ id: "install", run: "bun install.ts && echo should-not-run", cwd: ".", from: "full" }],
      files: [],
      changed: null,
      useCache: false,
      jobs: 1,
      hosts: null,
    });
    const result = outcome.results[0]!;
    expect(result.reason).toBe("exit 3");
    expect(result.tail).toContain("installer banner");
    expect(result.tail).toContain("install diagnostic");
    expect(result.tail).not.toContain("should-not-run");
    expect(readFileSync(join(root, result.log!), "utf8")).toContain("install diagnostic");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gates contract: pass is cached by input content, failure is trimmed", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-gates-"));
  try {
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, "a/in.txt"), "1");
    // Step commands run through the platform shell (sh or cmd.exe): small Bun scripts behave the same in both.
    const fs = 'import { cpSync, mkdirSync, readFileSync } from "node:fs";\n';
    writeFileSync(join(root, "show.ts"), `${fs}console.log(readFileSync("in.txt", "utf8"));\n`);
    writeFileSync(
      join(root, "build.ts"),
      // an absolute path: Bun on Windows answers EEXIST for a recursive mkdir of an existing "../out"
      `${fs}const out = \`\${import.meta.dir}/out\`;\nmkdirSync(out, { recursive: true });\ncpSync("in.txt", \`\${out}/in.txt\`);\n`,
    );
    // a quoted argument must reach the step as one argument on every shell (cmd.exe included), else exit 4
    const badTs =
      'if (process.argv[2] !== "a b") process.exit(4);\nfor (let i = 1; i <= 200; i++) console.log(i);\nprocess.exit(3);\n';
    writeFileSync(join(root, "bad.ts"), badTs);
    const steps: ResolvedStep[] = [
      { id: "a", run: "bun ../show.ts", cwd: "a", inputs: ["a/**"], from: "full" },
      {
        id: "build",
        run: "bun ../build.ts",
        cwd: "a",
        inputs: ["a/**"],
        outputs: ["out"],
        from: "full",
      },
      { id: "bad", run: 'bun bad.ts "a b"', cwd: ".", from: "full" },
      // an OS the machine is not: skipped (not passed) even when no capability list is given
      { id: "os", run: "exit 9", cwd: ".", host: process.platform === "linux" ? "macos" : "linux", from: "full" },
    ];
    const run = () =>
      runGate({
        root,
        gate: "full",
        steps,
        files: listFiles(root),
        changed: null,
        useCache: true,
        jobs: 2,
        hosts: null,
      });
    const first = await run();
    expect(first.results.map((r) => r.status)).toEqual(["ok", "ok", "failed", "skipped"]);
    expect(first.ok).toBe(false);
    // a step skipped for a missing capability makes the gate incomplete, never a plain pass
    expect([first.incomplete, first.needs]).toEqual([true, [process.platform === "linux" ? "macos" : "linux"]]);
    expect(verdict({ ...first, ok: true })).toStartWith("passed, incomplete (1 step need: ");
    // strict release of one platform: another pack's skipped step does not block it, its own and the product's do
    const asPack = (pack: string) => steps.map((s) => (s.id === "os" ? { ...s, pack } : s));
    const blocking = (list: ResolvedStep[], platforms?: string[]) => unproven(list, first.results, platforms).length;
    expect([blocking(asPack("ios"), ["web"]), blocking(asPack("web"), ["web"]), blocking(steps, ["web"])]).toEqual([
      0, 1, 1,
    ]);
    expect(blocking(asPack("ios"))).toBe(1);
    expect(first.results[2]?.tail?.split("\n").length).toBeLessThanOrEqual(30);
    expect(first.results[2]?.tail?.trimEnd()).toEndWith("200");
    expect([first.results[2]?.reason, first.results[2]?.log]).toEqual(["exit 3", ".kit/cache/logs/full-bad.log"]);
    expect((await run()).results.map((r) => r.status)).toEqual(["cached", "cached", "failed", "skipped"]);
    // a cached pass without its artifact is not a hit: the step runs again
    rmSync(join(root, "out"), { recursive: true });
    expect((await run()).results.map((r) => r.status)).toEqual(["cached", "ok", "failed", "skipped"]);
    writeFileSync(join(root, "a/in.txt"), "2");
    expect((await run()).results[0]?.status).toBe("ok");
    // per-module keys: a Kit file no step reaches changes nothing; once a step's input imports it, its change re-runs
    // that step (and only the Kit files a step reaches count, kit-reach.ts)
    mkdirSync(join(root, "kit/core/x"), { recursive: true });
    writeFileSync(join(root, "kit/core/x/x.ts"), "1");
    expect((await run()).results.map((r) => r.status)).toEqual(["cached", "cached", "failed", "skipped"]);
    writeFileSync(join(root, "a/uses.ts"), 'import "../kit/core/x/x.ts";\n');
    expect((await run()).results.map((r) => r.status)).toEqual(["ok", "ok", "failed", "skipped"]);
    writeFileSync(join(root, "kit/core/x/x.ts"), "22");
    expect((await run()).results.map((r) => r.status)).toEqual(["ok", "ok", "failed", "skipped"]);
    // gates.remote: a step lacking a capability runs through the template (a loopback fake here), marked remote
    // {id} and {cwd} reach the remote tool: it exits 9 without them
    const remote =
      'import { spawnSync } from "node:child_process";\nif (!/:a:(os|slow)$/.test(process.argv[2] ?? "")) process.exit(9);\n';
    writeFileSync(
      join(root, "remote.ts"),
      `${remote}process.exit(spawnSync(process.argv[3] ?? "", { shell: true, stdio: "inherit" }).status ?? 1);\n`,
    );
    const osSteps = steps.slice(3).map((s) => ({ ...s, run: "bun ../show.ts", cwd: "a", inputs: ["a/**"] }));
    const viaRemote = () =>
      runGate({
        root,
        gate: "full",
        steps: osSteps,
        files: listFiles(root),
        changed: null,
        useCache: true,
        jobs: 1,
        hosts: null,
        remote: "bun ../remote.ts {needs}:{cwd}:{id} {cmd}",
      });
    const remoteRun = await viaRemote();
    expect([remoteRun.results[0]?.status, remoteRun.results[0]?.via, remoteRun.incomplete]).toEqual([
      "ok",
      "remote",
      false,
    ]);
    expect((await viaRemote()).results[0]?.status).toBe("cached");
    // gates.remoteWaitSec: a remote step's timeout is its own (sized for running) plus the queue wait
    writeFileSync(join(root, "wait.ts"), "await Bun.sleep(600);\n");
    const slow = [{ ...osSteps[0], id: "slow", run: "bun ../wait.ts", timeoutSec: 0.2 } as (typeof osSteps)[number]];
    const viaRemoteWait = (remoteWaitSec: number) =>
      runGate({
        root,
        gate: "full",
        steps: slow,
        files: listFiles(root),
        changed: null,
        useCache: false,
        jobs: 1,
        hosts: null,
        remote: "bun ../remote.ts {needs}:{cwd}:{id} {cmd}",
        remoteWaitSec,
      });
    expect((await viaRemoteWait(0)).results[0]?.status).toBe("failed");
    expect((await viaRemoteWait(10)).results[0]?.status).toBe("ok");
    // host capabilities: KIT_HOST_CAPS is taken as is; else the machine's caps file; unset both, they are detected,
    // and signing never is
    expect(hostCaps([], { KIT_HOST_CAPS: "a, signing" })).toEqual({ source: "declared", caps: ["a", "signing"] });
    writeFileSync(join(root, "host-caps"), "# this machine\nlinux, buildq\nsigning\n");
    expect(hostCaps(["buildq"], { KIT_HOST_CAPS_FILE: join(root, "host-caps") })).toEqual({
      source: "declared",
      caps: ["linux", "buildq", "signing"],
    });
    expect(hostCaps([], { KIT_HOST_CAPS: "go", KIT_HOST_CAPS_FILE: join(root, "host-caps") }).caps).toEqual(["go"]);
    mkdirSync(join(root, "sdk/emulator"), { recursive: true });
    writeFileSync(join(root, "sdk/emulator/emulator"), "");
    const detected = hostCaps(["signing", "android-emulator", "android-sdk", "mine"], {
      ANDROID_HOME: join(root, "sdk"),
      KIT_HOST_CAPS_FILE: join(root, "no-such-file"),
    });
    expect(detected.source).toBe("detected");
    expect(detected.caps.slice(1)).toEqual(["android-emulator", "android-sdk"]);
    // wine and flatpak are probed (an offloaded gate's job can have them), signing never is
    expect([declaredOnly("wine"), declaredOnly("flatpak"), declaredOnly("signing")]).toEqual([false, false, true]);
    // maestro: its installer's folder under HOME counts like PATH (a fresh HOME without it: not this cap).
    expect(
      hostCaps(["maestro"], { HOME: root, PATH: "", KIT_HOST_CAPS_FILE: join(root, "no-such-file") }).caps,
    ).not.toContain("maestro");
    mkdirSync(join(root, ".maestro/bin"), { recursive: true });
    writeFileSync(join(root, ".maestro/bin/maestro"), "");
    // Not executable: not the cap.
    expect(
      hostCaps(["maestro"], { HOME: root, PATH: "", KIT_HOST_CAPS_FILE: join(root, "no-such-file") }).caps,
    ).not.toContain("maestro");
    chmodSync(join(root, ".maestro/bin/maestro"), 0o755);
    // No HOME given: the process user's home is not searched.
    expect(hostCaps(["maestro"], { PATH: "", KIT_HOST_CAPS_FILE: join(root, "no-such-file") }).caps).not.toContain(
      "maestro",
    );
    // On PATH only.
    expect(
      hostCaps(["maestro"], { PATH: join(root, ".maestro/bin"), KIT_HOST_CAPS_FILE: join(root, "no-such-file") }).caps,
    ).toContain("maestro");
    expect(
      hostCaps(["maestro"], { HOME: root, PATH: "", KIT_HOST_CAPS_FILE: join(root, "no-such-file") }).caps,
    ).toContain("maestro");
    expect(trimTail("x\n".repeat(100)).split("\n").length).toBe(30);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("linked worktrees reuse passes, not missing outputs or changed inputs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-gates-worktrees-"));
  const root = join(dir, "main");
  const linked = join(dir, "linked");
  try {
    mkdirSync(root);
    const git = (...args: string[]) => {
      // without git's hook variables: under a pre-push hook they would point these commands at the pushing repo
      const proc = Bun.spawnSync(["git", "-C", root, ...args], { env: gitEnv() });
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    };
    git("init", "-q");
    writeFileSync(join(root, "input"), "first");
    writeFileSync(join(root, "out.ts"), 'await Bun.write("artifact", "built");');
    git("add", ".");
    git("-c", "user.name=Kit", "-c", "user.email=kit@example.test", "commit", "-qm", "fixture");
    git("worktree", "add", "-q", "--detach", linked);
    const run = (cwd: string) =>
      runGate({
        root: cwd,
        gate: "full",
        steps: [
          { id: "check", run: "exit 0", cwd: ".", inputs: ["input"], from: "full" },
          { id: "build", run: "bun out.ts", cwd: ".", inputs: ["out.ts"], outputs: ["artifact"], from: "full" },
        ],
        files: listFiles(cwd),
        changed: null,
        useCache: true,
        jobs: 1,
        hosts: null,
      });
    expect((await run(root)).results.map((r) => r.status)).toEqual(["ok", "ok"]);
    expect((await run(linked)).results.map((r) => r.status)).toEqual(["cached", "ok"]);
    writeFileSync(join(linked, "input"), "second");
    expect((await run(linked)).results.map((r) => r.status)).toEqual(["ok", "cached"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gates contract: after orders steps; a dependency that did not pass skips, unknown or cyclic fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-gates-after-"));
  try {
    for (const dir of ["b", "c"]) mkdirSync(join(root, dir));
    // the build finishes late; the plan in another directory (parallel by default) reads what it wrote
    const build =
      'import { writeFileSync } from "node:fs";\nawait Bun.sleep(300);\nwriteFileSync("../built.txt", "1");\n';
    writeFileSync(join(root, "build.ts"), build);
    writeFileSync(join(root, "plan.ts"), 'import { readFileSync } from "node:fs";\nreadFileSync("../built.txt");\n');
    const step = (id: string, run: string, cwd: string, extra: Partial<ResolvedStep> = {}): ResolvedStep => ({
      id,
      run,
      cwd,
      inputs: [`${cwd}/**`],
      from: "deploy",
      ...extra,
    });
    const host = process.platform === "linux" ? "macos" : "linux";
    const steps = [
      step("plan", "bun ../plan.ts", "c", { after: ["build"] }),
      step("build", "bun ../build.ts", "b"),
      step("bad", "exit 3", "."),
      step("after-bad", "exit 0", "c", { after: ["bad"] }),
      step("native", "exit 0", ".", { host }),
      step("after-native", "exit 0", "c", { after: ["native"] }),
      step("typo", "exit 0", "c", { after: ["nope"] }),
      step("x", "exit 0", "c", { after: ["y"] }),
      step("y", "exit 0", "c", { after: ["x"] }),
    ];
    const run = () =>
      runGate({
        root,
        gate: "deploy",
        steps,
        files: listFiles(root),
        changed: null,
        useCache: true,
        jobs: 4,
        hosts: null,
      });
    const first = await run();
    expect(first.results.map((r) => `${r.id}=${r.status}`)).toEqual([
      "plan=ok",
      "build=ok",
      "bad=failed",
      "after-bad=skipped",
      "native=skipped",
      "after-native=skipped",
      "typo=failed",
      "x=failed",
      "y=failed",
    ]);
    expect(first.results[3]?.reason).toBe("after bad: failed");
    // skipped behind a missing capability: the dependent is not checked here either (incomplete, --strict)
    expect(first.results[5]?.needs).toEqual([host]);
    expect(first.results[6]?.reason).toBe("after: nope is not a step of this gate");
    // cache semantics unchanged: both passes are hits on the same tree
    expect((await run()).results.slice(0, 2).map((r) => r.status)).toEqual(["cached", "cached"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gates contract: a step starts once its own dependencies are done, not after every earlier step", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-gates-graph-"));
  try {
    for (const dir of ["a", "b", "c"]) mkdirSync(join(root, dir));
    const step = (id: string, run: string, cwd: string, extra: Partial<ResolvedStep> = {}): ResolvedStep => ({
      id,
      run,
      cwd,
      inputs: [`${cwd}/**`],
      from: "deploy",
      ...extra,
    });
    // `follow` needs only `quick`: it must run while `slow` (no relation) is still running
    const steps = [
      step("slow", "sleep 2 && touch ../slow.done", "a"),
      step("quick", "exit 0", "b"),
      step("follow", "test ! -e ../slow.done", "c", { after: ["quick"] }),
      step("same-dir", "test -e ../slow.done", "a"),
    ];
    const outcome = await runGate({
      root,
      gate: "deploy",
      steps,
      files: listFiles(root),
      changed: null,
      useCache: false,
      jobs: 4,
      hosts: null,
    });
    // steps sharing a cwd still run in declared order (same-dir sees what slow wrote)
    expect(outcome.results.map((r) => `${r.id}=${r.status}`)).toEqual([
      "slow=ok",
      "quick=ok",
      "follow=ok",
      "same-dir=ok",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gates contract: --affected, an unaffected dependency never skips an affected step; a failed one still does", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-gates-affected-after-"));
  try {
    for (const dir of ["app", "scripts", "lib"]) mkdirSync(join(root, dir));
    for (const f of ["app/a.ts", "scripts/s.sh", "lib/l.ts"]) writeFileSync(join(root, f), "x");
    const steps: ResolvedStep[] = [
      { id: "build", run: "exit 0", cwd: ".", inputs: ["app/**"], from: "deploy" },
      { id: "runtime", run: "exit 0", cwd: ".", inputs: ["scripts/**"], after: ["build"], from: "deploy" },
      { id: "chain", run: "exit 0", cwd: ".", inputs: ["lib/**"], after: ["build"], from: "deploy" },
      { id: "late", run: "exit 0", cwd: ".", inputs: ["scripts/**"], after: ["chain"], from: "deploy" },
      { id: "bad", run: "exit 3", cwd: ".", inputs: ["scripts/**"], from: "deploy" },
      { id: "after-bad", run: "exit 0", cwd: ".", inputs: ["scripts/**"], after: ["bad"], from: "deploy" },
    ];
    const outcome = await runGate({
      root,
      gate: "full",
      steps,
      files: listFiles(root),
      changed: ["scripts/s.sh"],
      useCache: false,
      jobs: 2,
      hosts: null,
    });
    expect(outcome.results.map((r) => `${r.id}=${r.status}${r.reason ? `:${r.reason}` : ""}`)).toEqual([
      "build=skipped:unaffected",
      "runtime=ok",
      "chain=skipped:unaffected",
      "late=ok",
      "bad=failed:exit 3",
      "after-bad=skipped:after bad: failed",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("gates contract: --affected, a step needing a capability this machine lacks is incomplete only when affected", async () => {
  // the autopilot's OS sandbox (security.md rule 13): an unaffected device/docker step must not hold every change
  const root = mkdtempSync(join(tmpdir(), "kit-gates-affected-caps-"));
  try {
    for (const dir of ["web", "ios"]) mkdirSync(join(root, dir));
    for (const f of ["web/a.ts", "ios/A.swift"]) writeFileSync(join(root, f), "x");
    const steps: ResolvedStep[] = [
      { id: "web", run: "exit 0", cwd: ".", inputs: ["web/**"], from: "full" },
      { id: "ios", run: "exit 9", cwd: ".", inputs: ["ios/**"], host: "xcode", from: "full" },
      { id: "ios:after", run: "exit 0", cwd: ".", inputs: ["ios/**", "web/**"], after: ["ios"], from: "full" },
    ];
    const run = (changed: string[]) =>
      runGate({
        root,
        gate: "full",
        steps,
        files: listFiles(root),
        changed,
        useCache: false,
        jobs: 1,
        hosts: ["linux"],
      });
    const web = await run(["web/a.ts"]);
    // an unaffected step skipped for no reason but its inputs never blocks a dependent (Kit #154)
    expect(web.results.map((r) => `${r.id}=${r.status}:${r.reason ?? ""}`)).toEqual([
      "web=ok:",
      "ios=skipped:unaffected",
      "ios:after=ok:",
    ]);
    expect(web.incomplete).toBe(false);
    const ios = await run(["ios/A.swift"]);
    expect(ios.results.map((r) => `${r.id}=${r.status}`)).toEqual(["web=skipped", "ios=skipped", "ios:after=skipped"]);
    expect(ios.incomplete).toBe(true);
    expect(ios.needs).toEqual(["xcode"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("gates contract: --affected, an unaffected dependency whose outputs are missing (fresh checkout) runs for its dependent", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-gates-affected-outputs-"));
  try {
    for (const dir of ["app", "types", "docs"]) mkdirSync(join(root, dir));
    for (const f of ["app/a.ts", "types/t.json", "docs/d.md"]) writeFileSync(join(root, f), "x");
    // small Bun scripts: the same on every platform shell
    const fs = 'import { existsSync, mkdirSync, writeFileSync } from "node:fs";\n';
    writeFileSync(
      join(root, "gen.ts"),
      `${fs}mkdirSync("gen", { recursive: true });\nwriteFileSync("gen/t.d.ts", "t");\n`,
    );
    writeFileSync(join(root, "check.ts"), `${fs}process.exit(existsSync("gen/t.d.ts") ? 0 : 2);\n`);
    const steps: ResolvedStep[] = [
      // generated, ignored types: only its own inputs make it affected, the typecheck reads what it writes
      { id: "types", run: "bun gen.ts", cwd: ".", inputs: ["types/**"], outputs: ["gen/t.d.ts"], from: "full" },
      { id: "typecheck", run: "bun check.ts", cwd: ".", inputs: ["app/**"], after: ["types"], from: "full" },
      { id: "docs", run: "exit 0", cwd: ".", inputs: ["docs/**"], after: ["types"], from: "full" },
    ];
    const run = (changed: string[]) =>
      runGate({ root, gate: "full", steps, files: listFiles(root), changed, useCache: false, jobs: 1, hosts: null });
    const line = (o: Awaited<ReturnType<typeof run>>) =>
      o.results.map((r) => `${r.id}=${r.status}${r.reason ? `:${r.reason}` : ""}`);
    // no output yet: the affected typecheck needs it, so the types step runs
    expect(line(await run(["app/a.ts"]))).toEqual(["types=ok", "typecheck=ok", "docs=skipped:unaffected"]);
    // the output is there now: nothing to do for it again
    expect(line(await run(["app/a.ts"]))).toEqual([
      "types=skipped:unaffected",
      "typecheck=ok",
      "docs=skipped:unaffected",
    ]);
    // a changed generator re-checks every step that reads its output
    expect(line(await run(["types/t.json"]))).toEqual(["types=ok", "typecheck=ok", "docs=ok"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gates contract: a git submodule (a listed directory) is keyed by its checked-out commit, not read", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-gates-sub-"));
  const git = (cwd: string, ...args: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], {
      cwd,
      env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
    });
  try {
    const sub = join(root, "sub-src");
    mkdirSync(sub);
    git(sub, "init", "-q");
    writeFileSync(join(sub, "x.txt"), "1");
    git(sub, "add", ".");
    git(sub, "commit", "-qm", "one");
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    writeFileSync(join(repo, "a.txt"), "a");
    git(repo, "submodule", "add", "-q", sub, "vendor/sub");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "with submodule");
    const files = listFiles(repo);
    expect(files).toContain("vendor/sub");
    const step = { id: "s", run: "true", cwd: ".", inputs: ["vendor/**", "a.txt"] };
    const before = stepKey(repo, step, files);
    expect(stepKey(repo, step, files)).toBe(before);
    writeFileSync(join(repo, "vendor/sub/x.txt"), "2");
    git(join(repo, "vendor/sub"), "commit", "-qam", "two");
    expect(stepKey(repo, step, listFiles(repo))).not.toBe(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A runner or docs fix re-ran every native lane of every product: kit files no step reads are not inputs. Since
// per-module keys (kit-reach.ts) only the Kit files a step reaches count at all.
test("gates contract: kit docs, Markdown, the runner and unreached modules do not change a step key; reached code does", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-global-inputs-"));
  try {
    // fileHash memoises by size and mtime: a same-size rewrite inside one mtime tick (a fast, idle machine) would
    // keep the old hash, so each version has its own length
    const put = (path: string, text: string) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text === "v1" ? text : `${text} changed`);
    };
    const step = { run: "bun test", cwd: ".", inputs: ["src/**"] };
    const files = [
      "src/a.ts",
      "kit/core/autopilot/src/pipeline.ts",
      "kit/core/autopilot/src/types.ts",
      "kit/core/cashbook/src/index.ts",
      "kit/core/docs/standards/gates.md",
      "kit/core/watch/js/README.md",
      "kit/core/watch/js/src/index.ts",
    ];
    for (const f of files) put(f, "v1");
    writeFileSync(
      join(root, "src/a.ts"),
      'import type { Job } from "../kit/core/autopilot/src/types.ts";\nimport { w } from "../kit/core/watch/js/src/index.ts";\n',
    );
    const key = () => stepKey(root, step, files);
    const before = key();
    for (const f of [
      "kit/core/autopilot/src/pipeline.ts",
      "kit/core/docs/standards/gates.md",
      "kit/core/watch/js/README.md",
      "kit/core/cashbook/src/index.ts",
    ])
      put(f, "v2");
    expect(key()).toBe(before);
    put("kit/core/autopilot/src/types.ts", "v2");
    const typed = key();
    expect(typed).not.toBe(before);
    put("kit/core/watch/js/src/index.ts", "v2");
    expect(key()).not.toBe(typed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
