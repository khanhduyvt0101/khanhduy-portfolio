# Swap the telemetry service

Product code imports telemetry only from the seam files:

| Pack | Seam |
|---|---|
| web | `packages/server/lib/telemetry.ts`, `packages/website/lib/telemetry.ts`, `workers/app.ts`, `app/entry.server.tsx` |
| discord, service | `src/telemetry.ts` |
| ios, mac | `Sources/Telemetry/Telemetry.swift` |
| android | `telemetry/Telemetry.kt` |

Reimplement their exports (`track`, `identifyUser`, `resetUser`, `captureHandled`, `withCapture`, start, flush) on
the new service, keep the rules above (always on with self-serve opt-out, production only, catalogue, release id,
replay profiles), move the upload step of the release script, and record the swap in `.kit/customizations.md`
(skill `kit-stack`).
