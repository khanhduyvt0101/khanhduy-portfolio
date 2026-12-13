/**
 * Docker Compose driver of the rollout: one single-replica service whose image the compose file interpolates from
 * a variable (`image: ${API_IMAGE}`) pinned in a dotenv file. A single replica cannot split traffic, so only a
 * switch to 100% is accepted: rewrite the pin, `docker compose up -d --no-deps <service>`. Callers use stages
 * `[100]` and `observeSwitched` as `promoted`; a failure there makes `rollout()` switch back to the previous pin.
 * With `dryRun` the pin file is not written and every docker command is printed instead of run.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { observationMs } from "./monitor.ts";
import type { ErrorCheck, RolloutDriver } from "./rollout.ts";

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}
/** Runs one command (argv[0] is the program) with extra environment variables. Tests inject a fake. */
export type Runner = (argv: string[], env?: Record<string, string>) => CommandResult | Promise<CommandResult>;

export interface ComposeOptions {
  dryRun: boolean;
  /** Command runner; default spawns the process with the current environment. */
  run?: Runner;
  /** Docker executable (default `docker`). */
  docker?: string;
  log?: (line: string) => void;
}

export interface ComposeUnit {
  /** Compose file(s), passed as `-f` in order. */
  files: string[];
  /** Optional `--env-file`(s) for interpolation. */
  envFiles?: string[];
  /** Compose `--project-directory` (default: compose's own, the directory of the first file). */
  projectDirectory?: string;
  service: string;
  /** Variable the compose file interpolates for the service image, e.g. `API_IMAGE`. */
  imageVar: string;
  /** Dotenv file holding the image pins (`VAR=value` lines); created when missing. */
  pins: string;
  /** New image ref to roll out. */
  image: string;
}

const defaultRun: Runner = (argv, env) => {
  const [program = "docker", ...args] = argv;
  const child = spawnSync(program, args, {
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: child.status === 0, stdout: child.stdout ?? "", stderr: (child.stderr ?? "") + (child.error ?? "") };
};

const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, "$2");

/** Value of `name` in a dotenv text (last assignment wins, `export ` prefix allowed); undefined when absent. */
export function readPin(text: string, name: string): string | undefined {
  let value: string | undefined;
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (match?.[1] === name) value = unquote(match[2] ?? "");
  }
  return value || undefined;
}

/** Dotenv text with `name` set to `value`: every assignment of it replaced by one line, appended when absent. */
export function writePin(text: string, name: string, value: string): string {
  const line = `${name}=${value}`;
  let done = false;
  const lines = text.split("\n").flatMap((l) => {
    if (l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1] !== name) return [l];
    if (done) return [];
    done = true;
    return [line];
  });
  if (done) return lines.join("\n");
  const body = text.length && !text.endsWith("\n") ? `${text}\n` : text;
  return `${body}${line}\n`;
}

