# Watch: vendor ingest formats removed (2026-12-02)

`WATCH_VENDOR_COMPAT`, its routes, normalisers and tests are gone; the vendor paths answer 404 (`services/watch/server/test/config-gates.test.ts`); tests that used vendor payloads to prove kit behaviour now send `/v1/batch`. The kit SDKs call only `/v1/batch`, `/v1/traces`, `/v1/minidump` (Electron crashes) and OTLP: unchanged. Remaining vendor names in `services/watch` and `core/watch` are license notices, credits of ported code, the vendored mobile-replay transformer and wire constants SDKs read
