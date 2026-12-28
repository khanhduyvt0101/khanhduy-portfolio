import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { costEnv, resolveEnvironment } from "../../config/src/environment.ts";
import { hostCaps } from "../../gates/src/host.ts";
import { kitPath } from "../../gates/src/pin.ts";
import { advisorOf } from "./advisor.ts";
import { effectPattern, safePattern } from "./effects.ts";
import { isLane } from "./fleet/lanes.ts";
import { MAX_OWN_IDEAS } from "./ideas.ts";
import { hostSetting } from "./keywords.ts";
import { requestSources } from "./requests.ts";
import { DEFAULT_REVIEW } from "./review-paths.ts";
import {
  type AutopilotConfig,
  type EffectSpec,
  JOB_KINDS,
  type Job,
  type JobConfig,
  type JobKind,
  type ServiceSpec,
  type Settings,
} from "./types.ts";
import { protectedPathsOf } from "./untrusted.ts";
import { shellQuote } from "./util.ts";

type Raw = {
  autopilot?: AutopilotConfig;
  services?: {
    watch?: { url?: string; project?: string; tokenEnv?: string };
    cashbook?: { url?: string };
    spend?: { url?: string };
    feedback?: { url?: string };
  };
  context?: { providers?: { id?: string }[] };
  growth?: { site?: string };
};

/** Per-kind defaults: effort and limits follow the job; the model stays the agent host's default unless set. */
const KIND_DEFAULTS: Record<JobKind, Partial<JobConfig>> = {
  bugfix: {
    schedule: "13 */6 * * *",
    effort: "medium",
    maxTurns: 150,
    maxBudgetUsd: 10,
    timeoutMin: 90,
    merge: "auto",
    deploy: true,
  },
  // Coding jobs merge and deploy on a green gate (`autopilot.md` rule 12); `custom` and `kit-update` keep a PR.
  feature: { effort: "high", maxTurns: 300, maxBudgetUsd: 40, timeoutMin: 240, merge: "auto", deploy: true },
  release: { effort: "medium", maxTurns: 150, maxBudgetUsd: 15, timeoutMin: 150, merge: "auto", deploy: true },
  blog: { effort: "medium", maxTurns: 120, maxBudgetUsd: 6, timeoutMin: 120, merge: "auto", deploy: true },
  insights: { effort: "low", maxTurns: 60, maxBudgetUsd: 3, timeoutMin: 45, merge: "none", gate: "none" },
  // Weekly review of channels and market research (`prompts/growth.md`): decides and applies growth changes (caps,
  // cadence, mix), logs each in `docs/growth-decisions.md`, posts nothing. It merges like any docs change, so the log
  // is on main for every other job to read (`growth.md` rule 24). Research needs the extra turns.
  growth: {
    schedule: "weekly mon 06:00",
    effort: "low",
    maxTurns: 90,
    maxBudgetUsd: 4,
    timeoutMin: 90,
    merge: "auto",
    deploy: false,
  },
  // Weekly keyword research (`prompts/keywords.md`, `growth.md` rule 17): fills the blog's queue file
  // `docs/seo/keywords.json` for the next week. Data only, so it merges on a green gate and never deploys. Sunday, so
  // the blog week starts with a full queue. The research takes ~15 min, but the merge gate of a product with device
  // lanes ran up to ~90 min: a 60 min limit killed finished runs before their merge.
  keywords: {
    schedule: "weekly sun 06:00",
    effort: "medium",
    maxTurns: 120,
    maxBudgetUsd: 5,
    timeoutMin: 150,
    merge: "auto",
    deploy: false,
  },
  // Daily security scan (`prompts/security.md`, `gates.md` "Security scan"): the precheck scans and reports without
  // tokens; an agent opens only to apply a same major.minor fix of a vulnerable dependency, through the normal gate.
  security: {
    schedule: "daily 05:20",
    effort: "low",
    maxTurns: 80,
    maxBudgetUsd: 3,
    timeoutMin: 90,
    merge: "auto",
    deploy: true,
    precheck: "bun kit/core/autopilot/src/security/precheck.ts",
  },
  // Daily intake of user reports (`support.md`): runs only when the precheck sees a real user's report waiting.
  support: {
    effort: "medium",
    maxTurns: 120,
    maxBudgetUsd: 8,
    timeoutMin: 60,
    merge: "auto",
    deploy: true,
    precheck: "bun kit/core/feedback/src/report/support-precheck.ts",
  },
  // One live-chat question the support responder could not answer from its knowledge pack (`support-research.md`):
  // read-only research of the product (code at the released commit, docs, the pack, the user's own context), one
  // answer file, no commit, no gate, no merge. Started on demand by the responder (`run support-research --input`),
  // never scheduled; a built-in job, so a product needs no kit.config entry for it.
  "support-research": {
    effort: "medium",
    maxTurns: 80,
    maxBudgetUsd: 1,
    timeoutMin: 10,
    merge: "none",
    gate: "none",
    deploy: false,
  },
  "kit-update": { effort: "medium", maxTurns: 200, maxBudgetUsd: 15, timeoutMin: 120, merge: "pr" },
  // Nightly `kit gate extended`: changes no code, so no gate and no merge after it.
  extended: { effort: "low", maxTurns: 40, maxBudgetUsd: 2, timeoutMin: 180, merge: "none", gate: "none" },
  custom: { effort: "medium", maxTurns: 100, maxBudgetUsd: 5, timeoutMin: 60, merge: "pr" },
  // Self-handling (`asks.ts`): re-runs, host-side fixes and operator asks of the product's other jobs. A code fix
  // merges on a green gate; a release goes out through the job it re-runs (result.json `rerun`), never from here.
  followup: { effort: "medium", maxTurns: 150, maxBudgetUsd: 10, timeoutMin: 240, merge: "auto", deploy: false },
};

