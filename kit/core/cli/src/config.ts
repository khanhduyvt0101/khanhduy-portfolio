import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { KitConfig } from "../../config/src/index.ts";

export interface LoadedConfig {
  config: KitConfig;
  /** Set when kit.config.ts exists but could not be loaded. */
  error?: string;
}

/** Loads `kit.config.ts` from the repo root. A missing file is an empty config. */
export async function loadConfig(root: string): Promise<LoadedConfig> {
  const file = join(root, "kit.config.ts");
  if (!existsSync(file)) return { config: {} };
  try {
    const loaded = (await import(pathToFileURL(file).href)) as { default?: KitConfig };
    if (typeof loaded.default !== "object" || loaded.default === null)
      return { config: {}, error: "kit.config.ts must default-export defineConfig({...})" };
    return { config: loaded.default };
  } catch (error) {
    return { config: {}, error: `kit.config.ts failed to load: ${(error as Error).message.split("\n")[0]}` };
  }
}
