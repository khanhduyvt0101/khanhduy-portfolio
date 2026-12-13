import { useEffect } from "react";
import type { PublicConfig } from "~/lib/public-config.ts";
import { initTelemetry } from "~/lib/telemetry.ts";

/** Starts browser telemetry once (`lib/telemetry.ts`). Renders nothing; a no-op outside production. */
export function WatchInit({ config }: { config: PublicConfig }) {
  useEffect(() => initTelemetry(config), [config]);
  return null;
}
