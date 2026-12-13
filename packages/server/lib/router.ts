/**
 * The oRPC router: one query and one mutation on the example `note` table, `me`, and `status` for the bot. Inputs are validated with the
 * shared zod schemas of `@khanhduy-portfolio/util/api`; the client gets every type from `Router`. Add a procedure here,
 * not a new REST route, for anything only the product's own apps call (webhooks and health stay REST).
 */
import { noteInputSchema } from "@khanhduy-portfolio/util/api";
import { count, desc, eq } from "drizzle-orm";
import { protectedProcedure, publicProcedure, serviceProcedure } from "./orpc.ts";
import { note } from "./schema.ts";

export const router = {
  /** The signed-in user, or null. */
  me: publicProcedure.handler(({ context }) => context.user),
  /** For the product's own processes (the bot's `/status`): liveness and a count, no user data. */
  status: serviceProcedure.handler(async ({ context }) => {
    const [row] = await context.db.select({ notes: count() }).from(note);
    return { ok: true as const, notes: row?.notes ?? 0 };
  }),
  notes: {
    list: protectedProcedure.handler(async ({ context }) => {
      const rows = await context.db
        .select({ id: note.id, text: note.text, createdAt: note.createdAt })
        .from(note)
        .where(eq(note.userId, context.user.id))
        .orderBy(desc(note.createdAt))
        .limit(50);
      return rows.map((row) => ({ ...row, createdAt: row.createdAt.getTime() }));
    }),
    add: protectedProcedure.input(noteInputSchema).handler(async ({ context, input }) => {
      const id = crypto.randomUUID();
      await context.db.insert(note).values({ id, userId: context.user.id, text: input.text });
      context.track("note_added", {});
      return { id };
    }),
  },
};

export type Router = typeof router;
