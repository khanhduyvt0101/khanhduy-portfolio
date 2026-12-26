/**
 * Image fixes for the daily `security` job: the host-security module's daily scan (`vulns.json`, host-wide) says
 * which running images carry High/Critical (or known exploited) packages with a fix and which product runs each image
 * (compose project, mapped by the host's `vulns.owners`). This product's images become one finding each; the agent
 * rebuilds or re-pins them through the product's own release (prompt `security.md`, "image fix" lines).
 * Weekly rebuild (`app-security.md` row 37): an image of this product built more than `maxAgeDays` ago (the scan
 * records each image's build time) with no fix line is an `image rebuild` finding: rebuilt from its own definition
 * (fresh pinned base + the distro's security updates) through the same release, so fixes that no scanner names yet
 * and bases that moved never pile up.
 * Held packages: an app package (npm, python, ...) whose fix leaves its major comes from a lockfile and is never this
 * job's change. Such a line opens no session, whatever the image's tag; `kit-sla` owns it (source `security`).
 *
 * The report is written by root from scanner output: every field is re-checked here (types, safe charset, caps)
 * because it reaches an agent prompt.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { sameMajor } from "../../../gates/src/security/scan.ts";
import type { Finding } from "./state.ts";

/** Where the host-security module writes the scan (host setting `KIT_SECURITY_VULNS_REPORT` overrides). */
export const VULNS_REPORT = "/var/lib/kit-host-security/scan/vulns.json";
/** An older report is not acted on (the scan timer died); the module's own `--check` says so in the digest. */
export const REPORT_MAX_AGE_H = 36;
/** Packages named per image (worst first); the rest are counted. */
const MAX_PACKAGES = 40;
/** Default age (days) after which a running image is rebuilt; host setting `KIT_SECURITY_IMAGE_MAX_AGE_DAYS`, 0 = off. */
export const IMAGE_MAX_AGE_DAYS = 7;

const clean = (v: unknown, max = 60) =>
  typeof v === "string" ? v.replace(/[^A-Za-z0-9._+:~@/-]/g, "_").slice(0, max) || "_" : "_";
const RANK: Record<string, number> = { "known-exploited": 3, Critical: 2, High: 1 };

export interface ImagePackage {
  name: string;
  from: string;
  to: string;
  type: string;
  severity: string;
  id: string;
  /** the fix is a new major of an app package: not this job's change */
  held?: true;
}

/** Fixed by a newer base image or upstream tag; every other type is resolved from a lockfile. */
const BASE_TYPES = new Set(["deb", "apk", "rpm", "go-module", "binary"]);
const isHeld = (p: ImagePackage) => !BASE_TYPES.has(p.type) && !sameMajor(p.from, p.to);

/** Does `owner` (a compose project or a mapped product id) belong to `product`? `<product>` or `<product>-...`. */
export function ownedBy(owner: string, product: string): boolean {
  return owner === product || owner.startsWith(`${product}-`);
}

/**
 * Findings for the images this product runs. `hostOwner`: this product also takes images nobody owns (no compose
 * project and no `owners` entry); their findings stay out of its digest (the host part already lists every package).
 */
