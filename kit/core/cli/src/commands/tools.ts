/**
 * `kit tools list | add <name> [--key-stdin] | doctor [name]`: installs and checks the tools in
 * tools/catalog.ts (docs/INCLUDED-TOOLS.md) for the agent in use. Every step is safe to repeat: what is there
 * already is skipped. Licence keys come from `--key-stdin`/`--key`, the tool's environment variable or, when the edition configures
 * `includedToolKeys`, the kit licence server (tools/keys.ts); they never reach output. Doctor says where it came from.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { bool, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { selfKitRoot } from "../kitsource.ts";
import { actionRequired, EXIT, fail, KitError, ok, type Result } from "../result.ts";
import { TOOLS, type Tool } from "../tools/catalog.ts";
import {
  blockedKeyText,
  clearKeyProblem,
  fetchIncludedKey,
  type IncludedToolKeysConfig,
  includedToolKeysFor,
  type KeyLookup,
  type KeyServer,
  type KeySource,
  keyProblemOf,
  keySourceOf,
  recordKeyProblem,
  recordKeySource,
  SOURCE_WORDS,
} from "../tools/keys.ts";
import { agentsFor, type Check, realDeps, type Step, scrub, type ToolDeps } from "../tools/lib.ts";

const USAGE =
  "usage: kit tools list | add <name> [--key-stdin] [--agent claude|codex|all|none] [--no-service] | doctor [name]";

function pick(name: string | undefined): Tool {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new KitError(`unknown tool "${name ?? ""}" (known: ${TOOLS.map((t) => t.name).join(", ")})`);
  return tool;
}

const mark: Record<string, string> = {
  done: "ok  ",
  skipped: "skip",
  failed: "FAIL",
  human: "TODO",
  pass: "ok  ",
  fail: "FAIL",
  warn: "warn",
  skip: "skip",
};
const lines = (rows: (Step | Check)[]) =>
  rows.map((r) => `  ${mark[r.status]} ${r.id}: ${r.detail}${"fix" in r && r.fix ? `\n         fix: ${r.fix}` : ""}`);

/** The edition's key server for `root` (a product's manifest, a kit checkout), else the kit this CLI runs from. */
function keyServerFor(start: string): IncludedToolKeysConfig | null {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".kit", "manifest.json")) || existsSync(join(dir, "kit.json")))
      return includedToolKeysFor(dir);
    if (dir === dirname(dir)) break;
  }
  const self = selfKitRoot();
  return self ? includedToolKeysFor(self) : null;
}

