// Runner-made blog images (standard `blog.md` rule 10, `security.md` rule 21 limit): a boxed blog session cannot run
// the host's image command (it drives a coding CLI on the operator's login), so it only writes an image BRIEF in
// `.autopilot/result.json` (`images`). After that session, before the gate, the runner checks every brief field
// (paths under the job's `blog.imageDirs`, id, kind, scene, alt, caption, overlays, canaries, credentials), checks the
// tree out at the run's head (no hooks, filters or fsmonitor), and runs the image command (resolved from the base's
// config before the session) in a transient unit: read-only system, empty home with only the host's declared binds,
// writable only its own work folder. It generates new ids only (hero and illustration; diagrams are drawn in code),
// keeps an image only when the command's own check passes with OCR (no baked text), records the approval as runner
// checks (never as a look), and commits only new image files plus the post's manifest onto the run branch. Then the
// normal boxed gate, second check, merge and deploy run. Nothing here calls a model.

import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { strings } from "./effects.ts";
import { canaryHit } from "./trust/decide.ts";
import type { Exec } from "./types.ts";
import { scrub } from "./util.ts";

/** Kinds the runner makes (a hero or illustration needs no label placement; diagrams are drawn in code). */
export const RUNNER_KINDS = ["hero", "illustration"] as const;
export const MAX_PER_RUN = 6;
export const MAX_PER_DAY = 12;
/** One generation, and the whole step (what is left is not made; a later run asks again). */
export const GEN_TIMEOUT_S = 420;
export const STEP_BUDGET_S = 900;

export interface Overlay {
  type: "text" | "arrow" | "box";
  [k: string]: unknown;
}
export interface ImageBrief {
  post: string;
  out: string;
  lang: string;
  langs: string[];
  id: string;
  kind: (typeof RUNNER_KINDS)[number];
  scene: string;
  alt: Record<string, string>;
  caption?: string;
  overlays?: Overlay[];
}
export interface CheckedBriefs {
  ok: ImageBrief[];
  refused: string[];
  attack: boolean;
}

/** The brief of the work session (`result.json` `images`); null = none asked for. */
export function readBriefs(dir: string): unknown {
  try {
    const j = JSON.parse(readFileSync(join(dir, ".autopilot", "result.json"), "utf8")) as Record<string, unknown>;
    return j.images === undefined ? null : j.images;
  } catch {
    return null;
  }
}

const PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LANG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
/** A scene is plain words: letters, digits, spaces and light punctuation (no URL, quote, slash, code or markup). The
 * prompt asks for 300 characters; twice that still passes, since a refused brief costs the post its hero. */
const SCENE = /^[\p{L}\p{M}\p{N} ,.;:'()!?%&-]{20,600}$/u;
const HEX = /^#[0-9a-fA-F]{6}$/;
const NAMED_POS = new Set(["top-left", "top", "top-right", "center", "bottom-left", "bottom", "bottom-right"]);

/** Control, line/paragraph separator or bidi override characters: never in text that lands in HTML or metadata. */
const badText = (v: string) =>
  [...v].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return (
      c < 32 ||
      (c >= 127 && c <= 0x9f) ||
      c === 0x061c ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0x200e ||
      c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069)
    );
  });
/** Text with something in it: not blank once spaces are trimmed. */
const filled = (v: string, min: number, max: number) => v.trim().length >= min && v.length <= max && !badText(v);
const frac = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const point = (v: unknown) => (Array.isArray(v) && v.length === 2 && v.every(frac)) || NAMED_POS.has(String(v));

/** Why one overlay is refused, or "" (text, arrow and box only: no file paths, no host fonts or images). */
function overlayProblem(o: unknown): string {
  if (!o || typeof o !== "object" || Array.isArray(o)) return "not an object";
  const r = o as Record<string, unknown>;
  const allowed: Record<string, (v: unknown) => boolean> = {
    type: (v) => v === "text" || v === "arrow" || v === "box",
    text: (v) => typeof v === "string" && filled(v, 1, 80),
    pos: point,
    to: (v) => Array.isArray(v) && v.length === 2 && v.every(frac),
    anchor: (v) => typeof v === "string" && /^[lmr][tmbsd]$/.test(v),
    size: (v) => typeof v === "number" && v >= 0.005 && v <= 0.2,
    max_width: frac,
    color: (v) => typeof v === "string" && HEX.test(v),
    bg: (v) => typeof v === "string" && HEX.test(v),
    bold: (v) => typeof v === "boolean",
    align: (v) => v === "left" || v === "center" || v === "right",
    width: (v) => typeof v === "number" && v > 0 && v <= 0.05,
  };
  for (const [k, v] of Object.entries(r)) {
    const ok = allowed[k];
    if (!ok) return `field ${k} not allowed`;
    if (!ok(v)) return `field ${k} has a bad value`;
  }
  if (!allowed.type?.(r.type) || !point(r.pos)) return "type and pos are required";
  if (r.type === "text" && typeof r.text !== "string") return "a text overlay needs text";
  if (r.type !== "text" && !Array.isArray(r.to)) return "an arrow or box needs `to` as [x, y]";
  return "";
}

