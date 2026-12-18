import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isText, walk, writeText } from "./fsx.ts";
import type { ProductInfo } from "./manifest.ts";

export type Tokens = Record<string, string>;

/** The tokens of docs/ARCHITECTURE.md section 10, derived from the product record in the manifest. */
export function tokensFor(product: ProductInfo, vendor?: string): Tokens {
  const company = product.company ?? product.id;
  const bundlePrefix = product.bundlePrefix ?? `com.${company.replaceAll("-", "")}`;
  const module = product.name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join("");
  return {
    __PRODUCT_ID__: product.id,
    // Where the Kit docs are: the vendored copy, or the pinned revision with thin vendoring (`kit.vendor: "sdk"`).
    __KIT_DOCS__: vendor === "sdk" ? "$KIT_HOME/docs" : "kit/core/docs",
    // Identifier forms: the id without hyphens (application ids, package names) and the name in PascalCase.
    __PRODUCT_IDENT__: product.id.replaceAll("-", ""),
    __PRODUCT_MODULE__: /^[A-Za-z]/.test(module) ? module : `App${module}`,
    __PRODUCT_NAME__: product.name,
    // Platform title: a company already named "... platform" keeps its name (no "Acme platform platform").
    __PLATFORM_NAME__: /\bplatform$/i.test(product.name.trim()) ? product.name.trim() : `${product.name} platform`,
    __SCOPE__: product.id,
    __DOMAIN__: product.domain ?? `${product.id}.example.com`,
    __BUNDLE_PREFIX__: bundlePrefix,
    // Production bundle id of the Apple packs: an app already on the App Store keeps its exact id (ids are
    // case-sensitive there), set with --bundle-id; otherwise the prefix plus the product id.
    __BUNDLE_ID__: product.bundleId ?? `${bundlePrefix}.${product.id}`,
    __COMPANY__: company,
  };
}

const XML_FILE = /\.(xml|plist)$/;
const xmlEscape = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Replaces tokens. Values are XML-escaped when `file` is an XML document, so a name like "Salt & Co" stays valid. */
export function applyTokens(text: string, tokens: Tokens, file = ""): string {
  const xml = XML_FILE.test(file);
  let out = text;
  for (const [token, value] of Object.entries(tokens)) out = out.replaceAll(token, xml ? xmlEscape(value) : value);
  return out;
}

/**
 * Copies a template directory, replacing tokens in text files and in file and directory names. Existing files are
 * kept (reported in `kept`) so a template never overwrites the product's own work.
 */
export function copyTemplate(
  from: string,
  to: string,
  tokens: Tokens,
  dryRun = false,
): { written: string[]; kept: string[] } {
  const written: string[] = [];
  const kept: string[] = [];
  for (const rel of walk(from)) {
    const target = applyTokens(rel, tokens);
    const dest = join(to, target);
    if (existsSync(dest)) {
      kept.push(target);
      continue;
    }
    written.push(target);
    if (dryRun) continue;
    const data = readFileSync(join(from, rel));
    writeText(dest, isText(data) ? applyTokens(data.toString("utf8"), tokens, rel) : data);
    chmodSync(dest, statSync(join(from, rel)).mode & 0o777);
  }
  return { written, kept };
}
