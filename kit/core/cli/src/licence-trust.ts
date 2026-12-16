/**
 * Where the kit may send the licence key (`KIT_LICENSE_KEY`): only to a licence server origin trusted from OUTSIDE
 * the project. A project's `kit.json` / `.kit/manifest.json` names the licence server (`license.validateUrl`), the
 * included tool key server and the feedback server; a changed project file must not be able to send the key
 * elsewhere. Trusted origins are:
 *
 * - pinned: `licence-pin.json` next to this file, set when an edition is built (`{ "origins": [...] }`; empty in the
 *   source kit, which configures no licence), so the CLI code a seller ships carries its own licence server;
 * - the user's: `~/.config/kit/licence.json` (`{ "origins": [...] }`), written once (0600) by the first `kit init`
 *   from a kit checkout whose licence origin is pinned (a kit that pins none trusts nothing until the user lists its
 *   server); afterwards only the user edits it. It is always under the home directory: `XDG_CONFIG_HOME` is ignored
 *   because Bun loads a project's `.env` into the environment, so a project could point it at a folder of its own.
 *   A symlink, a file of another user or one that others may write is ignored (`readUserFile`, also used for
 *   `~/.config/kit/tools.json`).
 *
 * An origin must be https; plain http only on a loopback address (a local stand-in, tests). Every other origin is
 * refused before any request, with the way to allow it.
 */
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import pin from "./licence-pin.json" with { type: "json" };

/** Replaced in tests: a scratch home and a chosen pin. */
export const licenceTrustDeps = {
  home: (): string => homedir(),
  pinned: (): unknown => (pin as { origins?: unknown }).origins,
};

export const licenceTrustFile = (home = licenceTrustDeps.home()): string =>
  join(home, ".config", "kit", "licence.json");

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function urlOf(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** https anywhere, http only on a loopback address. */
export const isSecureUrl = (url: URL): boolean =>
  url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));

const originsIn = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [])
    .map((entry) => urlOf(entry))
    .filter((url): url is URL => url !== null && isSecureUrl(url))
    .map((url) => url.origin);

/**
 * A JSON settings file of the user: read through one descriptor opened without following a symlink, and only when
 * it is a regular file of this user that nobody else may write. `ignored` says why it does not count.
 */
export function readUserFile(file: string): { data: Record<string, unknown> | null; ignored?: string } {
  if (!existsSync(file)) return { data: null };
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    if (!stat.isFile() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o022) !== 0)
      return { data: null, ignored: `${file} is not a file of yours that only you may write, so it is ignored` };
    const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return typeof data === "object" && data !== null && !Array.isArray(data)
      ? { data: data as Record<string, unknown> }
      : { data: null, ignored: `${file} is not a JSON object, so it is ignored` };
  } catch {
    return { data: null, ignored: `${file} cannot be read as JSON (or is a symlink), so it is ignored` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function userOrigins(file: string): { origins: string[]; ignored?: string } {
  const { data, ignored } = readUserFile(file);
  return { origins: originsIn(data?.origins), ...(ignored ? { ignored } : {}) };
}

export interface TrustedOrigins {
  pinned: string[];
  user: string[];
  file: string;
  ignored?: string;
}

export function trustedLicenceOrigins(home?: string): TrustedOrigins {
  const file = licenceTrustFile(home);
  const { origins, ignored } = userOrigins(file);
  return { pinned: originsIn(licenceTrustDeps.pinned()), user: origins, file, ...(ignored ? { ignored } : {}) };
}

/**
 * Why the licence key must not go to `url` (a sentence for the person, naming how to allow it), or null when the
 * origin is trusted. `what` names the server in the sentence (licence server, key server, feedback server).
 */
export function licenceOriginProblem(url: string, what = "licence server", home?: string): string | null {
  const target = urlOf(url);
  if (!target) return `the ${what} address is not a URL`;
  if (!isSecureUrl(target)) return `the ${what} ${target.origin} is not https (plain http only on a loopback address)`;
  const trusted = trustedLicenceOrigins(home);
  if (trusted.pinned.includes(target.origin) || trusted.user.includes(target.origin)) return null;
  const known = [...trusted.pinned, ...trusted.user];
  return [
    `the ${what} ${target.origin} is not a licence server this kit trusts`,
    ` (${known.length ? `trusted: ${known.join(", ")}` : "none trusted yet"}${trusted.ignored ? `; ${trusted.ignored}` : ""}).`,
    " It comes from this project's kit.json or .kit/manifest.json, which may have been changed, so the licence key",
    ` was not sent. If you trust ${target.origin}, add it to "origins" in ${trusted.file} yourself.`,
  ].join("");
}

/**
 * First install (`kit init` from a kit checkout): records the checkout's licence origin in the user's file when the
 * file does not exist yet and the origin is pinned in this CLI. An origin that is not pinned is never recorded, so a
 * project file can never make itself trusted. Never overwrites the file. Returns the file written, or null.
 */
export function rememberLicenceOrigin(url: string): string | null {
  const target = urlOf(url);
  if (!target || !isSecureUrl(target)) return null;
  const file = licenceTrustFile();
  if (existsSync(file)) return null;
  if (!originsIn(licenceTrustDeps.pinned()).includes(target.origin)) return null;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const body = {
      origins: [target.origin],
      about:
        "Licence servers the kit may send KIT_LICENSE_KEY to, besides the one built into the kit. Written once by the first kit init; edit it yourself, never from a project.",
    };
    // Exclusive create with mode 0600 (no follow-up chmod by path).
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    return file;
  } catch {
    // A home that cannot be written (read-only, another user's) only loses the record, never the install.
    return null;
  }
}