/** A path under one of the job's image dirs (a prefix, never the prefix itself), never under kit/ or a dot dir. */
function underDirs(p: string, dirs: readonly string[]): boolean {
  if (!PATH.test(p) || p.startsWith("kit/")) return false;
  return dirs.some((d) => {
    const pre = d.replace(/\/+$/, "");
    return PATH.test(pre) && p.startsWith(`${pre}/`) && p.length > pre.length + 1;
  });
}

/**
 * The briefs that may be made, and why the others were refused (fixed wording: nothing the session wrote reaches the
 * run file). A canary anywhere refuses all (`attack`); an unreadable canary file refuses all too.
 */
export function checkBriefs(
  raw: unknown,
  o: {
    dirs: readonly string[];
    canaries: readonly string[];
    canaryMissing?: readonly string[];
    env?: Record<string, string | undefined>;
  },
): CheckedBriefs {
  const env = o.env ?? process.env;
  if (raw === null) return { ok: [], refused: [], attack: false };
  if (canaryHit([JSON.stringify(raw), ...strings(raw)].join("\n"), o.canaries))
    return { ok: [], refused: ["the image brief holds a canary value: no image made"], attack: true };
  if (o.canaryMissing?.length)
    return {
      ok: [],
      refused: [`canary file unreadable (${o.canaryMissing.join(", ")}): no image made`],
      attack: false,
    };
  if (!o.dirs.length) return { ok: [], refused: ["the job has no blog.imageDirs: no image made"], attack: false };
  if (!Array.isArray(raw)) return { ok: [], refused: ["images: not a list"], attack: false };
  const ok: ImageBrief[] = [];
  const refused: string[] = [];
  const seen = new Set<string>();
  for (const [i, b] of raw.entries()) {
    const no = (why: string) => refused.push(`#${i + 1}: ${why}`);
    if (!b || typeof b !== "object" || Array.isArray(b)) {
      no("not an object");
      continue;
    }
    const r = b as Record<string, unknown>;
    const known = new Set(["post", "out", "lang", "langs", "id", "kind", "scene", "alt", "caption", "overlays"]);
    const lang = typeof r.lang === "string" ? r.lang : "";
    const langs: unknown[] | null = r.langs === undefined ? [lang] : Array.isArray(r.langs) ? r.langs : null;
    const alt = r.alt && typeof r.alt === "object" && !Array.isArray(r.alt) ? (r.alt as Record<string, unknown>) : null;
    const problem = (() => {
      if (Object.keys(r).some((k) => !known.has(k))) return "a field not in the brief shape";
      if (typeof r.post !== "string" || !underDirs(r.post, o.dirs)) return "post is not a folder under blog.imageDirs";
      if (typeof r.out !== "string" || !underDirs(r.out, o.dirs)) return "out is not a folder under blog.imageDirs";
      if (typeof r.id !== "string" || !ID.test(r.id)) return "id is not [a-z0-9-], 1-40";
      if (!RUNNER_KINDS.includes(r.kind as never)) return `kind is not one of ${RUNNER_KINDS.join(", ")}`;
      if (
        typeof r.scene !== "string" ||
        !SCENE.test(r.scene) ||
        r.scene.trim().length < 20 ||
        /https?|www\./i.test(r.scene)
      )
        return "scene is not 20-600 characters of plain words";
      if (!LANG.test(lang)) return "lang is not a language code";
      if (
        !langs ||
        langs.length > 6 ||
        !langs.every((l) => typeof l === "string" && LANG.test(l)) ||
        !langs.includes(lang)
      )
        return "langs is not a list of up to 6 language codes with lang";
      const want = new Set(langs as string[]);
      if (!alt || Object.keys(alt).length !== want.size || !Object.keys(alt).every((k) => want.has(k)))
        return "alt needs exactly one text per language";
      if (!Object.values(alt).every((t) => typeof t === "string" && filled(t, 10, 125)))
        return "alt text is not 10-125 plain characters";
      if (r.caption !== undefined && (typeof r.caption !== "string" || !filled(r.caption, 1, 140)))
        return "caption is not up to 140 plain characters";
      if (r.overlays !== undefined) {
        if (!Array.isArray(r.overlays) || r.overlays.length > 8) return "overlays is not a list of up to 8";
        const bad = r.overlays.map(overlayProblem).find(Boolean);
        if (bad) return `overlay: ${bad}`;
      }
      if (strings(r).some((v) => scrub(v, env) !== v)) return "holds a credential";
      if (seen.has(`${r.post}#${r.id}`)) return "the same id twice for one post";
      return "";
    })();
    if (problem) {
      no(problem);
      continue;
    }
    seen.add(`${r.post}#${r.id}`);
    if (ok.length >= MAX_PER_RUN) {
      no(`more than ${MAX_PER_RUN} images per run`);
      continue;
    }
    ok.push({
      post: r.post as string,
      out: r.out as string,
      lang,
      langs: [...new Set((langs ?? []) as string[])],
      id: r.id as string,
      kind: r.kind as ImageBrief["kind"],
      scene: r.scene as string,
      alt: alt as Record<string, string>,
      ...(typeof r.caption === "string" ? { caption: r.caption } : {}),
      ...(r.overlays ? { overlays: r.overlays as Overlay[] } : {}),
    });
  }
  return { ok, refused, attack: false };
}

