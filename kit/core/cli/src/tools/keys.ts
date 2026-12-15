/**
 * Included tool keys, an edition extension point that is off unless configured: `includedToolKeys` in a kit
 * checkout's `kit.json`, copied to `kit.includedToolKeys` of `.kit/manifest.json` in every repo made from that kit.
 * When set, `kit tools add <name>` without `--key` and without the tool's environment variable asks that server for
 * the tool's key that came with the kit licence, so a buyer never has to find it in a mail.
 *
 * Wire contract (the receiving server implements it):
 * - `POST <url>` with the kit licence key from env `KIT_LICENSE_KEY` in header `x-license-key`, JSON body
 *   `{ tool }` -> 200 `{ tools: [{ id, key }] }`: every tool the licence includes; `key` is null while the tool's
 *   maker is still issuing it. 401/403/404 = the kit licence key is not valid; 429 or 5xx = try later.
 * - The answer is used once in memory: the key is never printed, logged or written. Only where it came from is
 *   recorded (`keySourceFile`), so `kit tools doctor` can say so.
 *
 * Where the kit licence key may go: `url` must be https and share its origin with the `validateUrl` of the kit
 * licence configuration in force (the server `kit license check` already sends the key to); redirects are refused,
 * never followed. A key server on another origin (a private one) is used only when the user lists that origin in
 * `trustedKeyServersFile` (`~/.config/kit/tools.json`, `{ "keyServers": ["https://keys.example.com"] }`): a setting
 * of the user, never of a project.
 */
import { isAbsolute, join } from "node:path";
import { tryReadJson, writeText } from "../fsx.ts";
import { LICENSE_KEY_ENV } from "../license.ts";
import { KitError } from "../result.ts";
import type { ToolDeps } from "./lib.ts";

export interface IncludedToolKeysConfig {
  url: string;
}

/** The key server to ask, with the licence server its origin must match. */
export interface KeyServer extends IncludedToolKeysConfig {
  /** `validateUrl` of the kit licence configuration in force, or null when there is none. */
  licenceUrl: string | null;
}

const TIMEOUT_MS = 15_000;

export function includedToolKeysProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return ["includedToolKeys must be an object"];
  let url: URL | null = null;
  try {
    const raw = (value as Record<string, unknown>).url;
    url = typeof raw === "string" ? new URL(raw) : null;
  } catch {}
  return url && /^https?:$/.test(url.protocol) ? [] : ["includedToolKeys.url must be an http(s) URL"];
}

function validated(value: unknown, where: string): IncludedToolKeysConfig | null {
  if (value === undefined || value === null) return null;
  const problems = includedToolKeysProblems(value);
  if (problems.length) throw new KitError(`${where}: ${problems[0]}`, 1, { problems });
  return { url: (value as IncludedToolKeysConfig).url };
}

/** `includedToolKeys` of a kit checkout's `kit.json`, or null (the default: off). */
export function kitIncludedToolKeys(kitRoot: string): IncludedToolKeysConfig | null {
  return validated(
    tryReadJson<{ includedToolKeys?: unknown }>(join(kitRoot, "kit.json"))?.includedToolKeys,
    "kit.json",
  );
}

/** The configuration that applies to `root`: its manifest's `kit.includedToolKeys`, else its own `kit.json`. */
export function includedToolKeysFor(root: string): IncludedToolKeysConfig | null {
  const manifest = tryReadJson<{ kit?: { includedToolKeys?: unknown } }>(join(root, ".kit", "manifest.json"));
  return (
    validated(manifest?.kit?.includedToolKeys, ".kit/manifest.json kit.includedToolKeys") ?? kitIncludedToolKeys(root)
  );
}

/** The user's own list of key server origins they trust besides the kit licence server's (never a project file). */
export const trustedKeyServersFile = (deps: ToolDeps) => {
  // A relative XDG_CONFIG_HOME is ignored (XDG spec): it would make a project folder the user's config.
  const xdg = deps.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(deps.home, ".config"), "kit", "tools.json");
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const originOf = (url: string | null | undefined): URL | null => {
  try {
    return url ? new URL(url) : null;
  } catch {
    return null;
  }
};

/** Why the kit licence key must not be sent to `server.url`, or null when it may. */
export function keyServerProblem(deps: ToolDeps, server: KeyServer): string | null {
  const target = originOf(server.url);
  if (!target) return `the key server address ${server.url} is not a URL`;
  const listed = tryReadJson<{ keyServers?: unknown }>(trustedKeyServersFile(deps))?.keyServers;
  const trusted = (Array.isArray(listed) ? listed : [])
    .map((o) => originOf(typeof o === "string" ? o : null)?.origin)
    .filter(Boolean);
  const secure = target.protocol === "https:" || (target.protocol === "http:" && LOOPBACK.has(target.hostname));
  if (trusted.includes(target.origin)) return secure ? null : `the key server ${target.origin} is not https`;
  if (target.protocol !== "https:") return `the key server ${target.origin} is not https`;
  const licence = originOf(server.licenceUrl);
  if (!licence) return `there is no kit licence server to compare the key server ${target.origin} with`;
  if (licence.origin !== target.origin)
    return `the key server ${target.origin} is not the kit licence server (${licence.origin})`;
  return null;
}

