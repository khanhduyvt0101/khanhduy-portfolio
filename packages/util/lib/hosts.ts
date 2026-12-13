import { product } from "./product.ts";

export type Target = { kind: "production" } | { kind: "preview"; slot: string };

/** Preview slot names become subdomains and Worker name suffixes. */
export const isSlot = (value: string): boolean =>
  /^[a-z][a-z0-9-]{0,20}$/.test(value) && value !== "api" && value !== "www" && value !== "app";

/**
 * Public origins of a deploy target. Production: the website on `https://www.<domain>` (the canonical origin the
 * portfolio always had; the apex redirects to it, `.kit/customizations.md`), `https://api.<domain>` and
 * `https://app.<domain>` (unused: no API or app); a preview slot: `https://<slot>.<domain>`, `https://<slot>-api.<domain>` and
 * `https://<slot>-app.<domain>` (one level deep, so one wildcard certificate covers it and the session cookie on the
 * parent domain is shared).
 */
export function hostsFor(
  target: Target,
  domain: string = product.domain,
): { website: string; api: string; app: string } {
  if (target.kind === "production")
    return { website: `https://www.${domain}`, api: `https://api.${domain}`, app: `https://app.${domain}` };
  const { slot } = target;
  return {
    website: `https://${slot}.${domain}`,
    api: `https://${slot}-api.${domain}`,
    app: `https://${slot}-app.${domain}`,
  };
}
