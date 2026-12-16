#!/usr/bin/env bun
/**
 * A tool-less second check (standard `security.md` rule 4) for `autopilot.security.secondCheck` / host
 * `KIT_SECOND_CHECK`: one model call through a Gemini-style `generateContent` endpoint with the same checklist, nonce
 * boundaries and strict answer as the sandboxed review (`src/review.ts`). The model sees only the diff; it has no tool
 * and holds no credential (the key is this process's, named by `--key-env`, sent as a header). It can only hold: exit
 * 0 = ok, 3 = hold, 1 = no verdict (error, timeout, malformed answer: the runner holds). Over the size cap = 3.
 *
 *   bun kit/core/autopilot/scripts/second-check.ts --diff {diff_file} --model <id> --key-env <NAME>
 *     [--url <https://.../models/{model}:generateContent>] [--timeout <s>]
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { diffHazards, parseReview, REVIEW_MAX_BYTES, reviewPrompt } from "../src/review.ts";

const DEFAULT_URL = "https://aiplatform.googleapis.com/v1/publishers/google/models/{model}:generateContent";

export async function secondCheck(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
): Promise<{ code: 0 | 1 | 3; line: string }> {
  const flag = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? (argv[i + 1] ?? "") : "";
  };
  const file = flag("diff");
  const model = flag("model");
  const key = env[flag("key-env")]?.trim() ?? "";
  if (!file || !/^[\w.-]{1,80}$/.test(model) || !key)
    return { code: 1, line: "second-check: usage: --diff <file> --model <id> --key-env <NAME> (the variable set)" };
  let diff: string;
  try {
    diff = readFileSync(file, "utf8");
  } catch {
    return { code: 1, line: "second-check: cannot read the diff" };
  }
  if (Buffer.byteLength(diff) > REVIEW_MAX_BYTES) return { code: 3, line: "second-check: hold (too big to review)" };
  const hazards = diffHazards(diff);
  if (hazards.length) return { code: 3, line: `second-check: hold (${hazards.join(", ")})` };
  const url = (flag("url") || DEFAULT_URL).replace("{model}", model);
  if (!url.startsWith("https://")) return { code: 1, line: "second-check: --url must be https" };
  const nonce = randomBytes(12).toString("hex");
  try {
    const r = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: reviewPrompt(diff, nonce, "reply") }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 1024, responseMimeType: "application/json" },
      }),
      signal: AbortSignal.timeout((Number(flag("timeout")) || 60) * 1000),
    });
    if (!r.ok) return { code: 1, line: `second-check: model answered HTTP ${r.status}` };
    const body = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = (body.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    const v = parseReview(text, nonce);
    if (v.code === 0) return { code: 0, line: "second-check: ok" };
    if (v.code === 3) return { code: 3, line: `second-check: hold (category ${v.category})` };
    return { code: 1, line: "second-check: no valid answer" };
  } catch (e) {
    return { code: 1, line: `second-check: ${e instanceof Error ? e.name : "error"}` };
  }
}

if (import.meta.main) {
  const r = await secondCheck(process.argv.slice(2));
  console.log(r.line);
  process.exit(r.code);
}
