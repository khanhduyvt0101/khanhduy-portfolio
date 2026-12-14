import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vitest";

/**
 * Owner rule: the site is English only. No Vietnamese may reach a page, a meta tag, llms.txt or a screen texture, so
 * every source and text asset of the website package is scanned for Vietnamese letters: the letters only Vietnamese
 * uses (ă â đ ê ô ơ ư), the precomposed tone-marked vowels (U+1EA0-U+1EF9) and the combining hook, horn and dot
 * below. Plain accents of English loanwords (café) are fine.
 */

const ROOT = join(import.meta.dirname, "..");
const SCAN = ["app", "components", "lib", "public", "workers", "AGENTS.md"];
const TEXT = /\.(ts|tsx|css|md|txt|svg|html|json|xml)$|^_headers$/;
const VIETNAMESE = /[ăâđêôơưĂÂĐÊÔƠƯ\u1EA0-\u1EF9]|[\u0302\u0303\u0306\u0309\u031B\u0323]/u;

function files(path: string): string[] {
  const s = statSync(path);
  if (s.isFile()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

test("the website contains no Vietnamese text", () => {
  const hits: string[] = [];
  for (const entry of SCAN)
    for (const file of files(join(ROOT, entry))) {
      const name = file.split("/").pop() ?? "";
      if (!TEXT.test(name)) continue;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (VIETNAMESE.test(line)) hits.push(`${relative(ROOT, file)}:${i + 1}: ${line.trim().slice(0, 80)}`);
        });
    }
  expect(hits).toEqual([]);
});

test("the guard catches Vietnamese and lets English loanwords through", () => {
  expect(VIETNAMESE.test("Một Mac mini")).toBe(true);
  expect(VIETNAMESE.test("Hẻm")).toBe(true);
  expect(VIETNAMESE.test("đèn")).toBe(true);
  expect(VIETNAMESE.test("Know the café Wi-Fi before you order.")).toBe(false);
});
