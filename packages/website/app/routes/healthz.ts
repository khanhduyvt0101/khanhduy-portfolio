import type { Health } from "@khanhduy-portfolio/util/api";
import { product } from "@khanhduy-portfolio/util/product";
import { env } from "cloudflare:workers";

/** `GET /healthz`: the website Worker answers (it has no database). The deploy script polls it by version. */
export function loader() {
  const body: Health = {
    ok: true,
    product: product.id,
    env: env.APP_ENV,
    version: env.CF_VERSION_METADATA?.id ?? "",
    release: env.APP_RELEASE,
    checks: {},
  };
  return Response.json(body, { headers: { "cache-control": "no-store", "x-robots-tag": "noindex" } });
}
