import { KitError } from "./result.ts";

export interface OptionSpec {
  flag: string;
  type: "boolean" | "string";
  desc: string;
}

export interface CommandSpec {
  name: string;
  usage: string;
  summary: string;
  options: OptionSpec[];
}

const flag = (name: string, desc: string): OptionSpec => ({ flag: name, type: "boolean", desc });
const opt = (name: string, desc: string): OptionSpec => ({ flag: name, type: "string", desc });

export const GLOBAL_OPTIONS: OptionSpec[] = [
  flag("--json", "Print one JSON object { status, reason, data, next } on stdout"),
  flag("--yes", "Confirm a step that would otherwise stop with exit 3 or 4"),
  flag("--dry-run", "Report what would change without writing"),
  flag("--offline", "Never use the network"),
  opt("--dir", "Repo to work on (default: nearest directory with .kit/manifest.json)"),
  opt("--kit", "Kit checkout to install from (default: this CLI's own kit, else the upstream tag in the manifest)"),
  flag("--help", "Print the usage of the command and exit (also -h)"),
];

const PRODUCT_FLAGS = [
  opt("--id", "Fleet id: lowercase [a-z0-9-]"),
  opt("--name", "Display name"),
  opt("--domain", "Primary domain, e.g. notes.example.com"),
  opt("--bundle-prefix", "Bundle id prefix, e.g. com.example"),
  opt("--bundle-id", "Exact production bundle id of an app already in a store, case kept (e.g. com.example.MyApp)"),
  opt("--company", "Company name or id (ids use its slug)"),
  opt("--upstream", "Kit upstream URL or local path recorded in the manifest"),
];

