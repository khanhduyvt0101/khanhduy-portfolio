#!/usr/bin/env bun
/**
 * OS timers for a machine without an agent-host scheduler: the entries of `autopilot schedule` as systemd timers
 * (Linux), launchd agents (macOS) or a block in the user's crontab (anything else). The scheduler only starts the
 * plain runner command at the entry's time; limits, locks, retries and reports stay the runner's (`autopilot.md`
 * rule 1). Default: print what would be installed. `--install` writes it and removes this product's stale entries,
 * then puts the jobs' watch monitor config on watch (`autopilot monitors --prune`, best effort);
 * `--check` exits 1 when the installed entries differ. Both are idempotent.
 *
 *   bun kit/core/autopilot/schedulers/os-timers.ts [--kind systemd|launchd|cron] [--scope user|system]
 *     [--env-file <file>]... [--dir <unit dir>] [--install | --check] [--repo <dir>] [--json]
 *
 * Native Windows: none of these; run it inside WSL2 with systemd on (`defaultKind` says so instead of guessing cron).
 * systemd timers run in UTC. launchd and cron read local time: the times are converted with the machine's offset
 * when written, so `--check` reports drift after a daylight-saving change (re-run `--install`). A launchd job cannot
 * open files on other volumes or in Desktop/Documents/Downloads (macOS privacy protection): such paths are refused, and
 * each job's own log also gets what launchd and the shell print before the command starts.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { loadSettings } from "../src/config.ts";
import { schedule } from "../src/main.ts";
import { syncMonitors } from "../src/monitors.ts";

export type Kind = "systemd" | "launchd" | "cron";
export interface Entry {
  id: string;
  cron: string;
  cwd: string;
  command: string;
  timeoutS?: number;
}
export interface Plan {
  kind: Kind;
  product: string;
  /** systemd / launchd: one file per entry; cron: the managed block. */
  files: { path: string; content: string }[];
  block: string;
  /** Long-lived processes this scheduler cannot keep running (cron): keep them running another way. */
  unmanaged: string[];
}
export interface Opts {
  kind: Kind;
  scope: "user" | "system";
  dir: string;
  envFiles: string[];
  path: string;
  logDir: string;
  /** Minutes east of UTC (local = UTC + offset); only launchd and cron use it. */
  offsetMin: number;
  /** Paths of the OS tools (tests pass stand-ins; a stand-in on PATH is not enough, the spawn may not see it). */
  tools?: Partial<Record<Tool, string>>;
  /** launchd: the home whose privacy-protected folders a job cannot open (default: this user's). */
  home?: string;
}
type Tool = "systemctl" | "launchctl" | "crontab";

const marker = (product: string) => `kit-autopilot product=${product}`;
const sq = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

/** The shell line every scheduler runs: env files, PATH, the entry's command, output appended to its log. */
export function shellLine(e: Entry, o: Pick<Opts, "envFiles" | "path" | "logDir">): string {
  const env = o.envFiles.map((f) => `set -a && . ${sq(f)} && set +a && `).join("");
  return `cd ${sq(e.cwd)} && export PATH=${sq(o.path)} && ${env}exec ${e.command} >> ${sq(join(o.logDir, `${e.id}.log`))} 2>&1`;
}

// --- cron expressions --------------------------------------------------------------------------------------------

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
const DOW = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** One cron field as a sorted value list, or null for `*`. Supports lists, ranges, steps and day names. */
function expand(field: string, i: number): number[] | null {
  if (field === "*") return null;
  const [lo, hi] = RANGES[i] ?? [0, 0];
  const out = new Set<number>();
  for (const part of field.toLowerCase().split(",")) {
    const [range = "", stepS] = part.split("/");
    const step = stepS ? Number(stepS) : 1;
    const num = (v: string) => (i === 4 && DOW.includes(v) ? DOW.indexOf(v) : Number(v));
    const [a, b] =
      range === "*"
        ? [lo, hi]
        : range.includes("-")
          ? range.split("-").map(num)
          : [num(range), stepS ? hi : num(range)];
    if (![a, b, step].every(Number.isInteger) || (a ?? 0) < lo || (b ?? 0) > hi || step < 1)
      throw new Error(`os-timers: cannot read cron field "${field}"`);
    for (let v = a ?? 0; v <= (b ?? 0); v += step) out.add(i === 4 ? v % 7 : v);
  }
  return [...out].sort((x, y) => x - y);
}