export async function tools(
  ctx: Ctx,
  deps: ToolDeps = realDeps(resolve(str(ctx.args, "dir") ?? process.cwd())),
  keyServer: KeyServer | null = keyServerFor(deps.cwd),
): Promise<Result> {
  const [sub, name] = ctx.args.positionals;
  if (sub === "list") {
    const rows = [];
    for (const t of TOOLS) {
      const support = await t.supported(deps);
      rows.push({
        name: t.name,
        title: t.title,
        summary: t.summary,
        site: t.site,
        runsOn: t.runsOn,
        keyEnv: t.keyEnv,
        supported: support.ok,
        why: support.why ?? "",
        installed: support.ok && t.installed(deps),
      });
    }
    const human = rows.map(
      (r) =>
        `${r.name.padEnd(15)} ${(r.installed ? "installed" : r.supported ? "not installed" : "not for this OS").padEnd(16)} ${r.summary}\n${" ".repeat(16)}${r.site}; runs on ${r.runsOn}`,
    );
    return ok({ tools: rows }, human.join("\n"), ["kit tools add <name>", "kit tools doctor"]);
  }

  if (sub === "add") {
    const tool = pick(name);
    const support = await tool.supported(deps);
    if (!support.ok) {
      const data = { tool: tool.name, skipped: true, why: support.why };
      // A tool for another OS is a clean skip; one that needs a person to prepare this machine (WSL) is not.
      return tool.unsupported === "human"
        ? actionRequired(support.why ?? "", data, [], EXIT.human)
        : ok(data, `${tool.name}: skipped: ${support.why}`);
    }
    const flag = bool(ctx.args, "key-stdin")
      ? (await deps.readStdin()).split("\n")[0]?.trim() || undefined
      : str(ctx.args, "key");
    const envKey = deps.env[tool.keyEnv]?.trim() || undefined;
    const given: KeyLookup | null = flag
      ? { key: flag, source: "flag" }
      : envKey
        ? { key: envKey, source: "env" }
        : null;
    let agents: ReturnType<typeof agentsFor>;
    try {
      agents = agentsFor(deps, str(ctx.args, "agent"));
    } catch (error) {
      throw new KitError((error as Error).message);
    }
    if (ctx.dryRun)
      return ok(
        {
          tool: tool.name,
          agents,
          key: given ? "set" : keyServer ? "from the kit licence server" : "missing",
          installed: tool.installed(deps),
        },
        `would install ${tool.name} for ${agents.join(", ") || "no agent"}`,
      );
    // Looked up only when the tool is not licensed yet; a fetched key is scrubbed from the output like a given one.
    const seen: { used?: KeyLookup } = {};
    const lookup = async (): Promise<KeyLookup> => {
      seen.used =
        given ??
        (keyServer
          ? await fetchIncludedKey(deps, keyServer, tool)
          : {
              why: `no licence key: set ${tool.keyEnv} (from the purchase) and run this again; the free tier works meanwhile`,
            });
      return seen.used;
    };
    const raw = await tool.add(deps, {
      key: lookup,
      noService: bool(ctx.args, "no-service"),
      agents,
      inherit: !ctx.json,
    });
    const used = seen.used;
    const secret = used?.key;
    const steps = raw.map((s) => ({ ...s, detail: scrub(s.detail, secret) }));
    const licence = steps.find((s) => s.id === "licence");
    const source: KeySource | null = used?.key !== undefined ? used.source : null;
    if (licence?.status === "done" && source) {
      recordKeySource(deps, tool.name, source);
      licence.detail = `${licence.detail}; key ${SOURCE_WORDS[source]}`;
    }
    if (used && used.key === undefined && used.problem) recordKeyProblem(deps, tool.name, used.problem);
    else if (licence?.status === "skipped") clearKeyProblem(deps, tool.name);
    const data = {
      tool: tool.name,
      agents,
      steps,
      human: steps.filter((s) => s.status === "human").map((s) => s.detail),
    };
    const human = [`${tool.name}:`, ...lines(steps)].join("\n");
    const failed = steps.filter((s) => s.status === "failed");
    if (failed.length)
      return fail(
        `${tool.name}: ${failed.map((s) => s.detail).join("; ")}`,
        EXIT.internal,
        data,
        [`kit tools doctor ${tool.name}`],
        human,
      );
    if (data.human.length)
      return actionRequired(
        `${tool.name} installed; ${data.human.length} step(s) left for the user`,
        data,
        [`kit tools doctor ${tool.name}`],
        EXIT.ok,
        human,
      );
    return ok(data, human, [`kit tools doctor ${tool.name}`]);
  }

  if (sub === "doctor") {
    const chosen = name ? [pick(name)] : TOOLS;
    const report = [];
    for (const t of chosen) {
      const support = await t.supported(deps);
      // Without a name, a tool that is not installed (or not for this OS) is listed, not failed.
      if (!name && (!support.ok || !t.installed(deps))) {
        report.push({
          tool: t.name,
          installed: false,
          ok: true,
          checks: [
            {
              id: "installed",
              status: "skip",
              detail: support.ok ? `not installed (kit tools add ${t.name})` : (support.why ?? ""),
            } as Check,
          ],
        });
        continue;
      }
      const checks = await t.doctor(deps);
      const from = keySourceOf(deps, t.name);
      // A refusal recorded by `add` counts only while the tool is not licensed (it may have been activated by hand).
      const licensed = checks.some((c) => c.id === "licence" && c.status === "pass");
      const refused = licensed ? null : keyProblemOf(deps, t.name);
      if (refused)
        checks.push({
          id: "key-source",
          status: "warn",
          detail: `${blockedKeyText(t.title, refused.problem, keyServer?.support)} (seen ${refused.at.slice(0, 10)})`,
          fix: `after the new key arrives: kit tools add ${t.name}`,
        });
      else if (from)
        checks.push({
          id: "key-source",
          status: "pass",
          detail: `licence key ${SOURCE_WORDS[from.source]}, activated ${from.at.slice(0, 10)}`,
        });
      report.push({ tool: t.name, installed: t.installed(deps), ok: checks.every((c) => c.status !== "fail"), checks });
    }
    const human = report.flatMap((r) => [`${r.tool}:`, ...lines(r.checks)]).join("\n");
    const bad = report.filter((r) => !r.ok);
    return bad.length
      ? fail(
          `checks failed: ${bad.map((r) => r.tool).join(", ")}`,
          EXIT.checks,
          { tools: report },
          bad.map((r) => `kit tools add ${r.tool}`),
          human,
        )
      : ok({ tools: report }, human);
  }
  throw new KitError(USAGE);
}
