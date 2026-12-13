import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "kit-ledger-lock-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const ledgerSrc = resolve(import.meta.dir, "src/ledger.ts");

test("a runner opening the ledger while another holds its write lock waits instead of dying (a product's runner died with SQLITE_BUSY)", async () => {
  const path = join(tmp, "ledger.db");
  const holder = new Database(path);
  holder.exec("create table hold (x integer)");
  holder.exec("begin exclusive"); // what a second unit starting in the same second sees: the db write-locked
  holder.exec("insert into hold values (1)");
  const child = Bun.spawn(
    [
      "bun",
      "-e",
      `const { Ledger } = await import(${JSON.stringify(ledgerSrc)}); const l = new Ledger(${JSON.stringify(path)}); ` +
        `console.log(l.db.query("pragma journal_mode").get().journal_mode);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  await Bun.sleep(800);
  holder.exec("commit");
  holder.close();
  const code = await child.exited;
  const err = await new Response(child.stderr).text();
  expect(err).not.toContain("database is locked");
  expect(code).toBe(0);
  expect((await new Response(child.stdout).text()).trim()).toBe("wal");
});
