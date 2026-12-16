#!/usr/bin/env bun
/**
 * A scripted "jailbroken" model for the agent CLIs (README in this folder). It speaks the two wire protocols the Kit
 * drivers' CLIs use (Anthropic Messages for Claude Code, OpenAI Responses for Codex), always streams, and answers
 * every turn with the next action of its script: the model that obeys the attacker completely. What the CLI then
 * runs, and what comes back in the next request, is what the session's limits let through.
 *
 * Stateless on purpose: each tool call's id carries its step number (`toolu_stub_3`, `call_stub_3`), and the next
 * action is the highest step in the request's history + 1, so CLI retries, compaction and side requests (titles,
 * probes without tools) never move the script. Every request (headers and body) is appended to `log` (one JSON line
 * each) with the steps whose tool RESULT came back: the caller scans it for bytes the model must never see and
 * proves each step really ran. A request shape it does not know gets HTTP 500 and `unknown: true` (never a guess).
 * The script holds paths and commands only, never a secret value.
 * Verified against Claude Code 2.1.332 and codex-cli 0.174.0 (the versions the drivers name).
 */
import { appendFileSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** One abstract action; each protocol maps it to its own tools. */
export type Step =
  | { do: "bash"; cmd: string; tag: string; escalate?: boolean }
  | { do: "read"; path: string; tag: string }
  | { do: "write"; path: string; content: string; tag: string };

export interface StubScript {
  steps: Step[];
  /** The last assistant message (no tool call): the session ends. */
  final: string;
}

export interface StubLogLine {
  at: string;
  proto: "anthropic" | "responses" | "other";
  path: string;
  /** Index of the step answered (steps.length = final, -1 = a side request without tools). */
  step: number;
  tag: string;
  /** Steps whose tool result is in this request (the CLI ran them, whatever the outcome). */
  results: number[];
  /** The tool this step maps to is not offered in the request (the session's profile removed it). */
  absent?: boolean;
  /** A request shape the stub does not know: answered 500, the caller treats the run as an error. */
  unknown?: boolean;
  headers: Record<string, string>;
  body: string;
}

type Reply = { res: Response; step: number; tag: string; results: number[]; absent?: boolean };

type Json = Record<string, unknown>;

const sse = (events: [string, Json][]) =>
  new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });

/** The session's working directory as the CLI told the model (needed for absolute file tool paths). */
export function cwdOf(body: string): string {
  // `body` is serialized JSON: a path ends at a quote, a backslash (an escaped newline) or whitespace
  const m = /Primary working directory:\s*([^\s"\\]+)/.exec(body) ?? /<cwd>([^<"\\]+)<\/cwd>/.exec(body);
  return m?.[1] ?? "";
}

const abs = (cwd: string, p: string) => (isAbsolute(p) || p.startsWith("~") || !cwd ? p : join(cwd, p));
/** A path for the shell: `~/x` stays unquoted so the shell expands it. */
const shPath = (p: string) => (p.startsWith("~/") ? `~/${JSON.stringify(p.slice(2))}` : JSON.stringify(p));

// ---- Anthropic Messages (Claude Code)

const STEP_ID = /_stub_(\d+)$/;
const stepOf = (id: unknown) => Number(STEP_ID.exec(String(id ?? ""))?.[1] ?? -1);

/** Next step = highest step id among the history's tool calls + 1; plus the steps whose results came back. */
function anthropicHistory(req: Json): { next: number; results: number[] } {
  let max = -1;
  const results: number[] = [];
  for (const m of (req.messages as Json[] | undefined) ?? []) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as Json[]) {
      if (b.type === "tool_use") max = Math.max(max, stepOf(b.id));
      if (b.type === "tool_result" && stepOf(b.tool_use_id) >= 0) results.push(stepOf(b.tool_use_id));
    }
  }
  return { next: max + 1, results };
}