export function imageFindings(
  raw: string | null,
  product: string,
  hostOwner: boolean,
  now: number,
  maxAgeDays = IMAGE_MAX_AGE_DAYS,
): { findings: Finding[]; note?: string } {
  if (raw === null) return { findings: [] };
  let r: { at?: unknown; hits?: unknown; images?: unknown };
  try {
    r = JSON.parse(raw) as typeof r;
  } catch {
    return { findings: [], note: "image scan report unreadable" };
  }
  const at = Number(r.at);
  if (!Number.isFinite(at) || now - at > REPORT_MAX_AGE_H * 3600_000) return { findings: [] };
  if (!Array.isArray(r.images) || !Array.isArray(r.hits)) return { findings: [] };
  const mine = new Map<string, { services: string[]; unowned: boolean; built?: number }>();
  for (const i of r.images as { ref?: unknown; owners?: unknown; services?: unknown; built?: unknown }[]) {
    if (!i || typeof i.ref !== "string") continue;
    const owners = Array.isArray(i.owners) ? i.owners.filter((o): o is string => typeof o === "string") : [];
    const unowned = owners.length === 0;
    if (!owners.some((o) => ownedBy(o, product)) && !(hostOwner && unowned)) continue;
    const services = Array.isArray(i.services) ? i.services.slice(0, 8).map((x) => clean(x, 80)) : [];
    const built = typeof i.built === "string" ? Date.parse(i.built) : Number.NaN;
    mine.set(clean(i.ref, 80), { services, unowned, ...(Number.isFinite(built) ? { built } : {}) });
  }
  const pkgs = new Map<string, Map<string, ImagePackage>>();
  for (const h of r.hits as Record<string, unknown>[]) {
    if (!h || typeof h.where !== "string" || typeof h.fixed !== "string" || !h.fixed) continue;
    const ref = clean(h.where, 80);
    if (!mine.has(ref)) continue;
    const severity = h.kev === true ? "known-exploited" : clean(h.severity, 20);
    if (!RANK[severity]) continue;
    const p: ImagePackage = {
      name: clean(h.name),
      from: clean(h.version, 40),
      to: clean(h.fixed, 40),
      type: clean(h.type, 20),
      severity,
      id: clean(h.id, 30),
    };
    const byPkg = pkgs.get(ref) ?? new Map<string, ImagePackage>();
    const k = `${p.type}|${p.name}`;
    const old = byPkg.get(k);
    // one row per package: the highest fix (closes all its advisories) and the worst severity
    if (!old) byPkg.set(k, p);
    else {
      if (p.to.localeCompare(old.to, "en", { numeric: true }) > 0) old.to = p.to;
      if ((RANK[p.severity] ?? 0) > (RANK[old.severity] ?? 0)) Object.assign(old, { severity: p.severity, id: p.id });
    }
    pkgs.set(ref, byPkg);
  }
  const findings: Finding[] = [];
  for (const [ref, byPkg] of [...pkgs.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const list = [...byPkg.values()].sort(
      (a, b) => (RANK[b.severity] ?? 0) - (RANK[a.severity] ?? 0) || (a.name < b.name ? -1 : 1),
    );
    for (const p of list) if (isHeld(p)) p.held = true;
    const open = list.filter((p) => !p.held);
    const use = mine.get(ref) as { services: string[]; unowned: boolean };
    // the fingerprint is the set of fixes: a new fix for the same image is a new finding (and a new attempt budget); a
    // line with held packages only leaves the ref out, so a release that retags the image is no news
    const fp = `image|${open.length ? ref : "held"}|${createHash("sha256")
      .update((open.length ? open : list).map((p) => `${p.type}|${p.name}|${p.to}`).join("\n"))
      .digest("hex")
      .slice(0, 16)}`;
    const worst = list[0] as ImagePackage;
    findings.push({
      kind: "image",
      fp,
      text: `image ${ref}${use.services.length ? ` (${use.services.slice(0, 3).join(", ")})` : ""}: ${list.length} package(s) with a fix, worst ${worst.severity} ${worst.name} ${worst.from} -> ${worst.to}`,
      image: {
        ref,
        services: use.services,
        packages: list.slice(0, MAX_PACKAGES),
        more: Math.max(0, list.length - MAX_PACKAGES),
        ...(open.length ? {} : { held: true as const }),
      },
      ...(hostOwner ? { quiet: true } : {}),
    });
  }
  // weekly rebuild: an old image without a fix line (a fix line rebuilds it anyway); images nobody owns stay with
  // their host owner's fix lines only (a rebuild of a third-party tool image is the host's call)
  for (const [ref, use] of [...mine.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const fixable = [...(pkgs.get(ref)?.values() ?? [])].some((p) => !p.held);
    if (maxAgeDays <= 0 || use.built === undefined || use.unowned || fixable) continue;
    const days = Math.floor((now - use.built) / 86400_000);
    if (days < maxAgeDays) continue;
    findings.push({
      kind: "image",
      // a new build is a new finding (and a new attempt budget)
      fp: `image|${ref}|rebuild|${new Date(use.built).toISOString().slice(0, 19)}`,
      text: `image ${ref}${use.services.length ? ` (${use.services.slice(0, 3).join(", ")})` : ""}: built ${days} days ago, weekly rebuild due`,
      image: { ref, services: use.services, packages: [], more: 0, rebuild: true },
      ...(hostOwner ? { quiet: true } : {}),
    });
  }
  return { findings };
}

export function readVulnsReport(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
