import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOX_UID, REMOTE_TOOLS, remoteTools } from "./src/sandbox/box.ts";
import { checkResult, memGb, remoteGateOff } from "./src/sandbox/remote.ts";
import { boxCanaries, bwrapArgs, readPlan, tmpBytes, userNsFilter } from "./src/sandbox/remote-job.ts";

const SHA = "a".repeat(40);
const plan = {
  v: 1,
  nonce: "0123456789abcdef0123456789abcdef",
  head: SHA,
  base: SHA,
  deps: SHA,
  fork: SHA,
  baseBranch: "main",
  depth: 50,
  worktree: "/srv/state/worktrees/acme/run1",
  command: "bun kit gate full --json",
  env: {},
  commitMessage: null,
  deadline: Date.now() + 60_000,
  warmCommand: "bun install --frozen-lockfile",
  baseKit: true,
  kitHomes: [`/opt/kit/releases/${"b".repeat(40)}`],
};

describe("gate phase on the build queue: the job's box", () => {
  const args = bwrapArgs(
    {
      etc: { passwd: "/w/passwd", group: "/w/group", hosts: "/w/hosts" },
      programs: { bun: "/opt/bun/bin/bun" },
      lib: "/w/lib",
      ro: [`/w/deps/node_modules/.bun:${plan.worktree}/node_modules/.bun`, `/w/deps/kit:${plan.worktree}/kit`],
      rw: [`/w/box/repo:${plan.worktree}`, "/w/box/out:/run/kit-sandbox/out"],
      worktree: plan.worktree,
      env: { HOME: "/tmp" },
      tmpSize: "1G",
      seccompFd: 3,
    },
    ["--writable", "--", "true"],
  );
  const at = (flag: string, value: string) => args.findIndex((a, i) => a === flag && args[i + 2] === value);

  test("new namespaces (no user namespace), empty env, the seccomp filter, then setpriv to the box uid", () => {
    for (const f of [
      "--unshare-net",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--clearenv",
      "--die-with-parent",
    ])
      expect(args).toContain(f);
    expect(args).not.toContain("--unshare-user");
    expect(args).not.toContain("--share-net");
    expect(args[args.indexOf("--seccomp") + 1]).toBe("3");
    const sp = args.indexOf("/usr/bin/setpriv");
    expect(sp).toBeGreaterThan(args.indexOf("--seccomp"));
    expect(args.slice(sp, sp + 8)).toEqual([
      "/usr/bin/setpriv",
      `--reuid=${BOX_UID}`,
      `--regid=${BOX_UID}`,
      "--clear-groups",
      "--bounding-set=-all",
      "--inh-caps=-all",
      "--no-new-privs",
      "--",
    ]);
    expect(BOX_UID).not.toBe(0);
  });

  test("the copy is mounted before what sits inside it; nothing of the shared volume", () => {
    const copy = at("--bind", plan.worktree);
    expect(copy).toBeGreaterThan(-1);
    expect(at("--ro-bind", `${plan.worktree}/node_modules/.bun`)).toBeGreaterThan(copy);
    expect(at("--ro-bind", `${plan.worktree}/kit`)).toBeGreaterThan(copy);
    expect(args.some((a) => a.startsWith("/Volumes") || a.startsWith("/Users"))).toBe(false);
  });

  test("folders above the mount points are made traversable, never inside a mount", () => {
    const dirs = args.flatMap((a, i) => (a === "--dir" ? [args[i + 1] as string] : []));
    expect(dirs).toContain("/srv/state/worktrees/acme");
    expect(dirs).toContain("/run/kit-sandbox");
    expect(dirs).toContain("/etc");
    expect(dirs.some((d) => d.startsWith(`${plan.worktree}/`) || d === plan.worktree)).toBe(false);
    // every --dir before the first bind of the box's own files
    expect(args.lastIndexOf("--dir")).toBeLessThan(args.indexOf("/w/passwd"));
  });

  test("the seccomp filter: native arch only, refuses new user namespaces", () => {
    for (const arch of ["arm64", "x64"]) {
      const f = userNsFilter(arch);
      expect(f.length % 8).toBe(0);
      // first instruction loads the arch, a foreign ABI returns EPERM
      expect(f.readUInt16LE(0)).toBe(0x20);
      expect(f.readUInt32LE(4)).toBe(4);
      const rets = [...Array(f.length / 8).keys()]
        .filter((i) => f.readUInt16LE(i * 8) === 0x06)
        .map((i) => f.readUInt32LE(i * 8 + 4));
      expect(rets).toContain(0x00050001); // EPERM
      expect(rets).toContain(0x00050026); // ENOSYS (clone3)
    }
    expect(() => userNsFilter("ia32")).toThrow();
  });

  test("canaries: a worktree under /home keeps the check for everything beside its path", () => {
    const vm: Record<string, string[]> = { "/home": ["agent", "lane"], "/home/agent": ["work", ".ssh"] };
    const list = (d: string) => vm[d] ?? [];
    expect(boxCanaries("/home/agent/work/run1", ["/Volumes", "/home", "/w/repo"], list)).toEqual([
      "/Volumes",
      "/w/repo",
      "/home/lane",
      "/home/agent/.ssh",
    ]);
    // a worktree elsewhere: the list as given
    expect(boxCanaries("/srv/state/run1", ["/Volumes", "/home"], list)).toEqual(["/Volumes", "/home"]);
  });

  test("tmp size", () => {
    expect(tmpBytes("1G")).toBe(1024 ** 3);
    expect(tmpBytes("512M")).toBe(512 * 1024 ** 2);
    expect(tmpBytes("junk")).toBe(1024 ** 3);
  });
});

