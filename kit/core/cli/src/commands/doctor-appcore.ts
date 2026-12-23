import { join } from "node:path";
import type { KitConfig } from "../../../config/src/index.ts";
import { readText } from "../fsx.ts";
import type { Manifest } from "../manifest.ts";
import type { Finding } from "./doctor.ts";

/** Platforms whose packages run a server or bot with its own configuration and data. */
const SERVER_PLATFORMS = ["web", "discord", "service", "mcp"];
const STORE_KINDS = ["d1", "sqlite", "pg"];
/** Files that show the repo keeps data: hosting configs binding a database, Drizzle configs, migration folders. */
const DATA_HINT =
  /(^|\/)(wrangler\.jsonc?|drizzle\.config\.ts|compose\.ya?ml)$|(^|\/)(drizzle|migrations)\/[^/]+\.sql$/;
const DB_BINDING = /"d1_databases"|\bpostgres(ql)?:|image:\s*["']?postgres|drizzle\.config/;

/**
 * appcore.md rule 7: `kit.config.ts` `stores` lists every data store (the backup vault reads it). Report only: a
 * repo that keeps data and declares no store, or a malformed entry, is a warning, never a failure.
 */
export function checkStores(root: string, manifest: Manifest, config: KitConfig, files: string[], findings: Finding[]) {
  if (manifest.kind === "platform") return;
  const stores = config.stores;
  if (stores === undefined) {
    const keepsData = files.some(
      (f) => DATA_HINT.test(f) && (f.endsWith(".sql") || DB_BINDING.test(readText(join(root, f)) ?? "")),
    );
    if (keepsData)
      findings.push({
        id: "stores-undeclared",
        severity: "warn",
        path: "kit.config.ts",
        message:
          "the repo keeps data but kit.config.ts declares no `stores: [{ id, kind, ref }]` (the backup vault reads it)",
      });
    return;
  }
  const seen = new Set<string>();
  for (const [i, store] of (Array.isArray(stores) ? stores : []).entries()) {
    const at = `stores[${i}]`;
    if (!store || typeof store.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(store.id))
      findings.push({
        id: "stores-invalid",
        severity: "warn",
        path: "kit.config.ts",
        message: `${at}: id is a short lowercase id`,
      });
    else if (seen.has(store.id))
      findings.push({
        id: "stores-invalid",
        severity: "warn",
        path: "kit.config.ts",
        message: `${at}: id "${store.id}" twice`,
      });
    else seen.add(store.id);
    if (!STORE_KINDS.includes(store?.kind))
      findings.push({
        id: "stores-invalid",
        severity: "warn",
        path: "kit.config.ts",
        message: `${at}: kind is d1, sqlite or pg`,
      });
    if (typeof store?.ref !== "string" || store.ref.trim() === "" || /:\/\/|password=/i.test(store.ref))
      findings.push({
        id: "stores-invalid",
        severity: "warn",
        path: "kit.config.ts",
        message: `${at}: ref is the database name or file path, never a connection string`,
      });
  }
}

/**
 * appcore.md rule 16: every server package parses its configuration with a schema at start (`env.ts`, zod, fail
 * closed). Report only: a product with a server platform and no schema file is a warning.
 */
export function checkEnvSchema(root: string, manifest: Manifest, files: string[], findings: Finding[]) {
  if (manifest.kind === "platform") return;
  // a website-only web product (`--packages website`) has no server package
  const websiteOnly = (p: string) =>
    p === "web" && !manifest.platforms[p]?.paths.server && manifest.platforms[p]?.paths.website;
  const server = (p: string) => SERVER_PLATFORMS.includes(p) && !websiteOnly(p);
  if (!Object.keys(manifest.platforms).some(server)) return;
  const candidates = files.filter((f) => /(^|\/)(lib|src)\/(env|config)\.ts$/.test(f) && !f.startsWith("kit/"));
  const hasSchema = candidates.some((f) => {
    const text = readText(join(root, f)) ?? "";
    return /from\s+["']zod(\/[a-z0-9]+)?["']/.test(text) && /\bz\s*\.\s*object\(/.test(text);
  });
  if (!hasSchema)
    findings.push({
      id: "env-schema-missing",
      severity: "warn",
      message:
        "no server package parses its configuration with a schema at start (`lib/env.ts` or `src/env.ts`, zod, fail closed)",
    });
}
