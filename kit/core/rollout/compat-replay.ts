#!/usr/bin/env bun
/**
 * `bun kit/core/rollout/compat-replay.ts [compat/compat.json]`: replay every shipped client's recorded requests
 * against the configured servers (src/compat.ts). Exit 0 all served, 1 a client would break (or bad fixtures).
 */
import { runCompat } from "./src/compat.ts";

const file = process.argv[2] ?? "compat/compat.json";
const r = await runCompat(file);
for (const f of r.failures) console.error(`FAIL ${f.target} ${f.client}${f.file ? `/${f.file}` : ""}: ${f.why}`);
console.log(
  `compat replay: ${r.requests} recorded requests of ${r.clients.length} client versions (${r.clients.join(", ")}): ${r.failures.length ? `${r.failures.length} failed` : "all served"}`,
);
process.exit(r.failures.length ? 1 : 0);
