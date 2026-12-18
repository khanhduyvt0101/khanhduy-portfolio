# cashbook

The one writer of money data in a product (Bun, Node, Workers; no dependencies); the service half is `services/cashbook`.
Cost: ask before every paid call (AI, TTS, email, OCR) and report the real cost afterwards, from EVERY environment
under its own tag. Revenue: one entry call from the billing webhook. Guard and budgets apply to cost only.
Files: `src/kit.ts` (this wrapper, `@kit/cashbook`), `src/spend-guard.ts` (`@kit/cashbook/client`: the server's SDK
under its old name, byte-identical to `services/cashbook/sdk/ts`, see `UPSTREAM.json`), `contract.test.ts` (wire
contract: `bun test contract.test.ts`). Needs module `config` (the environment resolver).

## API
```ts
createCashbook(config: CashbookConfig): Cashbook
cashbookEnv(env): { url, key, client, accessClientId, accessClientSecret }  // CASHBOOK_URL, CASHBOOK_SECRET, CASHBOOK_CLIENT
                                 // (old SPEND_* still read); CF_ACCESS_CLIENT_ID + _SECRET when behind an access proxy
interface CashbookConfig {
  productId: string;              // fleet id, sent as `project` on every entry
  url?: string; key?: string;     // key = the HMAC secret
  client?: string;                // default productId. Server accepts `<id>` or `<id>-<suffix>`
  environment: string | undefined; // required (APP_ENV): production | preview | development | test; else "unknown"
  missingCredential?: "error" | "warn"; // production without url or key: throw (default) or warn once; `absent` (cashbookEnv sets it for CASHBOOK_URL=none, a company without cashbook) = quiet no-op
  failMode?: "open" | "closed";   // default: open in production, closed elsewhere (the SDK's rule)
  accessClientId?: string; accessClientSecret?: string;  // access-proxy service token, if the server needs one
  waitUntil?: (p: Promise<unknown>) => void; readyTimeoutMs?: number; // fail-closed cold start wait, default 2000
  fetch?: typeof fetch; onError?: (error: unknown) => void;  // fetch used for the server itself; delivery errors
}
interface Cashbook {
  readonly enabled: boolean; readonly environment: string; readonly client: SpendGuard | null;
  guard<T>(call: CostCall, fn: (run: CostRun) => T | Promise<T>): Promise<T>;
  guardedFetch(call: CostFetchCall, input: string | URL | Request, init?: RequestInit): Promise<Response>;
  recordRevenue(entry: RevenueEntry): Promise<{ recorded: true } | { recorded: false; reason: "off" | "unsupported" | "failed" }>;
  setWaitUntil(fn: ((p: Promise<unknown>) => void) | undefined): void;
  flush(): Promise<void>; close(timeoutMs?: number): Promise<void>;
}
type CostCall = { vendor: string; feature?: string; usd?: number; subject?: string };
type CostFetchCall = CostCall & { cost?: (response: Response) => number | Promise<number> };
interface CostRun { decision: GuardResult; degraded: boolean; setCost(usd: number): void }
interface RevenueEntry { id: string; amountMinor: number; currency: string; vendor: string;
  occurredAt: Date | string; refund?: boolean }   // gross, minor units; id = the provider's order or refund id
class GuardBlockedError extends Error { call: CostCall; result: GuardResult }
```

- `vendor`, `feature`: lowercase slugs (`google-ai`, `summary`) matching the server's rule names. `usd`: estimated
  cost. `subject`: who pays (`user:42`, a guild, an IP). No other fields exist (no model, no tokens): convert to USD.
- `guard`: `allow` runs `fn`; `degrade` runs `fn` with `run.degraded = true` (take the cheaper path you already
  have); `deny` throws `GuardBlockedError` without running `fn`. Afterwards it reports `run.setCost(usd)` or the
  estimate, with outcome `ok`, `degraded`, `failed` (fn threw; the estimate is still counted) or `denied` (usd 0).
- `guardedFetch`: the same around the global `fetch`. A non-2xx response reports usd 0; `cost` gets a clone.
- No latency: decisions are made in-process from a state pulled in the background every 60 s. Long-running
  processes call `await cashbook.client?.ready()` at boot and `await cashbook.close()` on shutdown. Workers call
  `cashbook.setWaitUntil(ctx.waitUntil.bind(ctx))` on every request, or reports die with the response.
- Fail mode applies only while no state was ever loaded (cold start, server unreachable): `open` allows, `closed`
  denies after waiting `readyTimeoutMs` once. With a state, the last state keeps deciding. Errors go to `onError`.
- **Environment** (rules: `docs/standards/environments.md`): every entry carries product id + environment; outside
  production the guard stays on and cost goes under that environment's tag, never into production counters. A
  missing value or an alias (`prod`) is `unknown`. Under a test runner nothing is sent unless `url` is loopback.
- **Revenue**: `recordRevenue` sends `/v1/op` `revenue` (`{ id, project, env, vendor, amount_minor, currency,
  occurred_at, refund }`, plus `amount_micros` when `amountMicros` is given: an amount below one cent, summed
  exactly), idempotent on the provider id; never throws, no retry; an older server: `unsupported`.

## Wire
Old names on the wire: headers `x-spend-*` (the server also reads `x-cashbook-*`), environments `prod`, `staging`,
`dev`, `test` (one to one with the kit names, `wireEnvironment`). Every request is `POST` JSON, signed: `x-spend-client`,
`x-spend-timestamp` (unix s), `x-spend-nonce`, `x-spend-signature` = hex HMAC-SHA256(key, `client.timestamp.nonce.sha256hex(body)`).

| Path                                     | Body                                                                              | Answer                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `/v1/guard/state`                        | `{ project, env }`                                                                | `{ ttl, default, vendors, rules, subjects, kills, nonProdDailyUsd }` |
| `/v1/guard/check` (`client.checkRemote`) | `{ project, env, vendor, feature, usd, subject? }`                                | `{ decision, status, reason, rule }`                                 |
| `/v1/usage`                              | `{ events: [{ id, project, env, vendor, feature, subject?, usd, outcome, ts }] }` | `{ ok, accepted, rejected }`                                         |

## Usage
```ts
import { cashbookEnv, createCashbook, GuardBlockedError } from "@kit/cashbook";
const cashbook = createCashbook({ productId: "acme", ...cashbookEnv(process.env), environment: process.env.APP_ENV });
const call = { vendor: "google-ai", feature: "summary", usd: 0.01, subject: `user:${userId}` };
const text = await cashbook.guard(call, async (run) => {
  const out = await callModel(run.degraded ? CHEAP_MODEL : MODEL, prompt);
  return (run.setCost(out.costUsd), out.text);
}); // deny throws GuardBlockedError; a plain HTTP vendor: cashbook.guardedFetch({ vendor, feature, usd }, url, init)
await cashbook.recordRevenue({ id: order.id, amountMinor: 1900, currency: "usd", vendor: "stripe", occurredAt: order.paidAt });
```