/** Host binds for the image unit (`KIT_BLOG_IMAGE_BINDS`): `[+]src[:dst]`, `+` = writable, `~/` in dst = its home. */
export function parseBinds(spec: string, home: string): { src: string; dst: string; rw: boolean }[] {
  return spec
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => {
      const rw = t.startsWith("+");
      const [src = "", dst0] = (rw ? t.slice(1) : t).split(":");
      const dst = (dst0 ?? src).replace(/^~\//, `${home}/`);
      if (
        !src.startsWith("/") ||
        !dst.startsWith("/") ||
        /[\s"'\\]/.test(src + dst) ||
        /(^|\/)\.\.(\/|$)/.test(src + dst)
      )
        throw new Error(`KIT_BLOG_IMAGE_BINDS: ${t} is not [+]/abs/path[:/abs/path|~/path]`);
      return { src, dst, rw };
    });
}

/**
 * The transient unit one image command runs in: read-only system, empty read-only home (only the work folder and the
 * host's binds), private /tmp and devices, no new privileges, no capabilities, a hard runtime limit.
 */
export function jailArgv(
  o: {
    unit: string;
    work: string[];
    cwd: string;
    home: string;
    binds: ReturnType<typeof parseBinds>;
    timeoutS: number;
  },
  env: Record<string, string>,
  argv: string[],
): string[] {
  const p = (x: string) => `--property=${x}`;
  return [
    "systemd-run",
    "--quiet",
    "--collect",
    "--wait",
    "--pipe",
    `--unit=${o.unit}`,
    "--service-type=exec",
    `--working-directory=${o.cwd}`,
    ...[
      "ProtectSystem=strict",
      "ProtectHome=tmpfs",
      "PrivateTmp=yes",
      "PrivateDevices=yes",
      "NoNewPrivileges=yes",
      "CapabilityBoundingSet=",
      "RestrictSUIDSGID=yes",
      "LockPersonality=yes",
      "ProtectKernelTunables=yes",
      "ProtectKernelModules=yes",
      "ProtectKernelLogs=yes",
      "ProtectControlGroups=yes",
      "ProtectClock=yes",
      "ProtectHostname=yes",
      "UMask=0022",
      `RuntimeMaxSec=${o.timeoutS}`,
      ...o.work.map((w) => `BindPaths=${w}`),
      ...o.binds.map((b) => `${b.rw ? "BindPaths" : "BindReadOnlyPaths"}=${b.src}:${b.dst}`),
    ].map(p),
    ...Object.entries({ ...env, HOME: o.home, TMPDIR: "/tmp", KIT_BLOG_IMAGE_RUNNER: "1" }).map(
      ([k, v]) => `--setenv=${k}=${v}`,
    ),
    "--",
    ...argv,
  ];
}

/** This product's runner images today (UTC), from its log; null = the log cannot be read (the cap holds). */
function madeToday(file: string): number | null {
  const day = new Date().toISOString().slice(0, 10);
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.startsWith(`${day}`)).length;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
  }
}