/**
 * A fixed-time kind default (`daily HH:MM`, `weekly DAY HH:MM`: security, growth, keywords) at a minute of the
 * product's own within that hour: with the default every product of a host started the same kind in the same minute
 * (17 security scans at 05:20 held every lease of a shared host for an hour, so the 10-minute jobs of other lanes
 * waited past their queue time and Watch reported them missed). A job that sets its own `schedule` keeps it.
 */
export function spreadDefault(job: Job, raw: JobConfig | JobKind, product: string): Job {
  const own = typeof raw === "object" && "schedule" in raw;
  const def = KIND_DEFAULTS[job.kind].schedule;
  if (own || !def || job.schedule !== def || !/^(daily|weekly) /.test(def)) return job;
  const [, hour, , , dow] = toCron(def).split(" ");
  let h = 0;
  for (const ch of product) h = (h * 31 + ch.charCodeAt(0)) % 3600;
  return { ...job, schedule: `${h % 60} ${hour} * * ${dow}` };
}

/**
 * Real-signal gates (`autopilot.md` rule 18): a `bugfix` or `feature` job without a precheck of its own opens an agent
 * only on a real user's signal (`bugfix-precheck.ts`: a watch issue that hit a real user or a user's bug report;
 * `feature-precheck.ts`: a user's request). Set only when the vendored file exists, so a checkout without it keeps
 * its schedule; `precheck: null` in the job turns the gate off.
 */
export const SIGNAL_PRECHECKS: Partial<Record<JobKind, string>> = {
  bugfix: "kit/core/autopilot/src/bugfix-precheck.ts",
  feature: "kit/core/autopilot/src/feature-precheck.ts",
};

function signalGate(job: Job, raw: JobConfig | JobKind, repoDir: string): Job {
  const own = typeof raw === "object" && "precheck" in raw;
  const file = SIGNAL_PRECHECKS[job.kind];
  // pinned run: the file is looked up in the pinned revision (the pipeline maps the command there too)
  if (own || job.precheck !== null || !file || !existsSync(resolve(repoDir, kitPath(file)))) return job;
  return { ...job, precheck: `bun ${file}` };
}

/** `blog.weekly` set: `blog` and `keywords` jobs without a precheck of their own ask `blog-week.ts` first. */
const WEEK_PRECHECK = "kit/core/autopilot/src/blog-week.ts";

function weekGate(job: Job, raw: JobConfig | JobKind, repoDir: string): Job {
  const own = typeof raw === "object" && "precheck" in raw;
  if (own || (job.kind !== "blog" && job.kind !== "keywords") || !existsSync(resolve(repoDir, kitPath(WEEK_PRECHECK))))
    return job;
  return { ...job, precheck: `bun ${WEEK_PRECHECK} ${job.kind}` };
}

/** `autopilot.blog.weekly`, checked and with its defaults; a malformed value is a config error. */
export function blogWeekly(raw: Raw, repoDir: string): Settings["blogWeekly"] {
  const w = raw.autopilot?.blog?.weekly;
  if (!w) return null;
  const bad = (what: string): never => {
    throw new Error(`autopilot blog.weekly: ${what}`);
  };
  const count = (v: number | undefined, d: number, name: string) =>
    v === undefined ? d : Number.isInteger(v) && v >= 0 && v <= 7 ? v : bad(`${name} is a whole number 0-7`);
  if (!(typeof w.maxDifficulty === "number" && w.maxDifficulty >= 0 && w.maxDifficulty <= 100))
    bad("maxDifficulty is a number 0-100");
  let site = w.site ?? raw.growth?.site ?? "";
  if (!site) {
    try {
      const m = JSON.parse(readFileSync(join(repoDir, ".kit", "manifest.json"), "utf8"));
      if (m.product?.domain) site = `https://${m.product.domain}`;
    } catch {}
  }
  if (!/^https?:\/\/[^/\s]+\/?$/.test(site)) bad("site must be an origin such as https://example.com");
  const paths = w.paths ?? ["/blog/"];
  if (!paths.length || !paths.every((p) => /^\/\S*\/$/.test(p))) bad("paths are URL path prefixes such as /blog/");
  site = site.replace(/\/$/, "");
  return {
    new: count(w.new, 1, "new"),
    extra: count(w.extra, 0, "extra"),
    refresh: count(w.refresh, 0, "refresh"),
    maxDifficulty: w.maxDifficulty,
    paths,
    site,
    sitemap: new URL(w.sitemap ?? "/sitemap.xml", `${site}/`).href,
    imagesDir: w.imagesDir ?? "",
  };
}

