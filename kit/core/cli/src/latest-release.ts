import { join } from "node:path";
import { tryReadJson } from "./fsx.ts";
import { compareVersions, isVersion } from "./semver.ts";

/**
 * "Is a newer kit release published?" for kit copies whose releases are announced at a URL instead of (or next to)
 * git tags. Off unless `latestReleaseUrl` is set in the kit's `kit.json` (copied to `kit.latestReleaseUrl` of the
 * manifest). The URL answers a GET with JSON `{ version, date?, breaking?, notes? }`. The request carries no key and
 * nothing about the machine or the repo. Never an error: unreachable or malformed means "not checked".
 */
export interface LatestRelease {
  version: string;
  date?: string;
  breaking?: boolean;
  /** URL of the release notes. */
  notes?: string;
}

export type UpdateCheck =
  | { checked: false; why: "off" | "offline" | "unreachable" }
  | { checked: true; installed: string; latest: LatestRelease; updateAvailable: boolean };

const TIMEOUT_MS = 5000;

/** Replaced in tests: no real network. */
export const latestReleaseDeps = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
};

/**
 * `upstream` of a kit checkout's `kit.json`: where repos made from this kit fetch their updates (a git URL, a path
 * or a bundle file), for a kit that is handed out as files and has no origin of its own. Undefined: the default.
 */
export function kitUpstream(kitRoot: string): string | undefined {
  const upstream = tryReadJson<{ upstream?: unknown }>(join(kitRoot, "kit.json"))?.upstream;
  return typeof upstream === "string" && upstream.trim() ? upstream.trim() : undefined;
}

/** `latestReleaseUrl` of a kit checkout's `kit.json` (an http(s) URL), or undefined: the default. */
export function kitLatestReleaseUrl(kitRoot: string): string | undefined {
  const url = tryReadJson<{ latestReleaseUrl?: unknown }>(join(kitRoot, "kit.json"))?.latestReleaseUrl;
  return typeof url === "string" && /^https?:\/\//.test(url) ? url : undefined;
}

/** The URL `kit update --check` and `kit doctor` ask: none when the owner turned the check off in the manifest. */
export function updateCheckUrl(kit: { latestReleaseUrl?: string; updateCheck?: false }): string | undefined {
  return kit.updateCheck === false ? undefined : kit.latestReleaseUrl;
}

export async function checkLatestRelease(
  url: string | undefined,
  installed: string,
  offline = false,
): Promise<UpdateCheck> {
  if (!url) return { checked: false, why: "off" };
  if (offline) return { checked: false, why: "offline" };
  try {
    const response = await latestReleaseDeps.fetch(url, {
      method: "GET",
      headers: { accept: "application/json", "user-agent": "kit" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = response.status === 200 ? ((await response.json()) as Record<string, unknown> | null) : null;
    if (typeof body?.version !== "string" || !isVersion(body.version)) return { checked: false, why: "unreachable" };
    const latest: LatestRelease = {
      version: body.version,
      ...(typeof body.date === "string" ? { date: body.date } : {}),
      ...(typeof body.breaking === "boolean" ? { breaking: body.breaking } : {}),
      ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
    };
    return { checked: true, installed, latest, updateAvailable: compareVersions(latest.version, installed) > 0 };
  } catch {
    return { checked: false, why: "unreachable" };
  }
}

/** One line for people when a newer release exists; null otherwise (up to date, off or not reachable: silent). */
export function updateLine(check: UpdateCheck): string | null {
  if (!check.checked || !check.updateAvailable) return null;
  const { version, date, breaking, notes } = check.latest;
  return `new kit version available: ${version}${date ? ` (${date})` : ""}, installed ${check.installed}${breaking ? "; has breaking changes" : ""}${notes ? `; notes: ${notes}` : ""}`;
}