/** Where a key used by `kit tools add` came from. */
export type KeySource = "flag" | "env" | "licence-server";

/** The key to activate with, or why there is none (a sentence for the person, never containing a key). */
export type KeyLookup = { key: string; source: KeySource } | { key?: undefined; why: string };

/**
 * Asks the configured server for `tool`'s included key. Never throws; never puts the kit licence key or the
 * answer's key in `why`.
 */
export async function fetchIncludedKey(
  deps: ToolDeps,
  config: KeyServer,
  tool: { name: string; title: string; keyEnv: string },
): Promise<KeyLookup> {
  const licence = deps.env[LICENSE_KEY_ENV]?.trim();
  if (!licence)
    return {
      why: `no ${tool.title} key: set ${LICENSE_KEY_ENV} (your kit licence key) so the kit fetches the ${tool.title} key that comes with it, or set ${tool.keyEnv}; the free tier works meanwhile`,
    };
  const problem = keyServerProblem(deps, config);
  if (problem)
    return {
      why: `${problem}, so ${LICENSE_KEY_ENV} was not sent there. Set ${tool.keyEnv} instead (the key is in your purchase mail and on the download page), or, for a key server of your own, add its origin to keyServers in ${trustedKeyServersFile(deps)}`,
    };
  let response: Response;
  try {
    response = await deps.fetch(config.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-license-key": licence },
      body: JSON.stringify({ tool: tool.name }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const problem = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "network error");
    return {
      why: `could not reach the kit licence server for the ${tool.title} key (${problem}); run this again later, or set ${tool.keyEnv} (the key is in your purchase mail and on the download page)`,
    };
  }
  if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect")
    return {
      why: `the kit licence server answered with a redirect for the ${tool.title} key; the kit does not follow it. Set ${tool.keyEnv} instead (the key is in your purchase mail and on the download page)`,
    };
  if ([401, 403, 404, 410].includes(response.status))
    return {
      why: `the kit licence server refused ${LICENSE_KEY_ENV} (HTTP ${response.status}), so it gives no ${tool.title} key: check the key with kit license check`,
    };
  if (response.status !== 200)
    return {
      why: `the kit licence server answered HTTP ${response.status} for the ${tool.title} key; try again later, or set ${tool.keyEnv} (the key is in your purchase mail and on the download page)`,
    };
  let tools: unknown;
  try {
    tools = ((await response.json()) as { tools?: unknown })?.tools;
  } catch {
    tools = undefined;
  }
  if (!Array.isArray(tools))
    return { why: `the kit licence server sent an answer without a tool list; set ${tool.keyEnv} instead` };
  const row = tools.find((t) => (t as { id?: unknown })?.id === tool.name) as { key?: unknown } | undefined;
  if (!row) return { why: `your kit licence does not include ${tool.title}; the free tier works` };
  if (typeof row.key !== "string" || !row.key.trim())
    return {
      why: `your ${tool.title} key is still being issued; try again in an hour or check your mail`,
    };
  return { key: row.key.trim(), source: "licence-server" };
}

// --- Where the key came from (no key here): one small JSON file in the user's kit cache. --------------------------

export const keySourceFile = (deps: ToolDeps) =>
  join(deps.env.XDG_CACHE_HOME || join(deps.home, ".cache"), "kit", "tools.json");

interface SourceRecord {
  source: KeySource;
  at: string;
}

export function recordKeySource(deps: ToolDeps, tool: string, source: KeySource, now = new Date()): void {
  try {
    const file = keySourceFile(deps);
    const data = tryReadJson<{ keys?: Record<string, SourceRecord> }>(file) ?? {};
    const keys = { ...(data.keys ?? {}), [tool]: { source, at: now.toISOString() } };
    writeText(file, `${JSON.stringify({ keys }, null, 2)}\n`);
  } catch {
    // A note for the doctor only: never fail an install over it.
  }
}

export function keySourceOf(deps: ToolDeps, tool: string): SourceRecord | null {
  const record = tryReadJson<{ keys?: Record<string, SourceRecord> }>(keySourceFile(deps))?.keys?.[tool];
  return record && typeof record.source === "string" ? record : null;
}

export const SOURCE_WORDS: Record<KeySource, string> = {
  flag: "--key",
  env: "the tool's environment variable",
  "licence-server": "fetched from the kit licence server (included with the kit licence)",
};
