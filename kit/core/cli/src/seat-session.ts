/**
 * Seat sessions of a licence server that sells seats (extension point `seats-pin.json`, off unless an edition sets
 * its `url`).
 *
 * A seat is one developer, by email address, on any number of their machines. `kit login` asks the seller's server
 * for an emailed code (`POST <seatsUrl>/login/start` with the licence key), verifies it (`/login/verify`) and keeps
 * the answer here: a short-lived access token and a rotating refresh token. Requests to the licence server's origin
 * (included tool keys, feedback) then carry `x-kit-session: <access>`; every request from this CLI carries
 * `x-kit-protocol: 2` (this client understands seats; a server that does not ignores it).
 *
 * Where the tokens live: the system credential store when there is one (macOS Keychain through `security`, Linux
 * Secret Service through `secret-tool`), else `~/.config/kit/seat-session.json` (0600, under the home directory for
 * the same reason as `licence-trust.ts`). Never in a repository. `KIT_SEAT_STORE=file:<path>` forces a file (tests).
 * A session is sent only to the origin it was issued by, and only when that origin is a trusted licence origin.
 *
 * Nothing here ever fails a command: a missing, expired or refused session just means the request goes without it
 * (the server then answers `x-kit-seat: login`, and the CLI suggests `kit login` once per origin).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { licenceOriginProblem, urlOf } from "./licence-trust.ts";
import seatsPin from "./seats-pin.json" with { type: "json" };

export const PROTOCOL = "2";
export const SEAT_HINT_HEADER = "x-kit-seat";
const SERVICE = "kit-seat-session";
/** Refresh a little before the access token ends. */
const SKEW_MS = 60_000;

export interface StoredSession {
  seatsUrl: string;
  email: string;
  role: string;
  order: string;
  keyId: string;
  access: string;
  accessExpiresAt: number;
  refresh: string;
  refreshExpiresAt: number;
}

/** Replaced in tests: no real network, clock, home or credential store. */
export const seatDeps = {
  /** The seat API base of this CLI (`seats-pin.json`, set when an edition is built; empty in the source kit = off).
   * A pin next to the CLI, not a kit.json field: older CLIs validate the manifest strictly and must never see it. */
  seatsUrl: (): string => String((seatsPin as { url?: unknown }).url ?? ""),
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  now: (): number => Date.now(),
  home: (): string => homedir(),
  platform: (): NodeJS.Platform => process.platform,
  run: (cmd: string, args: string[], input?: string) =>
    spawnSync(cmd, args, { input, encoding: "utf8", timeout: 5000, stdio: ["pipe", "pipe", "pipe"] }),
};

const originOf = (url: string): string | null => urlOf(url)?.origin ?? null;

type Store = { kind: "keychain" } | { kind: "secret-tool" } | { kind: "file"; path: string };

function store(env: NodeJS.ProcessEnv): Store {
  const forced = env.KIT_SEAT_STORE;
  if (forced?.startsWith("file:")) return { kind: "file", path: forced.slice(5) };
  const file = { kind: "file" as const, path: join(seatDeps.home(), ".config", "kit", "seat-session.json") };
  if (forced === "file") return file;
  if (seatDeps.platform() === "darwin") return { kind: "keychain" };
  if (seatDeps.platform() === "linux" && seatDeps.run("secret-tool", ["--version"]).status === 0)
    return { kind: "secret-tool" };
  return file;
}

function readFileStore(path: string): Record<string, StoredSession> {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, StoredSession>) : {};
  } catch {
    return {};
  }
}

/** The stored session of a licence server origin, or null. */
export function loadSession(origin: string, env: NodeJS.ProcessEnv = process.env): StoredSession | null {
  const where = store(env);
  try {
    if (where.kind === "file") return readFileStore(where.path)[origin] ?? null;
    const out =
      where.kind === "keychain"
        ? seatDeps.run("security", ["find-generic-password", "-s", SERVICE, "-a", origin, "-w"])
        : seatDeps.run("secret-tool", ["lookup", "service", SERVICE, "origin", origin]);
    if (out.status !== 0 || !out.stdout?.trim()) return null;
    return JSON.parse(out.stdout.trim()) as StoredSession;
  } catch {
    return null;
  }
}

