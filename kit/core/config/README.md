# config

Shared presets and the typed config helpers. Products extend these instead of copying them.

| File | Use |
|---|---|
| `src/index.ts` | `defineConfig` (product `kit.config.ts`), `defineCompany` (platform `kit.company.ts`), types `KitConfig`, `GateStep`, `ServiceRef` |
| `src/environment.ts` | The four environment names, `resolveEnvironment`, `isTestRunner`, `deployTarget` (`docs/standards/environments.md`); re-exported by `@kit/watch/kit/config` |
| `biome.base.json` | `"extends": ["./kit/core/config/biome.base.json"]` in the product `biome.json` |
| `tsconfig.base.json` | `"extends": "./kit/core/config/tsconfig.base.json"` in a `tsconfig.json` |
| `lefthook.base.yml` | `extends: [kit/core/config/lefthook.base.yml]` in the product `lefthook.yml` |

```ts
import { defineConfig } from "./kit/core/config/src/index.ts";

export default defineConfig({
  gates: { full: [{ id: "content", run: "bun run check", cwd: "packages/content", inputs: ["packages/content/**"] }] },
  services: { watch: { url: "https://watch.example.com", tokenEnv: "WATCH_READ_TOKEN" } },
});
```

Biome runs at pre-commit (and on edit where the agent tool has a hook) only: format plus the recommended
`correctness` and `suspicious` rules, unused variables and imports, floating promises; safe fixes are applied,
style rules are off. It is never a gate step and there is no lint script. The base preset parses Tailwind directives in CSS. The product `biome.json` excludes `kit/core` (vendored code is
never reformatted) and turns import sorting off: the order of `@<product id>/...` imports generated from pack
templates depends on the id.

Contract: `contract.test.ts`.

Set `doctor.checkBunVersion: true` in `kit.config.ts` to warn in `kit doctor` when Bun does not match the exact
`packageManager` Bun version in `package.json`. The warning does not fail the command and is off by default.
