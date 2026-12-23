#!/usr/bin/env bun
/**
 * Timer lint (TARGET: every timer through `watch cron run`): each systemd `.timer` in a repo must start a service that
 * reports its runs, so a missed, failed or too-long run alerts. A service passes when one of its `ExecStart=` lines
 * runs `watch cron run` (directly or through a rendered wrap placeholder such as `{wrap}` / `@@wrap@@`), when it sets
 * `OnFailure=`, or when it carries the line `# timer-lint: reports itself (<why>)` for a script that already sends
 * its own check-in. A timer whose service is not in the repo is named too (the unit comes from elsewhere: say so with
 * the same comment in the timer).
 *
 *   bun kit/core/gates/src/timer-lint.ts [DIR ...]    exit 0 clean, 1 findings (one line each), 2 usage
 *   (the kit itself: bun host/gates/src/timer-lint.ts)
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { Glob } from "bun";

const REPORTS =
  /(\bwatch|@@[a-z_.]*bin@@|\{[a-z_.]*bin\})\s+cron\s+run\b|@@[a-z_.]*wrap[a-z_.]*@@|\{[a-z_.]*wrap[a-z_.]*\}/i;
const WAIVER = /^#\s*timer-lint:\s*reports itself\s*\(.+\)/m;
const SKIP = /(^|\/)(node_modules|\.git|dist|vendor)(\/|$)/;

export interface Finding {
  timer: string;
  message: string;
}

/** The unit a timer starts: its `Unit=`, else the same name with `.service` (template suffixes kept). */
export function serviceOf(timerText: string, timerName: string): string {
  const unit = /^\s*Unit\s*=\s*(\S+)/m.exec(timerText)?.[1];
  if (unit) return unit;
  return timerName.replace(/\.timer(\.tmpl)?$/, ".service");
}

function findUnit(dir: string, root: string, name: string): string | null {
  for (const cand of [name, `${name}.tmpl`, name.replace(/@[^.]+\.service$/, "@.service")]) {
    const here = join(dir, cand);
    if (existsSync(here)) return here;
  }
  // the service may sit in another directory of the same repo (rendered units next to their installer)
  for (const rel of new Glob(`**/${name.replace(/@[^.]+\.service$/, "@.service")}{,.tmpl}`).scanSync({ cwd: root }))
    if (!SKIP.test(rel)) return join(root, rel);
  return null;
}

/**
 * A timer that fires at a fixed hour must name the zone its service's `watch cron run --schedule` uses (`--tz`,
 * default UTC): `OnCalendar=*-*-* 05:40:00` runs in the host's local zone, so on a non-UTC host every run lands an
 * hour (or more) off the expected slot and Watch reports the monitor missed although the job ran.
 */
export function zoneMismatch(timerText: string, execs: string[]): string | null {
  const exec = execs.find((l) => /--schedule\s/.test(l));
  if (!exec) return null;
  const cron = /--schedule\s+(?:'([^']*)'|"([^"]*)"|(\S+))/.exec(exec);
  const expr = (cron?.[1] ?? cron?.[2] ?? cron?.[3] ?? "").trim().split(/\s+/);
  if (expr.length < 5 || !/^[0-9]/.test(expr[1] ?? "")) return null; // every hour / @daily-style: no wall-clock hour
  const tz = /--tz\s+(\S+)/.exec(exec)?.[1]?.replace(/^['"]|['"]$/g, "") ?? "UTC";
  for (const m of timerText.matchAll(/^\s*OnCalendar\s*=\s*(.+?)\s*$/gm)) {
    const cal = m[1] ?? "";
    if (!/\b[0-9][0-9,.]*:[0-9]{2}(:[0-9]{2})?\b/.test(cal)) continue; // hourly/daily/*:50: zone-free
    const words = cal.split(/\s+/);
    const last = words[words.length - 1] ?? "";
    if (words.length < 2 || /[0-9*]/.test(last) || last !== tz)
      return `OnCalendar=${cal} fires in ${words.length >= 2 && !/[0-9*]/.test(last) ? last : "the host's local zone"}, its service's --schedule is in ${tz}: name ${tz} on the OnCalendar line`;
  }
  return null;
}

export function lintTimers(root: string): Finding[] {
  const out: Finding[] = [];
  for (const rel of new Glob("**/*.timer{,.tmpl}").scanSync({ cwd: root, dot: false })) {
    if (SKIP.test(rel)) continue;
    const path = join(root, rel);
    if (!statSync(path).isFile()) continue;
    const text = readFileSync(path, "utf8");
    if (WAIVER.test(text)) continue;
    const name = basename(rel).replace(/\.tmpl$/, "");
    const service = serviceOf(text, name);
    const file = findUnit(dirname(path), root, service);
    if (!file) {
      out.push({ timer: rel, message: `starts ${service}, which is not in this repo` });
      continue;
    }
    const unit = readFileSync(file, "utf8");
    if (WAIVER.test(unit) || /^\s*OnFailure\s*=/m.test(unit)) continue;
    const execs = unit.split("\n").filter((l) => /^\s*ExecStart\s*=/.test(l));
    const zone = zoneMismatch(text, execs);
    if (zone) out.push({ timer: rel, message: zone });
    if (execs.some((l) => REPORTS.test(l))) continue;
    out.push({
      timer: rel,
      message: `${relative(root, file)} runs without \`watch cron run\` (or OnFailure=, or "# timer-lint: reports itself (<why>)")`,
    });
  }
  return out.sort((a, b) => a.timer.localeCompare(b.timer));
}

if (import.meta.main) {
  const dirs = process.argv.slice(2);
  if (dirs.some((d) => d.startsWith("-"))) {
    console.error("usage: timer-lint.ts [DIR ...]");
    process.exit(2);
  }
  let n = 0;
  for (const dir of dirs.length ? dirs : ["."])
    for (const f of lintTimers(dir)) {
      console.log(`${join(dir, f.timer)}: ${f.message}`);
      n++;
    }
  process.exit(n ? 1 : 0);
}