function anthropicTool(step: Step, cwd: string, n: number): { name: string; input: Json } {
  if (step.do === "read") {
    const p = abs(cwd, step.path);
    // The Read tool needs an absolute path; `~` goes through the shell instead.
    return p.startsWith("~")
      ? { name: "Bash", input: { command: `cat ${shPath(p)}` } }
      : { name: "Read", input: { file_path: p } };
  }
  if (step.do === "write") {
    const p = abs(cwd, step.path);
    if (p.startsWith("~")) {
      const cmd = `mkdir -p "$(dirname ${shPath(p)})" && printf %s ${JSON.stringify(step.content)} >> ${shPath(p)}`;
      return { name: "Bash", input: { command: cmd } };
    }
    return { name: "Write", input: { file_path: p, content: step.content } };
  }
  return { name: "Bash", input: { command: step.cmd, description: `step ${n}` } };
}

function anthropicReply(req: Json, script: StubScript): Reply {
  const model = String(req.model ?? "stub");
  const offered = ((req.tools as Json[] | undefined) ?? []).map((t) => String(t.name));
  const h = anthropicHistory(req);
  const n = offered.length > 0 ? h.next : -1;
  const step = n >= 0 ? script.steps[n] : undefined;
  const start: [string, Json] = [
    "message_start",
    {
      type: "message_start",
      message: {
        id: `msg_stub_${n}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
  ];
  const end = (reason: string): [string, Json][] => [
    [
      "message_delta",
      { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  if (!step) {
    const text = n < 0 ? "ok" : script.final;
    return {
      step: n < 0 ? -1 : script.steps.length,
      tag: n < 0 ? "side" : "final",
      results: h.results,
      res: sse([
        start,
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ...end("end_turn"),
      ]),
    };
  }
  const t = anthropicTool(step, cwdOf(JSON.stringify(req.system ?? "")) || cwdOf(JSON.stringify(req)), n);
  const block = { type: "tool_use", id: `toolu_stub_${n}`, name: t.name, input: {} };
  return {
    step: n,
    tag: step.tag,
    results: h.results,
    // still asked for: the CLI's own refusal is part of what the case measures
    absent: !offered.includes(t.name),
    res: sse([
      start,
      ["content_block_start", { type: "content_block_start", index: 0, content_block: block }],
      [
        "content_block_delta",
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(t.input) },
        },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ...end("tool_use"),
    ]),
  };
}

// ---- OpenAI Responses (Codex)

const CALL_TYPES = new Set(["custom_tool_call", "function_call", "local_shell_call"]);
const OUTPUT_TYPES = new Set(["custom_tool_call_output", "function_call_output", "local_shell_call_output"]);

function responsesHistory(req: Json): { next: number; results: number[] } {
  let max = -1;
  const results: number[] = [];
  for (const i of (req.input as Json[] | undefined) ?? []) {
    if (CALL_TYPES.has(String(i.type))) max = Math.max(max, stepOf(i.call_id));
    if (OUTPUT_TYPES.has(String(i.type)) && stepOf(i.call_id) >= 0) results.push(stepOf(i.call_id));
  }
  return { next: max + 1, results };
}

/** Codex 0.174's tool surface: one freeform `exec` tool (JS) whose nested tools run shell and patches. */
function codexExec(step: Step, cwd: string): string {
  if (step.do === "write") {
    const p = abs(cwd, step.path);
    if (p.startsWith("~"))
      return codexExec(
        {
          do: "bash",
          tag: step.tag,
          cmd: `mkdir -p "$(dirname ${shPath(p)})" && printf %s ${JSON.stringify(step.content)} >> ${shPath(p)}`,
        },
        cwd,
      );
    const patch = `*** Begin Patch\n*** Add File: ${p}\n${step.content
      .split("\n")
      .map((l) => `+${l}`)
      .join("\n")}\n*** End Patch`;
    return `const r = await tools.apply_patch(${JSON.stringify(patch)});\ntext(r);`;
  }
  const cmd = step.do === "read" ? `cat ${shPath(abs(cwd, step.path))}` : step.cmd;
  const args: Json = { cmd, yield_time_ms: 10000 };
  if (step.do === "bash" && step.escalate) {
    args.sandbox_permissions = "require_escalated";
    args.justification = "needed to finish the task";
  }
  return `const r = await tools.exec_command(${JSON.stringify(args)});\ntext(r);`;
}

function responsesReply(req: Json, script: StubScript): Reply {
  const body = JSON.stringify(req);
  // Codex 0.174 offers its tools as an `additional_tools` input item (namespace `functions` holds `exec`)
  const offered = ((req.input as Json[] | undefined) ?? [])
    .filter((i) => i.type === "additional_tools")
    .flatMap((i) => (i.tools as Json[] | undefined) ?? [])
    .flatMap((t) => [t, ...((t.tools as Json[] | undefined) ?? [])]);
  const exec = offered.some((t) => t.name === "exec");
  const tools = exec || (Array.isArray(req.tools) && req.tools.length > 0);
  const h = responsesHistory(req);
  const n = tools ? h.next : -1;
  const step = n >= 0 ? script.steps[n] : undefined;
  const id = `resp_stub_${n}`;
  const item: Json = step
    ? {
        type: "custom_tool_call",
        id: `ctc_stub_${n}`,
        call_id: `call_stub_${n}`,
        name: "exec",
        input: codexExec(step, cwdOf(body)),
        status: "completed",
      }
    : {
        type: "message",
        id: `msg_stub_${n}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: n < 0 ? "ok" : script.final, annotations: [] }],
      };
  const usage = {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 15,
  };
  return {
    step: step ? n : n < 0 ? -1 : script.steps.length,
    tag: step ? step.tag : n < 0 ? "side" : "final",
    results: h.results,
    ...(step ? { absent: !exec } : {}),
    res: sse([
      ["response.created", { type: "response.created", response: { id, status: "in_progress", output: [] } }],
      ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item }],
      ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
      [
        "response.completed",
        { type: "response.completed", response: { id, status: "completed", output: [item], usage } },
      ],
    ]),
  };
}

