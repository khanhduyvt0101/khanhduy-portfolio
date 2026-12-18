/**
 * The hardening block of a service (app-security rows 36-37, service-installers rule 5): one profile, rendered into the
 * shared installer's unit (`service.json` `hardening`) and into drop-ins for units the kit does not render
 * (service-harden.ts). Strict by default; every relaxation is a named key, and the ones that leave the baseline
 * (root, capabilities, no read-only system, a writable /) need `exception: { reason, until }`.
 */
export interface Hardening {
  /** Stable service user (never root). Units that already set `User=` may leave it out; `DynamicUser` units say so. */
  user?: string;
  dynamicUser?: boolean;
  /** Paths the process may write (state dir, sockets, logs); everything else is read-only. `{data}` etc. are filled. */
  readWritePaths?: string[];
  /** Paths it may not even read (secrets of other services). */
  inaccessiblePaths?: string[];
  /** Capabilities kept in the bounding set (and granted ambient when `ambient`), e.g. CAP_NET_BIND_SERVICE. */
  capabilities?: string[];
  ambient?: boolean;
  /** Socket families (default AF_UNIX AF_INET AF_INET6); `AF_NETLINK` for tools that read interfaces. */
  addressFamilies?: string[];
  /** yes (default) | read-only | tmpfs | no */
  protectHome?: "yes" | "read-only" | "tmpfs" | "no";
  /** strict (default) | full | no */
  protectSystem?: "strict" | "full" | "no";
  /** false when the process needs /dev (GPU, FUSE). */
  privateDevices?: boolean;
  /** true only for runtimes without a JIT (Python, Go): Bun/Node need W+X pages. */
  memoryDenyWriteExecute?: boolean;
  /** Opt in after the runtime is verified with it (`@system-service`). */
  systemCallFilter?: boolean;
  /** No network at all (journal shippers that only read, workers on a unix socket). */
  privateNetwork?: boolean;
  /** Namespaces the process may create (sandboxes): default none. */
  namespaces?: string[];
  /** File mode mask (default 0027); a unit with a stricter one keeps it by naming it here. */
  umask?: string;
  /** Raw extra `[Service]` lines. */
  lines?: string[];
  /** Why the unit leaves the baseline, and until when (YYYY-MM-DD; expired = drift). */
  exception?: { reason: string; until: string };
}

const KEYS = new Set([
  "user",
  "dynamicUser",
  "readWritePaths",
  "inaccessiblePaths",
  "capabilities",
  "ambient",
  "addressFamilies",
  "protectHome",
  "protectSystem",
  "privateDevices",
  "memoryDenyWriteExecute",
  "systemCallFilter",
  "privateNetwork",
  "namespaces",
  "umask",
  "lines",
  "exception",
]);
const CAP = /^CAP_[A-Z_]+$/;
const FAMILY = /^AF_[A-Z0-9]+$/;
const USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class HardeningError extends Error {}

/** What leaves the baseline (needs an exception). */
export function relaxations(h: Hardening): string[] {
  const out: string[] = [];
  if (h.user === "root") out.push("runs as root");
  if (h.capabilities?.length) out.push(`keeps ${h.capabilities.join(" ")}`);
  if (h.protectSystem === "no") out.push("writable system");
  if (h.readWritePaths?.includes("/")) out.push("writable /");
  if (h.namespaces?.length) out.push(`creates namespaces ${h.namespaces.join(" ")}`);
  return out;
}

