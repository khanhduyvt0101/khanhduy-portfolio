/**
 * The API contract: every route's path with its request and response schemas. The server validates with these
 * schemas and the website parses responses with them, so a change here is a compile error on both sides.
 */
import { z } from "zod";
import { paidPlanIdSchema, planIdSchema } from "./plans.ts";

export const apiPaths = {
  health: "/healthz",
  auth: "/api/auth",
  session: "/api/session",
  checkout: "/api/billing/checkout",
  polarWebhook: "/api/webhooks/polar",
  /** Attribution hand-off (website -> app download) and an app install's claim (server `lib/attribution.ts`). */
  attributionHandoff: "/api/attribution/handoff",
  attributionClaim: "/api/attribution/claim",
  feedback: "/api/feedback",
  /** Live chat config and the signed-in user's chat identity (kit/core/support-chat `SUPPORT_CHAT_PATH`). */
  supportChat: "/api/support/chat",
  /** MCP server routes (`kit/core/mcp` contract), authenticated by the install headers, not a session. */
  mcpLicense: "/api/mcp/license",
  mcpCheckout: "/api/mcp/checkout",
  /** Native apps' license keys: `POST <path>/{validate,activate,deactivate}` (server `lib/license-keys.ts`). */
  licenseKeys: "/api/license-keys",
  /** oRPC: every typed client <-> server call of the signed-in app (server `lib/router.ts`). */
  rpc: "/rpc",
} as const;

export const healthSchema = z.object({
  ok: z.boolean(),
  /** Identity a consumer checks before real work: fleet id, declared environment, release. */
  product: z.string(),
  env: z.string(),
  /** Worker version id of the answering deployment (empty in local development and tests). */
  version: z.string(),
  release: z.string(),
  /** Dependency checks by name (`d1`); a Worker without dependencies sends an empty object. */
  checks: z.record(z.string(), z.boolean()),
});
export type Health = z.infer<typeof healthSchema>;

export const sessionUserSchema = z.object({
  id: z.string(),
  email: z.email(),
  name: z.string(),
  plan: planIdSchema,
});
export type SessionUser = z.infer<typeof sessionUserSchema>;

/** `GET /api/session`: the signed-in user, or null. */
export const sessionSchema = z.object({ user: sessionUserSchema.nullable() });
export type Session = z.infer<typeof sessionSchema>;

/** `POST /api/billing/checkout`: opens a hosted checkout for the signed-in user. */
export const checkoutInputSchema = z.object({ plan: paidPlanIdSchema });
export const checkoutOutputSchema = z.object({ url: z.url() });
export type CheckoutInput = z.infer<typeof checkoutInputSchema>;

export const errorSchema = z.object({ error: z.string() });

/** The example record of the oRPC router (`notes.list` / `notes.add`): replace with the product's own. */
export const noteInputSchema = z.object({ text: z.string().trim().min(1).max(500) });
export const noteSchema = z.object({ id: z.string(), text: z.string(), createdAt: z.number() });
export type NoteInput = z.infer<typeof noteInputSchema>;
export type Note = z.infer<typeof noteSchema>;

/** `GET /api/mcp/license`: licence of the calling MCP install (`kit/core/mcp` `licenseSchema`). Checkout input and
 * output are `checkoutInputSchema` / `checkoutOutputSchema`. */
export const mcpLicenseSchema = z.object({
  status: z.enum(["free", "pending", "active", "expired"]),
  plan: z.string().nullable(),
  expires_at: z.string().nullable(),
  plans: z.array(z.object({ id: z.string(), title: z.string().optional(), price: z.string().optional() })),
});
export type McpLicense = z.infer<typeof mcpLicenseSchema>;
