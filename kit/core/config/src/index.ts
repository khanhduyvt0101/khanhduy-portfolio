/**
 * Typed product configuration. `kit.config.ts` in a product repo default-exports `defineConfig({...})`.
 * The manifest (`.kit/manifest.json`) records what is installed; this file only holds choices and overrides.
 */

import type { AutopilotConfig, GrowthSettings } from "./autopilot.ts";

export type { AutopilotConfig };

/** One gate step. `inputs` are globs used for the cache key and affected-only selection. */
export interface GateStep {
  id: string;
  run: string;
  /** Directory the command runs in, relative to the repo root. `{key}` resolves to a pack package path. */
  cwd?: string;
  inputs?: string[];
  /** Repo-relative files or directories the step produces; when one is missing the step re-runs instead of a cache hit. */
  outputs?: string[];
  /** Capability (or list of capabilities) the step needs: simulator, xcode, signing, android-emulator, maestro, docker, linux, macos, windows. */
  host?: string | string[];
  /** Kill the step after this many seconds (default 1800). */
  timeoutSec?: number;
  /**
   * Step ids of the same gate run that must pass first (build, then the deploy plan). Product steps name full ids
   * (`web:server:build`); pack steps name ids of their own pack. Unset: the step runs in parallel with the rest.
   */
  after?: string[];
  /** Command used instead of `run` when `run` is `bun run <script>` and the package in `cwd` has no such script. */
  fallback?: string;
  /**
   * Product steps only: when the host offloads the whole gate (KIT_GATE_OFFLOAD), run this step on the calling
   * machine after the offloaded part passed, never inside the build-queue job. For a step that needs a tool build
   * hosts do not have and the queue cannot route by (a light test that calls `age`, say).
   */
  local?: boolean;
}

/**
 * Override of one pack (or service module) step in `gates.steps`. `after` only adds ordering. `run` REPLACES the step's
 * command with the product's own lane while the step keeps its id and gate, so nothing is disabled: `cwd` (default the
 * repo root), `inputs` and `timeoutSec` then come from here when given; `host` replaces the pack's capability list and
 * `host: null` drops it (the product's command places its own remote job, e.g. through a build queue; an offloaded
 * gate runs such a step on the calling machine, note 0.1.0-gate-offload-caller-steps).
 */
export interface StepOverride {
  after?: string[];
  run?: string;
  cwd?: string;
  inputs?: string[];
  host?: string | string[] | null;
  timeoutSec?: number;
  /** Replaces the pack step's declared outputs (also without `run`): the dirs the product's build really writes. */
  outputs?: string[];
}

/** A company service the product talks to. The token is read from the environment, never stored here. */
export interface ServiceRef {
  url: string;
  /** Fleet id used on the service. Defaults to the product id. */
  project?: string;
  /** Name of the environment variable holding the read token. */
  tokenEnv?: string;
}

/** Extra `kit context` provider: a command that prints one JSON value on stdout. */
export interface ContextProviderRef {
  id: string;
  run: string;
  /** Limit the provider to these autopilot jobs. Omit for all jobs. */
  jobs?: string[];
  /**
   * Input channel of its data (autopilot trust table, `security.md`): `repo`, `ci` or `operator` when it prints no
   * outsiders' text; unset = outsiders' text, which runs of operator/internal trust get as counts only.
   */
  channel?: string;
}

/**
 * A research data provider the `growth` job's briefing calls (`kit context --job growth`, section `research`): a
 * command run in the repo root with `KIT_RESEARCH_KIND` and `KIT_RESEARCH_INPUT` (JSON) that prints one JSON value.
 * It runs only through cashbook's spend guard (`vendor`, estimated `usd` per run; `growth.md` rule 9).
 */
export interface ResearchHook {
  run: string;
  vendor: string;
  usd: number;
}

/**
 * Weekly market research of the `growth` job (`prompts/growth.md`): competitors (`"Name https://public-page"`),
 * target search queries, community sites to search (domains), at most `threads` threads listed (default 5). Every
 * `providers` entry is off until set; without one the job uses free sources only and says what it skipped.
 */
export interface GrowthResearch {
  competitors?: string[];
  queries?: string[];
  communities?: string[];
  threads?: number;
  providers?: { keywords?: ResearchHook; communities?: ResearchHook; competitors?: ResearchHook };
}

/** One data store of the product (appcore.md: data). Read by the backup vault and `kit doctor`. */
export interface StoreDecl {
  /** Short stable id, unique in the product (`main`, `bot`, `analytics`). */
  id: string;
  kind: "d1" | "sqlite" | "pg";
  /** D1 database name, SQLite file path on its host, or the Postgres database name (never a connection string). */
  ref: string;
}

/** One step of a `release.smoke` flow (exactly one key). */
export type SmokeStep =
  | { goto: string }
  | { fill: string; value: string }
  | { click: string }
  | { url: string }
  | { text: string }
  | { eval: string };