export interface Slot {
  minute: number[] | null;
  hour: number[] | null;
  dom: number[] | null;
  month: number[] | null;
  dow: number[] | null;
}

export function parseCron(cron: string): Slot {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`os-timers: not a 5-field cron expression: ${cron}`);
  const [minute, hour, dom, month, dow] = f.map(expand);
  // cron runs when EITHER day field matches; systemd and launchd need both: refuse instead of running less often.
  if (dom && dow) throw new Error(`os-timers: "${cron}" sets both day-of-month and day-of-week; split it in two jobs`);
  return { minute: minute ?? null, hour: hour ?? null, dom: dom ?? null, month: month ?? null, dow: dow ?? null };
}

/** systemd `OnCalendar` value (UTC) of a cron expression. */
export function onCalendar(cron: string): string {
  const s = parseCron(cron);
  const l = (v: number[] | null) => (v ? v.join(",") : "*");
  const days = s.dow ? `${s.dow.map((d) => DOW[d]?.replace(/^./, (c) => c.toUpperCase())).join(",")} ` : "";
  return `${days}*-${l(s.month)}-${l(s.dom)} ${l(s.hour)}:${l(s.minute)}:00 UTC`;
}

/** The UTC cron expression as local-time slots (launchd, cron). A date-bound job that would cross midnight is refused. */
export function localSlots(cron: string, offsetMin: number): Slot[] {
  const s = parseCron(cron);
  if (offsetMin === 0) return [s];
  const dated = !!(s.dom || s.month);
  if (!s.hour) {
    if (s.dow || dated) throw new Error(`os-timers: "${cron}" is hourly on given days; set the machine to UTC`);
    const minute = s.minute
      ? [...new Set(s.minute.map((m) => (((m + offsetMin) % 60) + 60) % 60))].sort((a, b) => a - b)
      : null;
    return [{ ...s, minute }];
  }
  // Group the (hour, minute) pairs by day carry and minute list.
  const groups = new Map<string, { carry: number; minute: number[]; hour: Set<number> }>();
  const byHour = new Map<string, number[]>();
  for (const h of s.hour)
    for (const m of s.minute ?? Array.from({ length: 60 }, (_, i) => i)) {
      const t = h * 60 + m + offsetMin;
      const carry = Math.floor(t / 1440);
      const lt = ((t % 1440) + 1440) % 1440;
      const key = `${carry}:${Math.floor(lt / 60)}`;
      byHour.set(key, [...(byHour.get(key) ?? []), lt % 60]);
    }
  for (const [key, minutes] of byHour) {
    const [carry = 0, hour = 0] = key.split(":").map(Number);
    if (carry !== 0 && dated)
      throw new Error(`os-timers: "${cron}" crosses midnight in local time; set the machine to UTC`);
    const minute = [...minutes].sort((a, b) => a - b);
    const g = `${carry}|${minute.join(",")}`;
    const cur = groups.get(g) ?? { carry, minute, hour: new Set<number>() };
    cur.hour.add(hour);
    groups.set(g, cur);
  }
  return [...groups.values()].map((g) => ({
    minute: s.minute ? g.minute : g.minute.length === 60 ? null : g.minute,
    hour: [...g.hour].sort((a, b) => a - b),
    dom: s.dom,
    month: s.month,
    dow: s.dow ? [...new Set(s.dow.map((d) => (((d + g.carry) % 7) + 7) % 7))].sort((a, b) => a - b) : null,
  }));
}

// --- renderers ---------------------------------------------------------------------------------------------------

