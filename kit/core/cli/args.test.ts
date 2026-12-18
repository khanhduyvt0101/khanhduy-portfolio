// Flag parsing: a boolean flag takes no value, so malformed consent (`--yes=false`) is an error, never a yes.
import { expect, test } from "bun:test";
import { parseArgs } from "./src/args.ts";

test("a boolean flag with an inline value is refused (exit 1), never read as true", () => {
  for (const flag of ["--yes=false", "--yes=true", "--dry-run=0", "--json=false"]) {
    let code = 0;
    try {
      parseArgs(["forge", "pr", "merge", "7", flag]);
    } catch (error) {
      code = (error as { code?: number }).code ?? -1;
    }
    expect(code).toBe(1);
  }
  expect(parseArgs(["forge", "pr", "merge", "7", "--yes"]).flags.yes).toBe(true);
  expect(parseArgs(["forge", "pr", "merge", "7", "--head-sha=abc"]).flags["head-sha"]).toBe("abc");
});

test("a string option never swallows the next option as its value", () => {
  const code = (argv: string[]) => {
    try {
      parseArgs(argv);
      return 0;
    } catch (error) {
      return (error as { code?: number }).code ?? -1;
    }
  };
  expect(code(["forge", "status", "set", "abc", "--state", "success", "--description", "--dry-run"])).toBe(1);
  expect(code(["forge", "status", "set", "abc", "--description", "--yes=false"])).toBe(1);
  expect(parseArgs(["forge", "status", "set", "abc", "--description=--dry-run"]).flags.description).toBe("--dry-run");
  expect(parseArgs(["forge", "status", "set", "abc", "--description", "-x"]).flags.description).toBe("-x");
});