export interface KitConfig {
  /** Every data store of the product (`[{ id, kind, ref }]`): the backup vault reads this list. */
  stores?: StoreDecl[];
  gates?: {
    fast?: GateStep[];
    full?: GateStep[];
    deploy?: GateStep[];
    /** Broad, slow or edge-case suites. Never part of a merge or release; run nightly (`kit gate extended`). */
    extended?: GateStep[];
    /** Step ids to drop, e.g. `web:website:test`; a trailing `*` matches a prefix (`web:*`). */
    disable?: string[];
    /**
     * Per-step overrides of pack (or service module) steps, keyed by full id: `{ "web:deploy:plan": { after:
     * ["web:website:bundle"] } }`. `after` is merged with the step's own list, never replacing it. Applies in every
     * gate that has the step; it only orders, so an `after` id that is a step of another gate only is dropped where it
     * does not run. `run` (+ `cwd`, `inputs`, `host`, `timeoutSec`) replaces the pack step's command with the product's
     * own lane under the same id (see `StepOverride`) instead of disabling it. An override id not in the planned gate is
     * listed in `data.unknownOverrides` of `kit gate <gate> --plan`.
     */
    steps?: Record<string, StepOverride>;
    /** Maximum number of directories checked at the same time (default 4). */
    jobs?: number;
    /**
     * Optional remote command for steps needing a capability this machine lacks, e.g. `build-run --cap {needs} -- {cmd}`.
     * Also `{id}` (step id) and `{cwd}` (the step's repo-relative directory, `.` for the root).
     * On a step timeout it gets SIGTERM (cancel the remote job then) and SIGKILL 15 s later.
     */
    remote?: string;
    /**
     * Seconds a step sent through `remote` may wait for the remote runner (queue, a busy host), added to the step's own
     * timeout, which is sized for running only (default 1800).
     */
    remoteWaitSec?: number;
  };
  services?: { watch?: ServiceRef; cashbook?: ServiceRef; feedback?: ServiceRef };
  /** Autopilot jobs and limits; read by `kit/core/autopilot` (see its README). */
  autopilot?: AutopilotConfig;
  context?: { providers?: ContextProviderRef[] };
  /**
   * Funnel of the `growth` job briefing (`kit/core/config/src/growth.ts`): `site` (production URL, its own
   * domain is no referrer channel), `visit` events (default page view), `stages` after the visit as
   * `[label, events]` (default signed_up, checkout_started, purchase_completed), `days` (default 28).
   */
  growth?: GrowthSettings & { research?: GrowthResearch };
  /**
   * The weekly `keywords` job (`kit/core/autopilot/prompts/keywords.md`, `growth.md` rule 17): `langs` the
   * product's market languages, main first (default `["en"]`); `markets` the search market (ISO country) per
   * language; `seeds` topics the product answers; `newPerWeek` new posts a week (default 1, about 4 a month, the rest
   * refreshes); `perWeek` blog items a week when no `blog` job's schedule says it; `file` the queue (default
   * `docs/seo/keywords.json`).
   */
  keywords?: {
    langs?: string[];
    markets?: Record<string, string>;
    seeds?: string[];
    newPerWeek?: number;
    perWeek?: number;
    file?: string;
  };
  /** How production releases move users to a new build: one method per product, read by the pack's deploy script. */
  release?: {
    discord?: DiscordRelease;
    /**
     * Typed options of the pack's release (level T1 of `kit release`): only keys a pack release command reads
     * (`canary`, `observeSec`, `maxErrors`, `track`, `phased`, ...). Shown by `kit release plan`.
     */
    with?: Record<string, string | number | boolean>;
    /**
     * Production downtime tier (`kit release`, release-contract.md rule 8): "A" = real users (user-visible down at
     * most 60 s, only after the new version is ready - the command touches `$KIT_READY` - one drop per change, outside
     * probe of `verify.url` with automatic `rollback` after 30 s failing, one tier A change at a time), "B" (default) =
     * minutes acceptable. Tier A needs `backup`, `rollback` and `rollbackCheck`.
     */
    tier?: "A" | "B";
    /** Tier A: fresh backup / PITR point before every release (exit 0 = taken). */
    backup?: string;
    /**
     * Put the previous version back: tier A when the probe fails 30 s in a row, every tier when a `smoke` flow fails
     * after the release (gets `KIT_SMOKE_FAILED` and `KIT_ROLLBACK_TARGETS`, the release's targets as JSON).
     */
    rollback?: string;
    /** Tier A: the rollback path tested before every release (a dry run or a staging run of `rollback`). */
    rollbackCheck?: string;
    /**
     * Critical user flows (1-3: sign-in, sign-up, checkout start) driven in a headless Chrome after every release that
     * put something live; a flow failing twice runs `rollback` (release-contract.md rule 9). Steps: `goto`, `fill` +
     * `value`, `click` (CSS or `text=<label>`), `url` (regex), `text`, `eval`; `{host}` from `hosts` (`staging` for
     * `kit release smoke --staging`), `$VAR` from the release env (test account secrets), `{run}` a unique id.
     */
    smoke?: {
      hosts?: Record<string, string>;
      staging?: Record<string, string>;
      flows?: {
        id: string;
        steps: SmokeStep[];
        cleanup?: SmokeStep[];
        timeoutMs?: number;
      }[];
    };
  };
  update?: {
    /** Kit platforms this repo implements itself without their pack. Route their change notes for manual review. */
    replacedPlatforms?: string[];
    /** Allow --done and --skip to revise previously skipped change notes. Off by default. */
    reviseSkippedNotes?: boolean;
  };
  /**
   * Security tier (docs/standards/app-security.md "Tiers"): 0 = nothing to protect (declared, confirmed by doctor), 1 =
   * accounts, user data or hosted checkout (the default when unset), 2 = stored third-party tokens or sensitive data,
   * AI with effects, outbound money, fleet credentials. `kit doctor` fails `security-tier-too-low` below the floor.
   */
  security?: { tier?: 0 | 1 | 2 };
  doctor?: {
    /** Warn when the running Bun does not match the exact Bun pin in package.json. Off by default. */
    checkBunVersion?: boolean;
    /** Hand-written source files longer than this are reported (default 500). */
    maxFileLines?: number;
    /** Globs left out of the file-size check, next to `.rgignore`. */
    ignore?: string[];
  };
  /**
   * Git host for `kit forge` (PRs, statuses, releases). Unset: from the origin URL (`github.com` = `github`, any other
   * host = `forgejo`, which also serves Gitea). `url`: the forge's web base when origin does not show it (ssh remote on
   * another port, a sub-path). `KIT_FORGE` / `KIT_FORGE_URL` override both on one machine. `requiredStatus`: the
   * status context `kit doctor` expects branch protection of the default branch to require (default
   * `kit/gate-full`, posted by `kit gate full`; `false` = this repo is merged without it, e.g. its gate posts another
   * context). Standard: docs/standards/forge.md.
   */
  forge?: { kind?: "github" | "forgejo"; url?: string; requiredStatus?: string | false };
  /** Path to the company `fleet.json` (usually in a sibling platform checkout). */
  fleet?: string;
  /** Path to the platform checkout; its `agents/AGENTS.block.md` fills the `company` block of AGENTS.md on update. */
  platform?: string;
  /**
   * The company's support desk URL (`https://…`): the gate step `support-chat:csp` checks every security-header source
   * allows it. Kept in the repo so the check runs on any gate host; KIT_SUPPORT_DESK_URL overrides it on one machine.
   */
  supportDesk?: string;
  /**
   * Command that writes the deployed header files (`_headers`, ...) into `{out}`, a fresh empty folder (env
   * KIT_RENDER_OUT too), run from the repo root: `support-chat:csp` then checks that rendered output, the real
   * artifact, instead of parsing the script that builds the policy from values. A plain string literal (the check
   * reads it from this file's text). KIT_SUPPORT_DESK_RENDER overrides it on one machine.
   */
  supportDeskRender?: string;
}

