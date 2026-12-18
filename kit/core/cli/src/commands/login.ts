/**
 * `kit login`, `kit logout` and `kit seats` for a licence server that sells seats (`seats-pin.json`; off unless an
 * edition sets it, see `seat-session.ts`).
 *
 * - `kit login --email <address> [--invite <token>]`: asks for an emailed code. In a terminal it then asks for the
 *   code; otherwise (an agent) it stops with exit 0 and the next command, `kit login --code <6 digits>`, which
 *   finishes it (the pending challenge waits in `~/.config/kit/seat-login.json`, 10 minutes).
 * - `kit logout`: ends this machine's session on the server and forgets it here.
 * - `kit seats`: plan and seats. Owner only: `kit seats invite <email>`, `kit seats remove <seat id>`,
 *   `kit seats buy [n]` (extra seats) and `kit seats upgrade` (Solo to Studio, the Solo price credited) answer a
 *   Checkout link to open; nothing is charged here.
 * The licence key comes from `KIT_LICENSE_KEY`, like every licence call; it goes only to a trusted licence origin.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { licenceOriginProblem, urlOf } from "../licence-trust.ts";
import { LICENSE_KEY_ENV } from "../license.ts";
import { EXIT, fail, ok, type Result } from "../result.ts";
import { accessToken, fromAnswer, loadSession, PROTOCOL, saveSession, seatDeps, storeName } from "../seat-session.ts";

/** Replaced in tests: the code typed at the prompt (null = not a terminal). */
export const loginIo = {
  ask: async (question: string): Promise<string | null> => {
    if (!process.stdin.isTTY) return null;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  },
};

const NOT_CONFIGURED = "seats are not configured for this kit (no url in core/cli/src/seats-pin.json)";

const pendingFile = () => join(seatDeps.home(), ".config", "kit", "seat-login.json");

function seatsUrlOf(_ctx: Ctx): { url: string; origin: string } | Result {
  const url = seatDeps.seatsUrl().replace(/\/$/, "");
  if (!url) return fail(NOT_CONFIGURED, EXIT.internal, { state: "not-configured" });
  const untrusted = licenceOriginProblem(url);
  if (untrusted) return fail(untrusted, 14, { state: "untrusted" });
  return { url, origin: urlOf(url)?.origin as string };
}