const header = (product: string) =>
  `# ${marker(product)}: generated by kit/core/autopilot/schedulers/os-timers.ts from \`autopilot schedule\`; do not edit`;
// systemd reads `%` as a specifier and `$` as a variable in ExecStart.
const sdEscape = (v: string) => v.replaceAll("%", "%%").replaceAll("$", "$$$$").replaceAll('"', '\\"');

export function render(product: string, entries: Entry[], services: Entry[], o: Opts): Plan {
  const plan: Plan = { kind: o.kind, product, files: [], block: "", unmanaged: [] };
  const name = (id: string) => `kit-autopilot-${id}`;
  if (o.kind === "systemd") {
    const env = [`Environment="PATH=${sdEscape(o.path)}"`, ...o.envFiles.map((f) => `EnvironmentFile=-${f}`)];
    const user = o.scope === "system" ? [`User=${userInfo().username}`] : [];
    const exec = (e: Entry) => `ExecStart=/bin/sh -c "${sdEscape(shellLine(e, { ...o, envFiles: [] }))}"`;
    for (const e of entries) {
      plan.files.push({
        path: join(o.dir, `${name(e.id)}.service`),
        content: [
          header(product),
          "[Unit]",
          `Description=kit autopilot ${e.id}`,
          "",
          "[Service]",
          "Type=oneshot",
          `WorkingDirectory=${e.cwd}`,
          ...user,
          ...env,
          exec(e),
          `TimeoutStartSec=${e.timeoutS ?? 3600}`,
          "",
        ].join("\n"),
      });
      plan.files.push({
        path: join(o.dir, `${name(e.id)}.timer`),
        content: [
          header(product),
          "[Unit]",
          `Description=kit autopilot ${e.id} (${e.cron} UTC)`,
          "",
          "[Timer]",
          `OnCalendar=${onCalendar(e.cron)}`,
          "AccuracySec=1s",
          "",
          "[Install]",
          "WantedBy=timers.target",
          "",
        ].join("\n"),
      });
    }
    for (const e of services)
      plan.files.push({
        path: join(o.dir, `${name(e.id)}.service`),
        content: [
          header(product),
          "[Unit]",
          `Description=kit autopilot ${e.id}`,
          "",
          "[Service]",
          "Type=simple",
          `WorkingDirectory=${e.cwd}`,
          ...user,
          ...env,
          exec(e),
          "Restart=always",
          "RestartSec=30",
          "",
          "[Install]",
          `WantedBy=${o.scope === "system" ? "multi-user.target" : "default.target"}`,
          "",
        ].join("\n"),
      });
    return plan;
  }
  if (o.kind === "launchd") {
    const blocked = [...entries, ...services].flatMap((e) => [e.cwd, join(o.logDir, `${e.id}.log`)]);
    for (const p of [...new Set([...blocked, ...o.envFiles])])
      if (privacyProtected(p, o.home ?? homedir()))
        throw new Error(
          `os-timers: launchd jobs cannot use ${p}: macOS privacy protection denies a launchd job access to other ` +
            'volumes (/Volumes/...), Desktop, Documents, Downloads and cloud folders ("Operation not permitted", the ' +
            "job never runs). Keep the product checkout, the state dir and env files under your home or another folder " +
            "on the system volume",
        );
    const x = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const plist = (e: Entry, body: string[]) =>
      [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<!-- ${marker(product)}: generated by os-timers.ts; do not edit -->`,
        `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
        `<plist version="1.0"><dict>`,
        `<key>Label</key><string>dev.kit.autopilot.${e.id}</string>`,
        `<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>${x(shellLine(e, o))}</string></array>`,
        // what fails before the command's own redirect (cd, env file, the log itself) still lands in its log
        `<key>StandardOutPath</key><string>${x(join(o.logDir, `${e.id}.log`))}</string>`,
        `<key>StandardErrorPath</key><string>${x(join(o.logDir, `${e.id}.log`))}</string>`,
        ...body,
        `</dict></plist>`,
        "",
      ].join("\n");
    for (const e of entries) {
      const dicts = localSlots(e.cron, o.offsetMin).flatMap(slotDicts);
      plan.files.push({
        path: join(o.dir, `dev.kit.autopilot.${e.id}.plist`),
        content: plist(e, [`<key>StartCalendarInterval</key><array>`, ...dicts, `</array>`]),
      });
    }
    for (const e of services)
      plan.files.push({
        path: join(o.dir, `dev.kit.autopilot.${e.id}.plist`),
        content: plist(e, [`<key>RunAtLoad</key><true/>`, `<key>KeepAlive</key><true/>`]),
      });
    return plan;
  }
  const l = (v: number[] | null) => (v ? v.join(",") : "*");
  const lines = entries.flatMap((e) =>
    localSlots(e.cron, o.offsetMin).map(
      (s) => `${l(s.minute)} ${l(s.hour)} ${l(s.dom)} ${l(s.month)} ${l(s.dow)} ${shellLine(e, o)}`,
    ),
  );
  plan.block = [
    `# >>> ${marker(product)} (generated by os-timers.ts; local time = UTC${fmtOffset(o.offsetMin)})`,
    ...lines,
    `# <<< ${marker(product)}`,
  ].join("\n");
  plan.unmanaged = services.map((e) => `${e.id}: cd ${e.cwd} && ${e.command}`);
  return plan;
}

