import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Tests run in Node (`link-events.test.ts` in jsdom): `cloudflare:workers` resolves to a small stub with a mutable `env`
 * (test/support/cloudflare-workers.ts), so loaders run as plain functions.
 */
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: {
      "~": fileURLToPath(new URL(".", import.meta.url).href),
      "cloudflare:workers": fileURLToPath(new URL("./test/support/cloudflare-workers.ts", import.meta.url).href),
    },
  },
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    environment: "node",
    testTimeout: 30_000,
  },
});
