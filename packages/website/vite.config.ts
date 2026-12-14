import { execSync } from "node:child_process";
import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

/** Release id for watch: the git commit being built (the deploy scripts pass APP_RELEASE). */
function gitSha(): string {
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return "unknown";
  }
}

// The wrangler config has named environments only. A build that names none is a preview build: production is
// built by the deploy script alone, which sets CLOUDFLARE_ENV=production.
process.env.CLOUDFLARE_ENV ??= "preview";

export default defineConfig(({ command }) => ({
  plugins: [
    cloudflare({
      viteEnvironment: { name: "ssr" },
      // `vite dev` (CLOUDFLARE_ENV=preview): the preview vars, but APP_ENV=development and the local API.
      config: command === "serve" ? (config) => ({ vars: { ...config.vars, APP_ENV: "development" } }) : undefined,
    }),
    tailwindcss(),
    reactRouter(),
  ],
  define: { __APP_RELEASE__: JSON.stringify(process.env.APP_RELEASE ?? gitSha()) },
  build: { sourcemap: true },
  // One React: kit/core/support-chat carries its own dev copy; two Reacts in the bundle blank the page.
  resolve: { tsconfigPaths: true, dedupe: ["react", "react-dom"] },
  server: { port: 5173, strictPort: true },
}));
