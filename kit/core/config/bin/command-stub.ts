import { posix } from "node:path";

/**
 * The thin-vendoring stub the Kit CLI writes at a module command it leaves out (host/cli/src/thin.ts commandStubText;
 * a Kit test keeps the two identical): a product's copy may be exactly this instead of the pin's bytes.
 */
export function commandStubText(rel: string): string {
  const ch = /^kit\/packs\/channels\/([a-z0-9][a-z0-9-]*)\/adapter\.ts$/.exec(rel)?.[1];
  const launcher = posix.relative(posix.dirname(rel), "kit/core/config/bin/kit.ts");
  const what = ch
    ? `runs \`kit channel ${ch}\` of the product's pinned Kit revision`
    : "runs this command of the product's pinned Kit revision";
  const call = ch
    ? `forward("kit/core/cli/src/main.ts", ["channel", "${ch}", ...process.argv.slice(2)], false, true);`
    : `forward("${rel}", process.argv.slice(2), false, true);`;
  return `#!/usr/bin/env bun\n// Kit thin vendoring (kit.vendor "sdk"): ${what}.\nimport { forward } from "${launcher}";\n\nif (!import.meta.main) throw new Error("${rel} is a Kit thin-vendoring command stub: run it, or name its path so the copy keeps it");\n${call}\n`;
}