export const COMMANDS: CommandSpec[] = [
  {
    name: "init",
    usage: "kit init product|platform --id <id> --dir <dir> [--name ..] [--platforms a,b|none] [--packages a,b]",
    summary: "Create a product or platform repo from the templates and write the manifest",
    options: [
      ...PRODUCT_FLAGS,
      opt("--platforms", "Packs to add (product default: kit.json productPlatforms; none = bare root)"),
      opt(
        "--packages",
        "Only these package keys of the packs (key or pack.key, e.g. website: a web product that is a website only); default all",
      ),
      flag("--no-git", "Skip git init"),
      flag("--paths", "With --dry-run, list scaffold, pack and module paths in data.paths (--json)"),
    ],
  },
  {
    name: "add",
    usage: "kit add platform <id> [--path key=dir] [--packages a,b] | kit add modules [<id>...]",
    summary: "Install a platform pack; or copy the core modules into an adopted repo (base + what its packs require)",
    options: [
      opt("--path", "Override package paths: key=dir[,key=dir]"),
      opt("--packages", "Only these package keys (plus dependencies); required to add to an installed pack"),
      opt("--bundle-id", "Exact production bundle id of an app already in a store, case kept (Apple packs)"),
    ],
  },
  {
    name: "adopt",
    usage: "kit adopt [platform <id>] [--id <id>] [--map pack.key=dir]",
    summary: "Write a manifest for an existing repo without changing its files",
    options: [...PRODUCT_FLAGS, opt("--map", "Package paths: pack.key=dir[,pack.key=dir]")],
  },
  { name: "check", usage: "kit check", summary: "Is there a newer kit tag upstream? Reads tags only", options: [] },
  {
    name: "update",
    usage:
      "kit update --plan | --apply-pristine | --check | --set-upstream <url|path> | --update-check off|on | --done <id> | --skip <id> --reason <text> [--to <version>] [--vendor sdk|full] [--from-pin <modules>|none]",
    summary: "Plan or apply a kit update; record agent-applied or skipped changes",
    options: [
      flag("--plan", "List releases, changes and file classes without writing"),
      flag("--apply-pristine", "Replace pristine core files and managed blocks, advance the manifest"),
      flag(
        "--check",
        "Ask the latest-release URL of the manifest (kit.latestReleaseUrl; unset = off) for a newer version: one GET, silent when up to date or unreachable",
      ),
      opt("--to", "Target: a version (default: the latest upstream tag), or a branch or commit (main, <sha>) to track"),
      opt(
        "--set-upstream",
        "Record where this repo fetches kit updates from (git URL, path or bundle file); nothing else changes",
      ),
      opt("--update-check", "off: --check and doctor never ask the latest-release URL, kept across updates; on: undo"),
      opt(
        "--vendor",
        "sdk: thin vendoring (runner, CLI, Kit docs and skills from the pinned revision; copies removed; gates, rollout and SDKs stay); full: undo. With --plan/--apply-pristine; at the installed commit add --to <commit>",
      ),
      opt(
        "--from-pin",
        "Thin vendoring only: these SDK modules (comma-separated, e.g. watch/js,mobile/ios) come from the pinned revision through .kit/pin, their copies are removed and @kit dependencies point at the revision's packages; none: copy them again. With --plan/--apply-pristine",
      ),
      opt("--done", "Mark a change id as applied by the agent"),
      opt("--skip", "Mark a change id as skipped"),
      opt("--reason", "Why the change is skipped"),
    ],
  },
  {
    name: "doctor",
    usage:
      "kit doctor [--fleet <fleet.json>] [--support] [--score | --ratchet] [--baseline] | kit doctor release [--job <id>]",
    summary:
      "Cheap checks: drift per module, manifest, AGENTS.md size, long files, hooks, autopilot jobs; `release`: the release preflight (credentials, git, tools, disk, locks of this machine)",
    options: [
      opt("--fleet", "fleet.json to check the product id against"),
      opt("--job", "doctor release: check only this autopilot job's deploy command"),
      flag(
        "--support",
        "Print a report for a support message: OS, Bun, kit name/version/commit, packs, findings; no secrets, env values, host names or outside paths",
      ),
      flag(
        "--score",
        "Print the scorecard: one JSON line, x/8 pillars pass, finding codes new vs legacy (display only)",
      ),
      flag("--baseline", "Record today's finding counts in .kit/doctor-baseline.json (they count as legacy)"),
      flag("--ratchet", "Exit 5 when a finding id has more hits than the baseline (pre-push)"),
      flag(
        "--check-package-gates",
        "Warn when a package with a test or typecheck script has no full-gate step in its directory",
      ),
    ],
  },
  {
    name: "gate",
    usage:
      "kit gate fast|full|deploy|extended [--strict [--platform <pack>]] [--all] [--no-cache] [--base <ref>] [--jobs <n>] [--[no-]status]",
    summary:
      "Run a gate: cached, quiet, exit 5 when a step fails. deploy reuses what full passed; extended = slow suites, never a merge gate",
    options: [
      flag("--all", "Ignore affected-only selection"),
      flag("--affected", "Use affected-only selection in full/deploy too"),
      flag("--no-cache", "Run every step"),
      flag("--plan", "List the steps without running them; data.host shows declared or detected capabilities"),
      flag("--strict", "Exit 5 when a step was skipped for a missing host capability (use for releases)"),
      opt(
        "--platform",
        "Packs being released (repeat or a,b): --strict then counts only their steps and the product's own",
      ),
      opt("--base", "Ref to diff against (default: merge-base with main)"),
      opt("--jobs", "Directories checked at once"),
      flag("--status", "Post the result as commit status kit/gate-<gate> (default for full; clean tree only)"),
      flag("--no-status", "Post no commit status (also KIT_GATE_STATUS=0)"),
    ],
  },
  {
    name: "license",
    usage: "kit license check | notice [--write]",
    summary:
      "Off unless kit.json / the manifest configures a licence: check the key in KIT_LICENSE_KEY (exit 10 no key, 11 not valid, 12 licence file of another order, 13 server unreachable and nothing cached, 14 licence server not trusted: only origins built into the kit or listed in ~/.config/kit/licence.json get the key); notice: the configured notice blocks of a kit checkout",
    options: [flag("--write", "notice: write the blocks instead of only checking them")],
  },
  {
    name: "login",
    usage: "kit login --email <address> [--invite <token>] | kit login --code <6 digits>",
    summary:
      "Off unless the edition sets seats (core/cli/src/seats-pin.json): log this machine in to your seat with a code emailed to you (any number of machines per seat; tokens in the system credential store, never in a repo). Without a login everything keeps working",
    options: [
      opt("--email", "Your address (the purchase address is seat 1; others need an invite)"),
      opt("--invite", "The invite token from a seat invite mail"),
      opt("--code", "The 6-digit code from the mail (finishes a login started without a terminal)"),
    ],
  },
  { name: "logout", usage: "kit logout", summary: "End this machine's seat login", options: [] },
  {
    name: "seats",
    usage: "kit seats [list | invite <email> | remove <seat id> | buy [n] | upgrade]",
    summary:
      "Seats of the licence (needs kit login). Owner: invite or remove a developer, buy extra seats, upgrade Solo to Studio (answers a Checkout link; nothing is charged here)",
    options: [],
  },
  {
    name: "release",
    usage:
      "kit release plan [--job <id>] [--check [--strict]] | smoke [--staging] [--flow <id>] | run [--job <id>] [--commit <sha>] [--wait <s>] [--dry-run] | reconcile [--clear <run> --live <ids> [--commit <sha>]] | keys | verify <unpacked kit folder>",
    summary:
      "The product's one release entry (standard release-contract.md rule 7): plan = what would run (level T0/T1/T2, command, proof, lock) as JSON, --check fails on a plan that cannot run (--strict: also on warnings); run = proof check, release lock, journal, the command with $KIT_RESULT (exit 0/3/4/5 count only with evidence, anything else holds the product), verify, the critical-flow smoke (release.smoke, rule 9: a failing flow runs release.rollback), Watch release events; smoke = the critical flows in headless Chrome now; reconcile = list holds, --clear one after matching the live ids (a split id refuses; --commit records the commit production serves). Release signatures (standard crypto.md): keys = fingerprints of the Ed25519 + ML-DSA-65 release keys pinned in this CLI (empty = releases are not checked); verify = check an unpacked download before running anything from it, with THIS CLI's keys (exit 15 not a signed release of this kit). kit update and --kit sources are checked the same way",
    options: [
      opt(
        "--job",
        "plan/run: the autopilot job whose deploy is the release (default: job release, else the first that deploys)",
      ),
      flag("--check", "plan: exit 5 when the plan cannot run (command or script missing, proof app without reason)"),
      flag("--strict", "plan --check: warnings fail too (no reason on an own command, no timeoutS, no verify)"),
      opt(
        "--commit",
        "run: the commit to release (default HEAD of the repo); reconcile --clear: the commit production serves now (recorded as released: the next release diffs from it)",
      ),
      opt("--wait", "run: seconds to wait for a running release of the product (default 1800)"),
      opt("--clear", "reconcile: the run id of the hold to close"),
      opt("--live", 'reconcile --clear: what is live now per target, e.g. "api=v42 website=7f3c"'),
      flag("--staging", "smoke: run the critical flows against release.smoke.staging hosts (before production)"),
      opt("--flow", "smoke: only this flow id"),
    ],
  },
  {
    name: "feedback",
    usage:
      "kit feedback send --kind bug|feature|question|other --title <text> [--body <text> | stdin] [--attach-doctor] (bug: --steps --expected --command --exit-code [--log <file>]) | list | flush",
    summary:
      "Off unless kit.json / the manifest configures `feedback`: send a bug report, feature request or question about the kit itself to its maintainers (licence key from KIT_LICENSE_KEY; queued in .kit/feedback-outbox when offline, retried on the next run); list: what was sent from here and its status",
    options: [
      opt("--kind", "send: bug | feature | question | other"),
      opt("--title", "send: one line naming the problem or the request"),
      opt("--body", "send: what you did, what happened, what you expected (default: read from stdin)"),
      opt("--steps", "send, bug: the steps that show it, in order (required for a bug unless the body has them)"),
      opt("--expected", "send, bug: what should have happened (required for a bug)"),
      opt("--command", "send, bug: the kit command that failed, or `none` (required for a bug)"),
      opt("--exit-code", "send, bug: that command's exit code (required with --command)"),
      opt("--log", "send, bug: a file with the command's output; its last 40 lines are attached, redacted"),
      flag(
        "--attach-doctor",
        "send: attach `kit doctor --support` (secrets redacted); shown first, sent only with --yes",
      ),
    ],
  },
  { name: "map", usage: "kit map", summary: "Regenerate .kit/map.md", options: [] },
  {
    name: "telemetry",
    usage: "kit telemetry on|off|status [--anonymous]",
    summary:
      "Off unless kit.json / the manifest configures `telemetry` AND you say yes: anonymous usage events of this CLI (install, first autopilot run, update result; version, OS family, step, error code, random install id; never code, paths, content or keys); status: what is decided and what would be sent",
    options: [flag("--anonymous", "on: without the licence link even when the kit's wording offers one")],
  },
  {
    name: "events",
    usage:
      "kit events check [--base <ref>] [--update-baseline] | gen [--out a,b] [--check] | audit [--project P] [--days 30] [--report]",
    summary:
      "The product event catalogue telemetry/events.json (tracking.md): check = schema rules, breaking changes since the last release tag, text scans of track() names / raw analytics SDK imports / native enum names with a ratchet in telemetry/lint-baseline.json; gen = the typed events.gen.ts for TS packages (--check: fail when stale); audit = one daily Watch read: uncatalogued names and catalogue events with no event in the window (--report: warning issues telemetry/<kind>/<event>, resolved when gone)",
    options: [
      opt("--base", "check: git ref of the last release (default: newest tag reachable from HEAD with a catalogue)"),
      flag(
        "--update-baseline",
        "check: write the current counts to telemetry/lint-baseline.json (raising needs --yes)",
      ),
      opt(
        "--out",
        "gen: comma list of generated files (default: every tracked events.gen.ts, else telemetry/events.gen.ts)",
      ),
      flag("--check", "gen: regenerate in memory and fail when a file differs"),
      opt("--project", "audit: Watch project (default: the catalogue's product)"),
      opt("--days", "audit: window in days (default 30)"),
      flag("--report", "audit: open/resolve the warning issues on Watch (default: print only)"),
    ],
  },
  {
    name: "stripe",
    usage:
      "kit stripe catalog plan|apply [--spec stripe-catalog.ts] [--mode test|live] [--check] [--webhook-secret-out f] [--out f]",
    summary:
      "The product's Stripe catalogue (standard appcore.md, skill kit-billing) from its spec module (exports `catalog`: products by metadata tag, prices by lookup key, tax codes, portal, webhook endpoint) against its account, key from STRIPE_SECRET_KEY only: plan = the changes (0 = in sync; --check fails on any), apply = make them idempotently (a changed price is replaced and the lookup key moves; nothing deleted; live needs --yes)",
    options: [
      opt("--spec", "Spec module, relative to the repo (default stripe-catalog.ts)"),
      opt("--mode", "test or live: refuse when the key is of the other mode (default: the key's mode)"),
      opt("--api-version", "Stripe API version (default: the spec's webhook.apiVersion)"),
      flag("--check", "plan: exit 5 when the account differs from the spec"),
      opt(
        "--webhook-secret-out",
        "apply: file (mode 600) for a created endpoint's signing secret; without it none is created",
      ),
      opt("--out", "apply: write the price/portal/endpoint ids as JSON"),
    ],
  },
  {
    name: "services",
    usage: "kit services list | install <name> | check <name> | uninstall <name> [--purge] [-- <installer args>]",
    summary:
      "The kit's own self-hosted services, each installed on its own: what each does and needs, is it installed and healthy; install, check or uninstall one through its installer (uninstall needs --yes)",
    options: [flag("--purge", "uninstall: also remove the service's data, secrets and user")],
  },
  {
    name: "tools",
    usage: "kit tools list | add <name> [--key-stdin] [--agent claude|codex|all|none] [--no-service] | doctor [name]",
    summary:
      "The included marketing tools (docs/INCLUDED-TOOLS.md): install the official signed build, activate the licence (the key included with the kit licence, the tool's env var or --key-stdin; never printed), register its MCP server for the agent; doctor: pass/fail per check with a fix. Safe to re-run",
    options: [
      flag("--key-stdin", "add: read the tool's licence key from stdin (never on the command line)"),
      opt(
        "--key",
        "add: licence key on the command line (other processes can see it: prefer --key-stdin or the env var)",
      ),
      opt("--agent", "add: register the MCP server for claude, codex, all or none (default: the agent in use)"),
      flag("--no-service", "add: install no background service (systemd/launchd); you keep the server running"),
    ],
  },
  {
    name: "context",
    usage: "kit context --job <job id>",
    summary: "Deterministic briefing for an autopilot job",
    options: [opt("--job", "Autopilot job id from kit.config.ts (or a job kind), e.g. bugfix")],
  },
  {
    name: "fleet",
    usage:
      "kit fleet status|update|run --fleet <fleet.json> --root <dir> [--checkouts <file>] [--only a,b] [-- <kit command>]",
    summary: "The same across every product in fleet.json",
    options: [
      opt("--fleet", "Path to fleet.json (default: ./fleet.json)"),
      opt("--root", "Directory holding one checkout per product, named by id"),
      opt("--checkouts", "JSON with products.<id>.repo = checkout dir (e.g. the host runner config); wins over --root"),
      opt("--only", "Limit to these product ids"),
      opt("--jobs", "Products handled at once"),
      opt("--to", "update: the target passed to each `kit update --to` (default: the latest upstream tag)"),
    ],
  },
  {
    name: "forge",
    usage:
      "kit forge auth | pr create|view|list|merge | status set|get|require <sha> | release create <tag> | repo info|protection [--repo <url>]",
    summary:
      "The repo's git host (GitHub or Forgejo/Gitea, picked from origin or kit.config.ts forge): PRs, commit statuses, releases",
    options: [
      opt("--repo", "Act on this repo URL instead of the checkout's origin"),
      opt("--base", "pr create: base branch"),
      opt("--head", "pr create: head branch; pr list: only PRs from this branch"),
      opt("--title", "pr create, release create: title"),
      opt("--body", "pr create: body text"),
      opt("--body-file", "pr create: file with the body"),
      opt("--state", "pr list: open|closed|merged|all; status set: success|pending|failure|error"),
      flag("--squash", "pr merge: squash (the default)"),
      flag("--rebase", "pr merge: rebase"),
      flag("--merge", "pr merge: merge commit"),
      flag("--delete-branch", "pr merge: delete the head branch after the merge"),
      opt("--head-sha", "pr merge: refuse unless the PR head is this commit (error head-moved)"),
      flag(
        "--no-gate",
        "pr merge: never run `kit gate full` here when the head lacks a required green kit/gate-full (default: run it, cached)",
      ),
      opt("--context", "status set/get/require: status context name (require: default kit/gate-full)"),
      opt("--description", "status set: short description"),
      opt("--target-url", "status set: link shown with the status"),
      opt("--target", "release create: commit or branch the tag points at (default: the default branch)"),
      opt("--notes", "release create: notes text"),
      opt("--notes-file", "release create: file with the notes"),
      opt("--asset", "release create: file to attach (repeat for more)"),
      flag("--draft", "release create: draft"),
      flag("--prerelease", "release create: pre-release"),
      opt("--branch", "repo protection: branch to read (default: the repo's default branch)"),
    ],
  },
  { name: "schema", usage: "kit schema", summary: "Print this catalogue", options: [] },
];