export function saveSession(origin: string, session: StoredSession | null, env: NodeJS.ProcessEnv = process.env): void {
  const where = store(env);
  if (where.kind === "file") {
    const all = readFileStore(where.path);
    if (session) all[origin] = session;
    else delete all[origin];
    mkdirSync(dirname(where.path), { recursive: true, mode: 0o700 });
    writeFileSync(where.path, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    chmodSync(where.path, 0o600);
    return;
  }
  if (where.kind === "keychain") {
    if (session) {
      // The tokens go in on stdin (`security -i`, the value hex-encoded with -X), never on the command line where
      // any local process could read them. `security -i` reads lines of at most ~4 KB.
      const line = `add-generic-password -U -s "${SERVICE}" -a "${origin}" -X ${Buffer.from(JSON.stringify(session)).toString("hex")}\n`;
      if (line.length > 3500) throw new Error("seat session too large for the macOS Keychain line (security -i)");
      seatDeps.run("security", ["-i"], line);
    } else seatDeps.run("security", ["delete-generic-password", "-s", SERVICE, "-a", origin]);
    return;
  }
  if (session)
    seatDeps.run(
      "secret-tool",
      ["store", "--label", `kit seat session ${origin}`, "service", SERVICE, "origin", origin],
      JSON.stringify(session),
    );
  else seatDeps.run("secret-tool", ["clear", "service", SERVICE, "origin", origin]);
}

/** Where tokens are kept on this machine, for `kit login` output. */
export const storeName = (env: NodeJS.ProcessEnv = process.env): string => {
  const where = store(env);
  return where.kind === "file" ? where.path : where.kind === "keychain" ? "macOS Keychain" : "Secret Service";
};

/** A session answer of the server, as stored. */
export function fromAnswer(seatsUrl: string, answer: Record<string, unknown>): StoredSession | null {
  const seat = (answer.seat ?? {}) as Record<string, unknown>;
  if (typeof answer.access_token !== "string" || typeof answer.refresh_token !== "string") return null;
  const now = seatDeps.now();
  return {
    seatsUrl,
    email: String(seat.email ?? ""),
    role: String(seat.role ?? ""),
    order: String(answer.order ?? ""),
    keyId: String(answer.key_id ?? ""),
    access: answer.access_token,
    accessExpiresAt: now + Number(answer.access_expires_in ?? 0) * 1000,
    refresh: answer.refresh_token,
    refreshExpiresAt: now + Number(answer.refresh_expires_in ?? 0) * 1000,
  };
}

/** A usable access token for `origin`: the stored one, else refreshed (rotated). Null = go without. */
export async function accessToken(origin: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const session = loadSession(origin, env);
  if (!session) return null;
  const now = seatDeps.now();
  if (session.accessExpiresAt - SKEW_MS > now) return session.access;
  if (session.refreshExpiresAt <= now) return null;
  try {
    const response = await seatDeps.fetch(`${session.seatsUrl.replace(/\/$/, "")}/session/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-kit-protocol": PROTOCOL },
      body: JSON.stringify({ refresh_token: session.refresh }),
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401) {
      saveSession(origin, null, env); // ended or replaced elsewhere: log in again
      return null;
    }
    if (!response.ok) return null;
    const next = fromAnswer(session.seatsUrl, (await response.json()) as Record<string, unknown>);
    if (!next) return null;
    saveSession(origin, next, env);
    return next.access;
  } catch {
    return null;
  }
}

/**
 * The seat headers for a request to `url`: none when this CLI has no seats pin; else `x-kit-protocol: 2`, plus the
 * session when `url` is on the pinned seat origin, a session is stored and the origin is trusted. Never throws.
 */
export async function seatHeaders(url: string, env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  const pinned = originOf(seatDeps.seatsUrl());
  if (!pinned) return {}; // a kit without seats sends exactly what it always sent
  const out: Record<string, string> = { "x-kit-protocol": PROTOCOL };
  const origin = originOf(url);
  if (!origin || origin !== pinned || licenceOriginProblem(url)) return out;
  const token = await accessToken(origin, env).catch(() => null);
  if (token) out["x-kit-session"] = token;
  return out;
}

const hintFile = () => join(seatDeps.home(), ".config", "kit", "seat-hint.json");

/**
 * The one-time suggestion when the server answered `x-kit-seat: login` (served without a seat session): returned
 * once per origin, then never again on this machine. Null otherwise.
 */
export function seatHint(url: string, response: Response): string | null {
  if (response.headers.get(SEAT_HINT_HEADER) !== "login") return null;
  const origin = originOf(url);
  if (!origin) return null;
  let seen: Record<string, string> = {};
  try {
    seen = existsSync(hintFile()) ? (JSON.parse(readFileSync(hintFile(), "utf8")) as Record<string, string>) : {};
  } catch {
    seen = {};
  }
  if (seen[origin]) return null;
  seen[origin] = new Date(seatDeps.now()).toISOString();
  try {
    mkdirSync(dirname(hintFile()), { recursive: true, mode: 0o700 });
    writeFileSync(hintFile(), `${JSON.stringify(seen, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // a read-only home: the hint may show again, nothing else
  }
  return "This machine has no seat login yet. Run `bun run kit login --email <your address>` once (a code arrives by email); it keeps working without it meanwhile.";
}
