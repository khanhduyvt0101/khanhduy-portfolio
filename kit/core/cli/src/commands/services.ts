/**
 * `kit services list | install <name> | check <name> | uninstall <name>`: the chooser over the installers of the kit's
 * own services (docs/standards/service-installers.md). What exists and what each needs comes from kit.json
 * `installable.<module>.services[]`; every verb runs that service's own installer script, nothing else.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Args, bool, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { tryReadJson } from "../fsx.ts";
import { loadKit, resolveKit, selfKitRoot } from "../kitsource.ts";
import { loadManifest } from "../manifest.ts";
import { actionRequired, EXIT, fail, KitError, ok, type Result } from "../result.ts";

interface Needs {
  ramMb?: number;
  ports?: number[];
  accounts?: string[];
  os?: string[];
  tools?: string[];
}
interface Declared {
  name: string;
  summary: string;
  installer: string;
  verbs?: string[];
  needs?: Needs;
}
export interface Service extends Declared {
  module: string;
  /** The installer script on this machine, or null when the module is not in this repo. */
  script: string | null;
}

const VERBS = ["install", "check", "uninstall"] as const;
/** Installer verbs a service has only when kit.json `verbs` lists them (a service with stores of its own). */
const ALL_VERBS = [...VERBS, "backup", "restore-drill"] as const;
type Verb = (typeof ALL_VERBS)[number];
const USAGE =
  "usage: kit services list | install <name> | check <name> | uninstall <name> [--purge] | backup <name> | restore-drill <name> [-- <installer args>]";

/** `--dir`, else the nearest repo under the kit or kit checkout, else this CLI's own kit. */
function servicesRoot(args: Args): string {
  const explicit = str(args, "dir");
  if (explicit) return resolve(explicit);
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".kit", "manifest.json")) || existsSync(join(dir, "kit.json"))) return dir;
    if (dir === dirname(dir)) break;
  }
  return selfKitRoot() ?? process.cwd();
}

/** Every declared service, with its installer in `root` (a kit checkout, or a repo that added the module). */
export function declaredServices(args: Args, root: string): Service[] {
  const inKit = existsSync(join(root, "kit.json"));
  const kit = inKit ? loadKit(root) : resolveKit(args, root, loadManifest(root));
  const raw = tryReadJson<{ installable?: Record<string, { from: string; to: string; services?: Declared[] }> }>(
    join(kit.root, "kit.json"),
  );
  const out: Service[] = [];
  for (const [module, spec] of Object.entries(raw?.installable ?? {}))
    for (const service of spec.services ?? []) {
      if (typeof service?.name !== "string" || typeof service.installer !== "string") continue;
      const script = join(root, inKit ? spec.from : spec.to, service.installer);
      out.push({ ...service, module, script: existsSync(script) ? script : null });
    }
  return out;
}

type Runner = (argv: string[], inherit: boolean) => { code: number; out: string };
const spawn: Runner = (argv, inherit) => {
  const run = Bun.spawnSync(argv, { stdout: inherit ? "inherit" : "pipe", stderr: inherit ? "inherit" : "pipe" });
  return {
    code: run.exitCode,
    out: inherit ? "" : `${run.stdout?.toString() ?? ""}${run.stderr?.toString() ?? ""}`.trim(),
  };
};

/** installed / healthy from the installer's `--check` exit code (0 healthy, 1 drift or unhealthy, 3 not installed). */
function state(service: Service, run: Runner): { installed: boolean | null; healthy: boolean | null; detail: string } {
  if (!service.script)
    return { installed: null, healthy: null, detail: `module ${service.module} is not in this repo` };
  if (!service.needs?.os?.some((os) => os === "any" || os === process.platform))
    return { installed: false, healthy: null, detail: `needs ${service.needs?.os?.join(" or ")}` };
  const { code, out } = run([service.script, "--check"], false);
  const detail = out.split("\n").slice(0, 5).join("; ");
  if (code === 0) return { installed: true, healthy: true, detail };
  if (code === 3) return { installed: false, healthy: null, detail };
  return code === 1 ? { installed: true, healthy: false, detail } : { installed: null, healthy: null, detail };
}

const needsLine = (n: Needs = {}): string =>
  [
    n.ramMb ? `${n.ramMb} MB RAM` : "",
    n.ports?.length ? `port ${n.ports.join(", ")}` : "",
    n.os?.length ? n.os.join("/") : "",
    n.tools?.length ? `tools: ${n.tools.join(", ")}` : "",
    n.accounts?.length ? `accounts: ${n.accounts.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");

export async function services(ctx: Ctx, run: Runner = spawn): Promise<Result> {
  const [sub, name] = ctx.args.positionals;
  const root = servicesRoot(ctx.args);
  const all = declaredServices(ctx.args, root);
  if (sub === "list") {
    const rows = all.map((s) => ({ ...s, ...state(s, run) }));
    const word = (r: (typeof rows)[number]) =>
      r.installed === null
        ? "unknown"
        : !r.installed
          ? "not installed"
          : r.healthy
            ? "installed, healthy"
            : "installed, NOT healthy";
    const human = rows.map(
      (r) =>
        `${r.name.padEnd(15)} ${word(r).padEnd(22)} ${r.summary}\n${" ".repeat(16)}needs: ${needsLine(r.needs) || "nothing"}`,
    );
    return ok({ services: rows }, human.join("\n"), ["kit services install <name>"]);
  }
  if (!(ALL_VERBS as readonly string[]).includes(sub ?? "") || !name) throw new KitError(USAGE);
  const verb = sub as Verb;
  const service = all.find((s) => s.name === name);
  if (!service) throw new KitError(`unknown service "${name}" (known: ${all.map((s) => s.name).join(", ")})`);
  if (!(service.verbs ?? (VERBS as readonly string[])).includes(verb))
    throw new KitError(`${name} has no ${verb} (its installer: ${(service.verbs ?? []).join(", ")})`);
  if (!service.script)
    return actionRequired(`module ${service.module} is not in this repo`, { service: name }, [
      `kit add modules ${service.module}`,
    ]);
  if (verb === "uninstall" && !ctx.yes)
    return actionRequired(
      `uninstall ${name}: confirm with --yes`,
      { service: name },
      [`kit services uninstall ${name} --yes`],
      EXIT.confirm,
    );
  const argv = [
    service.script,
    ...(verb === "check" ? ["--check"] : [verb]),
    ...(verb === "uninstall" && bool(ctx.args, "purge") ? ["--purge"] : []),
    ...ctx.args.rest,
  ];
  if (ctx.dryRun) return ok({ service: name, command: argv }, `would run: ${argv.join(" ")}`);
  const { code, out } = run(argv, !ctx.json);
  const data = { service: name, verb, exit: code, output: out };
  if (code === 0) return ok(data, `${name}: ${verb} ok`, verb === "install" ? [`kit services check ${name}`] : []);
  if (code === 3 && verb === "check")
    return actionRequired(`${name} is not installed`, { ...data, installed: false }, [`kit services install ${name}`]);
  return fail(`${name}: ${verb} failed (installer exit ${code})`, code === 1 ? EXIT.checks : EXIT.internal, data);
}
