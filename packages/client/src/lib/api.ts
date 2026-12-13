import type { Router } from "@khanhduy-portfolio/server/router";
import { apiPaths } from "@khanhduy-portfolio/util/api";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { createContext, useContext } from "react";

export type Api = RouterClient<Router>;

/**
 * The typed API client: every call goes to `${apiUrl}/rpc` (oRPC) with the session cookie. Types come from the
 * server's router (`@khanhduy-portfolio/server/router`), so a renamed procedure or changed input fails typecheck here.
 */
export function createApi(apiUrl: string, fetchImpl: typeof fetch = fetch): Api {
  const link = new RPCLink({
    url: `${apiUrl}${apiPaths.rpc}`,
    fetch: (request, init) => fetchImpl(request, { ...init, credentials: "include" }),
  });
  return createORPCClient(link);
}

/** TanStack Query options of every procedure: `orpc.notes.list.queryOptions()`, `.mutationOptions()`, `.key()`. */
export const queryUtils = (api: Api) => createTanstackQueryUtils(api);
export type QueryUtils = ReturnType<typeof queryUtils>;

const OrpcContext = createContext<QueryUtils | null>(null);
/** Provides `useOrpc()` below it (`src/main.tsx`). */
export const OrpcProvider = OrpcContext.Provider;

export function useOrpc(): QueryUtils {
  const orpc = useContext(OrpcContext);
  if (!orpc) throw new Error("useOrpc() outside <OrpcProvider>");
  return orpc;
}
