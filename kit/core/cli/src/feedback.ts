import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { readText, tryReadJson, writeText } from "./fsx.ts";
import { licenceOriginProblem } from "./licence-trust.ts";
import { LICENSE_KEY_ENV } from "./license.ts";
import { KitError } from "./result.ts";
import { seatHeaders, seatHint } from "./seat-session.ts";

/**
 * Feedback extension point, off unless configured: `feedback` in a kit checkout's `kit.json`, copied to
 * `kit.feedback` of `.kit/manifest.json` in every repo made from that kit. `kit feedback send` posts a bug report,
 * feature request or question about the kit itself to `url`; `kit feedback list` reads the items this licence sent.
 * Without the configuration the command says so and exits non-zero; nothing is sent, written or printed elsewhere.
 *
 * Wire contract (the receiving server implements it):
 * - `POST <url>` JSON `{ id, kind, title, body, attachments: { doctor? }, client, created_at }`; `id` is a UUID the
 *   client keeps across retries (the server treats a repeat as the same item). Answers: 200/201 `{ id, status }`,
 *   400 invalid, 401/403 refused (no key, invalid or revoked), 413 too large, 429 or 5xx = try later.
 * - `GET <url>` -> `{ items: [{ id, kind, title, status, created_at, updated_at?, note? }] }`, the caller's items only.
 *   `note` is explicitly public text, never an internal event or status history.
 * - `auth: "license"`: the licence key from env `KIT_LICENSE_KEY` in header `x-license-key`. It is never printed,
 *   written to the outbox or put in the body.
 */
export interface FeedbackConfig {
  url: string;
  auth?: "license" | "none";
}

export const FEEDBACK_KINDS = ["bug", "feature", "question", "other"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const LIMITS = { title: 200, body: 20_000, doctor: 20_000 } as const;
/** Queued items and the log of sent ones; the directory ignores itself in git. */
export const OUTBOX_DIR = ".kit/feedback-outbox";
const SENT_LOG = "sent.jsonl";
const TIMEOUT_MS = 15_000;

/** Replaced in tests: no real network. */
export const feedbackDeps = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  now: (): number => Date.now(),
};

export function feedbackConfigProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["feedback must be an object"];
  const c = value as Record<string, unknown>;
  const problems: string[] = [];
  let url: URL | null = null;
  try {
    url = typeof c.url === "string" ? new URL(c.url) : null;
  } catch {}
  if (!url || !/^https?:$/.test(url.protocol)) problems.push("feedback.url must be an http(s) URL");
  if (c.auth !== undefined && c.auth !== "license" && c.auth !== "none")
    problems.push('feedback.auth must be "license" or "none"');
  return problems;
}

function validated(value: unknown, where: string): FeedbackConfig | null {
  if (value === undefined || value === null) return null;
  const problems = feedbackConfigProblems(value);
  if (problems.length) throw new KitError(`${where}: ${problems[0]}`, 1, { problems });
  return value as FeedbackConfig;
}

/** `feedback` of a kit checkout's `kit.json`, or null (the default: off). */
export function kitFeedback(kitRoot: string): FeedbackConfig | null {
  return validated(tryReadJson<{ feedback?: unknown }>(join(kitRoot, "kit.json"))?.feedback, "kit.json");
}

/** The configuration that applies to `root`: its manifest's `kit.feedback`, else its own `kit.json`. */
export function feedbackFor(root: string): FeedbackConfig | null {
  const manifest = tryReadJson<{ kit?: { feedback?: unknown } }>(join(root, ".kit", "manifest.json"));
  return validated(manifest?.kit?.feedback, ".kit/manifest.json kit.feedback") ?? kitFeedback(root);
}

export interface ClientInfo {
  kit: string;
  version: string;
  commit?: string;
  edition: string;
  platforms: string[];
  os: string;
  runtime: string;
  /** `key_id` of `.kit/license.json`, when the repo has one: never the key. */
  licenseKeyId?: string;
}

