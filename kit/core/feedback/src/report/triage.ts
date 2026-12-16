/**
 * Zero-token triage of a product's open feedback reports (`docs/standards/support.md` rule 3), run by the `support`
 * job's precheck before it decides whether a session is needed:
 *
 * - our own test reports (an explicit test marker in the text) are closed `wont_fix` with a note;
 * - unsolicited sales mail that came in through the support mailbox (guest posts, backlinks, "free audit", cold
 *   follow-ups) is closed `wont_fix` with a note and never answered. Only mail is judged: a report sent from inside
 *   the product is never closed as spam;
 * - what is left and comes from a real user is `waiting`: every `new` report, and a `triaged` report that is not a bug
 *   (a question the bug job looked at and could not settle). Reports open longer than 48 h are `stale`.
 *
 * Rules are deliberately narrow (two independent sales signals): a real user's mail must never be closed unread.
 */

export type TriageReport = {
  id: string;
  kind: string;
  status: string;
  internal?: boolean;
  created_at: number;
  bug_id?: string | null;
  message?: string | null;
  message_preview?: string | null;
  install?: { kind?: string | null } | null;
  diagnostics?: Record<string, unknown> | null;
  deleted?: boolean;
};

export type Verdict = { close: "internal_test" | "spam"; note: string } | null;

/** One admin connection to the Feedback service: its HTTP admin API, or the host's `feedbackctl`. */
export interface FeedbackAdmin {
  list(app: string): Promise<TriageReport[]>;
  show(id: string): Promise<TriageReport>;
  setStatus(id: string, status: string, note: string): Promise<void>;
  /** the report with every mail in and out (`GET /feedback/:id/thread`; a boxed support run's prefetch) */
  thread(id: string): Promise<{
    report: TriageReport & Record<string, unknown>;
    do_not_contact?: boolean;
    can_email?: boolean | string;
    messages: { direction: string; subject?: string | null; body?: string | null; created_at?: number }[];
  }>;
  /** mail the reporter (a boxed support run's checked `reply` effect) */
  reply(id: string, text: string): Promise<void>;
  /** link the report to a bug id */
  link(id: string, bug: string): Promise<void>;
}

export const STALE_MS = 48 * 3600_000;

const TEST_MARKERS = [/\[internal test\]/i, /\bTEST feedback-audit\b/, /\bintake test\b/i];

