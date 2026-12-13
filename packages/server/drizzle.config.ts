import { defineConfig } from "drizzle-kit";

// Generates plain SQL migrations; they are applied with `wrangler d1 migrations apply` (migrations_dir = drizzle).
export default defineConfig({
  dialect: "sqlite",
  schema: "./lib/schema.ts",
  out: "./drizzle",
});
