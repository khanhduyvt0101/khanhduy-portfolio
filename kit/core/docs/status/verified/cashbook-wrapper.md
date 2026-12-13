# Cashbook wrapper

`core/cashbook/contract.test.ts` against a fake applying the live server's checks: entries tagged per environment, production without a credential throws at startup (warn mode and other environments stay a no-op), old `SPEND_*` names still read, `recordRevenue` signed and idempotent, and `unsupported` when the server answers `unknown op` (an older server)