/** Sales signals; spam needs two different ones. Each is a phrase a user asking about the product would not write. */
const SALES_SIGNALS: [string, RegExp][] = [
  ["guest post", /\bguest[- ]?post(s|ing)?\b/i],
  ["backlinks", /\bback ?links?\b/i],
  ["DA/DR", /\b(high )?(DA|DR)\s*\/\s*(DA|DR)\b|\bhigh (DA|DR)\b/i],
  ["dofollow", /\bdo-?follow\b/i],
  ["SEO pitch", /\bSEO (services?|specialist|agency|expert|campaigns?)\b/i],
  ["link selling", /\b(sponsored (post|article)s?|link insertions?|niche edits?)\b/i],
  [
    "prices offer",
    /\b(send|share) (you )?(a few|some|a list of) [\w ]{0,20}(sites|options|examples)\b|\bwith prices\b/i,
  ],
  ["free audit", /\b(free|quick|complimentary) [\w ]{0,15}audit\b/i],
  ["launch congrats", /\bcongrat(s|ulations) on (the|your) launch\b/i],
  [
    "saw it on a launch site",
    /\bsaw [^\n]{1,60}?\bon (product ?hunt|\w*launch\w*|betalist|hacker ?news|indie ?hackers)\b/i,
  ],
  ["no sign-up needed", /\bno sign-?up (needed|required)\b/i],
  [
    "cold follow-up",
    /\b(still (want|interested|keen)|just (following|checking) (up|in)|bump(ing)? this|following up on my)\b/i,
  ],
  ["call pitch", /\b(book|schedule|hop on|jump on) a (quick |short )?(call|demo|chat)\b/i],
  [
    "agency pitch",
    /\b(our|my) (agency|team) (can|will|helps?)\b|\bwe help (startups|founders|apps|companies|businesses)\b/i,
  ],
  ["marketing footer", /\b(unsubscribe|opt[- ]out)\b|\breply ["']?stop\b/i],
];

/** A quoted earlier mail that is not ours ("On <date>, X <x@y> wrote:" without our team address). */
const QUOTED = /\bOn [\s\S]{3,160}?wrote:/;

function fromMail(r: TriageReport): boolean {
  return r.install?.kind === "email" || typeof r.diagnostics?.email_subject === "string";
}

function text(r: TriageReport): string {
  const subject = typeof r.diagnostics?.email_subject === "string" ? r.diagnostics.email_subject : "";
  return `${subject}\n${r.message ?? r.message_preview ?? ""}`;
}

/** The sales signals found in a mail report's subject and text (empty for in-product reports). */
export function salesSignals(r: TriageReport): string[] {
  if (!fromMail(r)) return [];
  const t = text(r);
  const hits = SALES_SIGNALS.filter(([, re]) => re.test(t)).map(([name]) => name);
  const quote = QUOTED.exec(t)?.[0];
  if (quote && !/\bteam@/i.test(quote)) hits.push("quoted cold thread");
  return hits;
}

/** What the sweep closes without a session, or null (a person decides). */
export function classifyReport(r: TriageReport): Verdict {
  if (r.bug_id) return null;
  const t = text(r);
  if (TEST_MARKERS.some((re) => re.test(t)) || (r.internal && /\btest(ing)?\b/i.test(t) && /\bignore\b/i.test(t)))
    return { close: "internal_test", note: "auto-triage: our own test report (test marker in the text). Closed." };
  if (r.kind === "bug") return null;
  const hits = salesSignals(r);
  if (hits.length >= 2)
    return {
      close: "spam",
      note: `auto-triage: unsolicited sales mail (${hits.slice(0, 4).join(", ")}). Closed, no reply.`.slice(0, 480),
    };
  return null;
}

/** A real user's report a person (the support job) still has to settle. */
export function isWaiting(r: TriageReport): boolean {
  if (r.internal || r.deleted) return false;
  if (r.status === "new") return true;
  return r.status === "triaged" && r.kind !== "bug" && !r.bug_id;
}

export type SweepResult = {
  closed: { id: string; close: string }[];
  waiting: TriageReport[];
  stale: TriageReport[];
  errors: string[];
};

/** Closes tests and spam, then lists what still waits. `apply: false` only reports what it would close. */
export async function sweep(
  admin: FeedbackAdmin,
  app: string,
  { apply = true, now = Date.now() }: { apply?: boolean; now?: number } = {},
): Promise<SweepResult> {
  const out: SweepResult = { closed: [], waiting: [], stale: [], errors: [] };
  for (const row of await admin.list(app)) {
    if (row.deleted) continue;
    let r = row;
    // the list carries a preview only; mail headers and the full text are on the report
    if (!r.bug_id && (r.status === "new" || r.status === "triaged")) {
      try {
        r = { ...row, ...(await admin.show(row.id)) };
      } catch (error) {
        out.errors.push(`${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const verdict = r.status === "new" || r.status === "triaged" ? classifyReport(r) : null;
    if (verdict) {
      if (apply) {
        try {
          await admin.setStatus(r.id, "wont_fix", verdict.note);
        } catch (error) {
          out.errors.push(`${r.id}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
      }
      out.closed.push({ id: r.id, close: verdict.close });
      continue;
    }
    if (isWaiting(r)) out.waiting.push(r);
    if (!r.internal && now - r.created_at > STALE_MS) out.stale.push(r);
  }
  return out;
}

/** The Feedback service's admin API (`services/feedback/docs/API.md`), as `feedbackctl` uses it. */
export function apiAdmin(
  base: string,
  token: string,
  fetcher: typeof fetch = fetch,
  actor = "support-triage",
): FeedbackAdmin {
  const root = base.replace(/\/+$/, "");
  const headers = { authorization: `Bearer ${token}`, "x-actor": actor };
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetcher(`${root}${path}`, {
      ...init,
      headers: { ...headers, ...(init.body ? { "content-type": "application/json" } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`feedback service answered ${res.status}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  return {
    async list(app) {
      const body = await call(`/admin/v1/feedback?app=${encodeURIComponent(app)}&status=open&limit=100`);
      if (!Array.isArray(body.reports)) throw new Error("unexpected answer (no reports)");
      return body.reports as TriageReport[];
    },
    async show(id) {
      const body = await call(`/admin/v1/feedback/${encodeURIComponent(id)}`);
      return (body.report ?? body) as TriageReport;
    },
    async setStatus(id, status, note) {
      await call(`/admin/v1/feedback/${encodeURIComponent(id)}/status`, {
        method: "POST",
        body: JSON.stringify({ status, note }),
      });
    },
    async thread(id) {
      const body = await call(`/admin/v1/feedback/${encodeURIComponent(id)}/thread`);
      if (!body.report || !Array.isArray(body.messages)) throw new Error("unexpected answer (no thread)");
      return body as Awaited<ReturnType<FeedbackAdmin["thread"]>>;
    },
    async reply(id, text) {
      await call(`/admin/v1/feedback/${encodeURIComponent(id)}/reply`, {
        method: "POST",
        body: JSON.stringify({ text }),
      });
    },
    async link(id, bug) {
      await call(`/admin/v1/feedback/${encodeURIComponent(id)}/link`, {
        method: "POST",
        body: JSON.stringify({ bug_id: bug }),
      });
    },
  };
}

/** The host's `feedbackctl` (it reads the admin token from the host's secret store; the token never enters here). */
export function cliAdmin(bin: string, actor = "autopilot-triage"): FeedbackAdmin {
  const run = async (args: string[]) => {
    const child = Bun.spawn([bin, "--env", "prod", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, FEEDBACKCTL_ACTOR: actor },
    });
    const timer = setTimeout(() => child.kill(), 30_000);
    const out = await new Response(child.stdout).text();
    const code = await child.exited;
    clearTimeout(timer);
    if (code !== 0) throw new Error(`feedbackctl ${args[0]} exited with ${code}`);
    return out;
  };
  return {
    async list(app) {
      const body = JSON.parse(await run(["list", "--app", app, "--status", "open", "--limit", "100", "--json"]));
      if (!Array.isArray(body.reports)) throw new Error("unexpected answer (no reports)");
      return body.reports as TriageReport[];
    },
    async show(id) {
      const body = JSON.parse(await run(["show", id, "--no-download", "--json"]));
      return (body.report ?? body) as TriageReport;
    },
    async setStatus(id, status, note) {
      await run(["status", id, status, "--note", note]);
    },
    async thread(id) {
      const body = JSON.parse(await run(["thread", id, "--json"]));
      if (!body.report || !Array.isArray(body.messages)) throw new Error("unexpected answer (no thread)");
      return body;
    },
    async reply(id, text) {
      await run(["reply", id, "--text", text]);
    },
    async link(id, bug) {
      await run(["link", id, bug]);
    },
  };
}