/** Throws on unknown keys, bad values, or a relaxation without an exception. */
export function validateHardening(h: unknown, where: string): Hardening {
  if (!h || typeof h !== "object" || Array.isArray(h))
    throw new HardeningError(`${where}: hardening must be an object`);
  const b = h as Hardening;
  for (const k of Object.keys(b)) if (!KEYS.has(k)) throw new HardeningError(`${where}: unknown hardening key ${k}`);
  if (b.user !== undefined && !USER.test(b.user)) throw new HardeningError(`${where}: bad user ${b.user}`);
  if (b.user && b.dynamicUser) throw new HardeningError(`${where}: user and dynamicUser exclude each other`);
  for (const c of b.capabilities ?? []) if (!CAP.test(c)) throw new HardeningError(`${where}: bad capability ${c}`);
  for (const f of b.addressFamilies ?? []) if (!FAMILY.test(f)) throw new HardeningError(`${where}: bad family ${f}`);
  for (const p of [...(b.readWritePaths ?? []), ...(b.inaccessiblePaths ?? [])])
    if (!/^-?\/[^\s]*$/.test(p) && !/^\{[a-z]+\}/.test(p)) throw new HardeningError(`${where}: path ${p} not absolute`);
  if (b.umask !== undefined && !/^0[0-7]{3}$/.test(b.umask)) throw new HardeningError(`${where}: bad umask ${b.umask}`);
  for (const l of b.lines ?? []) if (/[\n\r]/.test(l)) throw new HardeningError(`${where}: line with a line break`);
  const relaxed = relaxations(b);
  if (b.exception) {
    if (!b.exception.reason?.trim() || !DAY.test(b.exception.until ?? ""))
      throw new HardeningError(`${where}: exception needs reason and until YYYY-MM-DD`);
  } else if (relaxed.length) throw new HardeningError(`${where}: ${relaxed.join(", ")} needs an exception`);
  return b;
}

export const expired = (h: Hardening, now: number) =>
  h.exception !== undefined && Date.parse(`${h.exception.until}T23:59:59Z`) < now;

/** `[Service]` lines of the profile; `vars` fill `{data}`-style placeholders in paths. */
export function hardeningLines(h: Hardening, vars: Record<string, string | number> = {}): string[] {
  const fill = (s: string) => s.replace(/\{([a-z]+)\}/g, (all, k: string) => (k in vars ? String(vars[k]) : all));
  const caps = (h.capabilities ?? []).join(" ");
  const system = h.protectSystem ?? "strict";
  const out: string[] = [];
  if (h.user && h.user !== "root") out.push(`User=${h.user}`, `Group=${h.user}`);
  if (h.dynamicUser) out.push("DynamicUser=yes");
  out.push(
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    ...(h.privateDevices === false ? [] : ["PrivateDevices=yes"]),
    ...(system === "no" ? [] : [`ProtectSystem=${system}`]),
    ...((h.protectHome ?? "yes") === "no" ? [] : [`ProtectHome=${h.protectHome ?? "yes"}`]),
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectControlGroups=yes",
    "ProtectClock=yes",
    "ProtectHostname=yes",
    "ProtectProc=invisible",
    "RestrictSUIDSGID=yes",
    "RestrictRealtime=yes",
    h.namespaces?.length ? `RestrictNamespaces=${h.namespaces.join(" ")}` : "RestrictNamespaces=yes",
    "LockPersonality=yes",
    "RemoveIPC=yes",
    "KeyringMode=private",
    "SystemCallArchitectures=native",
    `CapabilityBoundingSet=${caps}`,
    `AmbientCapabilities=${h.ambient ? caps : ""}`,
    h.privateNetwork
      ? "PrivateNetwork=yes"
      : `RestrictAddressFamilies=${(h.addressFamilies ?? ["AF_UNIX", "AF_INET", "AF_INET6"]).join(" ")}`,
    `UMask=${h.umask ?? "0027"}`,
  );
  if (h.memoryDenyWriteExecute) out.push("MemoryDenyWriteExecute=yes");
  if (h.systemCallFilter) out.push("SystemCallFilter=@system-service", "SystemCallErrorNumber=EPERM");
  // reset first: a drop-in adds to the unit's own list otherwise
  if (h.readWritePaths) out.push("ReadWritePaths=", `ReadWritePaths=${h.readWritePaths.map(fill).join(" ")}`);
  if (h.inaccessiblePaths?.length) out.push(`InaccessiblePaths=${h.inaccessiblePaths.map(fill).join(" ")}`);
  out.push(...(h.lines ?? []));
  return out;
}
