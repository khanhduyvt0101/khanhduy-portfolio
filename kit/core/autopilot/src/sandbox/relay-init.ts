// `autopilot sandbox relay init`: writes the host's model relay file (`KIT_SANDBOX_RELAY`, `relay.ts`) from the
// operator's own model login, so a buyer's machine boxes sessions without our platform. The credential comes from the
// provider's usual environment variable or stdin, never an argument, and is never printed; the file is the runner's,
// 0600, written atomically and checked with the same `loadRelay` the runner uses.

import { closeSync, constants, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadRelay } from "./relay.ts";

interface Provider {
  /** where the credential comes from (also what `claude setup-token` / the vendor console prints) */
  env: string;
  upstream: string;
  headers: (credential: string) => Record<string, string>;
  /** placeholders the session's CLI gets so it talks to the relay (no secret) */
  sessionEnv: Record<string, string>;
  allow: string[];
  models: string[];
  /** the host's KIT_AGENT_CONTAINED driver that goes with it */
  driver: string;
}

const CLAUDE_ALLOW = ["POST /v1/messages", "POST /v1/messages/count_tokens"];
const CLAUDE_MODELS = ["claude-sonnet-*", "claude-haiku-*"];

export const PROVIDERS: Record<string, Provider> = {
  // a Claude subscription: `claude setup-token` prints a long-lived token for it
  "claude-plan": {
    env: "CLAUDE_CODE_OAUTH_TOKEN",
    upstream: "https://api.anthropic.com",
    headers: (v) => ({ authorization: `Bearer ${v}` }),
    sessionEnv: { CLAUDE_CODE_OAUTH_TOKEN: "kit-relay" },
    allow: CLAUDE_ALLOW,
    models: CLAUDE_MODELS,
    driver: "claude-code (with --cost plan)",
  },
  anthropic: {
    env: "ANTHROPIC_API_KEY",
    upstream: "https://api.anthropic.com",
    headers: (v) => ({ "x-api-key": v }),
    sessionEnv: {},
    allow: CLAUDE_ALLOW,
    models: CLAUDE_MODELS,
    driver: "claude-code",
  },
  // an OpenAI API key; a ChatGPT login cannot go through a header relay
  openai: {
    env: "OPENAI_API_KEY",
    upstream: "https://api.openai.com",
    headers: (v) => ({ authorization: `Bearer ${v}` }),
    sessionEnv: {},
    allow: ["POST /v1/responses", "POST /v1/chat/completions", "GET /v1/models"],
    models: [],
    driver: "codex",
  },
};

export const DEFAULT_RELAY_FILE = "/etc/kit/sandbox-relay.json";

/** The relay file's JSON for one provider and credential (caps: the relay's defaults). */
export function renderRelay(provider: string, credential: string, models?: string[]): string {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`unknown provider ${provider} (${Object.keys(PROVIDERS).join(", ")})`);
  if (!credential.trim() || /\s/.test(credential.trim())) throw new Error(`no usable credential for ${provider}`);
  return `${JSON.stringify(
    {
      upstream: p.upstream,
      headers: p.headers(credential.trim()),
      env: p.sessionEnv,
      allow: p.allow,
      models: models ?? p.models,
    },
    null,
    2,
  )}\n`;
}

/** Atomic 0600 write; a link at the target is refused (root would write through it). */
export function writeRelay(file: string, body: string): void {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`${file} exists and is not a regular file`);
  const tmp = join(dirname(file), `.${Date.now()}-${process.pid}.relay-new`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The file's body when it is a regular 0600 file of this user (what the runner accepts), else null. */
function currentRelay(file: string): string | null {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isFile() || st.mode & 0o077 || st.uid !== process.getuid?.()) return null;
  return readFileSync(file, "utf8");
}

async function wanted(
  flags: Record<string, string>,
  env: Record<string, string | undefined>,
  stdin: () => Promise<string>,
): Promise<{ provider: string; p: Provider; models?: string[]; file: string; body: string }> {
  const provider = flags.provider ?? "";
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`--provider ${Object.keys(PROVIDERS).join("|")} is required`);
  const credential = flags.stdin === "1" ? await stdin() : (env[p.env] ?? "");
  if (!credential.trim()) throw new Error(`set ${p.env} (or pipe it with --stdin): the login is never an argument`);
  const models = flags.models
    ?.split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const file = flags.out || DEFAULT_RELAY_FILE;
  return { provider, p, models, file, body: renderRelay(provider, credential, models) };
}

/**
 * `sandbox relay init --check`: does the relay file equal what `init` would write from this login (same provider,
 * models, credential) and is it a 0600 file of this user? Changes nothing, prints no secret, so an installer's
 * `--check` can report a rotated login or a hand-edited file as drift.
 */
export async function relayCheck(
  flags: Record<string, string>,
  env: Record<string, string | undefined> = process.env,
  stdin: () => Promise<string> = () => Bun.stdin.text(),
): Promise<{ ok: boolean; human: string }> {
  const w = await wanted(flags, env, stdin);
  return currentRelay(w.file) === w.body
    ? { ok: true, human: `${w.file}: no drift` }
    : { ok: false, human: `differs: ${w.file}` };
}

/** `sandbox relay init`: returns the human line (no secret in it). An identical file is left as it is. */
export async function relayInit(
  flags: Record<string, string>,
  env: Record<string, string | undefined> = process.env,
  stdin: () => Promise<string> = () => Bun.stdin.text(),
): Promise<string> {
  const { provider, p, models, file, body } = await wanted(flags, env, stdin);
  if (currentRelay(file) === body) {
    loadRelay(file);
    return `${file} unchanged (${provider})`;
  }
  writeRelay(file, body);
  loadRelay(file); // the runner's own check: owner, mode, upstream, credential header
  return [
    `wrote ${file} (0600, ${provider}: ${p.upstream}, models ${(models ?? p.models).join(",") || "any"})`,
    `host env: KIT_SANDBOX_RELAY=${file}; KIT_AGENT_CONTAINED = the ${p.driver} driver; then \`autopilot sandbox check\``,
  ].join("\n");
}
