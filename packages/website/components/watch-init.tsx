import { useEffect } from "react";
import { trackLinkClick } from "~/lib/link-events.ts";
import type { PublicConfig } from "~/lib/public-config.ts";
import { initTelemetry } from "~/lib/telemetry.ts";

/**
 * Starts browser telemetry once (`lib/telemetry.ts`) and tracks the product and contact links (`lib/link-events.ts`).
 * Renders nothing; a no-op outside production.
 */
export function WatchInit({ config }: { config: PublicConfig }) {
  useEffect(() => {
    initTelemetry(config);
    document.addEventListener("click", trackLinkClick);
    return () => document.removeEventListener("click", trackLinkClick);
  }, [config]);
  return null;
}
