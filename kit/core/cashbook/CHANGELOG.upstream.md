# spend-guard.ts SDK changes

## 2026-11-28 c
- State pulls back off while Spend Guard is unreachable (5 s → 5 min) instead of one pull per decide().
- `ready()`/`close()` clear their timers; rejected usage events are reported through `onError`.

## 2026-11-28 b
- Fix: concurrent `flush()` duplicated and dropped events (one in-flight flush now; batches are taken off the queue
  before sending and put back in order on failure). Also fixed: after a flush on an empty queue every later `flush()`
  returned without sending.
- Failed flushes retry every 30 s (Bun/Node). New `close(timeoutMs)` for graceful shutdown; `beforeExit` flushes.
- Local counters keep events still queued/in flight across a state refresh (no brief undercount).
- Non-prod default ceiling now subtracts this process's own spend since the last refresh.
- Rules are filtered by env locally too.
- Strict TS clean (`noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`), no `as unknown as`.
Update: replace your vendored copy with this file (no API change except the new `close()`), run your tests.

## 2026-11-28 a
- Sync `decide()` (no network in the request path), `ready()`, `checkRemote()` opt-in, hot subjects.
