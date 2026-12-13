/**
 * The website Worker's contract. The portfolio has no API Worker (`.kit/customizations.md`): only the health body of
 * `/healthz`, which the deploy script and smoke test read, lives here.
 */
import { z } from "zod";

export const apiPaths = {
  health: "/healthz",
} as const;

export const healthSchema = z.object({
  ok: z.boolean(),
  /** Identity a consumer checks before real work: fleet id, declared environment, release. */
  product: z.string(),
  env: z.string(),
  /** Worker version id of the answering deployment (empty in local development and tests). */
  version: z.string(),
  release: z.string(),
  /** Dependency checks by name; a Worker without dependencies sends an empty object. */
  checks: z.record(z.string(), z.boolean()),
});
export type Health = z.infer<typeof healthSchema>;