/**
 * Release strategy of a Discord bot (platforms/discord README). Both run the new build next to the old one, hand live
 * work over (src/handoff.ts), watch health and new watch errors, and move everything back on a failure.
 *   `servers`: server by server: a canary set (`canaryGuilds` first, then the most active), then `stages`.
 *   `all-at-once`: the whole bot in one hand-off, then the same observation window. For small bots.
 * A slow server is retried instead of rolling back; when the old build dies mid-release the new one takes everything.
 * Default `servers`. Flags of the deploy script override single values for one release.
 */
export interface DiscordRelease {
  strategy: "servers" | "all-at-once";
  canary?: number;
  canaryGuilds?: string[];
  /** Percent of all servers moved after each later stage, ending at 100 (default [50, 100]). */
  stages?: number[];
  batch?: number;
  observeSec?: number;
  maxErrors?: number;
  /** Per server, after its quiet moment (default 30). */
  handoffTimeoutSec?: number;
  /** Longest wait for a server's quiet moment (`quiet` hook of src/handoff.ts) before it moves anyway (default 600). */
  quietMaxSec?: number;
  /** A server whose hand-off did not finish goes back to the old build and is retried after each pause (default [30, 120]). */
  retrySec?: number[];
  /** This many servers going back rolls the release back (default max(2, 5% of the servers)). */
  maxFallbacks?: number;
}

export function defineConfig(config: KitConfig): KitConfig {
  return config;
}

/** Company-wide settings in the platform repo (`kit.company.ts`). */
export interface CompanyConfig {
  id: string;
  name: string;
  domain: string;
  bundlePrefix: string;
  /** IANA timezone used wherever a "day" is computed. */
  timezone: string;
  legal?: { entity?: string; address?: string; supportEmail?: string };
  brand?: { primaryColor?: string; font?: string };
  /** Platforms every new product starts with. */
  defaultPlatforms?: string[];
  services?: { watch?: ServiceRef; cashbook?: ServiceRef; stats?: ServiceRef };
}

export function defineCompany(config: CompanyConfig): CompanyConfig {
  return config;
}
