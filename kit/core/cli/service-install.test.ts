// The service installer engine (src/service-install.ts): install, --check and uninstall of a fixture service against
// a scratch prefix and a recording stand-in for every OS tool. Nothing here reaches systemd, users or the network.
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Options,
  parseCli,
  SERVICE_EXIT,
  type ServiceSpec,
  type SiteConfig,
  type Sys,
  serviceInstaller,
} from "./src/service-install.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-service-install-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SECRET = "s3cr3t-value-never-shown";
const SPEC: ServiceSpec = {
  name: "acme",
  kind: "systemd",
  copy: ["services/acme", "core"],
  exclude: ["services/acme/data"],
  build: [{ cwd: "services/acme", run: ["{bun}", "install", "--frozen-lockfile"] }],
  exec: ["{bun}", "src/main.ts"],
  cwd: "services/acme",
  port: 3999,
  env: { ACME_PORT: "{port}", ACME_DATA: "{data}", ACME_HOSTS: "{host}" },
  secrets: ["ACME_ADMIN_TOKEN"],
  health: "/health",
  memoryMax: "256M",
};

/** A kit layout with one service, a scratch root, and a stand-in for the machine. */
function world(spec: ServiceSpec = SPEC, config: SiteConfig = { bun: "/usr/local/bin/bun" }) {
  const dir = mkdtempSync(join(tmp, "w-"));
  const put = (rel: string, text: string) => {
    mkdirSync(join(dir, "kit", rel, ".."), { recursive: true });
    writeFileSync(join(dir, "kit", rel), text);
  };
  put("services/acme/deploy/service.json", JSON.stringify(spec));
  put("services/acme/src/main.ts", "export {};\n");
  put("services/acme/data/local.db", "never copied");
  put("services/acme/.env", "LOCAL=never-copied");
  put("core/lib/x.ts", "export const x = 1;\n");
  const state = {
    users: new Set<string>(),
    active: new Set<string>(),
    loaded: new Set<string>(),
    healthy: true,
    busy: false,
  };
  const calls: string[] = [];
  const logs: string[] = [];
  const sys: Sys = {
    run(argv, opts) {
      calls.push(`${opts?.user ? `[${opts.user}] ` : ""}${argv.join(" ")}`);
      const [tool, a, , c] = argv;
      if (tool === "id") return { code: state.users.has(argv[2] ?? "") ? 0 : 1 };
      if (tool === "useradd") state.users.add(argv.at(-1) ?? "");
      if (tool === "userdel") state.users.delete(argv.at(-1) ?? "");
      if (tool === "systemctl" && a === "is-active") return { code: state.active.has(c ?? "") ? 0 : 1 };
      if (tool === "systemctl" && (a === "start" || a === "restart")) state.active.add(argv[2] ?? "");
      if (tool === "systemctl" && a === "disable") state.active.delete(argv.at(-1) ?? "");
      if (tool === "systemctl" && a === "show") return { code: 0, out: "0\n" };
      if (tool === "git") return { code: 0, out: "abc123\n" };
      // launchctl: print <target>, bootstrap <domain> <file>, bootout|kickstart [-k] <target>
      const target = argv.at(-1) ?? "";
      const label = `${a === "bootstrap" ? argv[2] : ""}/${target
        .split("/")
        .pop()
        ?.replace(/\.plist$/, "")}`;
      if (tool === "launchctl" && a === "print")
        return state.loaded.has(target)
          ? { code: 0, out: `${target} = {\n\tstate = ${state.active.has(target) ? "running" : "not running"}\n}` }
          : { code: 113 };
      if (tool === "launchctl" && a === "bootstrap") for (const s of [state.loaded, state.active]) s.add(label);
      if (tool === "launchctl" && a === "kickstart") state.active.add(target);
      if (tool === "launchctl" && a === "bootout") for (const s of [state.loaded, state.active]) s.delete(target);
      return { code: 0 };
    },
    fetchOk: async () => state.healthy,
    portBusy: async () => state.busy,
    sleep: async () => {},
    secret: () => SECRET,
    log: (line) => logs.push(line),
    uid: 0,
    platform: "linux",
    bun: "/usr/local/bin/bun",
    home: "/Users/ana",
    user: "ana",
  };
  const root = join(dir, "root");
  const options: Options = { specFile: join(dir, "kit/services/acme/deploy/service.json"), config, root, sys };
  const go = (verb: "install" | "check" | "uninstall" | "backup" | "restore-drill", purge = false) => {
    calls.length = 0;
    logs.length = 0;
    return serviceInstaller(verb, options, { purge });
  };
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  return { dir, root, state, calls, logs, options, go, read };
}

