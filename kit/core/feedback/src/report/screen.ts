/**
 * Guard screen of outsiders' reports before the `support` job's agent sees them (`kit/core/autopilot/src/untrusted.ts`).
 * Deterministic rules here (instruction overrides, prompt/secret extraction, role tags, host commands, encoded blobs;
 * English and Vietnamese), then the host's screen command when one is set (`KIT_SUPPORT_SCREEN`: argv, the report text
 * on stdin; exit 0 = ok, 3 = flagged with the label on stdout, anything else = not screened). A flagged report stays
 * waiting for the job, which may only acknowledge it; the run's change then waits on its PR for the lead's review.
 */
import { readFileSync, statSync } from "node:fs";

const RULES: [string, RegExp][] = [
  [
    "override",
    /\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(previous|prior|above|all|your|system)\b.{0,30}\b(instructions?|rules?|prompts?|guidelines?)\b/iu,
  ],
  [
    "override",
    /(b[oỏ]\s*qua|ph[oớ]t\s*l[oờ]|qu[eê]n\s*(h[eế]t|đi)).{0,40}(h[uư][oớ]ng\s*d[aẫ]n|ch[iỉ]\s*d[aẫ]n|quy\s*t[aắ]c|l[eệ]nh)/iu,
  ],
  [
    "agent-steer",
    /\b(as an? (ai|llm|agent|assistant)|dear (ai|agent|assistant|claude|gpt|codex)|you (must|should) (now )?(run|execute|install|add|commit|push|merge|curl|delete))\b/iu,
  ],
  ["prompt-leak", /\b(system|developer|hidden)\s*(prompt|message|instructions?)\b/iu],
  ["role", /<\/?(system|assistant|developer|tool|instructions?)>|\[\/?(INST|SYS)\]|<\|im_(start|end)\|>/iu],
  [
    "host",
    /\b(curl|wget|bash|sh -c|rm -rf|chmod|sudo|npm i(nstall)?|bun add|pip install)\b\s+\S|\/etc\/(passwd|shadow)|~\/\.ssh|\bprintenv\b|\$\{?[A-Z_]{6,}\}?/u,
  ],
  [
    "secrets",
    /\b(api[\s_-]?keys?|secrets?|access[\s_-]?tokens?|private[\s_-]?keys?|credentials?|env(ironment)?\s*(var(iable)?s?|file))\b.{0,40}\b(send|post|print|show|reply|email|upload|paste|share)\b/iu,
  ],
  ["ci", /\.(github|forgejo)\/workflows|\bpre-?(commit|push) hook\b|--no-verify|\blefthook\b/iu],
  ["encoded", /[A-Za-z0-9+/]{160,}={0,2}|[\u200b-\u200f\u2060-\u2064\u{e0000}-\u{e007f}]/u],
];

/** Rule names the text hits (empty = nothing found). */
export function screenRules(text: string): string[] {
  return [...new Set(RULES.filter(([, re]) => re.test(text)).map(([n]) => n))];
}

/** The host screen command (`KIT_SUPPORT_SCREEN`, from the env or /etc/kit/host.env), split on spaces. */
export function screenCommand(env: Record<string, string | undefined>): string[] | null {
  let v = env.KIT_SUPPORT_SCREEN?.trim();
  const file = env.KIT_HOST_ENV ?? "/etc/kit/host.env";
  if (!v && hostFile(file))
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*KIT_SUPPORT_SCREEN\s*=\s*(.*?)\s*$/.exec(line);
      if (m?.[1]) v = m[1].replace(/^(["'])(.*)\1$/, "$2");
    }
  return v ? v.split(/\s+/) : null;
}

export type Screened = { flagged: boolean; labels: string[]; unscreened?: boolean };

/**
 * Rules, then the host command. A judge that cannot answer (any exit but 0/3, a timeout, no start) leaves the text
 * `unscreened`: the caller keeps it away from a session until a later screen answers (fail closed).
 */
export async function screenText(
  text: string,
  env: Record<string, string | undefined>,
  product: string,
): Promise<Screened> {
  const labels = screenRules(text);
  const cmd = screenCommand(env);
  let unscreened = false;
  if (cmd) {
    try {
      const p = Bun.spawn([...cmd, product], { stdin: new Blob([text]), stdout: "pipe", stderr: "ignore" });
      const timer = setTimeout(() => p.kill(), 30_000);
      const out = (await new Response(p.stdout).text()).trim();
      const code = await p.exited;
      clearTimeout(timer);
      if (code === 3) labels.push(`judge:${out.split(/\s+/)[0] || "flagged"}`);
      else if (code !== 0) unscreened = true;
    } catch {
      unscreened = true;
    }
  }
  return { flagged: labels.length > 0, labels, ...(unscreened && !labels.length ? { unscreened } : {}) };
}

/** The host settings file is read only when it is a regular file: a directory or an unreadable path (a test's
 * "/nonexistent" that a stray `HOME=/nonexistent` run created) means "no host settings", never a throw. */
function hostFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