/** `--help` or `-h` before any `--`. */
export const wantsHelp = (argv: string[]): boolean => {
  const split = argv.indexOf("--");
  return (split >= 0 ? argv.slice(0, split) : argv).some((token) => token === "--help" || token === "-h");
};

/** Usage text from the catalogue: one command's usage and options, or every command when `spec` is missing. */
export function helpText(spec?: CommandSpec): string {
  const options = (list: OptionSpec[]) =>
    list.map((o) => `  ${`${o.flag}${o.type === "string" ? " <value>" : ""}`.padEnd(24)} ${o.desc}`);
  if (spec)
    return [
      `usage: ${spec.usage}`,
      `  ${spec.summary}`,
      ...(spec.options.length ? ["", "options:", ...options(spec.options)] : []),
      "",
      "global options:",
      ...options(GLOBAL_OPTIONS),
    ].join("\n");
  return [
    "usage: kit <command> [options]   (kit <command> --help for its options; kit schema --json for everything)",
    "",
    "commands:",
    ...COMMANDS.map((c) => `  ${c.name.padEnd(10)} ${c.summary}`),
    "",
    "global options:",
    ...options(GLOBAL_OPTIONS),
  ].join("\n");
}

export interface Args {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
  /** Everything after `--`. */
  rest: string[];
}

