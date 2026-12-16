// Which Watch issues a run may change (standard `security.md` rule 17, final review #9). A run fed by outsiders' text
// could be told by an injected line to close or claim every other issue (`result.json` `resolve`, a `Fixes:` trailer):
// below internal trust it changes only the issues it was given, read from structured data, never from free text.

import { lowest } from "./table.ts";

const ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/;

/** The precheck's `KIT_INPUT_ISSUES: <id> [<id> ...]` lines: the Watch issues it gave the run (structured only). */
export function inputIssues(stdout: string): string[] {
  const ids = new Set<string>();
  for (const m of stdout.matchAll(/^KIT_INPUT_ISSUES:[ \t]*(.*)$/gm))
    for (const x of (m[1] ?? "").split(/[\s,]+/)) if (ISSUE_ID.test(x)) ids.add(x);
  return [...ids];
}

/**
 * Watch issue ids the briefing gave the run as data: `short_id` (APP-12) of the watch provider's `urgent` and `open`
 * lists, read from the structured `kit context` reply (an id written inside a title never counts).
 */
export function briefingIssueIds(data: Record<string, unknown>): string[] {
  const providers = (data.providers ?? {}) as Record<string, { available?: boolean; data?: unknown } | undefined>;
  const w = providers.watch?.available ? (providers.watch.data as Record<string, unknown> | undefined) : undefined;
  const out = new Set<string>();
  for (const list of [w?.urgent, w?.open])
    if (Array.isArray(list))
      for (const i of list) {
        const id = (i as Record<string, unknown> | null)?.short_id;
        if (typeof id === "string" && ISSUE_ID.test(id)) out.add(id);
      }
  return [...out];
}

/**
 * The issues a run may change: resolve (`result.json`, no code change) only what it was given to work on (claimed,
 * the precheck's structured ids); a fix (`Fixes:` trailer) also what its briefing listed. Operator/internal runs:
 * every id (null). Unknown trust counts as untrusted.
 */
export function issueScope(trust: string | undefined, ids: Iterable<string>): Set<string> | null {
  const t = lowest(trust || "untrusted");
  return t === "operator" || t === "internal" ? null : new Set(ids);
}
