import { matchesAny } from "../../gates/src/index.ts";

/** What counts as hand-written source for size checks and the code map. */
export const SOURCE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|swift|kt|kts|py|go|rs|rb|java|css|scss|vue|svelte|sh)$/;

export const TEST_FILE = /(\.(test|spec)\.[a-z]+$)|(Tests?\.(swift|kt)$)|(_test\.(go|py)$)/;

/** Lines as `wc -l` counts them: a trailing newline does not start another line. */
export function countLines(text: string): number {
  return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

const NOT_PRODUCT = ["kit/core/**", "kit/services/**", ".agents/**", ".kit/**"];

/**
 * Hand-written source of a product, for the size check and the code map. `.rgignore` means "not in default search",
 * not "not source": a test file hidden there still counts.
 */
export function productSources(files: string[], rgignore: string | null, extraIgnore: string[] = []): string[] {
  const hidden = ignoreGlobs(rgignore);
  const never = [...NOT_PRODUCT, ...extraIgnore];
  return files.filter(
    (file) => SOURCE_FILE.test(file) && !matchesAny(file, never) && (TEST_FILE.test(file) || !matchesAny(file, hidden)),
  );
}

/** `.rgignore` lines as globs: a bare name matches at any depth, like ripgrep does. */
export function ignoreGlobs(text: string | null): string[] {
  const lines = (text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("!"));
  return lines.flatMap((line) => {
    const anchored = line.startsWith("/") || line.replace(/\/$/, "").includes("/");
    const pattern = line.replace(/^\//, "").replace(/\/$/, "");
    return anchored ? [pattern, `${pattern}/**`] : [pattern, `${pattern}/**`, `**/${pattern}`, `**/${pattern}/**`];
  });
}
