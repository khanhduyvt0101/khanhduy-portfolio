/**
 * D1 schema (Drizzle). The first four tables are better-auth's (names and columns follow its Drizzle adapter);
 * `billing_order` records paid orders from the payment webhook and is what entitlements are derived from;
 * `mcp_install` is the licence of one MCP server install (no account: the install id and a secret hash);
 * `attribution` keeps where a user, order or app install came from (`lib/attribution.ts`); `note` is
 * the example table of the oRPC router (`lib/router.ts`): replace it with the product's own.
 */
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const createdAt = integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(unixepoch('subsec') * 1000)`);
const updatedAt = integer("updated_at", { mode: "timestamp_ms" }).notNull().default(sql`(unixepoch('subsec') * 1000)`);

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt,
  updatedAt,
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt,
    updatedAt,
  },
  (table) => [index("session_user_id").on(table.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    createdAt,
    updatedAt,
  },
  (table) => [index("account_user_id").on(table.userId)],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt,
    updatedAt,
  },
  (table) => [index("verification_identifier").on(table.identifier)],
);

/** One row per paid order (id = the payment provider's order id, so webhook retries are idempotent). */
export const billingOrder = sqliteTable(
  "billing_order",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    plan: text("plan").notNull(),
    productId: text("product_id").notNull(),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull(),
    status: text("status", { enum: ["paid", "refunded"] }).notNull(),
    createdAt,
  },
  (table) => [index("billing_order_user_id").on(table.userId)],
);

/** One MCP server install (`lib/mcp-install.ts`): its licence, set pending by checkout and active by the webhook. */
export const mcpInstall = sqliteTable(
  "mcp_install",
  {
    installId: text("install_id").primaryKey(),
    secretHash: text("secret_hash").notNull(),
    plan: text("plan"),
    status: text("status", { enum: ["free", "pending", "active", "canceled", "refunded"] })
      .notNull()
      .default("free"),
    checkoutId: text("checkout_id"),
    orderId: text("order_id"),
    createdAt,
    updatedAt,
  },
  (table) => [index("mcp_install_order_id").on(table.orderId)],
);

/**
 * Where a subject came from (`lib/attribution.ts`, tracking.md rule 11): `subject` is `user:<id>`, `order:<id>`,
 * `install:<id>` or `handoff:<id>`; `first` / `last` are the touches as JSON (`util/lib/attribution.ts` `Touch`);
 * `origin` says how they were learned. `net` is a keyed hash of the network (hand-offs only, for a same-network
 * match on a desktop first launch); `expires_at` ends a hand-off. Written once per subject.
 */
export const attribution = sqliteTable(
  "attribution",
  {
    subject: text("subject").primaryKey(),
    first: text("first"),
    last: text("last"),
    origin: text("origin").notNull(),
    net: text("net"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt,
  },
  (table) => [index("attribution_net").on(table.net)],
);

/** Example: one short note per row, owned by a user. Read and written only through `lib/router.ts`. */
export const note = sqliteTable(
  "note",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    createdAt,
  },
  (table) => [index("note_user_id").on(table.userId)],
);
