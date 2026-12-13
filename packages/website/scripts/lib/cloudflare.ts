/**
 * The wrangler calls the deploy scripts make. With `dryRun` nothing reaches Cloudflare: each command is printed and a
 * placeholder result is returned, so `--dry-run` shows the whole plan. The portfolio has no D1: no migration calls.
 */
// Versions and traffic splits live in the rollout module, shared with adopted products' own deploy scripts.
export {
  type Cf,
  deployAll,
  liveVersions,
  splitTraffic,
  uploadVersion,
  type Worker,
  workersDriver,
} from "@kit/rollout/cloudflare";