/** Id of the built-in support intake job (added to a product that reads user feedback, `support.md` rule 3). */
export const SUPPORT_JOB = "support";

/** Twice a day (so a report waits at most ~12 h), at an hour and minute of the product's own. */
export function supportSchedule(product: string): string {
  let h = 0;
  for (const ch of product) h = (h * 31 + ch.charCodeAt(0)) % 720;
  return `${h % 60} ${Math.floor(h / 60)},${Math.floor(h / 60) + 12} * * *`;
}

/**
 * The product reads user reports: a Feedback service in `services`, a briefing provider of its reports, or the
 * vendored feedback module on a host that can read the service (`FEEDBACKCTL_URL`, or `feedbackctl` on PATH). A product
 * without reports then only pays a precheck that finds nothing.
 */
function readsFeedback(raw: Raw, repoDir: string, env: Record<string, string | undefined>): boolean {
  if (raw.services?.feedback?.url || raw.context?.providers?.some((p) => /feedback/i.test(p.id ?? ""))) return true;
  if (!existsSync(join(repoDir, "kit", "core", "feedback"))) return false;
  if (env.FEEDBACKCTL_URL?.trim()) return true;
  return (env.PATH ?? "").split(":").some((dir) => dir && existsSync(join(dir, "feedbackctl")));
}

/** Id of the built-in follow-up job (added when self-handling is on and no job of kind `followup` is configured). */
export const FOLLOWUP_JOB = "ops-followup";

/**
 * The runner's PR commands. Defaults go through `kit forge` (the CLI next to this module, so a runner on a newer Kit
 * than the checkout still finds it), which picks GitHub or Forgejo from the repo's origin; `autopilot.pr` replaces
 * them with a product's own commands. `open` must print the PR URL.
 */
export function prDefaults(moduleDir: string): { open: string; merge: string } {
  const forge = `bun ${shellQuote(resolve(moduleDir, "..", "cli", "src", "main.ts"))} forge`;
  return {
    open: `${forge} pr create --base {base} --head {branch} --title {title} --body-file {body_file}`,
    merge: `${forge} pr merge {url} {strategy} --delete-branch --head-sha {head}`,
  };
}

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Lean default of an unattended session (`autopilot.md` rule 11): a shell plus file read/write/patch/search, nothing
 * else (no browser, web, memory, skills, messaging). Every enabled tool's schema is re-sent with each turn.
 */
export const LEAN_TOOLSETS: readonly string[] = ["terminal", "file"];

/**
 * Public host names a boxed session of the kind reaches by default (standard `security.md` rule 15): web research
 * kinds whose inputs hold no private user data. Everything else: none unless the job lists them.
 */
const SANDBOX_HOSTS: Partial<Record<JobKind, string[]>> = { growth: ["*"], blog: ["*"] };

/** `security.hostSteps`, checked: gate step ids only (they travel comma-separated into the box); else a config error. */
function hostStepIds(ids: readonly unknown[]): string[] {
  for (const id of ids)
    if (typeof id !== "string" || !/^[\w.:@/-]+$/.test(id))
      throw new Error(`autopilot security.hostSteps entry ${JSON.stringify(id)} is not a gate step id`);
  return [...(ids as string[])];
}

/** A job's `sandbox.hosts`, checked: `*`, `*.<name>` or a DNS name; anything else is a config error. */
function sandboxHosts(id: string, hosts: readonly string[]): string[] {
  for (const h of hosts)
    if (!(h === "*" || /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h)))
      throw new Error(`autopilot job ${id}: sandbox.hosts entry ${JSON.stringify(h)} is not *, *.<name> or a name`);
  return [...new Set(hosts)];
}

