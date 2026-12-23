#!/usr/bin/env bun
/**
 * Does a client app (desktop or store app) have a change of its own since its last release?
 *
 *   bun kit/core/rollout/app-change-cli.ts --from <rev> [--to <rev>] --match <regexp> [--except <regexp>] [--json]
 *
 * `--from` is the commit the live app was built from, `--match` the app's inputs as the release plan names them
 * (repo-relative paths; it may include `.kit/pin`), `--except` paths that never reach the app (its release scripts).
 * Prints one line (`app|kit-only|none|unknown: ...`, or JSON) and exits:
 *   0  app       an input of the app's own code changed (or `unknown`: the base is not a known ancestor): release it
 *   10 kit-only  only Kit sync paths (`.kit/`, `kit/`) among the inputs changed: defer the app to its next own change
 *                (that release carries the Kit moves); a forced release (`--only <app>`) still ships it with notes
 *   11 none      no app input changed
 *   2  usage
 * Why: a nightly Kit sync moves `.kit/pin`; a plan that counts it as an app change leaves the app pending without
 * release notes, and the next release of ANY part (a website bugfix) stops at the notes preflight.
 */
import { appChange, gitChangedFiles } from "./src/changes.ts";

const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const usage =
  "usage: app-change-cli.ts --from <rev> [--to <rev>] --match <regexp> [--except <regexp>] [--json] [--cwd <dir>]";
const from = option("from");
const match = option("match");
if (!from || !match || argv.includes("--help")) {
  console.error(usage);
  process.exit(2);
}
let re: RegExp;
let except: RegExp | undefined;
try {
  re = new RegExp(match);
  const e = option("except");
  except = e ? new RegExp(e) : undefined;
} catch (error) {
  console.error(`${usage}\n${String(error)}`);
  process.exit(2);
}
const to = option("to") ?? "HEAD";
const result = appChange(gitChangedFiles(from, to, option("cwd")), re, except);
const short = (s: string) => s.slice(0, 12);
if (argv.includes("--json")) console.log(JSON.stringify({ from, to, ...result }));
else
  console.log(
    result.state === "app"
      ? `app: ${result.app.length} own input(s) changed since ${short(from)} (${result.app[0]})`
      : result.state === "kit-only"
        ? `kit-only: only Kit sync paths changed since ${short(from)} (${result.kit.join(", ")}); defer to the next app change`
        : result.state === "none"
          ? `none: no app input changed since ${short(from)}`
          : `unknown: ${short(from)} is not a known ancestor of ${short(to)}; release to be safe`,
  );
process.exit(result.state === "kit-only" ? 10 : result.state === "none" ? 11 : 0);
