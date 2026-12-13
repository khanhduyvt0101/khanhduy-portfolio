import { execSync } from "node:child_process";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** Release id for watch: the git commit being built (a deploy may pass APP_RELEASE). */
function gitSha(): string {
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return "unknown";
  }
}

const release = process.env.APP_RELEASE ?? gitSha();

/** `healthz.json` next to the app: the rollout polls it, pinned to the new version, before moving traffic. */
const healthz: Plugin = {
  name: "healthz",
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "healthz.json", source: JSON.stringify({ ok: true, release }) });
  },
};

export default defineConfig({
  plugins: [react(), healthz],
  define: { __APP_RELEASE__: JSON.stringify(release) },
  build: { sourcemap: true },
  server: { port: 5174, strictPort: true },
});
