/**
 * Included tool keys, an edition extension point that is off unless configured: `includedToolKeys` in a kit
 * checkout's `kit.json`, copied to `kit.includedToolKeys` of `.kit/manifest.json` in every repo made from that kit.
 * When set, `kit tools add <name>` without `--key` and without the tool's environment variable asks that server for
 * the tool's key that came with the kit licence, so a buyer never has to find it in a mail.
 *
 * Wire contract (the receiving server implements it):
 * - `POST <url>` with the kit licence key from env `KIT_LICENSE_KEY` in header `x-license-key`, JSON body
 *   `{ tool }` -> 200 `{ tools: [{ id, key, problem? }] }`: every tool the licence includes; `key` is null while the
 *   tool's maker is still issuing it, and `problem` (a short code: `key_changed`, `license_revoked`, ...) says the
 *   maker refused to issue it, so trying again does not help: the person writes to `support` (optional config text,
 *   e.g. an address; else "the seller of your kit"). 401/403/404 = the kit licence key is not valid; 429 or 5xx = try
 *   later.
 * - The answer is used once in memory: the key is never printed, logged or written. Only where it came from is
 *   recorded (`keySourceFile`), so `kit tools doctor` can say so.
 *
 * Where the kit licence key may go: `url`'s origin must be a trusted kit licence server (`../licence-trust.ts`:
 * pinned in the kit or listed by the user, never named only by a project file); redirects are refused, never
 * followed. A key server on another origin (a private one) is used only when the user lists that origin in
 * `trustedKeyServersFile` (`~/.config/kit/tools.json`, `{ "keyServers": ["https://keys.example.com"] }`): a setting
 * of the user, never of a project.
 */
import { join } from "node:path";
import { tryReadJson, writeText } from "../fsx.ts";
import { isSecureUrl, licenceOriginProblem, readUserFile, urlOf } from "../licence-trust.ts";
import { LICENSE_KEY_ENV } from "../license.ts";
import { KitError } from "../result.ts";
import { seatHeaders, seatHint } from "../seat-session.ts";
import type { ToolDeps } from "./lib.ts";

export interface IncludedToolKeysConfig {
  url: string;
  /** Whom to write to when a tool's maker refused to issue the key (an address or a page); shown, never fetched. */
  support?: string;
}

/** The key server to ask. */
export type KeyServer = IncludedToolKeysConfig;

const TIMEOUT_MS = 15_000;

export function includedToolKeysProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return ["includedToolKeys must be an object"];
  let url: URL | null = null;
  try {
    const raw = (value as Record<string, unknown>).url;
    url = typeof raw === "string" ? new URL(raw) : null;
  } catch {}
  const problems = url && /^https?:$/.test(url.protocol) ? [] : ["includedToolKeys.url must be an http(s) URL"];
  const support = (value as Record<string, unknown>).support;
  if (support !== undefined && !(typeof support === "string" && /^[^\p{Cc}]{1,200}$/u.test(support.trim())))
    problems.push("includedToolKeys.support must be one line of text");
  return problems;
}

function validated(value: unknown, where: string): IncludedToolKeysConfig | null {
  if (value === undefined || value === null) return null;
  const problems = includedToolKeysProblems(value);
  if (problems.length) throw new KitError(`${where}: ${problems[0]}`, 1, { problems });
  const { url, support } = value as IncludedToolKeysConfig;
  return support ? { url, support: support.trim() } : { url };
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
// Always under the home directory: XDG_CONFIG_HOME is ignored because Bun loads a project's `.env` into the
// environment, so a project could point it at a folder of its own (licence-trust.ts).
export const trustedKeyServersFile = (deps: ToolDeps) => join(deps.home, ".config", "kit", "tools.json");

/** Why the kit licence key must not be sent to `server.url`, or null when it may. */
export function keyServerProblem(deps: ToolDeps, server: KeyServer): string | null {
  const target = urlOf(server.url);
  if (!target) return `the key server address ${server.url} is not a URL`;
  const listed = readUserFile(trustedKeyServersFile(deps)).data?.keyServers;
  const mine = (Array.isArray(listed) ? listed : []).map((o) => urlOf(o)?.origin).filter(Boolean);
  if (mine.includes(target.origin)) return isSecureUrl(target) ? null : `the key server ${target.origin} is not https`;
  return licenceOriginProblem(server.url, "key server", deps.home);
}

/** Where a key used by `kit tools add` came from. */
export type KeySource = "flag" | "env" | "licence-server";

/** The key to activate with, or why there is none (a sentence for the person, never containing a key). */
export type KeyLookup =
  | { key: string; source: KeySource }
  | { key?: undefined; why: string /** the maker's refusal code, when the key server gave one */; problem?: string };

/** Refusal codes the kit knows; anything else the server says (never echoed: it could carry anything) is `refused`. */
const MEANING = new Map<string, (title: string) => string>([
  ["key_changed", (title) => `the key was changed at ${title}`],
  ["license_revoked", (title) => `${title} revoked the licence on its side`],
  ["refused", (title) => `${title} refused it`],
]);
const codeOf = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.trim()) return null;
  return MEANING.has(value.trim()) ? value.trim() : "refused";
};

