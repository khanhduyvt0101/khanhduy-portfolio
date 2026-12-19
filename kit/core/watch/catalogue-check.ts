/**
 * The pure parts of `kit events check | gen | audit` (tracking.md "Catalogue checks"): release diff, text scans,
 * ratchet, TS codegen and the audit findings. No IO, no dependencies: the CLI reads files and Watch, this decides.
 */
import type { Catalogue, CatalogueEvent, PropType } from "./catalogue.ts";
import coreEvents from "./core-events.json";

type CoreDef = { props: Record<string, PropType>; required: string[] };
const CORE = coreEvents.core as Record<string, CoreDef>;
const WIRE = coreEvents.events as Record<string, string>;

// Only native scans allow property names. Keep them out of track() and audit event membership.
class CatalogueNames extends Set<string> {
  readonly props = new Set<string>();
}

/** Every name a product may send: its catalogue, the core list (friendly and wire names) and the machine names. */
export function knownNames(c: Catalogue): Set<string> {
  const names = new CatalogueNames([
    ...Object.keys(c.events ?? {}),
    ...Object.keys(WIRE),
    ...Object.values(WIRE),
    ...coreEvents.machine,
    ...(c.machine ?? []),
  ]);
  for (const event of [...Object.values(CORE), ...Object.values(c.events ?? {})])
    for (const key of Object.keys(event?.props ?? {})) names.props.add(key);
  return names;
}

const sameType = (a: PropType, b: PropType) => JSON.stringify(a) === JSON.stringify(b);
/** A list of codes may grow; any other change of a property's type breaks stored data and readers. */
const compatible = (before: PropType, after: PropType) =>
  sameType(before, after) || (Array.isArray(before) && Array.isArray(after) && before.every((v) => after.includes(v)));

/**
 * Breaking changes since the last release's catalogue: a removed or retyped property, or a removed name that was not
 * `deprecated` in that release (deprecate first, remove in a later release).
 */
export function releaseDiff(before: Catalogue, after: Catalogue): string[] {
  const problems: string[] = [];
  for (const [name, old] of Object.entries(before.events ?? {})) {
    const now = after.events?.[name];
    if (!now) {
      if (old.deprecated === undefined)
        problems.push(`event "${name}" was removed without being deprecated in the last release`);
      continue;
    }
    for (const [key, type] of Object.entries(old.props ?? {})) {
      const next = now.props?.[key];
      if (next === undefined) problems.push(`event "${name}": property "${key}" was removed`);
      else if (!compatible(type, next))
        problems.push(
          `event "${name}": property "${key}" changed type ${JSON.stringify(type)} -> ${JSON.stringify(next)}`,
        );
    }
  }
  return problems;
}

