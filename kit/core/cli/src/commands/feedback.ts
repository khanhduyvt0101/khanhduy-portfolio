import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Args, bool, parseArgs, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import {
  clientInfo,
  FEEDBACK_KINDS,
  type FeedbackConfig,
  feedbackFor,
  flush,
  type Item,
  newItem,
  post,
  queue,
  queued,
  recordSent,
  type SendOutcome,
  sentLog,
  serverList,
} from "../feedback.ts";
import { selfKitRoot } from "../kitsource.ts";
import { actionRequired, EXIT, fail, KitError, ok, type Result } from "../result.ts";
import { doctor } from "./doctor.ts";
import { scrub } from "./doctor-support.ts";

/** Replaced in tests: the body piped on stdin. */
export const feedbackIo = {
  stdin: async (): Promise<string> => (process.stdin.isTTY ? "" : await Bun.stdin.text()),
};

/** `--dir`, else the nearest ancestor that is a repo under the kit or a kit checkout, else this CLI's own kit. */
function feedbackRoot(args: Args): string {
  const explicit = str(args, "dir");
  if (explicit) return resolve(explicit);
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".kit", "manifest.json")) || existsSync(join(dir, "kit.json"))) return dir;
    if (dir === dirname(dir)) break;
  }
  return selfKitRoot() ?? process.cwd();
}

const NOT_CONFIGURED =
  "feedback is not configured for this kit (no `feedback` in kit.json or kit.feedback in .kit/manifest.json): " +
  "report the problem through the channel the kit's README names";

/** `kit doctor --support` of the repo, or (in a kit checkout, which has no manifest) the same basics by hand. */
async function doctorText(root: string): Promise<string> {
  if (existsSync(join(root, ".kit", "manifest.json"))) {
    const report = await doctor({
      args: parseArgs(["doctor", "--support", "--dir", root]),
      json: true,
      yes: false,
      dryRun: false,
      offline: true,
      print: () => {},
    });
    if (typeof report.data.text === "string") return report.data.text;
  }
  const info = clientInfo(root);
  return scrub(
    [
      "kit support report (kit checkout, no manifest)",
      `kit: ${info.kit} ${info.version}`,
      `os: ${info.os}`,
      `runtime: ${info.runtime}`,
    ].join("\n"),
    root,
  );
}

function preview(item: Item, url: string): string {
  return [
    `to: ${url}`,
    `kind: ${item.kind}`,
    `title: ${item.title}`,
    `client: ${item.client.kit} ${item.client.version}, packs ${item.client.platforms.join(",") || "none"}, ${item.client.os}, ${item.client.runtime}`,
    "body:",
    item.body,
    ...(item.attachments.doctor === undefined ? [] : ["doctor report (attached):", item.attachments.doctor]),
  ].join("\n");
}

const flushed = (results: SendOutcome[]) => results.filter((r) => r.state === "sent").length;

/** Lines of `--log` kept: the end of the output, where the failure is. */
export const LOG_TAIL_LINES = 40;

/**
 * A bug is complete when it is sent (standard support.md rule 12): repro steps, what was expected, the command and its
 * exit code, and the end of its output. The kit version, OS and runtime ride in `client` by themselves. Missing
 * fields stop the send with their names, so an autopilot fixes the call instead of a maintainer asking back later.
 */
