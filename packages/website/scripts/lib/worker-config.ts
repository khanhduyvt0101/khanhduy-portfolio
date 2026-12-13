/**
 * Turns a package's wrangler config (shared top level, `env.production`, `env.preview` = preview template) into the concrete
 * config of one deploy target. Pure, so it can be reasoned about without Cloudflare.
 */

import { hostsFor, type Target } from "@khanhduy-portfolio/util/hosts";
import { product } from "@khanhduy-portfolio/util/product";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Json = Record<string, unknown>;
export type WorkerKind = "api" | "website" | "app";

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Worker name of a kind for a target: `<id>-api`, `<id>-web`, `<id>-app`, with `-<slot>` in previews. */
export function workerName(kind: WorkerKind, target: Target): string {
  const base = `${product.id}-${kind === "website" ? "web" : kind}`;
  return target.kind === "production" ? base : `${base}-${target.slot}`;
}

/**
 * `workersDev`: the account's workers.dev subdomain. A preview then lives on
 * `https://<worker>.<subdomain>.workers.dev` with no custom domain, so it needs no DNS change (portfolio customization).
 */
export function workerConfig(base: Json, target: Target, kind: WorkerKind, release: string, workersDev?: string): Json {
  const { env, ...top } = base;
  const scope = isObject(env) && isObject(env[target.kind]) ? env[target.kind] : null;
  if (!isObject(scope)) throw new Error(`wrangler config has no env.${target.kind}`);
  const hosts = hostsFor(target);
  const config: Json = { ...top, ...scope };
  // A generated (built) config already names its bundle as `main`; the source env's `main` points at the
  // unbuilt entry and would not resolve next to the bundle.
  if (typeof top.main === "string") config.main = top.main;
  config.name = workerName(kind, target);
  // Production website: www is canonical (hostsFor), the apex is the second custom domain and redirects to www.
  const domains = [new URL(hosts[kind]).hostname];
  if (target.kind === "production" && kind === "website") domains.push(product.domain);
  const devUrl = target.kind === "preview" && workersDev ? `https://${config.name}.${workersDev}.workers.dev` : null;
  config.routes = devUrl ? [] : domains.map((pattern) => ({ pattern, custom_domain: true }));
  config.workers_dev = Boolean(devUrl);
  const vars = isObject(config.vars) ? { ...config.vars } : {};
  if ("WEBSITE_URL" in vars) vars.WEBSITE_URL = devUrl ?? hosts.website;
  if ("API_URL" in vars) vars.API_URL = hosts.api;
  if ("APP_URL" in vars) vars.APP_URL = hosts.app;
  if ("AUTH_COOKIE_PREFIX" in vars)
    vars.AUTH_COOKIE_PREFIX = target.kind === "production" ? product.id : `${product.id}-${target.slot}`;
  vars.APP_RELEASE = release;
  config.vars = vars;
  // The signed-in app is static assets only: no code reads vars (its release is in the build), so it sends none.
  if (kind === "app") delete config.vars;
  // Crons run in production and in the `staging` slot only: other previews would multiply every scheduled job.
  if (target.kind === "preview" && target.slot !== "staging") delete config.triggers;
  delete config.$schema;
  return config;
}

/**
 * The watch ingest key is not committed (public repo; portfolio customization): `wrangler.jsonc` keeps `WATCH_KEY`
 * empty and the deploy machine passes it as the `WATCH_KEY` environment variable. Only a config whose vars name a
 * `WATCH_HOST` (production) takes it; with a host and no key the deploy stops, so telemetry is never silently off.
 * Previews carry no `WATCH_HOST`, so they never get the key.
 */
export function withWatchKey(config: Json, key: string | undefined): Json {
  const vars = isObject(config.vars) ? config.vars : null;
  if (!vars?.WATCH_HOST || vars.WATCH_KEY) return config;
  if (!key)
    throw new Error(
      "WATCH_HOST is set but WATCH_KEY is empty: export WATCH_KEY (the watch ingest key of khanhduy-portfolio) before deploying",
    );
  return { ...config, vars: { ...vars, WATCH_KEY: key } };
}

/**
 * Writes the concrete config next to its source and returns where. The website is built by the Cloudflare Vite
 * plugin, which emits `build/server/wrangler.json`; its preview overrides come from the source `wrangler.jsonc`.
 */
export function writeWorkerConfig(
  dir: string,
  kind: WorkerKind,
  target: Target,
  release: string,
  workersDev?: string,
): { cwd: string; config: string; name: string; url: string } {
  const source = Bun.JSONC.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as Json;
  let base = source;
  let outDir = dir;
  if (kind === "website") {
    const generated = join(dir, "build/server/wrangler.json");
    if (!existsSync(generated)) throw new Error(`${generated} is missing: build the website first`);
    base = { ...(JSON.parse(readFileSync(generated, "utf8")) as Json), env: source.env };
    outDir = dirname(generated);
  }
  const config = withWatchKey(workerConfig(base, target, kind, release, workersDev), process.env.WATCH_KEY);
  const path = join(outDir, `wrangler.${target.kind === "production" ? "production" : target.slot}.gen.json`);
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  const vars = isObject(config.vars) ? config.vars : {};
  return {
    cwd: dir,
    config: path.slice(dir.length + 1),
    name: String(config.name),
    url: String(vars.WEBSITE_URL ?? hostsFor(target)[kind]),
  };
}