describe("gate phase on the build queue: plan and result", () => {
  test("a plan with a bad field is refused", () => {
    expect(readPlan(JSON.stringify(plan)).head).toBe(SHA);
    for (const bad of [
      { head: "HEAD" },
      { worktree: "/srv/../etc" },
      { worktree: "relative/path" },
      { nonce: "x" },
      { kitHomes: ["/opt/kit/releases/../../etc"] },
      { baseBranch: "main; rm -rf /" },
      { setup: "a\nb" },
      { setup: 7 },
    ])
      expect(() => readPlan(JSON.stringify({ ...plan, ...bad }))).toThrow();
  });

  test("only a result naming this plan, after the gate ran, is a verdict", () => {
    const ok = { v: 1, nonce: plan.nonce, head: SHA, phase: "ran", code: 5, arch: "arm64" };
    expect(checkResult(JSON.stringify(ok), plan)).toEqual({ code: 5 });
    expect(checkResult(JSON.stringify({ ...ok, nonce: "f".repeat(32) }), plan)).toHaveProperty("none");
    expect(checkResult(JSON.stringify({ ...ok, head: "c".repeat(40) }), plan)).toHaveProperty("none");
    expect(checkResult(JSON.stringify({ ...ok, phase: "setup", error: "install failed" }), plan)).toHaveProperty(
      "none",
    );
    expect(checkResult(JSON.stringify({ ...ok, code: undefined }), plan)).toHaveProperty("none");
    expect(checkResult("not json", plan)).toHaveProperty("none");
  });

  test("RAM asked from the local gate limit", () => {
    expect(memGb("8G")).toBe(8);
    expect(memGb("512M")).toBe(2);
    expect(memGb("64G")).toBe(16);
    expect(memGb("?")).toBe(8);
  });
});

describe("gate phase on the build queue: who goes", () => {
  const hostEnv = (line: string) => {
    const d = mkdtempSync(join(tmpdir(), "kit-remote-gate-"));
    writeFileSync(join(d, "host.env"), `${line}\n`);
    return { KIT_HOST_ENV: join(d, "host.env") };
  };
  const box = { binds: [] as string[], gateEnv: {} };

  test("off unless the host names the product (or *)", () => {
    expect(remoteGateOff(box, "acme", hostEnv(""))).toContain("not enabled");
    expect(remoteGateOff(box, "acme", hostEnv("KIT_SANDBOX_GATE_REMOTE=widget"))).toContain("not enabled");
  });

  test("a box with host toolchains, or a runner not on a pinned revision, stays local", () => {
    expect(
      remoteGateOff({ binds: ["/opt/tools/chrome"], gateEnv: {} }, "acme", hostEnv("KIT_SANDBOX_GATE_REMOTE=*")),
    ).toContain("host toolchains");
    expect(
      remoteGateOff({ binds: [], gateEnv: { CHROME: "/x" } }, "acme", hostEnv("KIT_SANDBOX_GATE_REMOTE=acme")),
    ).toContain("host toolchains");
    // this test process does not run from a pinned revision
    expect(remoteGateOff(box, "acme", hostEnv("KIT_SANDBOX_GATE_REMOTE=acme,widget"))).toContain("pinned");
  });

  test("host toolchains go when the host names their build-queue replacement (KIT_SANDBOX_REMOTE_*)", () => {
    const on = hostEnv("KIT_SANDBOX_GATE_REMOTE=acme");
    const chrome = remoteTools(
      hostEnv("KIT_SANDBOX_REMOTE_CAPS=chrome\nKIT_SANDBOX_REMOTE_ENV=CHROME_PATH=/usr/bin/chromium"),
    );
    expect(chrome).toEqual({ caps: ["chrome"], setup: "", env: { CHROME_PATH: "/usr/bin/chromium" }, problem: "" });
    // past the toolchain check: only the pinned-revision check is left for this test process
    expect(remoteGateOff({ binds: ["/opt/tools/chrome"], gateEnv: {}, remote: chrome }, "acme", on)).toContain(
      "pinned",
    );
    const venv = remoteTools(
      hostEnv(
        `KIT_SANDBOX_REMOTE_SETUP='python3 -m venv "$KIT_BOX_TOOLS/venv"'\nKIT_SANDBOX_REMOTE_ENV=ACME_VENV=${REMOTE_TOOLS}/venv`,
      ),
    );
    expect(venv.problem).toBe("");
    expect(venv.setup).toContain("venv");
    expect(remoteGateOff({ binds: [], gateEnv: { ACME_VENV: "/x" }, remote: venv }, "acme", on)).toContain("pinned");
  });

  test("a bad build-queue toolchain setting keeps the gate local", () => {
    const on = hostEnv("KIT_SANDBOX_GATE_REMOTE=*");
    for (const line of [
      "KIT_SANDBOX_REMOTE_ENV=CHROME_PATH=/root/.local/bin/chrome",
      "KIT_SANDBOX_REMOTE_ENV=API_TOKEN=/usr/x",
      "KIT_SANDBOX_REMOTE_ENV=LD_PRELOAD=/usr/lib/x.so",
      `KIT_SANDBOX_REMOTE_ENV=X=${REMOTE_TOOLS}/../../etc`,
      "KIT_SANDBOX_REMOTE_CAPS=chrome,root",
      "KIT_SANDBOX_REMOTE_CAPS=Chrome!",
      // a tools path with nothing to fill it
      `KIT_SANDBOX_REMOTE_ENV=ACME_VENV=${REMOTE_TOOLS}/venv`,
    ]) {
      const r = remoteTools(hostEnv(line));
      expect(r.problem).not.toBe("");
      expect(remoteGateOff({ binds: ["/opt/tools"], gateEnv: {}, remote: r }, "acme", on)).toContain("refused");
    }
  });
});
