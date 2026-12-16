#!/usr/bin/env bun
/**
 * Files the failed steps of a `kit gate <name> --json` result as watch issues, one per step.
 *
 *   bun kit/core/watch/js/kit/report-gate.ts <gate-result.json>
 *
 * Reads WATCH_KEY and WATCH_HOST from the environment and the product id from .kit/manifest.json. The error type
 * and fingerprint are stable per gate and step, so a step that keeps failing stays one issue. Exit 0 when reported
 * or nothing failed, 1 when the file cannot be read.
 */
import { readFileSync } from "node:fs";
import { captureException, initKit, shutdown } from "./node.ts";

interface Step {
  id: string;
  status: string;
  reason?: string;
  tail?: string;
}

const file = process.argv[2];
if (!file) {
  console.error("usage: report-gate.ts <gate-result.json>");
  process.exit(1);
}
const result = JSON.parse(readFileSync(file, "utf8")) as { data?: { gate?: string; steps?: Step[] } };
const gate = result.data?.gate ?? "gate";
const failed = (result.data?.steps ?? []).filter((step) => step.status === "failed");
const manifest = JSON.parse(readFileSync(".kit/manifest.json", "utf8")) as { product: { id: string } };
const on = initKit({
  productId: manifest.product.id,
  key: process.env.WATCH_KEY,
  host: process.env.WATCH_HOST,
  // Deliberate exception to "production only": this reports the state of the main branch from the machine that
  // runs the nightly gate, and only that machine holds the key. The service tag keeps it apart from app errors.
  environment: "production",
  service: `gate-${gate}`,
  sdk: { captureUnhandled: false },
});
for (const step of failed) {
  const error = new Error(`gate ${gate}: step ${step.id} failed`);
  error.name = "GateStepFailed";
  if (on)
    captureException(error, {
      fingerprint: ["kit-gate-step", gate, step.id],
      tags: { gate, step: step.id },
      extra: { reason: step.reason, tail: step.tail },
    });
  console.log(
    `${on ? "reported" : "not reported (no WATCH_KEY / WATCH_HOST on this machine)"}: ${step.id} ${step.reason ?? ""}`,
  );
}
await shutdown();
console.log(`${failed.length} failed steps of gate ${gate}`);
