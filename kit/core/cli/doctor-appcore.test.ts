// `kit doctor` app-core checks (docs/standards/appcore.md rules 7 and 16): stores declared, env schema present.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { KitConfig } from "../config/src/index.ts";
import type { Finding } from "./src/commands/doctor.ts";
import { checkEnvSchema, checkStores } from "./src/commands/doctor-appcore.ts";
import type { Manifest } from "./src/manifest.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kit-doctor-appcore-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function repo(name: string, files: Record<string, string>) {
  const root = join(tmp, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, files: Object.keys(files) };
}
const product = (platforms: string[]) =>
  ({
    kind: "product",
    platforms: Object.fromEntries(platforms.map((p) => [p, { version: "0.2.0", paths: {} }])),
  }) as unknown as Manifest;
const ids = (findings: Finding[]) => findings.map((f) => `${f.id}: ${f.message}`);

test("stores: a repo with a database binding and no `stores` is reported; a declared list is checked", () => {
  const web = repo("web", { "packages/server/wrangler.jsonc": '{ "d1_databases": [{ "binding": "DB" }] }' });
  const none: Finding[] = [];
  checkStores(web.root, product(["web"]), {}, web.files, none);
  expect(none.map((f) => [f.id, f.severity])).toEqual([["stores-undeclared", "warn"]]);

  const ok: Finding[] = [];
  checkStores(web.root, product(["web"]), { stores: [{ id: "main", kind: "d1", ref: "acme-prod" }] }, web.files, ok);
  expect(ok).toEqual([]);

  const bad: Finding[] = [];
  const stores = [
    { id: "main", kind: "d1", ref: "acme-prod" },
    { id: "main", kind: "mysql", ref: "postgres://u:p@host/db" },
  ] as unknown as KitConfig["stores"];
  checkStores(web.root, product(["web"]), { stores }, web.files, bad);
  expect(ids(bad)).toEqual([
    'stores-invalid: stores[1]: id "main" twice',
    "stores-invalid: stores[1]: kind is d1, sqlite or pg",
    "stores-invalid: stores[1]: ref is the database name or file path, never a connection string",
  ]);

  // no data, or a platform repo: nothing to declare
  const plain = repo("plain", { "README.md": "# acme" });
  const quiet: Finding[] = [];
  checkStores(plain.root, product(["web"]), {}, plain.files, quiet);
  checkStores(web.root, { ...product([]), kind: "platform" } as Manifest, {}, web.files, quiet);
  expect(quiet).toEqual([]);
});

test("env schema: a server product without a zod `env.ts` is reported; with one it is not", () => {
  const missing = repo("env-missing", { "packages/server/lib/config.ts": "export const x = JSON.parse('{}');" });
  const found: Finding[] = [];
  checkEnvSchema(missing.root, product(["web"]), missing.files, found);
  expect(found.map((f) => [f.id, f.severity])).toEqual([["env-schema-missing", "warn"]]);

  const present = repo("env-present", {
    "packages/server/lib/env.ts":
      'import { z } from "zod";\nexport const envSchema = z.object({ APP_ENV: z.string() });',
  });
  const none: Finding[] = [];
  checkEnvSchema(present.root, product(["web"]), present.files, none);
  // native-only products have no server configuration to parse
  checkEnvSchema(missing.root, product(["ios"]), missing.files, none);
  expect(none).toEqual([]);
});
