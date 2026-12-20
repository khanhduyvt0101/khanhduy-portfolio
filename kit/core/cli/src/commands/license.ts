import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Args, bool, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { readText, writeText } from "../fsx.ts";
import { selfKitRoot } from "../kitsource.ts";
import { kitPath } from "../lanes.ts";
import { checkLicense, LICENSE_EXIT, type LicenseConfig, licenseFailure, licenseFor, licenseOk } from "../license.ts";
import { extractBlocks, replaceBlock } from "../managed.ts";
import { EXIT, fail, KitError, ok, type Result } from "../result.ts";

/** `--dir`, else the nearest ancestor that is a repo under the kit or a kit checkout, else this CLI's own kit. */
function licenseRoot(args: Args): string {
  const explicit = str(args, "dir");
  if (explicit) return resolve(explicit);
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".kit", "manifest.json")) || existsSync(join(dir, "kit.json"))) return dir;
    if (dir === dirname(dir)) break;
  }
  return selfKitRoot() ?? process.cwd();
}

/** The directory a command acts on for the licence, and the licence configuration that applies there. */
export function licenseAt(args: Args): { root: string; config: LicenseConfig | null } {
  const root = licenseRoot(args);
  const self = selfKitRoot();
  // A kit checkout answers for itself; only a directory that is no kit (a product without the key) falls back to
  // the licence configuration of the kit this CLI runs from.
  const own = existsSync(join(root, "kit.json"));
  return { root, config: licenseFor(root) ?? (self && !own ? licenseFor(self) : null) };
}

const BLOCK = "license";
// The notice is only generated for kits that opt into a licence. This is guidance, not a licence result.
const CONTAINED_NOTICE =
  "**Contained runs.** Before starting the run, the operator must get a valid result from the licence check on the trusted runner host. " +
  "Inside the sandbox, do not repeat the check or copy in the key or its cache. If the host check has not been confirmed, stop and report that it is required.";
const SKILLS = ["kit-bootstrap", "kit-update", "kit-adopt", "kit-add-platform", "kit-autopilot-setup", "idea-research"];
/** Where a configured kit checkout carries the notice: what agents and people read first, and every entry skill (flat paths, lanes.ts kitPath). */
export const NOTICE_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
  ...SKILLS.map((name) => `skills/${name}/SKILL.md`),
  "core/autopilot/prompts/_shared.md",
];

/** `text` with the notice block holding `body`: rewritten in place, else inserted under the title (or at the top). */
export function withNotice(text: string, body: string[]): string {
  const replaced = replaceBlock(text, BLOCK, body);
  if (replaced !== null) return replaced;
  const lines = text.split("\n");
  let at = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) at = end + 1;
  }
  let title = at;
  while (lines[title] === "") title++;
  if (lines[title]?.startsWith("# ")) at = title + 1;
  return [
    ...lines.slice(0, at),
    ...(at > 0 ? [""] : []),
    `<!-- kit:begin ${BLOCK} -->`,
    ...body,
    `<!-- kit:end ${BLOCK} -->`,
    ...(lines[at] === "" ? [] : [""]),
    ...lines.slice(at),
  ].join("\n");
}

type Place = { file: string; state: "ok" | "written" | "stale" | "absent" };

/** Checks (and with `write`, writes) the notice block of every place in a kit checkout. */
export function syncNotices(root: string, config: LicenseConfig, write: boolean): Place[] {
  const notice = config.notice.split("\n");
  return NOTICE_FILES.map((flat): Place => {
    // named and written where it sits in this checkout (lanes.ts)
    const file = kitPath(root, flat);
    const text = readText(join(root, file));
    if (text === null) return { file, state: "absent" };
    const first = `${file.startsWith("skills/") ? "**Step 0.** " : ""}${notice[0] ?? ""}`;
    const body = [first, ...notice.slice(1), "", CONTAINED_NOTICE];
    if (extractBlocks(text).get(BLOCK)?.join("\n") === body.join("\n")) return { file, state: "ok" };
    if (write) writeText(join(root, file), withNotice(text, body));
    return { file, state: write ? "written" : "stale" };
  });
}

/** `kit license check | notice [--write]`. Without a licence configuration both do nothing and exit 0. */
export async function license(ctx: Ctx): Promise<Result> {
  const sub = ctx.args.positionals[0];
  if (sub !== "check" && sub !== "notice") throw new KitError("usage: kit license check | notice [--write]");
  const { root, config } = licenseAt(ctx.args);
  if (!config) return ok({ required: false, state: "not-required" }, "no licence required");

  if (sub === "notice") {
    if (!existsSync(join(root, "kit.json")))
      throw new KitError(`${root} is not a kit checkout: the notice blocks are written there and copied from it`);
    const write = bool(ctx.args, "write") && !ctx.dryRun;
    const places = syncNotices(root, config, write);
    const count = (state: Place["state"]) => places.filter((place) => place.state === state).length;
    const data = { required: true, places, present: count("ok") + count("written") };
    const open = places.filter((place) => place.state === "stale" || place.state === "absent");
    if (open.length === 0) return ok(data, `licence notice in ${data.present} places (${count("written")} written)`);
    return fail(
      `the licence notice is missing or out of date in ${open.map((place) => place.file).join(", ")}`,
      EXIT.checks,
      data,
      ["kit license notice --write --json"],
    );
  }

  const result = await checkLicense(root, config, { offline: ctx.offline });
  const data = { required: true, ...result, purchaseUrl: config.purchaseUrl };
  if (licenseOk(result))
    return ok(
      data,
      `licence valid${result.order ? ` (order ${result.order})` : ""}, checked ${result.checkedAt} (${result.source})`,
    );
  return fail(
    result.reason,
    LICENSE_EXIT[result.state as keyof typeof LICENSE_EXIT],
    { ...data, notice: config.notice },
    [],
    licenseFailure(result, config),
  );
}
