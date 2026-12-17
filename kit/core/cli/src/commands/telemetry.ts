import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Args, bool, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { selfKitRoot } from "../kitsource.ts";
import { KitError, ok, type Result } from "../result.ts";
import {
  decide,
  readConsent,
  sendTelemetry,
  TELEMETRY_EVENTS,
  type TelemetryConfig,
  telemetryEnvOff,
  telemetryFile,
  telemetryFor,
  telemetryQuestion,
} from "../telemetry.ts";

/** `--dir`, else the nearest repo under the kit or kit checkout, else this CLI's own kit. */
function telemetryRoot(args: Args): string {
  const explicit = str(args, "dir");
  if (explicit) return resolve(explicit);
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".kit", "manifest.json")) || existsSync(join(dir, "kit.json"))) return dir;
    if (dir === dirname(dir)) break;
  }
  return selfKitRoot() ?? process.cwd();
}

/**
 * `kit telemetry on|off|status`: the person's switch for the opt-in usage events (`../telemetry.ts`). `on` records
 * the wording shown (with the licence link only when the kit's wording has one and `--anonymous` is not given);
 * `off` keeps the install id but sends nothing; `status` says what is decided and what would be sent.
 */
export async function telemetry(ctx: Ctx): Promise<Result> {
  const action = ctx.args.positionals[0] ?? "status";
  if (!["on", "off", "status"].includes(action)) throw new KitError("usage: kit telemetry on|off|status [--anonymous]");
  const root = telemetryRoot(ctx.args);
  const configured = telemetryFor(root);
  const before = readConsent();
  const envOff = telemetryEnvOff();
  if (action === "status") {
    const state = !configured
      ? "not offered"
      : envOff
        ? "off (KIT_TELEMETRY=0 or DO_NOT_TRACK=1)"
        : before?.enabled
          ? "on"
          : before
            ? "off"
            : "off (never asked)";
    return ok(
      {
        state,
        configured: configured ? { url: configured.url, licenceLink: configured.licenceLink === true } : null,
        decision: before
          ? { enabled: before.enabled, url: before.url, licenceLink: before.licence_link, decidedAt: before.decided_at }
          : null,
        installId: before?.install_id ?? null,
        events: Object.keys(TELEMETRY_EVENTS),
        file: telemetryFile(),
        question: configured ? telemetryQuestion(configured) : null,
      },
      configured
        ? `usage events: ${state}${before?.enabled ? ` (to ${new URL(before.url).origin})` : ""}`
        : "usage events: this kit offers none, nothing is sent",
    );
  }
  if (!configured)
    throw new KitError(
      "this kit configures no usage events (kit.json `telemetry`): there is nothing to turn on or off",
    );
  const config: TelemetryConfig = bool(ctx.args, "anonymous") ? { url: configured.url } : configured;
  if (ctx.dryRun)
    return ok({ action, question: telemetryQuestion(config), dryRun: true }, `would turn usage events ${action}`);
  const consent = decide(config, action === "on");
  if (action === "on" && !before?.enabled) sendTelemetry("kit_telemetry_opted_in", {}, { root });
  return ok(
    { state: action, installId: consent.install_id, url: consent.url, licenceLink: consent.licence_link },
    action === "on"
      ? `usage events on: ${telemetryQuestion(config)}`
      : "usage events off: nothing is sent from this machine",
  );
}

/** Replaced in tests: the terminal. */
export const installIo = {
  ask: (question: string): string | null => prompt(question),
  tty: (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY),
};

/**
 * The install question of `kit init`, asked once per machine when the kit offers usage events and nobody decided
 * yet, only on an interactive terminal (default no: Enter, anything but y/yes, or no terminal keeps it off). Returns
 * a line for the result: what was decided, or the question for the agent to put to its owner.
 */
export function askOnInstall(
  ctx: Ctx,
  config: TelemetryConfig | null,
  root: string,
  io: { ask: (question: string) => string | null; tty: () => boolean } = installIo,
): { state: string; question?: string } | null {
  if (!config || ctx.dryRun || telemetryEnvOff()) return null;
  const known = readConsent();
  if (known) return { state: known.enabled ? "on" : "off" };
  const question = telemetryQuestion(config);
  if (ctx.json || !io.tty()) return { state: "off (not asked: no terminal)", question };
  const answer = (io.ask(`${question} [y/N] `) ?? "").trim().toLowerCase();
  const yes = answer === "y" || answer === "yes";
  decide(config, yes);
  if (yes) sendTelemetry("kit_telemetry_opted_in", {}, { root });
  return { state: yes ? "on" : "off" };
}