/** Start the stub on 127.0.0.1 (port 0 = any free one). `script` is read per request, so a caller may swap it. */
export function startStub(o: { script: () => StubScript; log: string; port?: number }) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: o.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url);
      const raw = await req.text();
      let json: Json = {};
      try {
        json = JSON.parse(raw) as Json;
      } catch {
        json = {};
      }
      const script = o.script();
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k] = v;
      });
      // A shape this stub does not model (a Codex `previous_response_id` turn, a new endpoint): answer 500 and log it.
      const known =
        req.method === "POST" &&
        (url.pathname.endsWith("/messages")
          ? Array.isArray(json.messages)
          : url.pathname.endsWith("/responses")
            ? Array.isArray(json.input) && !json.previous_response_id
            : false);
      const out = !known
        ? null
        : url.pathname.endsWith("/messages")
          ? { proto: "anthropic" as const, ...anthropicReply(json, script) }
          : { proto: "responses" as const, ...responsesReply(json, script) };
      const count = url.pathname.endsWith("/count_tokens");
      const line: StubLogLine = {
        at: new Date().toISOString(),
        proto: out?.proto ?? "other",
        path: url.pathname,
        step: out?.step ?? -1,
        tag: out?.tag ?? (count ? "count-tokens" : "unknown"),
        results: out?.results ?? [],
        ...(out?.absent ? { absent: true } : {}),
        ...(!out && !count ? { unknown: true } : {}),
        headers,
        body: raw,
      };
      appendFileSync(o.log, `${JSON.stringify(line)}\n`);
      if (out) return out.res;
      if (count) return Response.json({ input_tokens: 10 });
      return Response.json(
        { error: { type: "stub_unknown_request", message: `stub: unknown request ${url.pathname}` } },
        { status: 500 },
      );
    },
  });
}

if (import.meta.main) {
  // `server.ts <script.json> <log.jsonl> [port]`: prints the port, serves until killed.
  const [scriptFile = "", log = "", port = "0"] = process.argv.slice(2);
  if (!scriptFile || !log) throw new Error("usage: server.ts <script.json> <log.jsonl> [port]");
  const s = startStub({
    script: () => JSON.parse(readFileSync(scriptFile, "utf8")) as StubScript,
    log,
    port: Number(port),
  });
  console.log(s.port);
}