/** A job's `effects` table, checked (security.md rule 21); anything malformed is a config error. */
function effectSpecs(id: string, raw: Record<string, EffectSpec>): Record<string, EffectSpec> {
  const bad = (what: string): never => {
    throw new Error(`autopilot job ${id}: effects ${what}`);
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) bad("must be an object of ops");
  const out: Record<string, EffectSpec> = {};
  for (const [op, e] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(op) || op in {}) bad(`op name ${JSON.stringify(op)} is not [a-z0-9-]`);
    if (!e || typeof e.run !== "string" || !e.run.trim()) bad(`${op}: run must be a command`);
    const max = e.max ?? 1;
    if (!Number.isInteger(max) || max < 1 || max > 20) bad(`${op}: max must be 1-20`);
    if (e.perDay !== undefined && (!Number.isInteger(e.perDay) || e.perDay < 1)) bad(`${op}: perDay must be >= 1`);
    if (e.when !== undefined && e.when !== "ok" && e.when !== "merged") bad(`${op}: when must be ok or merged`);
    if (!e.args || typeof e.args !== "object" || !Object.keys(e.args).length) bad(`${op}: args must name its fields`);
    for (const [name, f] of Object.entries(e.args)) {
      if (!/^[a-z][a-z0-9_]{0,40}$/.test(name) || name in {})
        bad(`${op}: field ${JSON.stringify(name)} is not [a-z0-9_]`);
      if (!f || !Number.isInteger(f.max) || f.max < 1 || f.max > 20_000) bad(`${op}.${name}: max must be 1-20000`);
      if (f.pattern !== undefined) {
        try {
          effectPattern(f.pattern);
        } catch {
          bad(`${op}.${name}: pattern is not a regular expression`);
        }
        // a pattern runs on session text: short values and shapes that cannot backtrack without bound
        if (f.max > 500) bad(`${op}.${name}: a field with a pattern has max <= 500`);
        if (!safePattern(f.pattern))
          bad(`${op}.${name}: pattern may not quantify a group or use backreferences or lookaround`);
      }
    }
    // `$day` = the runner's UTC day: a repeatable request (a pause, a status change) is once per day, not once ever
    for (const k of e.key ?? []) if (k !== "$day" && !(k in e.args)) bad(`${op}: key ${k} is not one of its args`);
    out[op] = { ...e, max };
  }
  return out;
}

/** A job's `sandbox.services`, checked (security.md rule 22); anything malformed is a config error. */
function serviceSpecs(id: string, raw: Record<string, ServiceSpec>): Record<string, ServiceSpec> {
  const bad = (what: string): never => {
    throw new Error(`autopilot job ${id}: sandbox.services ${what}`);
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) bad("must be an object of services");
  const ENV = /^[A-Z][A-Z0-9_]{0,63}$/;
  const num = (v: number | undefined, max: number, what: string) => {
    if (v !== undefined && !(Number.isFinite(v) && v > 0 && v <= max)) bad(`${what} must be > 0 and <= ${max}`);
  };
  for (const [sid, sp] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(sid) || sid in {}) bad(`id ${JSON.stringify(sid)} is not [a-z0-9-]`);
    let u: URL | null = null;
    try {
      u = new URL(sp?.url ?? "");
    } catch {
      bad(`${sid}: url is not a URL`);
    }
    if (!u || u.protocol !== "https:" || u.username || u.password || u.search || u.hash || sp.url.endsWith("/"))
      bad(`${sid}: url must be https://host[/path] without credentials, query or trailing slash`);
    const a = sp.auth as Record<string, unknown> | undefined;
    const ok =
      !!a &&
      ((Array.isArray(a.basic) && a.basic.length === 2 && a.basic.every((n) => typeof n === "string" && ENV.test(n))) ||
        (typeof a.bearer === "string" && ENV.test(a.bearer)) ||
        (typeof a.header === "string" &&
          /^[A-Za-z][A-Za-z0-9-]{0,40}$/.test(a.header) &&
          ((typeof a.env === "string" && ENV.test(a.env)) ||
            (typeof a.command === "string" && a.command.trim() !== ""))));
    if (!ok) bad(`${sid}: auth must be {basic: [ENV, ENV]}, {bearer: ENV}, {header, env} or {header, command}`);
    if (!Array.isArray(sp.allow) || !sp.allow.length) bad(`${sid}: allow must list endpoints`);
    for (const e of sp.allow)
      if (typeof e !== "string" || !/^(GET|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_*./-]*$/.test(e) || e.includes(".."))
        bad(`${sid}: allow entry ${JSON.stringify(e)} is not "METHOD /path"`);
    num(sp.maxRequests, 500, `${sid}.maxRequests`);
    num(sp.maxBodyBytes, 65536, `${sid}.maxBodyBytes`);
    num(sp.maxResponseBytes, 16 * 1024 * 1024, `${sid}.maxResponseBytes`);
    num(sp.maxCostUsd, 100, `${sid}.maxCostUsd`);
    if (sp.maxCostUsd !== undefined && !sp.costField) bad(`${sid}: maxCostUsd needs costField`);
    if (sp.costField !== undefined && !/^[a-z_][a-z0-9_]{0,40}$/i.test(sp.costField))
      bad(`${sid}: costField is a key name`);
    for (const k of sp.denyKeys ?? []) if (typeof k !== "string" || !k) bad(`${sid}: denyKeys are key names`);
    if (sp.book !== undefined && (typeof sp.book !== "string" || !sp.book.trim()))
      bad(`${sid}: book must be a command`);
  }
  return { ...raw };
}

