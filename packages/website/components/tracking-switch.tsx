import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button.tsx";
import { isTrackingAllowed, setTrackingAllowed } from "~/lib/telemetry.ts";

/** The opt-out switch: stops (or resumes) usage analytics for this browser. The choice is remembered. */
export function TrackingSwitch() {
  const [allowed, setAllowed] = useState(true);
  // The choice is stored by the SDK: show it after hydration, or a returning user who opted out sees "on".
  useEffect(() => setAllowed(isTrackingAllowed()), []);
  function toggle() {
    setTrackingAllowed(!allowed);
    setAllowed(!allowed);
  }
  return (
    <Button variant="outline" size="sm" onClick={toggle} aria-pressed={!allowed}>
      {allowed ? "Do not track my usage" : "Usage tracking is off. Turn it back on"}
    </Button>
  );
}