export interface SourceFile {
  path: string;
  text: string;
}
export interface Hit {
  path: string;
  line: number;
  name: string;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;
const TS_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SKIP_FILE = /(^|\/)(node_modules|kit|dist|build|\.wrangler)\/|\.gen\.ts$|\.d\.ts$|\.test\.[jt]sx?$|(^|\/)test\//;
/** Third-party analytics SDKs: tracking goes through the product's seam over the kit wrapper, never around it. */
const RAW_SDK =
  /\bfrom\s+["'](posthog-js|posthog-node|posthog-react-native|@segment\/[^"']+|mixpanel[^"']*|@amplitude\/[^"']+)["']/g;
/** Native enum files: Swift, Kotlin and Python keep a hand-written list in the seam (tracking.md R8). */
const NATIVE_ENUM = /(^|\/)(Events?|Analytics|Telemetry|events?|analytics|telemetry)[A-Za-z_]*\.(swift|kt|py)$/;
const OBJECT_ACTION = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;

/** TS/JS files that should be scanned (product code, not the vendored kit, generated files or tests). */
export const scannable = (path: string) => TS_FILE.test(path) && !SKIP_FILE.test(path);
export const nativeEnumFile = (path: string) => NATIVE_ENUM.test(path) && !SKIP_FILE.test(path);

/** `track("name"` calls whose literal name the catalogue does not know. */
export function unknownTrackCalls(files: SourceFile[], known: Set<string>): Hit[] {
  const hits: Hit[] = [];
  const call = /\btrack\(\s*["'`]([^"'`$]+)["'`]/g;
  for (const f of files.filter((x) => scannable(x.path)))
    for (const m of f.text.matchAll(call))
      if (!known.has(m[1] as string))
        hits.push({ path: f.path, line: lineOf(f.text, m.index ?? 0), name: m[1] as string });
  return hits;
}

/** Imports of a third-party analytics SDK outside the seam. */
export function rawSdkImports(files: SourceFile[]): Hit[] {
  const hits: Hit[] = [];
  for (const f of files.filter((x) => scannable(x.path)))
    for (const m of f.text.matchAll(RAW_SDK))
      hits.push({ path: f.path, line: lineOf(f.text, m.index ?? 0), name: m[1] as string });
  return hits;
}

// Look at the position of a literal, since keys and codes have the same spelling as events.
function eventPosition(path: string, before: string, after: string): boolean {
  if (/\b(?:track|capture|log)\s*\(\s*(?:(?:name|event|eventName)\s*[:=]\s*)?$/.test(before)) return true;
  // The seam can also declare enums of screen IDs, error codes and other property values.
  const declaration = before.slice(before.lastIndexOf("enum "));
  const valueEnum = /^enum\s+(?:class\s+)?\w*(?:Screen|Code|Property|Plan|Reason)s?\b[^{}]*\{[^{}]*$/.test(declaration);
  if (path.endsWith(".kt")) {
    const eventEnum = /^enum\s+class\s+\w*Events?\b[^{}]*\{[^{}]*$/.test(declaration);
    return (
      (eventEnum && /(?:\{|,)\s*\w+\s*\(\s*$/.test(before)) ||
      /\bconst\s+val\s+\w+\s*(?::\s*String\s*)?=\s*$/.test(before) ||
      /\b\w*Event\s*\(\s*$/.test(before) ||
      (!valueEnum && /\b[A-Z][A-Z0-9_]*\s*\(\s*$/.test(before)) ||
      /^\s*->/.test(after)
    );
  }
  if (path.endsWith(".py")) {
    const assignment = /^([ \t]+)\w+\s*(?::\s*str\s*)?=\s*$/.exec(before.slice(before.lastIndexOf("\n") + 1));
    if (!assignment) return false;
    // The nearest enclosing block must be a class, not a method or local variable.
    for (const line of before.split("\n").reverse()) {
      if (/^\s*(?:#|$)/.test(line) || line.search(/\S/) >= assignment[1]!.length) continue;
      return /^\s*class\s+/.test(line);
    }
    return false;
  }
  if (/\bcase\s+\w+\s*=\s*$/.test(before)) return !valueEnum;
  if (!/\b(?:return\s+|case\s+[^:\n]+:\s*)$/.test(before)) return false;
  // Stay inside the computed name getter, excluding later switches over properties or error codes.
  const getter = before.slice(before.lastIndexOf("var "));
  return /^var\s+(?:name|eventName)\b/.test(getter) && getter.split("{").length > getter.split("}").length;
}

/** Unknown object_action names in native declarations and literal tracking calls. */
export function unknownNativeNames(files: SourceFile[], known: Set<string>): Hit[] {
  const hits: Hit[] = [];
  for (const f of files.filter((x) => nativeEnumFile(x.path))) {
    const source = f.text.replace(f.path.endsWith(".py") ? /#.*/g : /\/\/.*|\/\*[\s\S]*?\*\//g, (s) =>
      s.replace(/[^\n]/g, " "),
    );
    for (const m of source.matchAll(/(["'])([a-z][a-z0-9_]*)\1/g)) {
      const name = m[2] as string;
      if (!OBJECT_ACTION.test(name) || known.has(name) || (known instanceof CatalogueNames && known.props.has(name)))
        continue;
      const index = m.index ?? 0;
      if (eventPosition(f.path, source.slice(0, index), source.slice(index + m[0].length)))
        hits.push({ path: f.path, line: lineOf(source, index), name });
    }
  }
  return hits;
}

/** The ratchet counts kept in `telemetry/lint-baseline.json`: they may only go down. */
export type LintCounts = Record<"unknown_track" | "raw_sdk_import" | "native_unknown", number>;
export const LINT_KEYS = ["unknown_track", "raw_sdk_import", "native_unknown"] as const;

/** Counts above the baseline (a missing baseline is all zeros) and counts below it (lower the baseline). */
export function ratchet(now: LintCounts, baseline: Partial<LintCounts> | null): { up: string[]; down: string[] } {
  const up: string[] = [];
  const down: string[] = [];
  for (const key of LINT_KEYS) {
    const was = baseline?.[key] ?? 0;
    if (now[key] > was) up.push(`${key} ${was} -> ${now[key]}`);
    else if (now[key] < was) down.push(`${key} ${was} -> ${now[key]}`);
  }
  return { up, down };
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (k: string) => (IDENT.test(k) ? k : JSON.stringify(k));
const tsType = (t: PropType) => (Array.isArray(t) ? t.map((v) => JSON.stringify(v)).join(" | ") : t);

function propsBlock(props: Record<string, PropType>, required: (k: string) => boolean, indent: string): string[] {
  const entries = Object.entries(props);
  if (!entries.length) return [];
  return entries.map(([k, t]) => `${indent}${key(k)}${required(k) ? "" : "?"}: ${tsType(t)};`);
}

/**
 * `events.gen.ts` for a TS package: the names and property types `track` accepts (core events with their required
 * properties, catalogue events with optional ones), the legacy rename map and the activation event. The text is
 * already in the kit's Biome format, so the pre-commit formatter leaves it alone and `gen --check` stays clean.
 */
export function generateTs(c: Catalogue, source = "telemetry/events.json"): string {
  const out: string[] = [
    `// Generated by \`kit events gen\` from ${source}. Do not edit: change the catalogue and run it again.`,
    "",
    `export const PRODUCT = ${JSON.stringify(c.product)};`,
    "",
    "/** Properties per event name: core events (required keys) and this product's catalogue. */",
    "export interface EventProps {",
  ];
  const typeLine = (name: string, lines: string[]) =>
    lines.length ? [`  ${key(name)}: {`, ...lines, "  };"] : [`  ${key(name)}: Record<string, never>;`];
  for (const [name, def] of Object.entries(CORE))
    out.push(
      ...typeLine(
        name,
        propsBlock(def.props, (k) => def.required.includes(k), "    "),
      ),
    );
  const live = Object.entries(c.events ?? {}) as [string, CatalogueEvent][];
  for (const [name, ev] of live)
    out.push(
      ...typeLine(
        name,
        propsBlock(ev.props ?? {}, () => false, "    "),
      ),
    );
  out.push("}", "", "export type EventName = keyof EventProps;", "");
  out.push("/** Catalogue events marked deprecated: still accepted, never used in new code. */");
  const deprecated = live.filter(([, ev]) => ev.deprecated !== undefined).map(([n]) => JSON.stringify(n));
  out.push(`export const DEPRECATED: readonly EventName[] = [${deprecated.join(", ")}];`, "");
  const activation = c.activation ? JSON.stringify(c.activation.event) : "null";
  out.push(`export const ACTIVATION_EVENT: EventName | null = ${activation};`, "");
  out.push("/** Old wire names and what Watch renames them to (`legacy`). */");
  const legacy = Object.entries(c.legacy ?? {});
  if (!legacy.length) out.push("export const LEGACY: Record<string, string> = {};");
  else {
    out.push("export const LEGACY: Record<string, string> = {");
    for (const [from, to] of legacy)
      out.push(`  ${key(from)}: ${JSON.stringify(typeof to === "string" ? to : to.to)},`);
    out.push("};");
  }
  return `${out.join("\n")}\n`;
}

export interface Finding {
  key: string;
  message: string;
}

/** Money events are checked against the ledger (R48), never assumed missing because a store was quiet. */
const isMoney = (ev: CatalogueEvent) => Object.keys(ev.props ?? {}).includes("amount_cents");

/**
 * Audit findings from the names Watch saw in the window (`seen`: name -> count). `old` = the catalogue as it was one
 * window ago: only events that were already catalogued then can be missing, so a new event is not flagged before it
 * had its window.
 */
export function auditFindings(c: Catalogue, seen: Record<string, number>, old: Catalogue | null): Finding[] {
  const findings: Finding[] = [];
  const known = knownNames(c);
  for (const name of Object.keys(c.legacy ?? {})) known.add(name);
  for (const [name, count] of Object.entries(seen))
    if (count > 0 && !name.startsWith("$") && !known.has(name))
      findings.push({
        key: `telemetry/unknown/${name}`,
        message: `"${name}" is sent (${count} in the window) but is neither in telemetry/events.json nor in legacy`,
      });
  for (const [name, ev] of Object.entries(c.events ?? {})) {
    if (ev.deprecated !== undefined || isMoney(ev) || !old?.events?.[name]) continue;
    if ((seen[name] ?? 0) === 0)
      findings.push({
        key: `telemetry/missing/${name}`,
        message: `catalogue event "${name}" had no event in the window (${ev.q})`,
      });
  }
  return findings.sort((a, b) => a.key.localeCompare(b.key));
}