function slotDicts(s: Slot): string[] {
  const keys: [string, number[] | null][] = [
    ["Minute", s.minute],
    ["Hour", s.hour],
    ["Day", s.dom],
    ["Month", s.month],
    ["Weekday", s.dow],
  ];
  let combos: string[][] = [[]];
  for (const [k, vals] of keys)
    if (vals) combos = combos.flatMap((c) => vals.map((v) => [...c, `<key>${k}</key><integer>${v}</integer>`]));
  return combos.map((c) => `  <dict>${c.join("")}</dict>`);
}

/**
 * A path a launchd job may not open on macOS (TCC): other volumes, the user's Desktop, Documents, Downloads and cloud
 * folders. Processes launchd starts have no app the user could grant access to, so the open fails and the job exits.
 */
export function privacyProtected(path: string, home: string): boolean {
  const p = resolve(path);
  if (p.startsWith("/Volumes/")) return true;
  const mine = ["Desktop", "Documents", "Downloads", "Library/Mobile Documents", "Library/CloudStorage"];
  return mine.some((d) => p === join(home, d) || p.startsWith(`${join(home, d)}/`));
}

const fmtOffset = (m: number) =>
  `${m < 0 ? "-" : "+"}${String(Math.floor(Math.abs(m) / 60)).padStart(2, "0")}:${String(Math.abs(m) % 60).padStart(2, "0")}`;

// --- install / check ---------------------------------------------------------------------------------------------