/** Every regular file or link below a folder (none when it does not exist); links are listed, never followed. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const f = join(d, n);
      const st = lstatSync(f, { throwIfNoEntry: false });
      if (st?.isDirectory()) walk(f);
      else if (st) out.push(f);
    }
  };
  walk(dir);
  return out;
}

/** Every component of `rel` below `root` that exists is a real folder (no link at the point of use). */
function realDirs(root: string, rel: string): boolean {
  let at = root;
  for (const part of rel.split("/")) {
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) return true;
    if (!st.isDirectory()) return false;
  }
  return true;
}

const SIZE_CAP: [RegExp, number][] = [
  [/\/images\.json$/, 256 * 1024],
  [/\/raw\/[a-z0-9-]+(?:-v\d+)?\.png$/, 16 * 1024 * 1024],
  [/\.(?:webp|jpe?g|png)$/, 2 * 1024 * 1024],
];

export interface MakeOptions {
  exec: Exec;
  repoDir: string;
  /** the run branch (`refs/heads/...`) and its commit; the base it forked from */
  branchRef: string;
  head: string;
  base: string;
  jobId: string;
  runId: string;
  product: string;
  stateDir: string;
  /** the image command, resolved from the base's settings before the session */
  command: string;
  briefs: ImageBrief[];
  /** the runner's git identity for the commit */
  ident: Record<string, string>;
  env: Record<string, string>;
  binds: string;
  /** false only in tests: run the command without the transient unit */
  jail?: boolean;
  deadline?: number;
}

/**
 * Make the briefs' images on a checkout of the run's head and commit the new files onto the run branch. Returns the
 * new head (null = nothing committed) and the run-file lines. Never throws for an image problem: an image that
 * cannot be made is left out (the session's gate and fix rounds see the post without it).
 */