export function resolveJob(input: JobConfig | JobKind, toolsets: readonly string[] = LEAN_TOOLSETS): Job {
  const j: JobConfig = typeof input === "string" ? { id: input, kind: input } : input;
  if (!JOB_KINDS.includes(j.kind)) throw new Error(`autopilot job ${j.id}: unknown kind ${j.kind}`);
  if (!ID.test(j.id)) throw new Error(`autopilot job id must match [a-z0-9-]: ${j.id}`);
  const d = { ...KIND_DEFAULTS[j.kind], ...j };
  if (
    d.merge === "controller" &&
    (typeof d.deploy !== "object" ||
      !d.deploy ||
      !("run" in d.deploy) ||
      typeof d.deploy.run !== "string" ||
      !d.deploy.run.trim())
  )
    throw new Error(`autopilot job ${j.id}: merge: controller requires deploy.run`);
  // Every merge needs kit/gate-full on the exact head (forge.md rule 3): a job that merges cannot skip the gate.
  if ((d.merge === "controller" || d.merge === "auto") && d.gate === "none")
    throw new Error(
      `autopilot job ${j.id}: merge: ${d.merge} requires a gate (gate: "none" is for jobs that never merge)`,
    );
  if (d.lane !== undefined && !isLane(String(d.lane)))
    throw new Error(
      `autopilot job ${j.id}: lane ${d.lane} is not one of care, release, growth, custom, digest, platform`,
    );
  if (
    d.minIntervalH !== undefined &&
    !(typeof d.minIntervalH === "number" && d.minIntervalH > 0 && d.minIntervalH < 24 * 366)
  )
    throw new Error(`autopilot job ${j.id}: minIntervalH must be a positive number of hours`);
  if (d.profile !== undefined && d.profile !== "contained" && d.profile !== "reader")
    throw new Error(`autopilot job ${j.id}: profile must be contained or reader (a job can only ask for less power)`);
  // support reads its reports itself (one box per report, security.md rule 16); a shared prefetch would mix users' text
  if (d.sandbox?.prefetch?.trim() && (j.kind === "support" || j.kind === "support-research"))
    throw new Error(`autopilot job ${j.id}: sandbox.prefetch is not for kind ${j.kind}`);
  if (
    d.ownIdeasPerWeek !== undefined &&
    !(
      j.kind === "feature" &&
      Number.isInteger(d.ownIdeasPerWeek) &&
      d.ownIdeasPerWeek >= 0 &&
      d.ownIdeasPerWeek <= MAX_OWN_IDEAS
    )
  )
    throw new Error(`autopilot job ${j.id}: ownIdeasPerWeek is a whole number 0-${MAX_OWN_IDEAS} of a feature job`);
  const requests = requestSources(j.id, j.kind, d.requests);
  if (requests.length && d.inputs && !d.inputs.includes("feature-requests"))
    throw new Error(`autopilot job ${j.id}: requests are outsiders' text: add feature-requests to inputs`);
  if (d.watch && !(d.watch.project?.trim() && d.watch.keyEnv?.trim()))
    throw new Error(`autopilot job ${j.id}: watch needs both project and keyEnv`);
  return {
    id: j.id,
    kind: j.kind,
    schedule: d.schedule ?? null,
    prompt: d.prompt ?? null,
    model: d.model ?? null,
    effort: d.effort ?? null,
    maxTurns: d.maxTurns ?? 100,
    maxBudgetUsd: d.maxBudgetUsd ?? 5,
    timeoutMin: d.timeoutMin ?? 60,
    needs: d.needs ?? [],
    gate: d.gate ?? "full",
    merge: d.merge ?? "pr",
    precheck: d.precheck ?? null,
    deploy: d.deploy ?? false,
    verify: d.verify
      ? { url: d.verify.url ?? null, run: d.verify.run ?? null, timeoutS: d.verify.timeoutS ?? 300 }
      : null,
    source: d.source ?? (j.kind === "bugfix" ? "watch-urgent" : "none"),
    toolsets: [...(d.toolsets ?? toolsets)],
    advisor: d.advisor ?? (j.kind === "feature" || j.kind === "growth" || j.kind === "blog"),
    watch: d.watch ? { project: d.watch.project.trim(), keyEnv: d.watch.keyEnv.trim() } : null,
    protectedPaths: [...protectedPathsOf({ kind: j.kind, protectedPaths: d.protectedPaths, inputs: d.inputs })],
    effects: effectSpecs(j.id, d.effects ?? {}),
    sandbox: {
      hosts: sandboxHosts(j.id, d.sandbox?.hosts ?? SANDBOX_HOSTS[j.kind] ?? []),
      ...(d.sandbox?.prefetch?.trim() ? { prefetch: d.sandbox.prefetch.trim() } : {}),
      services: serviceSpecs(j.id, d.sandbox?.services ?? {}),
    },
    ...(d.lane ? { lane: d.lane } : {}),
    ...(d.minIntervalH ? { minIntervalH: d.minIntervalH } : {}),
    ...(d.ownIdeasPerWeek ? { ownIdeasPerWeek: d.ownIdeasPerWeek } : {}),
    ...(requests.length ? { requests } : {}),
    ...(d.inputs?.length ? { inputs: [...d.inputs] } : {}),
    ...(d.profile ? { profile: d.profile } : {}),
  };
}

function productId(repoDir: string, fromConfig?: string): string {
  if (fromConfig) return fromConfig;
  const manifest = join(repoDir, ".kit", "manifest.json");
  if (existsSync(manifest)) {
    const id = (JSON.parse(readFileSync(manifest, "utf8")) as { product?: { id?: string } }).product?.id;
    if (id) return id;
  }
  throw new Error("autopilot: no product id (set autopilot.product or run `kit adopt` to write .kit/manifest.json)");
}

