/**
 * License-key routes for native apps (`POST /api/license-keys/{validate,activate,deactivate}`), in front of the
 * payment provider's license-key API. A shipped app outlives every provider API version (each is removed about nine
 * months after release, then answers 404); the app calls this server, which sends the pinned version
 * (`POLAR_API_VERSION`) and is upgraded centrally. When this route gives no usable answer the app asks the provider
 * directly with no version header (mac pack `Licensing/LicenseService.swift`), so a broken route never locks a user out.
 *
 * Contract (the provider's own shapes, so the app reads both the same way): 200 `{ id, status }` (activate: `id` is
 * the activation), 204 after deactivate, 404 `{ error: "ResourceNotFound" }` (key or activation gone), 403
 * `{ error: "NotPermitted" }` (activation limit, revoked), 429. Anything else the provider says, or no answer, is 502:
 * never a "no". The organization is this server's own, whatever the app sends. Pure (no env): the caller passes config.
 */
export const licenseActions = ["validate", "activate", "deactivate"] as const;
export type LicenseAction = (typeof licenseActions)[number];

export type LicenseRelayConfig = {
  /** `https://api.polar.sh` or `https://sandbox-api.polar.sh`. */
  apiBase: string;
  organizationId: string;
  /** Organization token with `license_keys:write`: uses the server endpoints (no per-IP limit of public clients). */
  accessToken?: string;
  /** Pinned provider API version, sent as `Polar-Version`. */
  version: string;
};

/** Called for every answer that is not part of the contract (a removed version, a token without scope, 5xx). */
export type LicenseRelayReport = (problem: string, tags: Record<string, string>) => void;

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

export async function relayLicenseKey(
  action: string,
  input: unknown,
  config: LicenseRelayConfig,
  report: LicenseRelayReport = () => undefined,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  if (!licenseActions.includes(action as LicenseAction)) return json({ error: "not_found" }, 404);
  if (!config.organizationId) return json({ error: "not_configured" }, 503);
  const fields = (input ?? {}) as Record<string, unknown>;
  const key = text(fields.key, 256);
  const activationId = text(fields.activation_id, 64);
  const label = text(fields.label, 200);
  if (!key || (action === "deactivate" && !activationId) || (action === "activate" && !label)) {
    return json({ error: "invalid_input" }, 400);
  }
  const body = {
    key,
    organization_id: config.organizationId,
    ...(activationId && action !== "activate" ? { activation_id: activationId } : {}),
    ...(label && action === "activate" ? { label } : {}),
  };
  const path = config.accessToken ? `/v1/license-keys/${action}` : `/v1/customer-portal/license-keys/${action}`;
  let upstream: Response;
  try {
    upstream = await fetcher(`${config.apiBase}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "polar-version": config.version,
        ...(config.accessToken ? { authorization: `Bearer ${config.accessToken}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    report("license relay: provider unreachable", { action, error: String(error).slice(0, 200) });
    return json({ error: "upstream" }, 502);
  }
  const answer = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
  const errorName = typeof answer?.error === "string" ? answer.error : undefined;
  if (upstream.ok) {
    if (action === "deactivate") return new Response(null, { status: 204 });
    const id = typeof answer?.id === "string" ? answer.id : undefined;
    const status = typeof answer?.status === "string" ? answer.status : undefined;
    if (id && (action === "activate" || status)) return json(action === "activate" ? { id } : { id, status }, 200);
  } else if (upstream.status === 404 && errorName === "ResourceNotFound") {
    return json({ error: errorName }, 404);
  } else if (upstream.status === 403 && errorName === "NotPermitted") {
    return json({ error: errorName }, 403);
  } else if (upstream.status === 429) {
    return json({ error: "rate_limited" }, 429);
  }
  // Not the contract: a removed API version (404 without an error name), a token without scope, a changed schema.
  report("license relay: unexpected provider answer", {
    action,
    status: String(upstream.status),
    error: errorName ?? "",
    version: upstream.headers.get("polar-version") ?? "",
  });
  return json({ error: "upstream" }, 502);
}
