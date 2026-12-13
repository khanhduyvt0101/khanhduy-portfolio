# Doctor: `lessons-too-long`, `index-missing` (2026-12-02)

`test/e2e.test.ts` on fixtures: a 61+ line `docs/lessons.md`, and an `eq()` on an unindexed column (an `eq()` on the primary key is not reported). Rendered web + service product: 0 findings; extra lessons lines and a `where(eq(billingOrder.status, ...))` probe each gave their warning, `eq(mcpInstall.orderId, ...)` (indexed) none
