import type { ReportSink } from "./autopilot.ts";

/**
 * Report delivery to the configured sinks (webhook, mail relay, command): the one seam every autopilot, Hub and
 * Watch message leaves through. Lives in core/config so services and products keep it with thin vendoring.
 */

/** What delivery reads of the settings: only the sinks. */
export interface ReportSettings {
  report: { sinks: ReportSink[] };
}

/** One message to send. */
export interface ReportMessage {
  product: string;
  job: string;
  severity: string;
  text: string;
}

/** Runs a `run` sink's command (argv, stdin = the text). */
export type ReportExec = (
  cmd: string[],
  opts?: { env?: Record<string, string>; timeoutS?: number; stdin?: string },
) => Promise<{ code: number }>;

export const sinkShell = (command: string): string[] =>
  process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", command] : ["/bin/sh", "-c", command];

/**
 * Default command runner of a `run` sink: the parent environment plus the sink's variables, in its own process group;
 * past timeoutS the whole group gets SIGTERM, then SIGKILL 2 s later, and the run counts as failed (124) even when the
 * shell exits 0, so a sender that survived cannot deliver behind a retry.
 */
export const spawnExec: ReportExec = async (cmd, opts = {}) => {
  const p = Bun.spawn(cmd, {
    env: { ...process.env, ...(opts.env ?? {}) },
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  let timedOut = false;
  const group = (signal: NodeJS.Signals) => {
    try {
      // Windows has no POSIX process groups: taskkill ends the whole tree
      if (process.platform === "win32") Bun.spawnSync(["taskkill", "/pid", String(p.pid), "/T", "/F"]);
      else process.kill(-p.pid, signal);
    } catch {
      // already gone
    }
  };
  const timer = setTimeout(
    () => {
      timedOut = true;
      group("SIGTERM");
      setTimeout(() => group("SIGKILL"), 2000).unref?.();
    },
    (opts.timeoutS ?? 60) * 1000,
  );
  const code = await p.exited.finally(() => clearTimeout(timer));
  if (timedOut) group("SIGKILL");
  return { code: timedOut ? 124 : code };
};

/** Hard cap: at most `maxLines` lines and `max` characters. The first line (the project) is never shortened. */
export function cap(text: string, max: number, maxLines = 6): string {
  const lines = text.split("\n").filter(Boolean).slice(0, maxLines);
  for (let over = lines.join("\n").length - max; over > 0; over = lines.join("\n").length - max) {
    const i = lines.reduce((best, l, n) => (n > 0 && l.length > (lines[best]?.length ?? 0) ? n : best), 1);
    const line = lines[i] ?? "";
    if (lines.length < 2 || line.length <= 24) break;
    lines[i] = `${line.slice(0, Math.max(23, line.length - over - 1))}…`;
  }
  return lines.join("\n").slice(0, max);
}

/** The mail body of a report for a `mail` sink: the first line as subject, the text as is and as escaped HTML. */
export function reportMail(to: string, row: Pick<ReportMessage, "text">) {
  const esc = (text: string) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] ?? c);
  const subject = (row.text.split("\n")[0] ?? "").trim().slice(0, 200) || "report";
  return { to, subject, text: row.text, html: `<pre style="font:inherit;white-space:pre-wrap">${esc(row.text)}</pre>` };
}

export interface ReportIo {
  exec?: ReportExec;
  /** Receives only a safe exit code, or null if the runner could not start or complete. */
  onCommandFailure?: (code: number | null) => void;
  /** Stand-in for the network in tests. */
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: number;
}

/** The one seam every message leaves through. True when every configured sink took it. */
export async function deliver<R extends ReportMessage>(s: ReportSettings, row: R, io: ReportIo = {}): Promise<boolean> {
  const env = io.env ?? process.env;
  let ok = true;
  for (const sink of s.report.sinks) {
    try {
      if (sink.type === "webhook") {
        const url = env[sink.urlEnv];
        if (!url) throw new Error(`${sink.urlEnv} is not set`);
        const body = { text: row.text, content: row.text, product: row.product, job: row.job, severity: row.severity };
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else if (sink.type === "mail") {
        const url = env[sink.urlEnv];
        if (!url) throw new Error(`${sink.urlEnv} is not set`);
        const secret = sink.secretEnv ? env[sink.secretEnv] : undefined;
        if (sink.secretEnv && !secret) throw new Error(`${sink.secretEnv} is not set`);
        const res = await (io.fetch ?? fetch)(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(secret ? { authorization: `Bearer ${secret}`, "x-watch-relay-secret": secret } : {}),
          },
          body: JSON.stringify(reportMail(sink.to, row)),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else {
        const vars = { KIT_REPORT_PRODUCT: row.product, KIT_REPORT_JOB: row.job, KIT_REPORT_SEVERITY: row.severity };
        let code: number | null = null;
        try {
          ({ code } = await (io.exec ?? spawnExec)(sinkShell(sink.run), { stdin: row.text, env: vars, timeoutS: 60 }));
        } catch {
          // Diagnostics must not include command text, message payload, or child output.
        }
        if (code !== 0) {
          ok = false;
          io.onCommandFailure?.(code);
        }
      }
    } catch {
      ok = false;
    }
  }
  return ok;
}
