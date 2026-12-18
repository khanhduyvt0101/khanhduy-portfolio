import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Where things live in a kit checkout (docs/ARCHITECTURE.md "Lanes"). The kit keeps its code in lanes: `core/` (the
 * SDKs products import), `host/` (runner, CLI, gates, rollout, host tools, repo templates), `services/`, `packs/`, and
 * one flat `notes/`. Older kits had every module in `core/`, packs in `platforms/`, templates at the root and notes in
 * `releases/<version>/notes/`: every reader here takes both, so this CLI updates from and to either layout.
 *
 * Products (and service installs) keep every module flat at `kit/core/<id>`, whatever its lane: code imports across
 * lanes with those flat paths, and directories holding SHIM_FILE bridge them inside the kit. A shim is never a module.
 */
export const MODULE_LANES = ["core", "host"] as const;

/**
 * Thin vendoring (`kit.vendor: "sdk"` in `.kit/manifest.json`): these modules are not copied into the product; the
 * product's pinned revision on the host provides them (`kit-release`; files run through `kit/core/config/bin/kit.ts`,
 * docs and skills under `$KIT_HOME`). Their manifest entry stays, with no files. `rollout` and `gates` stay
 * vendored: product deploy code runs the rollout CLIs, which import the gates' pin guard.
 */
export const LINKED_MODULES = ["autopilot", "cli", "docs", "skills"] as const;
export const isLinked = (vendor: string | undefined, id: string): boolean =>
  vendor === "sdk" && (LINKED_MODULES as readonly string[]).includes(id);

/** Marks a kit directory that only bridges flat import paths or old entry paths (never installed, never a module). */
export const SHIM_FILE = "SHIM.md";

export const isShim = (dir: string): boolean => existsSync(join(dir, SHIM_FILE));

/** The kit directory (relative) of module `id` (`watch/js` -> `core/watch/js`): its lane's real directory. */
export function moduleSource(kitRoot: string, id: string): string {
  const [top = id, ...rest] = id.split("/");
  for (const lane of MODULE_LANES) {
    const dir = join(kitRoot, lane, top);
    if (existsSync(dir) && !isShim(dir)) return [lane, top, ...rest].join("/");
  }
  return ["core", top, ...rest].join("/");
}

/**
 * A kit path written in the flat layout (`core/<id>/...`, as products and service installs have it) as it sits in
 * this checkout: `host/<id>/...` when the module lives in the host lane.
 */
export function kitPath(kitRoot: string, flat: string): string {
  const m = /^core\/([^/]+)(\/.*)?$/.exec(flat);
  if (!m?.[1]) return flat;
  return `${moduleSource(kitRoot, m[1]).split("/").slice(0, 2).join("/")}${m[2] ?? ""}`;
}

/** The platform packs directory: `packs/` (older kits: `platforms/`). */
export const packsDir = (kitRoot: string): string =>
  join(kitRoot, existsSync(join(kitRoot, "packs")) || !existsSync(join(kitRoot, "platforms")) ? "packs" : "platforms");

/** The repo templates directory: `host/templates/` (older kits: `templates/`). */
export const templatesDir = (kitRoot: string): string =>
  existsSync(join(kitRoot, "host", "templates")) ? join(kitRoot, "host", "templates") : join(kitRoot, "templates");
