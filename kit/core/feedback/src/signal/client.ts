/** Browser side without UI: posts one signal to the product API. Used by the widget; usable on its own. */
import { SIGNAL_PATH, type SignalInput, type SignalResult } from "./contract.ts";

export interface SubmitOptions {
  /** Full URL or path of the route. Default `/api/signal` on the current origin. */
  endpoint?: string;
  /** Send cookies cross-origin (API on another subdomain). Default true. */
  credentials?: boolean;
  fetch?: typeof fetch;
}

/** Resolves with the route's answer; network failures resolve as `{ ok: false }` (the caller shows a retry). */
export async function submitSignal(
  input: SignalInput,
  options: SubmitOptions = {},
): Promise<SignalResult | { ok: false; error: "network" | "rate_limited" }> {
  const send = options.fetch ?? fetch;
  try {
    const response = await send(options.endpoint ?? SIGNAL_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: options.credentials === false ? "same-origin" : "include",
      body: JSON.stringify(input),
    });
    return (await response.json()) as SignalResult;
  } catch {
    return { ok: false, error: "network" };
  }
}