async function call(
  url: string,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; body: Record<string, unknown> } | { status: 0; body: { error: string } }> {
  try {
    const response = await seatDeps.fetch(`${url}${path}`, {
      method: init.method ?? "POST",
      headers: {
        accept: "application/json",
        "x-kit-protocol": PROTOCOL,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: { error: (error as { code?: string }).code ?? "network error" } };
  }
}

async function verify(url: string, origin: string, challenge: string, code: string): Promise<Result> {
  const answer = await call(url, "/login/verify", { body: { challenge, code } });
  if (answer.status !== 200)
    return fail(
      `login failed: ${String(answer.body.error ?? `HTTP ${answer.status}`)}`,
      EXIT.internal,
      { state: "refused", error: answer.body.error ?? null },
      answer.body.error === "invalid_code"
        ? ["kit login --code <the 6 digits from the mail>"]
        : ["kit login --email <address>"],
    );
  const session = fromAnswer(url, answer.body);
  if (!session) return fail("login failed: unexpected answer", EXIT.internal);
  saveSession(origin, session);
  rmSync(pendingFile(), { force: true });
  return ok(
    { state: "logged-in", email: session.email, role: session.role, order: session.order, store: storeName() },
    `Logged in as ${session.email} (${session.role === "owner" ? "licence owner, seat 1" : "seat"}) on this machine. Tokens are kept in ${storeName()}.`,
  );
}

export async function login(ctx: Ctx): Promise<Result> {
  const target = seatsUrlOf(ctx);
  if ("status" in target) return target;
  const { url, origin } = target;
  const code = str(ctx.args, "code");
  if (code) {
    let pending: { challenge?: string; origin?: string; at?: number } = {};
    try {
      pending = existsSync(pendingFile()) ? JSON.parse(readFileSync(pendingFile(), "utf8")) : {};
    } catch {
      pending = {};
    }
    if (!pending.challenge || pending.origin !== origin || seatDeps.now() - (pending.at ?? 0) > 10 * 60_000)
      return fail("no login is waiting for a code here (or it expired): start again", EXIT.internal, {}, [
        "kit login --email <address>",
      ]);
    return verify(url, origin, pending.challenge, code);
  }
  const email = str(ctx.args, "email");
  if (!email)
    return fail("usage: kit login --email <address> [--invite <token>] | kit login --code <6 digits>", EXIT.internal);
  const key = process.env[LICENSE_KEY_ENV]?.trim();
  if (!key) return fail(`no licence key: ${LICENSE_KEY_ENV} is not set`, 10, { state: "no-key" });
  const invite = str(ctx.args, "invite");
  if (ctx.dryRun)
    return ok(
      { state: "dry-run", email, plan: [{ action: "send-code", target: email }] },
      `dry run: would ask for a sign-in code for ${email}`,
      [`kit login --email ${email}`],
    );
  const start = await call(url, "/login/start", {
    body: { email, ...(invite ? { invite } : {}) },
    headers: { "x-license-key": key },
  });
  if (start.status !== 200 || typeof start.body.challenge !== "string")
    return fail(`could not start the login: ${String(start.body.error ?? `HTTP ${start.status}`)}`, EXIT.internal, {
      state: "refused",
      error: start.body.error ?? null,
    });
  const challenge = start.body.challenge;
  mkdirSync(dirname(pendingFile()), { recursive: true, mode: 0o700 });
  writeFileSync(pendingFile(), JSON.stringify({ challenge, origin, at: seatDeps.now() }), { mode: 0o600 });
  // an agent or script (--json, --yes, no terminal) never gets a prompt: it finishes with `kit login --code`
  const typed =
    ctx.json || ctx.yes ? null : await loginIo.ask(`A code was sent to ${email} if it holds a seat. Code: `);
  if (typed) return verify(url, origin, challenge, typed);
  return ok(
    { state: "code-sent", email },
    `If ${email} holds a seat on this licence, a 6-digit code is on its way there (10 minutes). Then run: bun run kit login --code <code>`,
    ["kit login --code <6 digits>"],
  );
}

export async function logout(ctx: Ctx): Promise<Result> {
  const target = seatsUrlOf(ctx);
  if ("status" in target) return target;
  const session = loadSession(target.origin);
  if (session) await call(target.url, "/logout", { body: { refresh_token: session.refresh } });
  saveSession(target.origin, null);
  return ok({ state: "logged-out" }, "Logged out on this machine.");
}

export async function seats(ctx: Ctx): Promise<Result> {
  const target = seatsUrlOf(ctx);
  if ("status" in target) return target;
  const { url, origin } = target;
  const token = await accessToken(origin);
  if (!token)
    return fail("not logged in on this machine", EXIT.internal, { state: "login-required" }, [
      "kit login --email <address>",
    ]);
  const auth = { "x-kit-session": token };
  const [action = "list", arg] = ctx.args.positionals;
  const done = (
    answer: { status: number; body: Record<string, unknown> },
    human: (b: Record<string, unknown>) => string,
  ) =>
    answer.status === 200
      ? ok(answer.body, human(answer.body))
      : fail(
          `${action}: ${String(answer.body.error ?? `HTTP ${answer.status}`)}`,
          EXIT.internal,
          answer.body,
          answer.body.error === "fresh_login_required" ? ["kit login --email <address>"] : [],
        );
  if (action === "list") {
    const answer = await call(url, "/seats", { method: "GET", headers: auth });
    return done(answer, (b) =>
      [
        `${String(b.plan)}: ${String(b.seats_used)} of ${String(b.seats_total)} seats used`,
        ...((b.seats as { id: string; email: string; role: string; status: string }[] | undefined) ?? []).map(
          (s) => `  ${s.id}  ${s.email}  ${s.role}${s.status === "pending" ? " (invited)" : ""}`,
        ),
      ].join("\n"),
    );
  }
  if (action === "invite") {
    if (!arg) return fail("usage: kit seats invite <email>", EXIT.internal);
    return done(
      await call(url, "/seats/invite", { body: { email: arg }, headers: auth }),
      (b) =>
        `Invited ${arg} (${String(b.seats_used)} of ${String(b.seats_total)} seats). They accept with the command in the mail.`,
    );
  }
  if (action === "remove") {
    if (!arg) return fail("usage: kit seats remove <seat id>", EXIT.internal);
    return done(await call(url, "/seats/remove", { body: { seat: arg }, headers: auth }), () => `Removed seat ${arg}.`);
  }
  if (action === "buy" || action === "upgrade") {
    const body = action === "buy" ? { kind: "seat", seats: Number.parseInt(arg ?? "1", 10) || 1 } : { kind: "upgrade" };
    return done(await call(url, "/seats/checkout", { body, headers: auth }), (b) =>
      [
        action === "upgrade"
          ? `Studio upgrade: $${(Number(b.amount_cents) / 100).toFixed(2)} (Studio minus $${(Number(b.credit_cents) / 100).toFixed(2)} paid for Solo), plus tax where it applies.`
          : `${String(b.seats)} extra seat(s): $${(Number(b.amount_cents) / 100).toFixed(2)}, plus tax where it applies.`,
        `Open to pay: ${String(b.checkout_url)}`,
      ].join("\n"),
    );
  }
  return fail(`unknown action "${action}" (list, invite, remove, buy, upgrade)`, EXIT.internal);
}
