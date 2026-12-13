import { type KitContext, kitCron, withKitWatch } from "@kit/watch/kit/worker";
import { cashbook } from "./cashbook.ts";
import { createApp } from "./create-app.ts";
import { HOUSEKEEPING_CRON, scheduled } from "./scheduled.ts";
import { telemetryConfig } from "./telemetry.ts";

const app = createApp();

/**
 * Worker `khanhduy-portfolio-api`. `withKitWatch` gives every invocation its own watch client: errors that escape
 * `fetch`, `scheduled` or a queue handler added here are reported (the capture point of this layer), queued events are flushed in `waitUntil`, and the cron sends monitor check-ins (flushed before the run
 * ends). Each request hands its `waitUntil` to the cashbook so cost reports outlive the response.
 */
export default withKitWatch((env: Env) => telemetryConfig(env), {
  fetch(request: Request, env: Env, ctx: KitContext) {
    cashbook().setWaitUntil(ctx.waitUntil.bind(ctx));
    return app.fetch(request, env, ctx as ExecutionContext);
  },
  scheduled(_controller: unknown, _env: Env, ctx: KitContext) {
    return kitCron(
      ctx,
      { slug: "khanhduy-portfolio-api-cron", schedule: HOUSEKEEPING_CRON, marginMinutes: 5, maxRuntimeMinutes: 10 },
      scheduled,
    );
  },
});