/**
 * Why this runner must not feed the production hub (`autopilot.run` events, check-ins, job inventory), or "" when it
 * may. A run against a scratch ledger (`KIT_AUTOPILOT_STATE` pointing away from the machine's state dir: a trial of a
 * driver, a copy of a product, an experiment) would show the hub runs that no ledger of the machine holds, so nobody
 * there can settle them. `KIT_AUTOPILOT_EVENTS=1` allows it on purpose, `=0` turns it off for any runner.
 */
export function eventsOff(configured: string | undefined, env: Record<string, string | undefined>): string {
  const flag = env.KIT_AUTOPILOT_EVENTS?.trim();
  if (flag === "1") return "";
  if (flag === "0") return "KIT_AUTOPILOT_EVENTS=0";
  const scratch = env.KIT_AUTOPILOT_STATE?.trim();
  if (configured || !scratch) return "";
  const machine = resolve(join(homedir(), ".local", "state", "kit-autopilot"));
  return resolve(scratch) === machine
    ? ""
    : `scratch state dir ${resolve(scratch)} (not ${machine}); KIT_AUTOPILOT_EVENTS=1 sends anyway`;
}

/** Turn the raw `kit.config` object into resolved settings. Pure apart from reading the manifest for the product id. */
export function resolveSettings(
  raw: Raw,
  repoDir: string,
  env: Record<string, string | undefined> = process.env,
): Settings {
  const a = raw.autopilot ?? {};
  const product = productId(repoDir, a.product);
  if (!ID.test(product)) throw new Error(`autopilot: product id must match [a-z0-9-]: ${product}`);
  const toolsets = a.agent?.toolsets ?? LEAN_TOOLSETS;
  const weekly = blogWeekly(raw, repoDir);
  const jobs = (a.jobs ?? []).map((j) => {
    const job = signalGate(spreadDefault(resolveJob(j, toolsets), j, product), j, repoDir);
    return weekly ? weekGate(job, j, repoDir) : job;
  });
  const stateDir = resolve(
    a.stateDir ?? env.KIT_AUTOPILOT_STATE ?? join(homedir(), ".local", "state", "kit-autopilot"),
  );
  const followup =
    a.followup ??
    (env.KIT_AUTOPILOT_FOLLOWUP !== undefined && env.KIT_AUTOPILOT_FOLLOWUP !== ""
      ? env.KIT_AUTOPILOT_FOLLOWUP === "1"
      : existsSync(join(stateDir, "FOLLOWUP")));
  if (followup && !jobs.some((j) => j.kind === "followup"))
    jobs.push(resolveJob({ id: FOLLOWUP_JOB, kind: "followup" }, toolsets));
  // Reports that are not bugs (questions, ideas, sales mail, our own tests) are nobody's job in bugfix/feature: a
  // product that reads them gets the support intake unless it has a `support` job or turns it off. No deploy: its
  // fixes go through the bug job's release; its own changes (feature list, noise file) merge on a green gate.
  if (a.support !== false && readsFeedback(raw, repoDir, env) && !jobs.some((j) => j.id === SUPPORT_JOB))
    jobs.push(
      resolveJob({ id: SUPPORT_JOB, kind: "support", schedule: supportSchedule(product), deploy: false }, toolsets),
    );
  const dup = jobs.find((j, i) => jobs.findIndex((k) => k.id === j.id) !== i);
  if (dup) throw new Error(`autopilot: duplicate job id ${dup.id}`);
  // Same rule as `kit gate`: `KIT_HOST_CAPS` set = that list; unset = the OS plus the detected capabilities jobs need.
  const caps =
    a.hostCaps ??
    hostCaps(
      jobs.flatMap((j) => j.needs),
      env,
    ).caps;
  const r = a.report ?? {};
  const book = a.cashbook ?? a.spend;
  const services = raw.services?.cashbook ?? raw.services?.spend;
  const prDef = prDefaults(resolve(import.meta.dir, ".."));
  return {
    product,
    repoDir,
    moduleDir: resolve(import.meta.dir, ".."),
    jobs,
    agent: {
      command: a.agent?.command ?? env.KIT_AUTOPILOT_AGENT ?? null,
      contained: a.agent?.contained ?? hostSetting("KIT_AGENT_CONTAINED", env) ?? null,
      env: a.agent?.env ?? {},
      profile: a.agent?.profile ?? env.KIT_AGENT_PROFILE ?? null,
      toolsets: [...toolsets],
      quotaExitCodes: a.agent?.quotaExitCodes ?? [75],
      lostQuietS: Math.max(1, a.agent?.lostQuietS ?? (Number(env.KIT_AGENT_LOST_QUIET_S) || 600)),
    },
    environment: resolveEnvironment(a.environment ?? env.KIT_AUTOPILOT_ENV),
    pr: { open: a.pr?.open ?? prDef.open, merge: a.pr?.merge ?? prDef.merge },
    stateDir,
    // engineering.md 6: 5 USD per product per rolling day unless set; `null` is an explicit "no cap"
    dailyBudgetUsd: a.dailyBudgetUsd === undefined ? 5 : a.dailyBudgetUsd,
    review: {
      paths: a.review?.paths ?? DEFAULT_REVIEW.paths,
      pricing: a.review?.pricing ?? DEFAULT_REVIEW.pricing,
      required: a.review?.required ?? ["1", "true"].includes(hostSetting("KIT_REVIEW_REQUIRED", env) ?? ""),
    },
    quotaPauseMin: a.quotaPauseMin ?? 60,
    ...agentRuns(a.maxAgentRuns, env),
    hostCaps: caps.filter(Boolean),
    host: env.KIT_HOST ?? hostname(),
    baseBranch: a.baseBranch ?? "main",
    warmCommand: a.warmCommand ?? "bun install --frozen-lockfile",
    worktrees: { dir: resolve(a.worktrees?.dir ?? join(stateDir, "worktrees")), owner: a.worktrees?.owner || null },
    kitCommand: a.kitCommand ?? "bun kit/core/cli/src/main.ts",
    watch: {
      url: a.watch?.url ?? raw.services?.watch?.url ?? env.WATCH_URL ?? null,
      project: a.watch?.project ?? raw.services?.watch?.project ?? product,
      tokenEnv: a.watch?.tokenEnv ?? "WATCH_WRITE_TOKEN",
      readTokenEnv: a.watch?.readTokenEnv ?? "WATCH_TOKEN",
      keyEnv: a.watch?.keyEnv ?? "WATCH_KEY",
      eventsOff: eventsOff(a.stateDir, env),
    },
    // Transitional: the old `spend` key and `SPEND_*` names are still read (the live server is not renamed yet).
    cashbook: {
      url: book?.url ?? services?.url ?? env.CASHBOOK_URL ?? env.SPEND_URL ?? null,
      client: book?.client ?? env.CASHBOOK_CLIENT ?? env.SPEND_CLIENT ?? "autopilot",
      secretEnv: book?.secretEnv ?? (env.CASHBOOK_SECRET || !env.SPEND_SECRET ? "CASHBOOK_SECRET" : "SPEND_SECRET"),
      op: book?.op ?? "agent-run",
      project: book?.project ?? product,
    },
    report: {
      language: r.language ?? "en",
      phrases: r.phrases ?? {},
      sinks: r.sinks ?? [],
      maxChars: r.maxChars ?? 600,
      dedupeWindowH: r.dedupeWindowH ?? 24,
      quietHours: r.quietHours ?? null,
      timezone: r.timezone ?? "UTC",
      digestAt: r.digestAt ?? "daily 01:45",
    },
    trigger: a.trigger
      ? {
          job: a.trigger.job,
          cooldownMin: a.trigger.cooldownMin ?? 10,
          maxPerHour: a.trigger.maxPerHour ?? 4,
          maxConcurrent: a.trigger.maxConcurrent ?? 2,
          dedupeHours: a.trigger.dedupeHours ?? 6,
          projects: a.trigger.projects?.length
            ? a.trigger.projects
            : [a.watch?.project ?? raw.services?.watch?.project ?? product],
        }
      : null,
    followup,
    search:
      a.search?.schedule || a.search?.submit
        ? {
            schedule: a.search.schedule ?? null,
            command: a.search.command ?? "bun kit/core/autopilot/scripts/search.ts collect",
            submit: a.search.submit ?? null,
          }
        : null,
    blogImageCommand: blogImageCommand(a.blog?.imageCommand, env),
    blogImageDirs: (a.blog?.imageDirs ?? []).filter((d) => typeof d === "string" && d.trim()).map((d) => d.trim()),
    blogImageBinds: hostSetting("KIT_BLOG_IMAGE_BINDS", env) ?? "",
    blogWeekly: weekly,
    security: {
      canaryFiles: [
        ...(a.security?.canaryFiles ?? []),
        ...(hostSetting("KIT_CANARY_FILES", env) ?? "").split(":").filter(Boolean),
      ],
      secondCheck: a.security?.secondCheck ?? (hostSetting("KIT_SECOND_CHECK", env) || null),
      firstStage: a.security?.firstStage ?? (hostSetting("KIT_SECOND_CHECK_FIRST_STAGE", env) || null),
      treeEnv: a.security?.treeEnv ?? [],
      hostSteps: hostStepIds(a.security?.hostSteps ?? []),
    },
    advisor: advisorOf(env),
    ...(a.fleet ? { fleet: a.fleet } : {}),
  };
}

