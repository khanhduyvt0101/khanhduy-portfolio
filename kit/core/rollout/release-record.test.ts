import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  check,
  fixIds,
  parseArgs,
  parseCheckArgs,
  parseEnv,
  releaseToken,
  tokenCommand,
} from "./release-record-cli.ts";

const CLI = join(import.meta.dir, "release-record-cli.ts");

describe("release-record", () => {
  test("fix ids: keywords, case, colons, comma lists; mentions and other formats do not count", () => {
    expect(fixIds("Fix spinner (#460)\n\nFixes PDF-12", "PDF")).toEqual(["PDF-12"]);
    expect(fixIds("stop\n\nfixes pdf-7.", "PDF")).toEqual(["PDF-7"]);
    expect(fixIds("Closes: PDF-12", "PDF")).toEqual(["PDF-12"]);
    expect(fixIds("Resolves PDF-3, PDF-4 and mentions PDF-5", "PDF")).toEqual(["PDF-3", "PDF-4"]);
    expect(fixIds("prefixes PDF-99 and refs PDF-98; Fixes PDF-12a\nFixes PDF-APP-3K", "PDF")).toEqual([]);
  });
  test("env file and arguments", () => {
    expect(parseEnv("# c\nexport A='1'\nB=\"two\"\nbad line\n")).toEqual({ A: "1", B: "two" });
    expect(parseArgs(["--project", "p"])).toBeTypeOf("string");
    const o = parseArgs(["--project", "p", "--release", "p@x", "--to", "x", "--from", "", "--no-hub"]);
    expect(typeof o === "object" && o.from === undefined && o.hub === false).toBe(true);
  });
  test("records commits, fixes (owned -> force, unclaimed -> untracked) and the hub run; failures never fail it", () => {
    const d = mkdtempSync(join(tmpdir(), "release-record-"));
    const log = join(d, "calls");
    const stub = (name: string, body: string) => {
      writeFileSync(join(d, name), `#!/bin/bash\necho "${name} $* [TOKEN=$TOKEN]" >> ${log}\n${body}\n`);
      chmodSync(join(d, name), 0o755);
    };
    stub(
      "watch",
      `case "$1 $2" in
  "releases set-commits") echo '{"commits":2,"blame_files":1}' ;;
  "work P-2") case " $* " in *" --force "*) ;; *) echo 'watch: 409 issue is owned by bot' >&2; exit 1 ;; esac ;;
  "work P-3") echo 'watch: 409 cannot go from none to released' >&2; exit 1 ;;
esac`,
    );
    stub("kit-record", "echo recorded; exit 1");
    const repo = join(d, "repo");
    const git = (...a: string[]) => spawnSync("git", a, { cwd: repo, encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["init", "-q", repo]);
    const ci = (m: string) => {
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", m);
      return git("rev-parse", "HEAD");
    };
    ci("Fixes P-1");
    const from = ci("release 1");
    ci("x\n\nFixes P-2, P-3");
    ci("Closes P-2");
    const to = ci("release 2");
    writeFileSync(join(d, "ci.env"), "TOKEN=ci-only\n");
    const r = spawnSync(
      "bun",
      [
        CLI,
        "--project",
        "p",
        "--release",
        `p@${to}`,
        "--to",
        to,
        "--from",
        from,
        "--repo",
        repo,
        "--fix-prefix",
        "P",
        "--actor",
        "rel",
        "--commits-env",
        join(d, "ci.env"),
        "--key",
        "k1",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          WATCH_CLI: join(d, "watch"),
          KIT_RECORD: join(d, "kit-record"),
          KIT_WATCH_RELEASE_TOKEN_CMD: "",
        },
      },
    );
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}");
    expect(out.commits).toMatchObject({ ok: true, commits: 2, blame_files: 1, range: `${from}..${to}` });
    expect(out.fixes.map((f: { id: string; work: string; resolve: string }) => [f.id, f.work, f.resolve])).toEqual([
      ["P-2", "forced", "ok"],
      ["P-3", "untracked", "ok"],
    ]);
    expect(out.hub).toMatchObject({ ok: false, rc: 1 });
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("set-commits -p p");
    expect(calls).toMatch(/set-commits[^\n]*\[TOKEN=ci-only\]/);
    expect(calls).toMatch(/work P-2[^\n]*\[TOKEN=\]/);
    expect(calls).toContain(`kit-record p --job release --release p@${to} --fixes-from ${from}..${to} --key k1`);
    expect(calls).not.toContain("P-1");
  });

  test("watch token: the store's release token wins over --commits-env and the caller's env, for every watch call", () => {
    const d = mkdtempSync(join(tmpdir(), "release-record-store-"));
    const log = join(d, "calls");
    writeFileSync(join(d, "store"), `#!/bin/bash\n[ "$1 $2" = "get acme" ] && echo "wr_store-$2" || exit 3\n`);
    writeFileSync(join(d, "watch"), `#!/bin/bash\necho "$1 $2 [WATCH_TOKEN=$WATCH_TOKEN]" >> ${log}\n`);
    chmodSync(join(d, "store"), 0o755);
    chmodSync(join(d, "watch"), 0o755);
    writeFileSync(join(d, "ci.env"), "WATCH_TOKEN=from-file\n");
    const repo = join(d, "repo");
    spawnSync("git", ["init", "-q", repo]);
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "a"], {
      cwd: repo,
    });
    spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "Fixes A-1"],
      { cwd: repo },
    );
    const to = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    const env = {
      ...process.env,
      WATCH_TOKEN: "inherited-read",
      WATCH_CLI: join(d, "watch"),
      KIT_HOST_ENV: join(d, "host.env"),
    };
    writeFileSync(
      join(d, "host.env"),
      `KIT_WATCH_RELEASE_TOKEN_CMD=${join(d, "store")} get {project} prod WATCH_RELEASE_TOKEN\n`,
    );
    const args = [
      CLI,
      "--project",
      "acme",
      "--release",
      `acme@${to}`,
      "--to",
      to,
      "--repo",
      repo,
      "--no-hub",
      "--commits-env",
      join(d, "ci.env"),
    ];
    const r = spawnSync("bun", [...args, "--fix-prefix", "A"], { encoding: "utf8", env });
    expect(r.status).toBe(0);
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("releases set-commits [WATCH_TOKEN=wr_store-acme]");
    expect(calls).toContain("work A-1 [WATCH_TOKEN=wr_store-acme]");
    expect(calls).toContain("resolve A-1 [WATCH_TOKEN=wr_store-acme]");
    expect(`${r.stdout}${r.stderr}`).not.toContain("wr_store-acme");
    expect(r.stderr).toContain("release token from the store");
    // no value in the store: the legacy file, then the caller's env
    expect(releaseToken("other", join(d, "ci.env"), env)).toMatchObject({ token: "from-file", from: "commits-env" });
    expect(releaseToken("other", undefined, env)).toMatchObject({ token: "inherited-read", from: "env" });
    expect(releaseToken("acme", undefined, { ...env, KIT_WATCH_RELEASE_TOKEN_CMD: "" }).from).toBe("env");
    expect(tokenCommand("s get  {project} prod K", "a-b")).toEqual(["s", "get", "a-b", "prod", "K"]);
  });

  test("--check: fleet projects, Watch accepts the token for set-commits (400 after auth = ok, 403 = not), nothing stored", async () => {
    const d = mkdtempSync(join(tmpdir(), "release-record-check-"));
    writeFileSync(
      join(d, "fleet.json"),
      JSON.stringify({ products: [{ id: "acme", services: { watch: "acme-w" } }, { id: "widget" }, { id: "gadget" }] }),
    );
    expect(parseCheckArgs(["--check", "--fleet", join(d, "fleet.json"), "--project", "acme-w"])).toEqual({
      check: true,
      projects: ["acme-w", "widget", "gadget"],
    });
    expect(parseCheckArgs(["--check"])).toBeTypeOf("string");
    writeFileSync(
      join(d, "store"),
      `#!/bin/bash\ncase "$2" in acme-w) echo tok-acme ;; widget) echo tok-read ;; *) exit 0 ;; esac\n`,
    );
    chmodSync(join(d, "store"), 0o755);
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        seen.push(`${req.method} ${url.pathname} ${await req.text()}`);
        const auth = req.headers.get("authorization");
        if (auth === "Bearer tok-read")
          return Response.json({ error: "needs a ci, write, maintain or admin token" }, { status: 403 });
        return Response.json({ error: "body must be a JSON object" }, { status: 400 });
      },
    });
    try {
      const out = await check(
        { check: true, projects: ["acme-w", "widget", "gadget"] },
        {
          WATCH_URL: `http://127.0.0.1:${server.port}`,
          WATCH_TOKEN: "admin-not-used",
          KIT_WATCH_RELEASE_TOKEN_CMD: `${join(d, "store")} get {project} prod WATCH_RELEASE_TOKEN`,
        },
      );
      expect(out.ok).toBe(false);
      expect(out.projects.map((p) => [p.project, p.ok, p.token, p.status])).toEqual([
        ["acme-w", true, "store", 400],
        ["widget", false, "store", 403],
        ["gadget", false, null, 0],
      ]);
      expect(seen).toEqual([
        "POST /v1/projects/acme-w/releases/kit-release-record-check/commits []",
        "POST /v1/projects/widget/releases/kit-release-record-check/commits []",
      ]);
      expect(JSON.stringify(out)).not.toContain("tok-");
    } finally {
      server.stop(true);
    }
  });
});