/** The sentence for a key the tool's maker refused to issue (also what `kit tools doctor` repeats). */
export function blockedKeyText(title: string, problem: string, support?: string): string {
  const meaning = (MEANING.get(problem) ?? MEANING.get("refused"))?.(title);
  const to = support ? `write to ${support}` : "write to the seller of your kit (see your purchase mail)";
  return `${title} refused to issue the key that comes with your kit licence (${problem}: ${meaning}); trying again will not help: ${to} to get the current key. The free tier works meanwhile`;
}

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
  const refusal = keyServerProblem(deps, config);
  if (refusal)
    return {
      why: `${refusal.replace(/\.$/, "")}. ${LICENSE_KEY_ENV} was not sent there. Set ${tool.keyEnv} instead (the key is in your purchase mail and on the download page), or, for a key server of your own, add its origin to keyServers in ${trustedKeyServersFile(deps)}`,
    };
  let response: Response;
  try {
    response = await deps.fetch(config.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-license-key": licence,
        ...(await seatHeaders(config.url, deps.env)),
      },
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
  const hint = seatHint(config.url, response);
  if (hint) console.error(hint);
  if (response.status === 401 && response.headers.get("x-kit-seat") === "login")
    return {
      why: `the kit licence server wants a seat login on this machine for the ${tool.title} key: run kit login --email <your address> once, or set ${tool.keyEnv}`,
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
  const row = tools.find((t) => (t as { id?: unknown })?.id === tool.name) as
    | { key?: unknown; problem?: unknown }
    | undefined;
  if (!row) return { why: `your kit licence does not include ${tool.title}; the free tier works` };
  const problem = codeOf(row.problem);
  if (problem && (typeof row.key !== "string" || !row.key.trim()))
    return { why: blockedKeyText(tool.title, problem, config.support), problem };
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

interface ProblemRecord {
  problem: string;
  at: string;
}
type SourceFile = { keys?: Record<string, SourceRecord>; problems?: Record<string, ProblemRecord> };

function editSourceFile(deps: ToolDeps, edit: (data: SourceFile) => SourceFile): void {
  try {
    const file = keySourceFile(deps);
    const data = edit(tryReadJson<SourceFile>(file) ?? {});
    writeText(file, `${JSON.stringify(data, null, 2)}\n`);
  } catch {
    // A note for the doctor only: never fail an install over it.
  }
}

const withoutProblem = (data: SourceFile, tool: string): SourceFile => {
  const rest = Object.fromEntries(Object.entries(data.problems ?? {}).filter(([name]) => name !== tool));
  const { problems: _old, ...other } = data;
  return Object.keys(rest).length ? { ...other, problems: rest } : other;
};

/** A key activated: where it came from, and any earlier refusal for the tool is over. */
export function recordKeySource(deps: ToolDeps, tool: string, source: KeySource, now = new Date()): void {
  editSourceFile(deps, (data) => ({
    ...withoutProblem(data, tool),
    keys: { ...(data.keys ?? {}), [tool]: { source, at: now.toISOString() } },
  }));
}

/** The tool is licensed (e.g. activated by hand): a refusal recorded earlier no longer applies. */
export function clearKeyProblem(deps: ToolDeps, tool: string): void {
  if (keyProblemOf(deps, tool)) editSourceFile(deps, (data) => withoutProblem(data, tool));
}

/** The tool's maker refused to issue the included key: a known code and the time only, never text of the answer. */
export function recordKeyProblem(deps: ToolDeps, tool: string, problem: string, now = new Date()): void {
  const code = codeOf(problem) ?? "refused";
  editSourceFile(deps, (data) => ({
    ...data,
    problems: { ...(data.problems ?? {}), [tool]: { problem: code, at: now.toISOString() } },
  }));
}

const own = <T>(map: Record<string, T> | undefined, key: string): T | undefined =>
  map && typeof map === "object" && Object.hasOwn(map, key) ? map[key] : undefined;

export function keySourceOf(deps: ToolDeps, tool: string): SourceRecord | null {
  const record = own(tryReadJson<SourceFile>(keySourceFile(deps))?.keys, tool);
  return record && typeof record.source === "string" ? record : null;
}

export function keyProblemOf(deps: ToolDeps, tool: string): ProblemRecord | null {
  const record = own(tryReadJson<SourceFile>(keySourceFile(deps))?.problems, tool);
  const problem = codeOf(record?.problem);
  return record && problem && typeof record.at === "string" ? { problem, at: record.at } : null;
}

export const SOURCE_WORDS: Record<KeySource, string> = {
  flag: "--key",
  env: "the tool's environment variable",
  "licence-server": "fetched from the kit licence server (included with the kit licence)",
};