export function parseArgs(argv: string[]): Args {
  const split = argv.indexOf("--");
  const own = split >= 0 ? argv.slice(0, split) : argv;
  const rest = split >= 0 ? argv.slice(split + 1) : [];
  const [command = "", ...tail] = own;
  const spec = COMMANDS.find((c) => c.name === command);
  const known = new Map([...GLOBAL_OPTIONS, ...(spec?.options ?? [])].map((o) => [o.flag, o]));
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < tail.length; i++) {
    const token = tail[i] ?? "";
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const [name = "", inline] = token.split(/=(.*)/s);
    const option = known.get(name);
    if (!option)
      throw new KitError(`unknown option ${name} for "kit ${command}"`, 1, { code: "unknown-option" }, [
        `kit ${command} --help`,
        "kit schema --json",
      ]);
    const key = name.slice(2);
    if (option.type === "boolean") {
      // `--yes=false` must never read as yes: a boolean flag takes no value
      if (inline !== undefined)
        throw new KitError(`option ${name} takes no value (got "${name}=${inline}")`, 1, {}, [`kit ${command} --help`]);
      flags[key] = true;
    } else {
      const value = inline ?? tail[++i];
      if (value === undefined) throw new KitError(`option ${name} needs a value`);
      // `--description --dry-run` must not swallow the flag: a value that is an option needs `--description=--dry-run`
      if (inline === undefined && known.has(value.split("=")[0] ?? ""))
        throw new KitError(
          `option ${name} needs a value (got the option ${value}; write ${name}=${value} for that text)`,
        );
      // --platform may repeat: the values join into one comma list; --asset (file names) into one line list.
      const earlier = flags[key];
      const sep = name === "--platform" ? "," : name === "--asset" ? "\n" : "";
      flags[key] = sep && typeof earlier === "string" ? `${earlier}${sep}${value}` : value;
    }
  }
  return { command, positionals, flags, rest };
}

export const str = (args: Args, name: string): string | undefined => {
  const value = args.flags[name];
  return typeof value === "string" ? value : undefined;
};

export const bool = (args: Args, name: string): boolean => args.flags[name] === true;

/** Parses `a=b,c=d` into a record. */
export function pairs(value: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (value ?? "").split(",").filter(Boolean)) {
    const [key = "", val = ""] = part.split("=");
    if (!key || !val) throw new KitError(`expected key=value, got "${part}"`);
    out[key] = val;
  }
  return out;
}