const run = (o: Opts, [tool, ...args]: [Tool, ...string[]], stdin?: string) => {
  const r = Bun.spawnSync([o.tools?.[tool] ?? tool, ...args], {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString().trim() };
};

const BLOCK = (product: string) =>
  new RegExp(
    `# >>> ${marker(product).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]*\\n[\\s\\S]*?# <<< ${marker(product)}\\n?`,
  );

/** Files of this product in the unit dir that the plan no longer has. */
function stale(plan: Plan, dir: string): string[] {
  if (!existsSync(dir)) return [];
  const want = new Set(plan.files.map((f) => f.path));
  return readdirSync(dir)
    .map((f) => join(dir, f))
    .filter((p) => !want.has(p) && /(\.service|\.timer|\.plist)$/.test(p))
    .filter((p) => readFileSync(p, "utf8").includes(`${marker(plan.product)}:`));
}

/** What differs between the plan and the machine: one line per difference. Empty = no drift. */
export function check(plan: Plan, o: Opts): string[] {
  if (plan.kind === "cron") {
    const cur = run(o, ["crontab", "-l"]);
    const block = (cur.code === 0 ? cur.out : "").match(BLOCK(plan.product))?.[0]?.trimEnd() ?? "";
    return block === plan.block ? [] : [block ? "crontab block differs" : "crontab block missing"];
  }
  const drift: string[] = [];
  for (const f of plan.files)
    if (!existsSync(f.path)) drift.push(`missing ${f.path}`);
    else if (readFileSync(f.path, "utf8") !== f.content) drift.push(`differs ${f.path}`);
  for (const p of stale(plan, o.dir)) drift.push(`stale ${p}`);
  if (plan.kind === "systemd" && !drift.length)
    for (const f of plan.files.filter(
      (x) => x.path.endsWith(".timer") || !plan.files.some((y) => y.path === x.path.replace(/\.service$/, ".timer")),
    )) {
      const unit = f.path.split("/").pop() ?? "";
      if (run(o, ["systemctl", ...scopeFlag(o), "is-enabled", unit]).out.trim() !== "enabled")
        drift.push(`not enabled ${unit}`);
    }
  return drift;
}

const scopeFlag = (o: Opts) => (o.scope === "user" ? ["--user"] : []);

/** Write the plan, remove this product's stale entries, (re)load. Returns what changed. */
export function install(plan: Plan, o: Opts): string[] {
  mkdirSync(o.logDir, { recursive: true });
  if (plan.kind === "cron") {
    const cur = run(o, ["crontab", "-l"]);
    const text = cur.code === 0 ? cur.out : "";
    const old = text.match(BLOCK(plan.product))?.[0];
    if (old?.trimEnd() === plan.block) return [];
    const next = old
      ? text.replace(BLOCK(plan.product), `${plan.block}\n`)
      : `${text.trimEnd() ? `${text.trimEnd()}\n` : ""}${plan.block}\n`;
    const w = run(o, ["crontab", "-"], next);
    if (w.code !== 0) throw new Error(`crontab: ${w.err}`);
    return ["crontab block written"];
  }
  mkdirSync(o.dir, { recursive: true });
  const changed: string[] = [];
  const gone = stale(plan, o.dir);
  const unitOf = (p: string) => p.split("/").pop() ?? "";
  const active = plan.files.filter(
    (f) =>
      f.path.endsWith(".timer") ||
      f.path.endsWith(".plist") ||
      !plan.files.some((y) => y.path === f.path.replace(/\.service$/, ".timer")),
  );
  if (plan.kind === "systemd") {
    for (const p of gone.filter((g) => !g.endsWith(".service") || !gone.includes(g.replace(/\.service$/, ".timer"))))
      run(o, ["systemctl", ...scopeFlag(o), "disable", "--now", unitOf(p)]);
  } else for (const p of gone) run(o, ["launchctl", "bootout", launchDomain(o), p]);
  for (const p of gone) {
    rmSync(p, { force: true });
    changed.push(`removed ${p}`);
  }
  const written = new Set<string>();
  for (const f of plan.files) {
    if (existsSync(f.path) && readFileSync(f.path, "utf8") === f.content) continue;
    writeFileSync(f.path, f.content);
    written.add(f.path);
    changed.push(`wrote ${f.path}`);
  }
  if (plan.kind === "systemd") {
    if (changed.length) run(o, ["systemctl", ...scopeFlag(o), "daemon-reload"]);
    for (const f of active) {
      const r = run(o, ["systemctl", ...scopeFlag(o), "enable", "--now", unitOf(f.path)]);
      if (r.code !== 0) throw new Error(`systemctl enable ${unitOf(f.path)}: ${r.err}`);
    }
  } else
    for (const f of active.filter((x) => written.has(x.path))) {
      run(o, ["launchctl", "bootout", launchDomain(o), f.path]);
      const r = run(o, ["launchctl", "bootstrap", launchDomain(o), f.path]);
      if (r.code !== 0) throw new Error(`launchctl bootstrap ${f.path}: ${r.err}`);
    }
  return changed;
}

const launchDomain = (o: Opts) => (o.scope === "system" ? "system" : `gui/${userInfo().uid}`);

/** Native Windows has none of the three: the host runs in WSL2 with systemd there (`standards/hosts.md` rule 11). */
export const WINDOWS_HINT =
  "os-timers: native Windows has no systemd, launchd or crontab. Run the host in WSL2 with systemd on and call this " +
  "from inside WSL2 (it is Linux there), or create one Task Scheduler task per `autopilot schedule` entry by hand " +
  '(skill kit-hosts, "Host on any operating system")';

export function defaultKind(platform = process.platform, hasSystemctl = !!Bun.which("systemctl")): Kind {
  if (platform === "win32") throw new Error(WINDOWS_HINT);
  return platform === "darwin" ? "launchd" : platform === "linux" && hasSystemctl ? "systemd" : "cron";
}

export function defaultDir(kind: Kind, scope: "user" | "system", env = process.env): string {
  if (kind === "systemd")
    return scope === "system"
      ? "/etc/systemd/system"
      : join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
  if (kind === "launchd")
    return scope === "system" ? "/Library/LaunchDaemons" : join(homedir(), "Library", "LaunchAgents");
  return "";
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flags: Record<string, string> = {};
  const envFiles: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const k = (argv[i] ?? "").replace(/^--/, "");
    if (["install", "check", "json"].includes(k)) flags[k] = "1";
    else if (k === "env-file") envFiles.push(resolve(argv[++i] ?? ""));
    else flags[k] = argv[++i] ?? "";
  }
  const out = (status: string, reason: string, data: Record<string, unknown>, human: string, code: number) => {
    console.log(flags.json ? JSON.stringify({ status, reason, data, next: [] }) : human || reason);
    process.exit(code);
  };
  try {
    const s = await loadSettings(resolve(flags.repo ?? process.cwd()));
    const kind = (flags.kind || defaultKind()) as Kind;
    if (!["systemd", "launchd", "cron"].includes(kind)) throw new Error(`--kind ${kind}: systemd|launchd|cron`);
    const scope = flags.scope === "system" ? "system" : "user";
    const o: Opts = {
      kind,
      scope,
      dir: flags.dir ? resolve(flags.dir) : defaultDir(kind, scope),
      envFiles,
      path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      logDir: join(s.stateDir, "cron"),
      offsetMin: -new Date().getTimezoneOffset(),
    };
    const sched = schedule(s).data as { entries: Entry[]; services: Entry[] };
    const plan = render(s.product, sched.entries, sched.services, o);
    const data = { kind, scope, dir: o.dir, files: plan.files.map((f) => f.path), unmanaged: plan.unmanaged };
    if (flags.check) {
      const drift = check(plan, o);
      if (drift.length) out("error", `drift: ${drift.join("; ")}`, { ...data, drift }, drift.join("\n"), 1);
      out("ok", "", { ...data, drift }, "no drift", 0);
    }
    if (flags.install) {
      const changed = install(plan, o);
      // the watch monitors follow the installed schedule at once (no run recorded); best effort, never fails install
      const monitors = await syncMonitors(s, process.env, { prune: true }).catch((e: unknown) => ({
        actions: [],
        errors: 1,
        skipped: e instanceof Error ? e.message : String(e),
      }));
      const moved = monitors.actions.filter((a) => a.action !== "keep").length;
      const line = monitors.skipped
        ? `watch monitors: not synced (${monitors.skipped})`
        : `watch monitors: ${moved} changed${monitors.errors ? `, ${monitors.errors} failed` : ""}`;
      out(
        "ok",
        "",
        { ...data, changed, monitors },
        [...(changed.length ? changed : ["no change"]), line].join("\n"),
        0,
      );
    }
    const text = plan.kind === "cron" ? plan.block : plan.files.map((f) => `## ${f.path}\n${f.content}`).join("\n");
    out(
      "ok",
      "",
      { ...data, plan },
      `${text}${plan.unmanaged.length ? `\n# keep running yourself:\n# ${plan.unmanaged.join("\n# ")}` : ""}`,
      0,
    );
  } catch (e) {
    out("error", e instanceof Error ? e.message : String(e), {}, "", 1);
  }
}
