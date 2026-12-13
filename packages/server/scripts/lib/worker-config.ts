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

export function workerConfig(base: Json, target: Target, kind: WorkerKind, release: string): Json {
  const { env, ...top } = base;
  const scope = isObject(env) && isObject(env[target.kind]) ? env[target.kind] : null;
  if (!isObject(scope)) throw new Error(`wrangler config has no env.${target.kind}`);
  const hosts = hostsFor(target);
  const config: Json = { ...top, ...scope };
  // A generated (built) config already names its bundle as `main`; the source env's `main` points at the
  // unbuilt entry and would not resolve next to the bundle.
  if (typeof top.main === "string") config.main = top.main;
  config.name = workerName(kind, target);
  const domains = [new URL(hosts[kind]).hostname];
  if (target.kind === "production" && kind === "website") domains.push(`www.${product.domain}`);
  config.routes = domains.map((pattern) => ({ pattern, custom_domain: true }));
  config.workers_dev = false;
  const vars = isObject(config.vars) ? { ...config.vars } : {};
  if ("WEBSITE_URL" in vars) vars.WEBSITE_URL = hosts.website;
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
 * Writes the concrete config next to its source and returns where. The website is built by the Cloudflare Vite
 * plugin, which emits `build/server/wrangler.json`; its preview overrides come from the source `wrangler.jsonc`.
 */
export function writeWorkerConfig(
  dir: string,
  kind: WorkerKind,
  target: Target,
  release: string,
): { cwd: string; config: string; name: string } {
  const source = Bun.JSONC.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as Json;
  let base = source;
  let outDir = dir;
  if (kind === "website") {
    const generated = join(dir, "build/server/wrangler.json");
    if (!existsSync(generated)) throw new Error(`${generated} is missing: build the website first`);
    base = { ...(JSON.parse(readFileSync(generated, "utf8")) as Json), env: source.env };
    outDir = dirname(generated);
  }
  const config = workerConfig(base, target, kind, release);
  const path = join(outDir, `wrangler.${target.kind === "production" ? "production" : target.slot}.gen.json`);
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return { cwd: dir, config: path.slice(dir.length + 1), name: String(config.name) };
}

/** D1 database name of a concrete config (binding `DB`). */
export function databaseName(dir: string, target: Target): string {
  const source = Bun.JSONC.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as Json;
  const named = isObject(source.env) ? source.env[target.kind] : null;
  const scope = isObject(named) ? named : {};
  const list = Array.isArray(scope.d1_databases) ? scope.d1_databases : [];
  const db = list.find((d): d is Json => isObject(d) && d.binding === "DB");
  if (!db || typeof db.database_name !== "string") throw new Error("wrangler.jsonc has no D1 binding named DB");
  return db.database_name;
}