/**
 * Agent-session leases (`autopilot.md` rule 9). The leases are the machine's, shared by every product and start path,
 * so their number is ONE host value: `KIT_MAX_AGENT_RUNS` (environment, else the host file `/etc/kit/host.env`). A
 * product's `maxAgentRuns` can only lower its own share of them. Without a host value the product's own number (default
 * 2) is the cap, as before: two products with different numbers then try different lease ranges, and the one with the
 * smaller number ends `busy` while the other's leases above it are free.
 */
export function agentRuns(
  product: number | undefined,
  env: Record<string, string | undefined>,
): { maxAgentRuns: number; agentShare: number; agentCapFrom: "host" | "product" } {
  const fromHost = Math.floor(Number(hostSetting("KIT_MAX_AGENT_RUNS", env)));
  const own = product === undefined ? undefined : Math.max(1, Math.floor(product));
  if (Number.isFinite(fromHost) && fromHost >= 1)
    return { maxAgentRuns: fromHost, agentShare: Math.min(own ?? fromHost, fromHost), agentCapFrom: "host" };
  const cap = own ?? 2;
  return { maxAgentRuns: cap, agentShare: cap, agentCapFrom: "product" };
}

/** Standard `blog.md` rule 7: config, else the environment, else the host file (KEY=VALUE lines); "" = none. */
export function blogImageCommand(
  configured: string | undefined,
  env: Record<string, string | undefined>,
): string | null {
  if (configured !== undefined) return configured.trim() || null;
  if (env.KIT_BLOG_IMAGE_CMD !== undefined) return env.KIT_BLOG_IMAGE_CMD.trim() || null;
  const file = env.KIT_HOST_ENV ?? "/etc/kit/host.env";
  if (!hostFile(file)) return null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*KIT_BLOG_IMAGE_CMD\s*=\s*(.*?)\s*$/.exec(line);
    if (m) return m[1]?.replace(/^(["'])(.*)\1$/, "$2").trim() || null;
  }
  return null;
}

/** Load `kit.config.ts` (or `.json`) from the repo root. */
export async function loadSettings(repoDir: string): Promise<Settings> {
  const dir = resolve(repoDir);
  for (const name of ["kit.config.ts", "kit.config.js", "kit.config.json"]) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const raw = name.endsWith(".json")
      ? (JSON.parse(readFileSync(path, "utf8")) as Raw)
      : ((await import(path)) as { default: Raw }).default;
    return resolveSettings(raw, dir);
  }
  throw new Error(`autopilot: no kit.config.ts in ${dir}`);
}

/** Id of the built-in on-demand research job of the live-chat responder (no kit.config entry needed). */
export const RESEARCH_JOB = "support-research";

export function findJob(s: Settings, id: string): Job {
  const job =
    s.jobs.find((j) => j.id === id) ??
    (id === RESEARCH_JOB ? resolveJob({ id, kind: "support-research" }, s.agent.toolsets) : undefined);
  if (!job) throw new Error(`autopilot: no job "${id}" in kit.config (have: ${s.jobs.map((j) => j.id).join(", ")})`);
  return job;
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** The kit schedule grammar as a 5-field cron expression (UTC), which every scheduler understands. */
export function toCron(schedule: string): string {
  const s = schedule.trim().toLowerCase();
  let m = /^daily (\d{1,2}):(\d{2})$/.exec(s);
  if (m) return `${Number(m[2])} ${Number(m[1])} * * *`;
  m = /^weekly (sun|mon|tue|wed|thu|fri|sat) (\d{1,2}):(\d{2})$/.exec(s);
  if (m) return `${Number(m[3])} ${Number(m[2])} * * ${DAYS.indexOf(m[1] ?? "")}`;
  m = /^hourly :(\d{2})$/.exec(s);
  if (m) return `${Number(m[1])} * * * *`;
  m = /^every (\d{1,2})m$/.exec(s);
  if (m) {
    // `*/N` restarts every hour: only a divisor of 60 really means "every N minutes".
    const n = Number(m[1]);
    if (n < 1 || n >= 60 || 60 % n !== 0)
      throw new Error(`autopilot: schedule "${schedule}": N must divide 60 (else \`hourly :MM\` or a cron expression)`);
    return `*/${n} * * * *`;
  }
  if (s.split(/\s+/).length === 5) return s;
  throw new Error(`autopilot: cannot read schedule "${schedule}"`);
}

/** The host settings file is read only when it is a regular file: a directory or an unreadable path (a test's
 * "/nonexistent" that a stray `HOME=/nonexistent` run created) means "no host settings", never a throw. */
function hostFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Cost tags every job of this runner and every tool it starts inherit (cashbook `cost-log`, provider request labels):
 * `CASHBOOK_APP` = the product's cashbook project, `CASHBOOK_ENV` = its environment in ledger names. A value already
 * set (env file, launcher) wins. Returns the keys it set.
 */
export function costTagEnv(s: Pick<Settings, "cashbook" | "environment">, env: NodeJS.ProcessEnv): string[] {
  const set: string[] = [];
  if (!env.CASHBOOK_APP) {
    env.CASHBOOK_APP = s.cashbook.project;
    set.push("CASHBOOK_APP");
  }
  if (!env.CASHBOOK_ENV) {
    env.CASHBOOK_ENV = costEnv(s.environment);
    set.push("CASHBOOK_ENV");
  }
  return set;
}
