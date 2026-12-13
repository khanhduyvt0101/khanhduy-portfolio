import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Tests run in Node: `cloudflare:workers` resolves to a small stub (mutable `env`), D1 code runs against an
 * in-memory SQLite with the real migrations (test/support/test-db.ts).
 */
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: {
      "cloudflare:workers": fileURLToPath(new URL("./test/support/cloudflare-workers.ts", import.meta.url).href),
    },
  },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    environment: "node",
    setupFiles: ["./test/support/setup.ts"],
    testTimeout: 30_000,
  },
});
