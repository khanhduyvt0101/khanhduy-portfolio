import { hostsFor } from "@khanhduy-portfolio/util/hosts";
import { product } from "@khanhduy-portfolio/util/product";

export interface AppConfig {
  apiUrl: string;
  environment: "production" | "preview" | "development";
  release: string;
}

/**
 * Where the app runs decides the API and the environment: `app.<domain>` is production (`api.<domain>`),
 * `<slot>-app.<domain>` a preview slot (`<slot>-api.<domain>`), anything else local development (`:8787`).
 */
export function configFor(origin: string, release = "dev"): AppConfig {
  const host = new URL(origin).hostname;
  if (origin === hostsFor({ kind: "production" }).app)
    return { apiUrl: hostsFor({ kind: "production" }).api, environment: "production", release };
  const slot = host.endsWith(`-app.${product.domain}`) ? host.slice(0, -`-app.${product.domain}`.length) : null;
  if (slot) return { apiUrl: hostsFor({ kind: "preview", slot }).api, environment: "preview", release };
  return { apiUrl: "http://localhost:8787", environment: "development", release };
}