function bugBody(ctx: Ctx, root: string, body: string): string {
  const steps = (str(ctx.args, "steps") ?? "").trim();
  const expected = (str(ctx.args, "expected") ?? "").trim();
  const command = (str(ctx.args, "command") ?? "").trim();
  const exitCode = (str(ctx.args, "exit-code") ?? "").trim();
  const log = str(ctx.args, "log");
  const noCommand = command.toLowerCase() === "none";
  const missing = [
    ...(steps || body.trim() ? [] : ["--steps"]),
    ...(expected ? [] : ["--expected"]),
    ...(command ? [] : ["--command (or --command none)"]),
    ...(noCommand || /^-?\d{1,3}$/.test(exitCode) ? [] : ["--exit-code <n>"]),
  ];
  if (missing.length)
    throw new KitError(
      `a bug report needs ${missing.join(", ")}: kit feedback send --kind bug --title <one line> --steps <what you ran, in order> ` +
        "--expected <what should have happened> --command <the kit command> --exit-code <n> [--log <file with its output>]",
      EXIT.internal,
      { missing },
    );
  let excerpt = "";
  if (log) {
    let text: string;
    try {
      text = readFileSync(resolve(log), "utf8");
    } catch {
      throw new KitError(`--log ${log}: cannot read the file`, EXIT.internal, { missing: ["--log"] });
    }
    excerpt = scrub(text.split(/\r?\n/).slice(-LOG_TAIL_LINES).join("\n").trimEnd(), root);
  }
  return [
    body.trim(),
    steps ? `## Steps\n${steps}` : "",
    `## Expected\n${expected}`,
    noCommand ? "" : `## Command\n\`${scrub(command, root)}\` exited ${exitCode}`,
    excerpt ? `## Log (last ${LOG_TAIL_LINES} lines, redacted)\n\`\`\`\n${excerpt}\n\`\`\`` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function send(ctx: Ctx, root: string, config: FeedbackConfig): Promise<Result> {
  const kind = str(ctx.args, "kind") ?? "";
  const title = str(ctx.args, "title") ?? "";
  if (!(FEEDBACK_KINDS as readonly string[]).includes(kind))
    throw new KitError(`--kind must be one of ${FEEDBACK_KINDS.join(", ")}`);
  const raw = str(ctx.args, "body") ?? (await feedbackIo.stdin());
  const body = kind === "bug" ? bugBody(ctx, root, raw) : raw;
  const attach = bool(ctx.args, "attach-doctor");
  const item = newItem(root, { kind, title, body, ...(attach ? { doctor: await doctorText(root) } : {}) });
  const shown = preview(item, config.url);

  if (ctx.dryRun) return ok({ sent: false, dryRun: true, item }, `would send:\n${shown}`);
  // The agent sees the attached report before it leaves the machine.
  if (attach && !ctx.yes)
    return actionRequired(
      "check what will be sent (the doctor report is attached), then run the same command with --yes",
      { sent: false, item },
      ["re-run the same kit feedback send command with --yes"],
      EXIT.confirm,
      `this will be sent:\n${shown}\n\nnothing was sent: re-run with --yes to send it`,
    );

  const earlier = ctx.offline ? [] : await flush(root, config, process.env);
  if (ctx.offline) {
    queue(root, item);
    return ok({ sent: false, queued: true, id: item.id }, `saved to the outbox (${item.id}); sent on the next run`);
  }
  const outcome = await post(config, item, process.env);
  const retried = flushed(earlier);
  const also = retried ? ` (also sent ${retried} queued item${retried === 1 ? "" : "s"})` : "";
  if (outcome.state === "sent") {
    recordSent(root, item, outcome.status);
    return ok(
      { sent: true, id: item.id, status: outcome.status, retried },
      `feedback sent: ${item.id} (${outcome.status})${also}`,
      ["kit feedback list"],
    );
  }
  if (outcome.state === "queued") {
    queue(root, item);
    return ok(
      { sent: false, queued: true, id: item.id, why: outcome.why, retried },
      `the feedback server is not reachable (${outcome.why}): saved to the outbox (${item.id}), sent on the next run`,
    );
  }
  const refused = outcome.http === 401 || outcome.http === 403;
  return fail(
    `the feedback server refused the item (HTTP ${outcome.http}: ${outcome.error})${refused ? ": the licence key is missing, not valid or revoked" : ""}`,
    refused ? 11 : EXIT.internal,
    { sent: false, id: item.id, http: outcome.http, error: outcome.error },
    refused ? ["kit license check"] : [],
  );
}

async function list(ctx: Ctx, root: string, config: FeedbackConfig): Promise<Result> {
  const retried = ctx.offline ? [] : await flush(root, config, process.env);
  const local = sentLog(root);
  const server = ctx.offline ? null : await serverList(config, process.env);
  const byId = new Map((server ?? []).map((item) => [item.id, item]));
  const items = [
    ...queued(root).map((item) => ({ id: item.id, kind: item.kind, title: item.title, status: "queued" })),
    ...local.map((entry) => {
      const remote = byId.get(entry.id);
      return { ...entry, status: remote?.status ?? entry.status, note: remote?.note };
    }),
    ...(server ?? []).filter((item) => !local.some((entry) => entry.id === item.id)),
  ];
  const lines = items.map((item) => {
    const header = `${(item.status ?? "unknown").padEnd(12)} ${item.kind ?? ""} ${item.id}  ${item.title ?? ""}`;
    const note = "note" in item ? item.note : undefined;
    // Keep multiline notes visibly part of the preceding report, not terminal control commands.
    const display = note
      ?.split(/\r?\n/)
      .map((line) => line.replace(/\p{Cc}/gu, ""))
      .join("\n  ");
    return display ? `${header}\n  Note: ${display}` : header;
  });
  return ok(
    { items, server: server !== null, retried: flushed(retried) },
    [
      items.length ? lines.join("\n") : "no feedback sent from here yet",
      server === null ? "(statuses as sent: the server list is not available)" : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

/** `kit feedback send | list | flush`. Without a feedback configuration: a clear refusal, exit 1, nothing sent. */
export async function feedback(ctx: Ctx): Promise<Result> {
  const sub = ctx.args.positionals[0];
  if (sub !== "send" && sub !== "list" && sub !== "flush")
    throw new KitError(
      "usage: kit feedback send --kind bug|feature|question|other --title <text> [--body <text> | stdin] [--attach-doctor] (bug: --steps --expected --command --exit-code [--log <file>]) | list | flush",
    );
  const root = feedbackRoot(ctx.args);
  const self = selfKitRoot();
  const own = existsSync(join(root, "kit.json"));
  const config = feedbackFor(root) ?? (self && !own ? feedbackFor(self) : null);
  if (!config) return fail(NOT_CONFIGURED, EXIT.internal, { configured: false });
  if (sub === "send") return send(ctx, root, config);
  if (sub === "list") return list(ctx, root, config);
  if (ctx.offline) return ok({ sent: 0, waiting: queued(root).length }, "--offline: nothing sent");
  const results = await flush(root, config, process.env);
  const waiting = queued(root).length;
  return ok({ sent: flushed(results), waiting }, `sent ${flushed(results)} queued item(s), ${waiting} still waiting`);
}
