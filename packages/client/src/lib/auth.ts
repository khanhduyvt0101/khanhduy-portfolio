import { apiPaths } from "@khanhduy-portfolio/util/api";
import { magicLinkClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/** Better Auth client for the API (`${apiUrl}/api/auth`): magic link, session cookie on the product domain. */
export function authClient(apiUrl: string) {
  return createAuthClient({
    baseURL: `${apiUrl}${apiPaths.auth}`,
    fetchOptions: { credentials: "include" },
    plugins: [magicLinkClient()],
  });
}
