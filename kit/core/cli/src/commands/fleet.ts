import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import fleetSchema from "../../schemas/fleet.schema.json" with { type: "json" };
import { str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { tryReadJson } from "../fsx.ts";
import { drift, MANIFEST_PATH, type Manifest, manifestErrors } from "../manifest.ts";
import { actionRequired, EXIT, fail, KitError, ok, type Result } from "../result.ts";
import { type Schema, validate } from "../validate.ts";

/** The one production interface a product offers to other products (`docs/standards/environments.md`). */
export interface FleetProvides {
  kind: "mcp" | "cli" | "http";
  entry: string;
  identity?: string;
  credential: string;
}

export interface FleetProduct {
  id: string;
  name: string;
  repo: string;
  platforms: string[];
  provides?: FleetProvides;
  uses?: string[];
}

export interface Fleet {
  company: string;
  products: FleetProduct[];
}

/** What the schema cannot say: every `uses` id is another product of the fleet that declares `provides`. */
export function fleetProblems(fleet: Fleet): string[] {
  const byId = new Map(fleet.products.map((product) => [product.id, product]));
  return fleet.products.flatMap((product) =>
    (product.uses ?? []).flatMap((id) => {
      if (id === product.id) return [`${product.id}: uses itself`];
      const provider = byId.get(id);
      if (!provider) return [`${product.id}: uses "${id}", which is not in the fleet`];
      return provider.provides ? [] : [`${product.id}: uses "${id}", which declares no \`provides\` entry`];
    }),
  );
}

interface Target {
  product: FleetProduct;
  dir: string;
  present: boolean;
}

/**
 * `--checkouts <file>`: where each product's checkout is when they do not share one `--root` (products spread over
 * several directories on an agent host). The host runner config (`infra/host-runner/<host>.json`,
 * `products.<id>.repo`) has this shape, so a platform passes it as is.
 */
function loadCheckouts(file: string | undefined): Record<string, string> {
  if (!file) return {};
  const raw = tryReadJson<{ products?: Record<string, { repo?: string }> }>(resolve(file));
  if (!raw?.products) throw new KitError(`cannot read products.<id>.repo from ${file}`);
  return Object.fromEntries(
    Object.entries(raw.products).flatMap(([id, p]) => (typeof p?.repo === "string" ? [[id, resolve(p.repo)]] : [])),
  );
}

function loadFleet(ctx: Ctx): { fleet: Fleet; targets: Target[]; platform: string } {
  const file = resolve(str(ctx.args, "fleet") ?? join(str(ctx.args, "dir") ?? ".", "fleet.json"));
  const fleet = tryReadJson<Fleet>(file);
  if (!fleet) throw new KitError(`cannot read ${file}; pass --fleet <fleet.json>`);
  const errors = validate(fleet, fleetSchema as Schema);
  errors.push(...(errors.length ? [] : fleetProblems(fleet)));
  if (errors.length) throw new KitError(`fleet.json is invalid: ${errors[0]}`, EXIT.checks, { errors });
  const root = resolve(str(ctx.args, "root") ?? join(dirname(file), ".."));
  const checkouts = loadCheckouts(str(ctx.args, "checkouts"));
  const only = (str(ctx.args, "only") ?? "").split(",").filter(Boolean);
  const targets = fleet.products
    .filter((product) => only.length === 0 || only.includes(product.id))
    .map((product) => {
      const repoName = (product.repo.split("/").pop() ?? product.id).replace(/\.git$/, "");
      const dir =
        [checkouts[product.id], join(root, product.id), join(root, repoName)].find((d) => d && existsSync(d)) ??
        join(root, product.id);
      return { product, dir, present: existsSync(join(dir, MANIFEST_PATH)) };
    });
  return { fleet, targets, platform: dirname(file) };
}

function status(fleet: Fleet, targets: Target[]): Result {
  const versions: Record<string, number> = {};
  const products = targets.map(({ product, dir, present }) => {
    const manifest = present ? tryReadJson<Manifest>(join(dir, MANIFEST_PATH)) : null;
    if (!manifest || manifestErrors(manifest).length)
      return {
        id: product.id,
        present: false,
        reason: present ? "manifest is invalid" : `no checkout with a manifest at ${dir}`,
      };
    const modules = Object.values(drift(dir, manifest));
    versions[manifest.kit.version] = (versions[manifest.kit.version] ?? 0) + 1;
    const installed = Object.keys(manifest.platforms).sort();
    return {
      id: product.id,
      present: true,
      kit: manifest.kit.version,
      idMatches: manifest.product.id === product.id,
      platforms: installed,
      platformsMatchFleet: JSON.stringify(installed) === JSON.stringify([...product.platforms].sort()),
      customized: modules.reduce((sum, m) => sum + m.customized.length, 0),
      deleted: modules.reduce((sum, m) => sum + m.deleted.length, 0),
      updatePending: existsSync(join(dir, ".kit", "update-pending.json")),
    };
  });
  const missing = products.filter((p) => !p.present).map((p) => p.id);
  const data = { company: fleet.company, products, summary: { total: products.length, missing, versions } };
  const line = `fleet ${fleet.company}: ${products.length} products, ${missing.length} without a checkout, kit versions ${
    Object.entries(versions)
      .map(([v, n]) => `${v} x${n}`)
      .join(", ") || "none"
  }`;
  return missing.length
    ? actionRequired(`no checkout for: ${missing.join(", ")}`, data, [], EXIT.ok, line)
    : ok(data, line);
}

interface Outcome {
  id: string;
  code: number;
  status: string;
  reason: string;
  data?: unknown;
  next?: string[];
}

async function runOne(target: Target, command: string[], platform: string): Promise<Outcome> {
  const { product, dir } = target;
  if (!target.present)
    return { id: product.id, code: EXIT.internal, status: "error", reason: `no checkout with a manifest at ${dir}` };
  const own = join(dir, "kit", "core", "cli", "src", "main.ts");
  const main = existsSync(own) ? own : resolve(import.meta.dir, "..", "main.ts");
  const child = Bun.spawn(["bun", main, ...command, "--json", "--dir", dir], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    // The platform checkout this fleet.json lives in: `kit update` reads the company AGENTS block from it.
    env: { ...process.env, KIT_PLATFORM: platform },
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  try {
    const parsed = JSON.parse(output.trim().split("\n").pop() ?? "") as Omit<Outcome, "id" | "code">;
    return { id: product.id, code, status: parsed.status, reason: parsed.reason, data: parsed.data, next: parsed.next };
  } catch {
    return { id: product.id, code: code || EXIT.internal, status: "error", reason: `no JSON output (exit ${code})` };
  }
}

async function runAll(ctx: Ctx, fleet: Fleet, targets: Target[], command: string[], platform: string): Promise<Result> {
  if (command.length === 0)
    throw new KitError("usage: kit fleet run --fleet <fleet.json> --root <dir> -- <kit command>");
  const queue = [...targets];
  const outcomes: Outcome[] = [];
  const worker = async () => {
    for (let target = queue.shift(); target; target = queue.shift())
      outcomes.push(await runOne(target, command, platform));
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(str(ctx.args, "jobs") ?? 4)) }, worker));
  outcomes.sort((a, b) => a.id.localeCompare(b.id));
  const by = (statusName: string) => outcomes.filter((o) => o.status === statusName).map((o) => o.id);
  const data = {
    company: fleet.company,
    command: `kit ${command.join(" ")}`,
    products: outcomes,
    summary: { ok: by("ok"), actionRequired: by("action_required"), error: by("error") },
  };
  const line = `fleet ${command.join(" ")}: ${by("ok").length} ok, ${by("action_required").length} need action, ${by("error").length} failed`;
  if (by("error").length) return fail(`failed in: ${by("error").join(", ")}`, EXIT.checks, data, [], line);
  if (by("action_required").length)
    return actionRequired(`action needed in: ${by("action_required").join(", ")}`, data, [], EXIT.ok, line);
  return ok(data, line);
}

/** `kit fleet status|update|run`: the same command across every product checkout under `--root`. */
export async function fleet(ctx: Ctx): Promise<Result> {
  const action = ctx.args.positionals[0];
  const { fleet: catalogue, targets, platform } = loadFleet(ctx);
  if (action === "status") return status(catalogue, targets);
  if (action === "run") return runAll(ctx, catalogue, targets, ctx.args.rest, platform);
  if (action === "update") {
    const command = [
      "update",
      ctx.dryRun ? "--plan" : "--apply-pristine",
      ...(ctx.yes ? ["--yes"] : []),
      ...(ctx.offline ? ["--offline"] : []),
      ...(str(ctx.args, "to") ? ["--to", str(ctx.args, "to") ?? ""] : []),
    ];
    return runAll(ctx, catalogue, targets, command, platform);
  }
  throw new KitError("usage: kit fleet status|update|run --fleet <fleet.json> --root <dir> [--checkouts <file>]");
}