describe("service installer", () => {
  test("install: dedicated user, bounded slice, app copy, secrets kept out of the output; a second run changes nothing", async () => {
    const w = world();
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    const unit = w.read("etc/systemd/system/kit-acme.service");
    expect(unit).toContain("User=kit-acme\nGroup=kit-acme\nSlice=kit-acme.slice\n");
    expect(unit).toContain('Environment="ACME_PORT=3999"\nEnvironment="ACME_DATA=/var/lib/kit-acme"');
    expect(unit).toContain("EnvironmentFile=/etc/kit-acme/env\nExecStart=/usr/local/bin/bun src/main.ts\n");
    expect(unit).toContain("WorkingDirectory=/opt/kit-acme/app/services/acme\n");
    expect(unit).toContain("ProtectSystem=strict\nProtectHome=yes\n");
    expect(unit).toContain("CapabilityBoundingSet=\nAmbientCapabilities=\n");
    expect(unit).toContain("ReadWritePaths=\nReadWritePaths=/var/lib/kit-acme\n");
    expect(w.read("etc/systemd/system/kit-acme.slice")).toContain("[Slice]\nMemoryMax=256M\n");
    // the app is the service plus core in the kit's own layout; local data and env files stay behind
    expect(existsSync(join(w.root, "opt/kit-acme/app/core/lib/x.ts"))).toBe(true);
    expect(existsSync(join(w.root, "opt/kit-acme/app/services/acme/src/main.ts"))).toBe(true);
    expect(existsSync(join(w.root, "opt/kit-acme/app/services/acme/data"))).toBe(false);
    expect(existsSync(join(w.root, "opt/kit-acme/app/services/acme/.env"))).toBe(false);
    // the secret is in the env file (not world-readable) and nowhere in what was printed or passed to a tool
    expect(w.read("etc/kit-acme/env")).toContain(`ACME_ADMIN_TOKEN=${SECRET}\n`);
    expect(statSync(join(w.root, "etc/kit-acme/env")).mode & 0o777).toBe(0o640);
    expect([...w.logs, ...w.calls].join("\n")).not.toContain(SECRET);
    expect(w.logs).toContain("generated ACME_ADMIN_TOKEN in /etc/kit-acme/env (value not shown)");
    expect(w.calls).toContain(
      "useradd --system --user-group --home-dir /var/lib/kit-acme --shell /usr/sbin/nologin kit-acme",
    );
    expect(w.calls.filter((c) => c.startsWith("[kit-acme] "))).toEqual([
      "[kit-acme] /usr/local/bin/bun install --frozen-lockfile",
    ]);
    const tail = w.calls.filter((c) => c.startsWith("systemctl")).slice(-3);
    expect(tail).toEqual([
      "systemctl daemon-reload",
      "systemctl enable -q kit-acme.service",
      "systemctl start kit-acme.service",
    ]);
    expect(w.logs.at(-1)).toBe("acme: installed, healthy (http://127.0.0.1:3999/health)");

    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.logs).toEqual(["acme: installed, healthy (http://127.0.0.1:3999/health)"]);
    expect(w.calls.some((c) => /useradd|daemon-reload|restart|start kit|install --frozen/.test(c))).toBe(false);
    expect(await w.go("check")).toBe(SERVICE_EXIT.ok);
    expect(w.logs).toEqual(["acme: no drift, healthy (http://127.0.0.1:3999/health)"]);
  });

  test("--check names each drift and changes nothing; install repairs it and restarts once", async () => {
    const w = world();
    expect(await w.go("check")).toBe(SERVICE_EXIT.notInstalled);
    expect(readdirSync(w.dir)).toEqual(["kit"]); // nothing written
    await w.go("install");
    writeFileSync(join(w.dir, "kit/core/lib/x.ts"), "export const x = 2;\n");
    writeFileSync(join(w.root, "etc/systemd/system/kit-acme.slice"), "[Slice]\nMemoryMax=64G\n");
    writeFileSync(join(w.root, "etc/kit-acme/env"), `ACME_OTHER=1\n`);
    w.state.healthy = false;
    expect(await w.go("check")).toBe(SERVICE_EXIT.drift);
    expect(w.logs).toEqual([
      "differs: /etc/systemd/system/kit-acme.slice",
      "differs: /opt/kit-acme/app (source changed)",
      "unset: ACME_ADMIN_TOKEN in /etc/kit-acme/env",
      "changed since the last start: /etc/kit-acme/env (run install)",
      "unhealthy: http://127.0.0.1:3999/health",
    ]);
    expect(w.calls.every((c) => /^(id -u|systemctl is-(enabled|active) -q) /.test(c))).toBe(true);
    w.state.healthy = true;
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.calls.filter((c) => /restart|start kit/.test(c))).toEqual(["systemctl restart kit-acme.service"]);
    expect(w.read("etc/kit-acme/env")).toBe(`ACME_OTHER=1\nACME_ADMIN_TOKEN=${SECRET}\n`); // site lines are kept
    expect(existsSync(join(w.root, "opt/kit-acme/app.prev/core/lib/x.ts"))).toBe(true); // the previous copy, one deep
    expect(await w.go("check")).toBe(SERVICE_EXIT.ok);
    // a service that does not answer after install is an error, not a quiet success
    w.state.healthy = false;
    w.state.active.clear();
    expect(await w.go("install")).toBe(SERVICE_EXIT.drift);
    expect(w.logs.at(-1)).toContain("NOT healthy");
  });

  test("uninstall keeps data and secrets unless --purge; after --purge nothing is left", async () => {
    const w = world();
    await w.go("install");
    expect(await w.go("uninstall")).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toContain("systemctl disable --now -q kit-acme.service");
    expect(w.calls.slice(-2)).toEqual(["systemctl show kit.slice -p TasksCurrent --value", "systemctl stop kit.slice"]);
    expect(readdirSync(join(w.root, "etc/systemd/system"))).toEqual([]);
    expect(existsSync(join(w.root, "opt/kit-acme"))).toBe(false);
    expect(w.logs.at(-1)).toBe(
      "acme: uninstalled; kept /etc/kit-acme, /var/lib/kit-acme and user kit-acme (--purge removes them)",
    );
    expect(w.state.users.has("kit-acme")).toBe(true);
    expect(await w.go("check")).toBe(SERVICE_EXIT.notInstalled);
    expect(await w.go("uninstall", true)).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toContain("userdel kit-acme");
    for (const d of ["etc", "opt", "var/lib"])
      expect(readdirSync(join(w.root, d)).filter((n) => n !== "systemd")).toEqual([]);
    expect(await w.go("uninstall", true)).toBe(SERVICE_EXIT.ok); // nothing installed: still fine
  });

  test("site config and environment: prefix, port, an existing slice; a taken port or a non-root caller is refused", async () => {
    const w = world(SPEC, {
      bun: "/usr/local/bin/bun",
      prefix: "kitproof-",
      port: 4999,
      slice: "work.slice",
      memoryMax: "1G",
      env: { ACME_MODE: 'a "b" 100%' },
    });
    await w.go("install");
    const unit = w.read("etc/systemd/system/kitproof-acme.service");
    expect(unit).toContain("User=kitproof-acme\nGroup=kitproof-acme\nSlice=work.slice\nMemoryMax=1G\n");
    expect(unit).toContain('Environment="ACME_PORT=4999"');
    expect(unit).toContain('Environment="ACME_MODE=a \\"b\\" 100%%"');
    expect(readdirSync(join(w.root, "etc/systemd/system"))).toEqual(["kitproof-acme.service"]); // no slice of its own
    const busy = world();
    busy.state.busy = true;
    expect(await busy.go("install")).toBe(SERVICE_EXIT.usage);
    expect(busy.logs[0]).toContain("127.0.0.1:3999 is already in use");
    expect(existsSync(busy.root)).toBe(false);
    busy.options.sys = { ...busy.options.sys, uid: 1000 };
    expect(await busy.go("install")).toBe(SERVICE_EXIT.usage);
    expect(await world(SPEC, { prefix: "Bad" }).go("install")).toBe(SERVICE_EXIT.usage);

    const spec = join(w.dir, "kit/services/acme/deploy/service.json");
    const cli = parseCli(["--spec", spec, "--check"], {
      KIT_SERVICE_PREFIX: "x-",
      KIT_SERVICE_PORT: "4100",
      KIT_SERVICE_ROOT: "/scratch",
    });
    expect(cli).toMatchObject({ verb: "check", root: "/scratch", render: true, config: { prefix: "x-", port: 4100 } });
    writeFileSync(spec.replace(/\.json$/, ".site.json"), JSON.stringify({ port: 4200, host: "10.0.0.5" }));
    expect(parseCli(["--spec", spec, "uninstall", "--purge"], {})).toMatchObject({
      verb: "uninstall",
      purge: true,
      render: false,
      config: { port: 4200, host: "10.0.0.5" },
    });
    expect(() => parseCli(["--spec", spec, "install", "--config", join(w.dir, "none.json")], {})).toThrow(
      /no site config/,
    );
    // no verb, even with a config: the usage, nothing installed (cli.md 14)
    expect(() => parseCli(["--spec", spec], {})).toThrow(/usage/);
    expect(() => parseCli(["--spec", spec, "--config", spec], {})).toThrow(/usage/);
    expect(() => parseCli(["--spec", spec, "--force"], {})).toThrow(/usage/);
  });

  test("a Bun binary other users cannot reach is copied next to the app, once", async () => {
    const w = world(SPEC, {});
    const home = join(w.dir, "home");
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin/bun"), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(home, 0o700);
    w.options.sys = { ...w.options.sys, bun: join(home, "bin/bun") };
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.logs).toContain("installed /opt/kit-acme/bin/bun");
    expect(statSync(join(w.root, "opt/kit-acme/bin/bun")).mode & 0o777).toBe(0o755);
    expect(w.read("etc/systemd/system/kit-acme.service")).toContain("ExecStart=/opt/kit-acme/bin/bun src/main.ts");
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.logs).toEqual(["acme: installed, healthy (http://127.0.0.1:3999/health)"]);
  });

  test("a config file is seeded once with generated secrets and then belongs to the site", async () => {
    const w = world({ ...SPEC, files: [{ from: "services/acme/deploy/acme.install.json", to: "{etc}/acme.json" }] });
    const template = { listen: "{host}:{port}", dir: "{data}", tokens: ["CHANGE_ME_ADMIN_TOKEN"] };
    writeFileSync(join(w.dir, "kit/services/acme/deploy/acme.install.json"), JSON.stringify(template));
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(JSON.parse(w.read("etc/kit-acme/acme.json"))).toEqual({
      listen: "127.0.0.1:3999",
      dir: "/var/lib/kit-acme",
      tokens: [SECRET],
    });
    expect(w.logs.join("\n")).not.toContain(SECRET);
    writeFileSync(join(w.root, "etc/kit-acme/acme.json"), "{}");
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.read("etc/kit-acme/acme.json")).toBe("{}");
    rmSync(join(w.root, "etc/kit-acme/acme.json"));
    expect(await w.go("check")).toBe(SERVICE_EXIT.drift);
    expect(w.logs).toEqual(["missing: /etc/kit-acme/acme.json"]);
  });

  test("render (KIT_SERVICE_ROOT): the files only, no tool is called", async () => {
    const w = world(SPEC, {});
    w.options.render = true;
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toEqual([]);
    expect(w.read("etc/systemd/system/kit-acme.service")).toContain("ExecStart=/opt/kit-acme/bin/bun src/main.ts");
    expect(await w.go("check")).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toEqual([]);
  });

  test("a hosted service: the verbs run its deploy commands with the site vars; --check is its health", async () => {
    const spec: ServiceSpec = {
      name: "acme",
      kind: "command",
      requires: ["url"],
      install: [{ cwd: "server", run: ["{bun}", "deploy.ts", "--health", "{url}/health", "--release", "{release}"] }],
      uninstall: [{ run: ["{bun}", "remove.ts", "{worker}"] }],
      health: "{url}/health",
    };
    const none = world(spec, {});
    expect(await none.go("check")).toBe(SERVICE_EXIT.notInstalled);
    expect(await none.go("install")).toBe(SERVICE_EXIT.usage);
    expect(none.calls).toEqual([]);
    const w = world(spec, { vars: { url: "https://feedback.example.com", worker: "acme-api" } });
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toEqual([
      "git rev-parse HEAD",
      "/usr/local/bin/bun deploy.ts --health https://feedback.example.com/health --release abc123",
    ]);
    expect(w.logs).toEqual(["acme: healthy (https://feedback.example.com/health)"]);
    w.state.healthy = false;
    expect(await w.go("check")).toBe(SERVICE_EXIT.drift);
    expect(w.calls).toEqual([]);
    expect(await w.go("uninstall")).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toEqual(["git rev-parse HEAD", "/usr/local/bin/bun remove.ts acme-api"]);
    expect(existsSync(w.root)).toBe(false);
    // a hosted service whose stores hold user data is not removed: it says what is left
    const kept = world(
      { ...spec, uninstall: undefined, uninstallNote: "Delete the Worker by hand." },
      w.options.config,
    );
    expect(await kept.go("uninstall")).toBe(SERVICE_EXIT.drift);
    expect(kept.logs).toEqual(["acme: not removed by this installer. Delete the Worker by hand."]);
    expect(kept.calls).toEqual([]);
  });

  test("macOS as root: a LaunchDaemon run as an existing user, restarted on failure, logs to files, env file via sh", async () => {
    const w = world();
    w.options.sys = { ...w.options.sys, platform: "darwin" };
    expect(await w.go("install")).toBe(SERVICE_EXIT.usage); // macOS: the installer never creates a user
    expect(w.logs).toEqual([
      'no user kit-acme: create it with the system\'s user tools, or set "user" in the site config',
    ]);
    w.state.users.add("kit-acme");
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    const plist = w.read("Library/LaunchDaemons/dev.kit.kit-acme.plist");
    expect(plist).toContain("<key>Label</key><string>dev.kit.kit-acme</string>");
    expect(plist).toContain(
      [
        "    <string>/bin/sh</string>",
        "    <string>-c</string>",
        '    <string>set -a &amp;&amp; . "$0" &amp;&amp; set +a &amp;&amp; exec "$@"</string>',
        "    <string>/etc/kit-acme/env</string>",
        "    <string>/usr/local/bin/bun</string>",
        "    <string>src/main.ts</string>",
      ].join("\n"),
    );
    expect(plist).toContain("<key>WorkingDirectory</key><string>/opt/kit-acme/app/services/acme</string>");
    expect(plist).toContain("<key>ACME_DATA</key><string>/var/lib/kit-acme</string>");
    expect(plist).toContain("<key>UserName</key><string>kit-acme</string>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <dict><key>SuccessfulExit</key><false/></dict>");
    expect(plist).toContain("<key>StandardErrorPath</key><string>/var/log/kit-acme/err.log</string>");
    expect(plist).not.toContain(SECRET); // secrets stay in the env file, which sh reads
    expect(w.read("etc/kit-acme/env")).toContain(`ACME_ADMIN_TOKEN=${SECRET}\n`);
    expect(w.calls.filter((c) => c.startsWith("chown"))).toContain(`chown kit-acme ${w.root}/var/lib/kit-acme`);
    expect(w.calls.filter((c) => c.startsWith("[kit-acme] "))).toEqual([
      "[kit-acme] /usr/local/bin/bun install --frozen-lockfile",
    ]);
    expect(w.calls.filter((c) => /^launchctl (bootstrap|kickstart|bootout)/.test(c))).toEqual([
      "launchctl bootstrap system /Library/LaunchDaemons/dev.kit.kit-acme.plist",
    ]);
    expect(w.logs.at(-1)).toBe("acme: installed, healthy (http://127.0.0.1:3999/health)");
    // unchanged: nothing restarts; a crashed (loaded, not running) job is started; a new app copy restarts it once
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.calls.filter((c) => /^launchctl (bootstrap|kickstart|bootout)/.test(c))).toEqual([]);
    expect(await w.go("check")).toBe(SERVICE_EXIT.ok);
    w.state.active.clear();
    expect(await w.go("check")).toBe(SERVICE_EXIT.drift);
    expect(w.logs).toEqual(["not running: system/dev.kit.kit-acme"]);
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.calls.filter((c) => c.startsWith("launchctl kickstart"))).toEqual([
      "launchctl kickstart system/dev.kit.kit-acme",
    ]);
    writeFileSync(join(w.dir, "kit/core/lib/x.ts"), "export const x = 3;\n");
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(w.calls.filter((c) => c.startsWith("launchctl kickstart"))).toEqual([
      "launchctl kickstart -k system/dev.kit.kit-acme",
    ]);
    expect(await w.go("uninstall", true)).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toContain("launchctl bootout system/dev.kit.kit-acme");
    expect(w.calls.some((c) => c.startsWith("userdel"))).toBe(false);
    expect(existsSync(join(w.root, "Library/LaunchDaemons/dev.kit.kit-acme.plist"))).toBe(false);
    expect(existsSync(join(w.root, "var/log/kit-acme"))).toBe(false);
  });

  test("macOS without root: a LaunchAgent of the caller, everything under their home, no chown", async () => {
    const w = world();
    w.options.sys = { ...w.options.sys, platform: "darwin", uid: 501 };
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    const own = "/Users/ana/Library/Application Support/kit-acme";
    const plist = w.read("Users/ana/Library/LaunchAgents/dev.kit.kit-acme.plist");
    expect(plist).not.toContain("UserName");
    expect(plist).toContain(`<string>${own}/etc/env</string>`);
    expect(plist).toContain(`<key>WorkingDirectory</key><string>${own}/opt/app/services/acme</string>`);
    expect(plist).toContain("<key>StandardOutPath</key><string>/Users/ana/Library/Logs/kit-acme/out.log</string>");
    expect(w.calls.some((c) => /^(chown|chmod|useradd|id) |^\[/.test(c))).toBe(false);
    expect(w.calls).toContain("/usr/local/bin/bun install --frozen-lockfile");
    expect(w.calls).toContain("launchctl bootstrap gui/501 /Users/ana/Library/LaunchAgents/dev.kit.kit-acme.plist");
    expect(await w.go("check")).toBe(SERVICE_EXIT.ok);
    expect(await world(SPEC, { bun: "/b/bun", user: "bob" }).go("install")).toBe(SERVICE_EXIT.ok); // linux: fine
    const other = world(SPEC, { bun: "/b/bun", user: "bob" });
    other.options.sys = { ...other.options.sys, platform: "darwin", uid: 501 };
    expect(await other.go("install")).toBe(SERVICE_EXIT.usage);
    expect(await w.go("uninstall")).toBe(SERVICE_EXIT.ok);
    expect(w.logs.at(-1)).toBe(
      `acme: uninstalled; kept ${own}/etc, ${own}/data, /Users/ana/Library/Logs/kit-acme (--purge removes them)`,
    );
    expect(await w.go("uninstall", true)).toBe(SERVICE_EXIT.ok);
    expect(existsSync(join(w.root, own.slice(1)))).toBe(false);
    expect(readdirSync(join(w.root, "Users/ana/Library/LaunchAgents"))).toEqual([]);
  });

  test("backup and restore-drill hand the spec's backup block to vault-push with the service's paths", async () => {
    const w = world(
      { ...SPEC, backup: { sqlite: ["{data}/*.db"], files: ["{data}"] } },
      {
        bun: "/b/bun",
        dataDir: "/srv/acme",
        vars: { region: "eu" },
      },
    );
    w.options.configFile = "/site/acme.site.json";
    expect(await w.go("backup")).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toEqual([
      `vault-push backup acme --spec ${w.options.specFile} --site /site/acme.site.json --set region=eu --set bun=/usr/local/bin/bun --set data=/srv/acme --set etc=/etc/kit-acme --set app=/opt/kit-acme/app --set base=kit-acme`,
    ]);
    expect(await w.go("restore-drill")).toBe(SERVICE_EXIT.ok);
    expect(w.calls).toEqual(["vault-push restore-drill acme"]);
    expect(await world().go("backup")).toBe(SERVICE_EXIT.usage); // no block, no site vault
    const site = world(SPEC, { vault: { files: ["/x"] } });
    expect(await site.go("backup")).toBe(SERVICE_EXIT.ok);
    const missing = world({ ...SPEC, backup: { files: ["{data}"] } });
    missing.options.sys = { ...missing.options.sys, run: () => ({ code: 127 }) };
    expect(await missing.go("backup")).toBe(SERVICE_EXIT.usage);
    expect(missing.logs.at(-1)).toContain("needs the vault-push host tool");
    expect(parseCli(["backup", "--spec", w.options.specFile], {}).verb).toBe("backup");
    expect(parseCli(["restore-drill", "--spec", w.options.specFile], {}).verb).toBe("restore-drill");
  });
  test("--check compares against the installed Kit commit, not the checkout: a moved checkout is no drift", async () => {
    const w = world();
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    let head = A;
    const kit = join(w.dir, "kit");
    const base = w.options.sys.run;
    let archives = 0;
    w.options.sys = {
      ...w.options.sys,
      run(argv, opts) {
        if (argv[0] === "git" && argv[3] === "rev-parse") return { code: 0, out: `${kit}\n${head}\n` };
        if (argv[0] === "git" && argv[3] === "archive") {
          archives++;
          return { code: 128 }; // the checkout does not have the commit
        }
        return base(argv, opts);
      },
    };
    expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
    expect(JSON.parse(w.read("opt/kit-acme/app/.kit-app.json")).commit).toBe(A);
    // the installed revision as kit-release keeps it, then the checkout follows main to B with an unrelated change
    const releases = join(w.dir, "releases");
    cpSync(kit, join(releases, A), { recursive: true });
    writeFileSync(join(releases, A, "KIT_RELEASE.json"), JSON.stringify({ sha: A }));
    writeFileSync(join(kit, "core/lib/x.ts"), "export const x = 2;\n");
    head = B;
    const prev = process.env.KIT_RELEASE_ROOT;
    process.env.KIT_RELEASE_ROOT = releases;
    try {
      expect(await w.go("check")).toBe(SERVICE_EXIT.ok);
      expect(w.logs).toEqual([
        `acme: installed Kit ${A.slice(0, 12)}, checkout at ${B.slice(0, 12)}: checked against the installed one`,
        "acme: no drift, healthy (http://127.0.0.1:3999/health)",
      ]);
      expect(archives).toBe(0);
      // an edited installed copy still differs from its own commit's tree
      writeFileSync(join(w.root, "opt/kit-acme/app/.kit-app.json"), JSON.stringify({ hash: "edited", commit: A }));
      expect(await w.go("check")).toBe(SERVICE_EXIT.drift);
      expect(w.logs).toContain("differs: /opt/kit-acme/app (source changed)");
      // a commit neither kit-release nor the checkout has: drift, said plainly
      rmSync(join(releases, A), { recursive: true });
      expect(await w.go("check")).toBe(SERVICE_EXIT.drift);
      expect(w.logs).toEqual([
        `differs: /opt/kit-acme/app (installed from Kit ${A.slice(0, 12)}, a commit this checkout lacks)`,
      ]);
      expect(archives).toBe(1);
      // installing B moves the pin; the same code from another commit only rewrites the marker (no restart)
      expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
      expect(JSON.parse(w.read("opt/kit-acme/app/.kit-app.json")).commit).toBe(B);
      head = A;
      writeFileSync(join(kit, "core/lib/x.ts"), "export const x = 2;\n");
      expect(await w.go("install")).toBe(SERVICE_EXIT.ok);
      expect(w.calls.some((c) => /restart|start kit/.test(c))).toBe(false);
      expect(JSON.parse(w.read("opt/kit-acme/app/.kit-app.json")).commit).toBe(A);
    } finally {
      if (prev === undefined) delete process.env.KIT_RELEASE_ROOT;
      else process.env.KIT_RELEASE_ROOT = prev;
    }
  });
});