/** What the request says about the sender: kit name and version, packs, OS and runtime. Nothing personal. */
export function clientInfo(root: string): ClientInfo {
  type Raw = { kit?: { version?: string; tagPrefix?: string; commit?: string }; platforms?: Record<string, unknown> };
  const manifest = tryReadJson<Raw>(join(root, ".kit", "manifest.json"));
  const kitJson = tryReadJson<{ name?: string; version?: string; productPlatforms?: string[] }>(join(root, "kit.json"));
  const name = manifest?.kit?.tagPrefix?.replace(/@$/, "") || kitJson?.name || "unknown";
  const keyId = tryReadJson<{ key_id?: unknown }>(join(root, ".kit", "license.json"))?.key_id;
  return {
    kit: name,
    version: manifest?.kit?.version || kitJson?.version || "unknown",
    ...(manifest?.kit?.commit ? { commit: manifest.kit.commit } : {}),
    edition: name,
    platforms: Object.keys(manifest?.platforms ?? {}),
    os: `${process.platform} ${release()} ${process.arch}`,
    runtime: `bun ${Bun.version}`,
    ...(typeof keyId === "string" && keyId ? { licenseKeyId: keyId } : {}),
  };
}

export interface Item {
  id: string;
  kind: FeedbackKind;
  title: string;
  body: string;
  attachments: { doctor?: string };
  client: ClientInfo;
  created_at: string;
}

/** `text` without any env value long enough to be a credential (the licence key among them). */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const values = Object.values(env)
    .filter((value): value is string => typeof value === "string" && value.length >= 12)
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of values) out = out.replaceAll(value, "<redacted>");
  return out;
}

export function newItem(
  root: string,
  input: { kind: string; title: string; body: string; doctor?: string },
  env: NodeJS.ProcessEnv = process.env,
): Item {
  if (!(FEEDBACK_KINDS as readonly string[]).includes(input.kind))
    throw new KitError(`--kind must be one of ${FEEDBACK_KINDS.join(", ")}`);
  const title = redactSecrets(input.title.trim(), env);
  const body = redactSecrets(input.body.trim(), env);
  if (!title) throw new KitError("--title is required: one line naming the problem or the request");
  if (!body)
    throw new KitError("a body is required: --body <text>, or the text on stdin (what you did, saw, expected)");
  if (title.length > LIMITS.title) throw new KitError(`--title is longer than ${LIMITS.title} characters`);
  if (body.length > LIMITS.body) throw new KitError(`the body is longer than ${LIMITS.body} characters`);
  const doctor = input.doctor === undefined ? undefined : redactSecrets(input.doctor, env).slice(0, LIMITS.doctor);
  return {
    id: crypto.randomUUID(),
    kind: input.kind as FeedbackKind,
    title,
    body,
    attachments: doctor === undefined ? {} : { doctor },
    client: clientInfo(root),
    created_at: new Date(feedbackDeps.now()).toISOString(),
  };
}

/** Seat headers (`seat-session.ts`) for a feedback server that authenticates with the licence. */
const seatHeadersFor = async (config: FeedbackConfig, env: NodeJS.ProcessEnv) =>
  (config.auth ?? "license") === "license" ? await seatHeaders(config.url, env) : {};

function headers(config: FeedbackConfig, env: NodeJS.ProcessEnv, version: string): Record<string, string> {
  const out: Record<string, string> = { accept: "application/json", "user-agent": `kit/${version}` };
  if ((config.auth ?? "license") === "license") {
    // The key goes only to a trusted licence server origin, never to one named only by the project (licence-trust.ts).
    const untrusted = licenceOriginProblem(config.url, "feedback server");
    if (untrusted) throw new KitError(untrusted, 14, { state: "untrusted" });
    const key = env[LICENSE_KEY_ENV]?.trim();
    if (!key)
      throw new KitError(`no licence key: ${LICENSE_KEY_ENV} is not set (feedback is sent with the licence key)`, 10, {
        state: "no-key",
      });
    out["x-license-key"] = key;
  }
  return out;
}

export type SendOutcome =
  | { state: "sent"; id: string; status: string }
  | { state: "queued"; id: string; why: string }
  | { state: "refused"; id: string; http: number; error: string };

