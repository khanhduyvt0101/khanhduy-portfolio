import { apiPaths } from "@khanhduy-portfolio/util/api";
import { magicLinkClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/** Better Auth client for the API (`${API_URL}/api/auth`) with the cross-subdomain session cookie. */
export function authClient(apiUrl: string) {
  return createAuthClient({
    baseURL: `${apiUrl}${apiPaths.auth}`,
    fetchOptions: { credentials: "include" },
    plugins: [magicLinkClient()],
  });
}
