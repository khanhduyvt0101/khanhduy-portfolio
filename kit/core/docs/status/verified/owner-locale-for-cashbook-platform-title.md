# Owner locale for cashbook, platform title (2026-12-03, one Mac; note 0.1.0-071)

`services/cashbook/server/test/fees.test.ts` renders a real over-budget alert through `runPass` with `en` and `vi` (one assertion each). A scratch render with `OWNER_LOCALE=en` and `vi` printed the over-budget and unusual-spend alerts, the daily report and the budget table in each language; an unknown locale fails at start. Budget reasons stored in the database stay English inside `vi` report lines. platform rendered with company `Acme platform` and `Acme`: both titles read `# Acme platform`