/** One POST. Network errors, timeouts, 429 and 5xx are "try later"; other non-2xx answers are final. */
export async function post(config: FeedbackConfig, item: Item, env: NodeJS.ProcessEnv): Promise<SendOutcome> {
  const head = { ...headers(config, env, item.client.version), ...(await seatHeadersFor(config, env)) };
  let response: Response;
  try {
    response = await feedbackDeps.fetch(config.url, {
      method: "POST",
      headers: { ...head, "content-type": "application/json" },
      body: JSON.stringify(item),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // A redirect would carry the key header to the next address: never followed.
      redirect: "manual",
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const why = typeof code === "string" ? code : error instanceof Error ? error.name : "network error";
    return { state: "queued", id: item.id, why };
  }
  if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect")
    return { state: "refused", id: item.id, http: response.status, error: "redirect (not followed)" };
  const hint = seatHint(config.url, response);
  if (hint) console.error(hint);
  const answer = (await response.json().catch(() => ({}))) as { status?: unknown; error?: unknown };
  if (response.ok) return { state: "sent", id: item.id, status: String(answer.status ?? "received") };
  if (response.status === 429 || response.status >= 500)
    return { state: "queued", id: item.id, why: `HTTP ${response.status}` };
  return { state: "refused", id: item.id, http: response.status, error: String(answer.error ?? "refused") };
}

const outbox = (root: string) => join(root, OUTBOX_DIR);

function ensureOutbox(root: string): void {
  mkdirSync(outbox(root), { recursive: true });
  const ignore = join(outbox(root), ".gitignore");
  if (!existsSync(ignore)) writeText(ignore, "*\n");
}

export function queue(root: string, item: Item): void {
  ensureOutbox(root);
  writeText(join(outbox(root), `${item.id}.json`), `${JSON.stringify(item, null, 2)}\n`);
}

export function queued(root: string): Item[] {
  if (!existsSync(outbox(root))) return [];
  return readdirSync(outbox(root))
    .filter((name) => /^[\w-]+\.json$/.test(name))
    .sort()
    .flatMap((name) => {
      const item = tryReadJson<Item>(join(outbox(root), name));
      return item?.id ? [item] : [];
    });
}

export interface SentEntry {
  id: string;
  kind: string;
  title: string;
  sent_at: string;
  status: string;
}

export function recordSent(root: string, item: Item, status: string): void {
  ensureOutbox(root);
  const file = join(outbox(root), SENT_LOG);
  const line: SentEntry = {
    id: item.id,
    kind: item.kind,
    title: item.title,
    sent_at: new Date(feedbackDeps.now()).toISOString(),
    status,
  };
  writeText(file, `${readText(file) ?? ""}${JSON.stringify(line)}\n`);
  rmSync(join(outbox(root), `${item.id}.json`), { force: true });
}

export function sentLog(root: string): SentEntry[] {
  return (readText(join(outbox(root), SENT_LOG)) ?? "")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as SentEntry];
      } catch {
        return [];
      }
    });
}

/** Sends every queued item once; stops at the first "try later" (the network is still down). */
export async function flush(root: string, config: FeedbackConfig, env: NodeJS.ProcessEnv): Promise<SendOutcome[]> {
  const results: SendOutcome[] = [];
  for (const item of queued(root)) {
    const outcome = await post(config, item, env);
    results.push(outcome);
    if (outcome.state === "sent") recordSent(root, item, outcome.status);
    else if (outcome.state === "refused") rmSync(join(outbox(root), `${item.id}.json`), { force: true });
    else break;
  }
  return results;
}

export interface ServerItem {
  id: string;
  kind?: string;
  title?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
  note?: string;
}

/** The server's list of this licence's items, or null when the endpoint has no list (or is unreachable). */
export async function serverList(config: FeedbackConfig, env: NodeJS.ProcessEnv): Promise<ServerItem[] | null> {
  const head = { ...headers(config, env, "unknown"), ...(await seatHeadersFor(config, env)) };
  try {
    const response = await feedbackDeps.fetch(config.url, {
      method: "GET",
      headers: head,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "manual",
    });
    if (response.status === 401 || response.status === 403) {
      const answer = (await response.json().catch(() => ({}))) as { error?: unknown };
      throw new KitError(`the feedback server refused the licence key (HTTP ${response.status}: ${answer.error})`, 11);
    }
    if (!response.ok) return null;
    const body = (await response.json()) as { items?: unknown };
    if (!Array.isArray(body.items)) return null;
    return (body.items as unknown[]).flatMap((raw): ServerItem[] => {
      if (typeof raw !== "object" || raw === null) return [];
      const { id, kind, title, status, created_at, updated_at, note } = raw as Record<string, unknown>;
      if (typeof id !== "string") return [];
      const text = (value: unknown) => (typeof value === "string" ? value : undefined);
      return [
        {
          id,
          kind: text(kind),
          title: text(title),
          status: text(status),
          created_at: text(created_at),
          updated_at: text(updated_at),
          note: text(note),
        },
      ];
    });
  } catch (error) {
    if (error instanceof KitError) throw error;
    return null;
  }
}
