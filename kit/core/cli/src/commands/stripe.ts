import { closeSync, existsSync, fstatSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { bool, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { findRoot } from "../manifest.ts";
import { EXIT, fail, KitError, ok, type Result } from "../result.ts";

/**
 * `kit stripe catalog plan|apply` (standard appcore.md "Billing", skill kit-billing): the product's catalogue spec
 * (`stripe-catalog.ts`, exporting `catalog` = a spec or `(mode) => spec`) diffed against its Stripe account, and
 * applied idempotently. The rules live in kit/core/billing (`catalog.ts`); this file reads the spec, the key and
 * reports. The key comes from STRIPE_SECRET_KEY only (run under the secrets tool), never argv.
 */
const DEFAULT_SPEC = "stripe-catalog.ts";

// Products vendor kit/core/billing beside kit/core/cli (in the kit, the host/billing shim forwards to core/billing).
const billing = async () => {
  try {
    return await import("../../../billing/src/index.ts");
  } catch {
    throw new KitError("kit/core/billing is not installed: kit add modules billing", EXIT.internal);
  }
};
type Billing = Awaited<ReturnType<typeof billing>>;
type Spec = import("../../../billing/src/catalog.ts").CatalogSpec;

async function loadSpec(root: string, file: string, mode: "live" | "test"): Promise<Spec> {
  const path = isAbsolute(file) ? file : join(root, file);
  if (!existsSync(path))
    throw new KitError(`no catalogue spec at ${file} (export \`catalog\` from it, or pass --spec)`, EXIT.checks);
  const mod = (await import(pathToFileURL(path).href)) as { catalog?: unknown; default?: unknown };
  const exported = mod.catalog ?? mod.default;
  const spec = typeof exported === "function" ? await (exported as (m: string) => unknown)(mode) : exported;
  const s = spec as Partial<Spec> | undefined;
  if (!s || typeof s.tagKey !== "string" || !Array.isArray(s.products))
    throw new KitError(`${file}: \`catalog\` must be a catalogue spec (tagKey, products)`, EXIT.checks);
  return s as Spec;
}

export async function stripe(ctx: Ctx): Promise<Result> {
  const [what, action = ""] = ctx.args.positionals;
  if (what !== "catalog" || !["plan", "apply"].includes(action))
    throw new KitError("usage: kit stripe catalog plan|apply (kit stripe --help)", EXIT.internal);
  if (ctx.offline) throw new KitError("kit stripe catalog reads the Stripe account: not with --offline", EXIT.internal);
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key)
    return fail("STRIPE_SECRET_KEY is not set (run under the secrets tool, never pass a key as argument)", EXIT.human);
  const b: Billing = await billing();
  const keyMode = b.keyMode(key);
  const wanted = str(ctx.args, "mode");
  if (keyMode === "unknown") return fail("STRIPE_SECRET_KEY is not a secret or restricted key", EXIT.human);
  if (wanted && wanted !== keyMode)
    return fail(`--mode ${wanted} but STRIPE_SECRET_KEY is a ${keyMode} key`, EXIT.checks, { keyMode });
  const mode = keyMode;
  const root = findRoot(ctx.args, false);
  const spec = await loadSpec(root, str(ctx.args, "spec") ?? DEFAULT_SPEC, mode);
  const apiVersion = str(ctx.args, "api-version") ?? spec.webhook?.apiVersion;
  if (!apiVersion) return fail("pin the API version: spec.webhook.apiVersion or --api-version", EXIT.checks);
  const client = b.stripeClient({ key, apiVersion });
  const state = await b.readCatalogState(client, spec);
  const plan = b.planCatalog(spec, state, mode);
  const lines = plan.actions.map(b.describeAction);
  const data = { mode, changes: lines, warnings: plan.warnings, prices: plan.prices };
  if (action === "plan" || ctx.dryRun) {
    const text = [
      lines.length ? `${lines.length} change(s) on ${mode}:` : `${mode} catalogue matches the spec: 0 changes`,
      ...lines.map((l) => `  ${l}`),
      ...plan.warnings.map((w) => `warning: ${w}`),
    ].join("\n");
    if (lines.length && bool(ctx.args, "check")) return fail(text, EXIT.checks, data, ["kit stripe catalog apply"]);
    return ok(data, text, lines.length ? [`kit stripe catalog apply${mode === "live" ? " --yes" : ""}`] : []);
  }
  if (!lines.length) return ok(data, `${mode} catalogue matches the spec: nothing to apply`);
  if (mode === "live" && !ctx.yes)
    return fail(
      `live: ${lines.length} change(s) to the live catalogue; re-run with --yes once approved`,
      EXIT.confirm,
      data,
    );
  const secretOut = str(ctx.args, "webhook-secret-out");
  const out = str(ctx.args, "out");
  // The signing secret exists only in Stripe's create answer: a fresh regular file, 0600, created before the call.
  let secretFd: number | null = null;
  if (secretOut) {
    if (out && resolve(out) === resolve(secretOut))
      return fail("--webhook-secret-out and --out must differ", EXIT.checks);
    try {
      secretFd = openSync(secretOut, "wx", 0o600);
    } catch {
      return fail(
        `--webhook-secret-out ${secretOut}: must be a new file (it exists or cannot be created)`,
        EXIT.checks,
      );
    }
    if (!fstatSync(secretFd).isFile()) {
      closeSync(secretFd);
      return fail(`--webhook-secret-out ${secretOut}: not a regular file`, EXIT.checks);
    }
  }
  let wroteSecret = false;
  let result: Awaited<ReturnType<Billing["applyCatalog"]>>;
  try {
    result = await b.applyCatalog(client, spec, state, plan, {
      onWebhookSecret:
        secretFd === null
          ? undefined
          : (secret) => {
              writeSync(secretFd as number, secret);
              wroteSecret = true;
            },
    });
  } finally {
    if (secretFd !== null) closeSync(secretFd);
    if (secretOut && !wroteSecret) rmSync(secretOut, { force: true });
  }
  const summary = { mode, prices: result.prices, portal: result.portal, webhookEndpoint: result.webhookEndpoint };
  if (out) writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
  return ok(
    { ...data, applied: result.done, ...summary },
    [
      `applied on ${mode}:`,
      ...result.done.map((l) => `  ${l}`),
      ...(wroteSecret
        ? [`webhook signing secret written to ${secretOut} (mode 600): store it, then delete the file`]
        : []),
    ].join("\n"),
  );
}