/** The rollout driver for one Compose service. Version ids are image refs. */
export function composeDriver(opts: ComposeOptions, unit: ComposeUnit): RolloutDriver {
  const run = opts.run ?? defaultRun;
  const docker = opts.docker ?? "docker";
  const log = opts.log ?? ((line: string) => console.log(line));
  const compose = [
    docker,
    "compose",
    ...unit.files.flatMap((f) => ["-f", f]),
    ...(unit.envFiles ?? []).flatMap((f) => ["--env-file", f]),
    ...(unit.projectDirectory ? ["--project-directory", unit.projectDirectory] : []),
  ];
  const exec = async (argv: string[], env?: Record<string, string>): Promise<CommandResult> => {
    const shown = `${
      env
        ? `${Object.entries(env)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ")} `
        : ""
    }${argv.join(" ")}`;
    if (opts.dryRun) {
      log(`  [dry-run] ${shown}`);
      return { ok: true, stdout: "", stderr: "" };
    }
    const result = await run(argv, env);
    if (!result.ok)
      log(`  ${shown} failed: ${(result.stdout + result.stderr).trim().split("\n").slice(-10).join("\n")}`);
    return result;
  };
  const pinText = () => (existsSync(unit.pins) ? readFileSync(unit.pins, "utf8") : "");

  const switchTo = async (image: string): Promise<boolean> => {
    if (!opts.dryRun) {
      const tmp = join(dirname(unit.pins), `.${crypto.randomUUID()}.pins.tmp`);
      writeFileSync(tmp, writePin(pinText(), unit.imageVar, image));
      renameSync(tmp, unit.pins);
    } else log(`  [dry-run] set ${unit.imageVar}=${image} in ${unit.pins}`);
    // The variable is passed to compose as well: shell environment wins over any env file, so the switch does not
    // depend on whether compose reads the pin file itself (an explicit --env-file disables the default .env).
    return (
      await exec([...compose, "up", "-d", "--no-deps", unit.service], {
        [unit.imageVar]: image,
      })
    ).ok;
  };

  return {
    current: async () => {
      const pinned = readPin(pinText(), unit.imageVar);
      if (pinned || opts.dryRun) return pinned ?? "<running-image>";
      const ps = await run([...compose, "ps", "-q", unit.service]);
      const id = ps.ok ? ps.stdout.trim().split("\n")[0] : undefined;
      if (!id) return undefined;
      const inspect = await run([docker, "inspect", "--format", "{{.Config.Image}}", id]);
      return (inspect.ok && inspect.stdout.trim()) || undefined;
    },
    upload: async () => {
      if (!(await exec([docker, "image", "inspect", "--format", "{{.Id}}", unit.image])).ok)
        throw new Error(`image ${unit.image} is not available locally: build or pull it before the rollout`);
      return unit.image;
    },
    split: async (parts) => {
      const live = parts.filter((p) => p.percentage > 0);
      const only = live[0];
      if (live.length !== 1 || !only || only.percentage !== 100) {
        log(
          `${unit.service}: a single-replica compose service cannot split traffic (${parts.map((p) => `${p.id}@${p.percentage}%`).join(", ")}); use stages [100]`,
        );
        return false;
      }
      return switchTo(only.id);
    },
    deployAll: async () => {
      if (!(await switchTo(unit.image))) throw new Error(`docker compose up of ${unit.service} failed`);
    },
  };
}

export interface ObserveOptions {
  /** Unpinned health of the switched service. */
  health: () => Promise<{ ok: boolean; detail: string }>;
  /** Error events since `sinceMs`; omitted = decide on health alone. */
  errors?: (sinceMs: number) => Promise<ErrorCheck>;
  maxErrors?: number;
  /** How long the new container may take to answer healthy (default 120 s). */
  waitMs?: number;
  /** Observation after it answered healthy (default 120 s, capped like a rollout stage). */
  observeMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Post-switch proof for a service without a canary, passed to `rollout()` as `promoted`: wait until health
 * answers, then observe health and error events; any failure makes the rollout switch back to the previous version.
 * It runs inside the rollout's monitoring deadline.
 */
export function observeSwitched(options: ObserveOptions): () => Promise<{ ok: boolean; detail: string }> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 15_000;
  const maxErrors = options.maxErrors ?? 3;
  const observeMs = observationMs(options.observeMs ?? 120_000, 1);
  return async () => {
    const started = now();
    const deadline = started + (options.waitMs ?? 120_000);
    let health = await options.health();
    while (!health.ok && now() < deadline) {
      await sleep(Math.min(2000, pollMs, deadline - now()));
      health = await options.health();
    }
    if (!health.ok) return { ok: false, detail: `never answered healthy after the switch: ${health.detail}` };
    // Like a rollout stage, the observation counts from the switch, so a slow start does not extend it.
    let warned = false;
    while (now() - started < observeMs) {
      await sleep(Math.min(pollMs, started + observeMs - now()));
      health = await options.health();
      if (!health.ok) return { ok: false, detail: `health check failed after the switch: ${health.detail}` };
      const errors = await options.errors?.(started);
      if (errors && !errors.checked && !warned) {
        warned = true;
        options.log?.(`  warning: error check skipped (${errors.detail}); deciding on health alone`);
      }
      if (errors?.checked && errors.errors > maxErrors)
        return { ok: false, detail: `${errors.errors} error events after the switch (limit ${maxErrors})` };
    }
    return { ok: true, detail: health.detail };
  };
}
