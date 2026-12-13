/**
 * oRPC on the API (`/rpc`, mounted in `create-app.ts`): the typed client <-> server seam of the signed-in app.
 * This file and `router.ts` import nothing from the Workers runtime, so the client package can import the router's
 * type (`@khanhduy-portfolio/server/router`) without the server's bindings. The request builds the context.
 */
import type { SessionUser } from "@khanhduy-portfolio/util/api";
import type { Events } from "@khanhduy-portfolio/util/events";
import { ORPCError, os } from "@orpc/server";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type * as schema from "./schema.ts";

export interface Context {
  /** The signed-in user (session cookie), null when signed out. */
  user: SessionUser | null;
  /** D1 through Drizzle in the Worker, in-memory SQLite in tests. */
  db: BaseSQLiteDatabase<"async", unknown, typeof schema>;
  /** `track` of `lib/telemetry.ts`, passed in so procedures stay free of the runtime. */
  track: <K extends keyof Events>(name: K, props: Events[K]) => void;
  /** The request carries the shared SERVICE_TOKEN (`lib/service-auth.ts`): one of the product's own processes. */
  service: boolean;
}

/** Root of every procedure. */
export const publicProcedure = os.$context<Context>();

/** Needs a session: `context.user` is non-null inside, signed-out calls answer UNAUTHORIZED (401). */
export const protectedProcedure = publicProcedure.use(({ context, next }) => {
  if (!context.user) throw new ORPCError("UNAUTHORIZED");
  return next({ context: { user: context.user } });
});

/** The product's own processes only (the Discord bot): needs the service token, never a user session (401). */
export const serviceProcedure = publicProcedure.use(({ context, next }) => {
  if (!context.service) throw new ORPCError("UNAUTHORIZED");
  return next();
});
