# Production-only telemetry, JS

`core/watch/js/contract.test.ts`: development, test, preview, unknown and missing environments send zero requests with key and host set; production sends; a non-production page origin and a non-loopback host under a test runner resolve to off; the escape hatch refuses the production key, the product's own id and production
