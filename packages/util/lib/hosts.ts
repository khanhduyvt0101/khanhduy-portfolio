import { product } from "./product.ts";

export type Target = { kind: "production" } | { kind: "preview"; slot: string };

/** Preview slot names become subdomains and Worker name suffixes. */
export const isSlot = (value: string): boolean =>
  /^[a-z][a-z0-9-]{0,20}$/.test(value) && value !== "api" && value !== "www" && value !== "app";

/**
 * Public origins of a deploy target. Production: `https://<domain>`, `https://api.<domain>` and the signed-in app
 * `https://app.<domain>`; a preview slot: `https://<slot>.<domain>`, `https://<slot>-api.<domain>` and
 * `https://<slot>-app.<domain>` (one level deep, so one wildcard certificate covers it and the session cookie on the
 * parent domain is shared).
 */
export function hostsFor(
  target: Target,
  domain: string = product.domain,
): { website: string; api: string; app: string } {
  if (target.kind === "production")
    return { website: `https://${domain}`, api: `https://api.${domain}`, app: `https://app.${domain}` };
  const { slot } = target;
  return {
    website: `https://${slot}.${domain}`,
    api: `https://${slot}-api.${domain}`,
    app: `https://${slot}-app.${domain}`,
  };
}