export async function makeImages(o: MakeOptions): Promise<{ head: string | null; lines: string[] }> {
  const lines: string[] = [];
  const say = (l: string) => lines.push(`[images] ${l}`);
  const git = (args: string[], cwd = o.repoDir, extra: Record<string, string> = {}) =>
    o.exec(
      [
        "git",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.lfs.smudge=",
        "-c",
        "filter.lfs.process=",
        "-c",
        "filter.lfs.required=false",
        "-c",
        "submodule.recurse=false",
        ...args,
      ],
      { cwd, env: { ...o.env, ...extra } },
    );
  if (!o.briefs.length) return { head: null, lines };
  const end = Math.min(o.deadline ?? Number.POSITIVE_INFINITY, Date.now() + STEP_BUDGET_S * 1000);

  // the session may not touch brand kits or a post's manifest/raws: those feed the generator and the approval record
  const diff = await git(["diff", "--no-renames", "--name-only", "-z", `${o.base}...${o.head}`]);
  if (diff.code !== 0) {
    say("none made: the change's file list cannot be read");
    return { head: null, lines };
  }
  const changed = diff.stdout.split("\0").filter(Boolean);
  // a link the session added could point the tool's reads or writes anywhere it can reach (rule 18 holds them anyway)
  const raw = await git(["diff", "--no-renames", "--raw", "-z", `${o.base}...${o.head}`]);
  if (raw.code !== 0 || /(^|\0):\d{6} 120000 /.test(raw.stdout)) {
    say("none made: the run added a symbolic link (or its change cannot be read)");
    return { head: null, lines };
  }
  if (changed.some((f) => /(^|\/)brand\//.test(f))) {
    say("none made: the run changed a brand/ folder (the generator reads it)");
    return { head: null, lines };
  }
  const briefs = o.briefs.filter((b) => {
    const own = changed.some(
      (f) => f === `${b.post}/images.json` || f === `${b.post}/raw` || f.startsWith(`${b.post}/raw/`),
    );
    if (own) say(`${b.id} not made: the session changed the post's images.json or raw/ itself`);
    return !own;
  });

  const logDir = join(o.stateDir, "blog-images");
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const log = join(logDir, `${o.product}.jsonl`);
  const today = madeToday(log);
  if (today === null) {
    say("none made: the daily count cannot be read");
    return { head: null, lines };
  }
  let room = MAX_PER_DAY - today;

  const outside = mkdtempSync(join(logDir, "cwd-"));
  try {
    // the generator's plan guard, outside the tree and before any work (exit 75 = no images this run)
    const q = await o.exec(["sh", "-c", `${o.command} quota`], { cwd: outside, env: o.env, timeoutS: 60 });
    if (q.code !== 0) {
      say(
        `none made: \`quota\` exit ${q.code}${q.code === 75 ? " (generator quota nearly used; a later run asks again)" : ""}`,
      );
      return { head: null, lines };
    }
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }

  const work = mkdtempSync(join(logDir, `work-${o.runId}-`));
  const tree = join(work, "tree");
  // the generator's home (its login file) is not beside the tree: no relative path from the tree names it
  const home = mkdtempSync(join(logDir, "home-"));
  let n = 0;
  try {
    let binds: ReturnType<typeof parseBinds>;
    try {
      binds = parseBinds(o.binds, home);
    } catch (e) {
      say(`none made: ${e instanceof Error ? e.message : e}`);
      return { head: null, lines };
    }
    for (const b of binds)
      if (b.dst.startsWith(`${home}/`)) {
        const isDir = lstatSync(b.src, { throwIfNoEntry: false })?.isDirectory();
        mkdirSync(isDir ? b.dst : resolve(b.dst, ".."), { recursive: true });
        if (!isDir) writeFileSync(b.dst, "");
      }
    // plumbing only (read-tree, checkout-index, add, write-tree, commit-tree): no worktree, checkout or commit, so no
    // hook ever runs on the session's tree; a private index keeps the runner's own checkout untouched
    const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).stdout.trim();
    const ix = { GIT_DIR: gitDir, GIT_WORK_TREE: tree, GIT_INDEX_FILE: join(work, "index") };
    mkdirSync(tree);
    const rt = await git(["read-tree", o.head], tree, ix);
    const co = rt.code === 0 ? await git(["checkout-index", "--all", "--force"], tree, ix) : rt;
    if (co.code !== 0) {
      say("none made: the run's head cannot be checked out");
      return { head: null, lines };
    }
    const run = (args: string[], timeoutS: number) => {
      n += 1;
      const argv = ["/bin/sh", "-c", `${o.command} "$@"`, "kit-blog-image", ...args];
      const unit = `kit-blog-image-${o.runId.toLowerCase().replace(/[^a-z0-9]/g, "")}-${n}`;
      return o.jail === false
        ? o.exec(argv, { cwd: tree, env: { ...o.env, HOME: home, KIT_BLOG_IMAGE_RUNNER: "1" }, timeoutS })
        : o.exec(
            jailArgv(
              { unit, work: [work, home], cwd: tree, home, binds, timeoutS },
              { PATH: o.env.PATH ?? "/usr/bin:/bin" },
              argv,
            ),
            {
              env: o.env,
              timeoutS: timeoutS + 30,
            },
          );
    };
    const manifestIds = (post: string): string[] | null => {
      const f = join(tree, post, "images.json");
      const st = lstatSync(f, { throwIfNoEntry: false });
      if (!st) return [];
      if (!st.isFile()) return null;
      try {
        const m = JSON.parse(readFileSync(f, "utf8")) as { images?: { id?: unknown }[] };
        return (m.images ?? []).map((i) => String(i.id));
      } catch {
        return null;
      }
    };
    const made: ImageBrief[] = [];
    for (const b of briefs) {
      if (Date.now() + GEN_TIMEOUT_S * 1000 > end) {
        say(`${b.id} not made: out of the step's time (a later run asks again)`);
        continue;
      }
      if (room <= 0) {
        say(`${b.id} not made: ${MAX_PER_DAY} images today already`);
        continue;
      }
      if (!realDirs(tree, b.post) || !realDirs(tree, b.out)) {
        say(`${b.id} not made: a folder on its path is a link or a file`);
        continue;
      }
      const ids = manifestIds(b.post);
      if (ids === null) {
        say(`${b.id} not made: the post's images.json is not a readable manifest`);
        continue;
      }
      if (ids.includes(b.id)) {
        say(`${b.id} kept: the post already has it`);
        continue;
      }
      if (ids.length + 1 > 6) {
        say(`${b.id} not made: the post has 6 images`);
        continue;
      }
      const manifest = join(tree, b.post, "images.json");
      const before = ids.length ? readFileSync(manifest) : null;
      // what exists now (earlier images of this run included): a failed image removes only what came after
      const had = new Set([...filesUnder(join(tree, b.post)), ...filesUnder(join(tree, b.out))]);
      const undo = async () => {
        for (const f of [...filesUnder(join(tree, b.post)), ...filesUnder(join(tree, b.out))])
          if (!had.has(f)) rmSync(f, { force: true });
        if (before) writeFileSync(manifest, before);
      };
      room -= 1;
      appendFileSync(log, `${new Date().toISOString()} ${o.runId} ${b.post} ${b.id}\n`);
      const args = [
        "gen",
        b.post,
        `--id=${b.id}`,
        `--kind=${b.kind}`,
        `--prompt=${b.scene}`,
        `--lang=${b.lang}`,
        `--langs=${b.langs.join(",")}`,
        `--out-dir=${b.out}`,
        ...Object.entries(b.alt).map(([l, t]) => `--alt=${l}=${t}`),
        ...(b.caption ? [`--caption=${b.caption}`] : []),
        ...(b.overlays ? [`--overlays=${JSON.stringify(b.overlays)}`] : []),
      ];
      const g = await run(args, GEN_TIMEOUT_S);
      if (g.code !== 0) {
        await undo();
        say(`${b.id} not made: \`gen\` exit ${g.code}`);
        if (g.code === 75) break;
        continue;
      }
      const c = await run(["check", b.post, "--json"], 120);
      let res: { fail?: string[]; note?: string[] } = {};
      try {
        res = JSON.parse(c.stdout.trim().split("\n").at(-1) ?? "{}");
      } catch {}
      const mine = (res.fail ?? []).filter((f) => typeof f === "string" && f.startsWith(`${b.id}:`));
      const noOcr = (res.note ?? []).some((x) => typeof x === "string" && /OCR skipped/.test(x));
      if (!res.fail || mine.length || noOcr) {
        await undo();
        say(
          `${b.id} dropped: ${noOcr ? "no OCR on this host (no baked-text check)" : mine.length ? "its check failed" : "check unreadable"}`,
        );
        continue;
      }
      const a = await run(
        [
          "approve",
          b.post,
          b.id,
          "--by=runner-checks",
          "--notes=runner checks only (OCR no text, size, metadata); not looked at",
        ],
        60,
      );
      if (a.code !== 0) {
        await undo();
        say(`${b.id} dropped: approve exit ${a.code}`);
        continue;
      }
      made.push(b);
      say(`${b.id} made (${b.kind}) for ${b.post}`);
    }
    if (!made.length) return { head: null, lines };

    // only new regular image files and the posts' manifests, within size caps; anything else drops the batch
    const paths = [...new Set(made.flatMap((b) => [b.post, b.out]))];
    await git(["add", "-A", "--", ...paths], tree, ix);
    const st = await git(["diff", "--cached", "--no-renames", "--name-status", "-z", o.head], tree, ix);
    const parts = st.stdout.split("\0").filter(Boolean);
    const bad: string[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [status, file] = [parts[i] ?? "", parts[i + 1] ?? ""];
      const isManifest = made.some((b) => file === `${b.post}/images.json`);
      const named = /\/images\.json$/.test(file);
      const inside = paths.some((p) => file.startsWith(`${p}/`));
      const s = lstatSync(join(tree, file), { throwIfNoEntry: false });
      const cap = SIZE_CAP.find(([re]) => re.test(file))?.[1];
      if (
        !inside ||
        !(status === "A" || status === "M") ||
        (status === "M" && !isManifest) ||
        (named && !isManifest) ||
        !s?.isFile() ||
        !cap ||
        s.size > cap
      )
        bad.push(file);
    }
    if (st.code !== 0 || !parts.length || bad.length) {
      say(`none committed: ${bad.length} file(s) outside the expected new image files`);
      return { head: null, lines };
    }
    const msg = `autopilot(${o.jobId}): images ${made.map((b) => b.id).join(", ")} (runner-made, blog.md rule 10)`;
    const wt = await git(["write-tree"], tree, ix);
    const ci =
      wt.code === 0
        ? await git(["commit-tree", wt.stdout.trim(), "-p", o.head, "-m", msg], tree, { ...ix, ...o.ident })
        : wt;
    const sha = ci.stdout.trim();
    if (ci.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
      say("none committed: the commit failed");
      return { head: null, lines };
    }
    const moved = await git(["update-ref", o.branchRef, sha, o.head]);
    if (moved.code !== 0) {
      say("none committed: the run branch moved meanwhile");
      return { head: null, lines };
    }
    say(`committed ${made.length} image(s) at ${sha.slice(0, 12)}`);
    return { head: sha, lines };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}
