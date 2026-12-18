import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PinEntry, parseSums, pinProblems, pinTool, TOOLS_JSON } from "./src/security/pin.ts";

// docs/standards/cli.md 16-17: a version raised without new sums (the dependency bot edits only `version`) fails here.
test("tools.json: every pin has sums of its own version", () => {
  expect(pinProblems(JSON.parse(readFileSync(TOOLS_JSON, "utf8")))).toEqual([]);
});

test("a version moved without tools.ts pin is a problem", () => {
  const pins = JSON.parse(readFileSync(TOOLS_JSON, "utf8")) as Record<string, PinEntry>;
  const bun = pins.bun as PinEntry;
  pins.bun = { ...bun, version: "9.9.9" };
  expect(pinProblems(pins)).toEqual(["bun: version 9.9.9 but sums of 1.4.4; run tools.ts pin bun 9.9.9"]);
});

test("tools.ts pin rewrites version + sums from the checksum file, and refuses a file it lacks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-pin-"));
  const file = join(dir, "tools.json");
  const sum = (c: string) => c.repeat(64);
  const pin: PinEntry = {
    version: "1.0.0",
    sumsFor: "1.0.0",
    base: "https://example.com/v{version}/",
    files: { linux_x64: "widget-{version}-linux.tgz", darwin_arm64: "widget-{version}-mac.tgz" },
    sums: "SUMS",
    sha256: { linux_x64: sum("a"), darwin_arm64: sum("b") },
  };
  writeFileSync(file, JSON.stringify({ widget: pin }));
  const sums = `${sum("c")}  widget-1.1.0-linux.tgz\n${sum("d")} *widget-1.1.0-mac.tgz\n`;
  const stub = (async (url: string) =>
    url === "https://example.com/v1.1.0/SUMS" ? new Response(sums) : new Response("", { status: 404 })) as typeof fetch;
  try {
    await pinTool("widget", "1.1.0", stub, file);
    const after = JSON.parse(readFileSync(file, "utf8")).widget as PinEntry;
    expect(after).toMatchObject({
      version: "1.1.0",
      sumsFor: "1.1.0",
      sha256: { linux_x64: sum("c"), darwin_arm64: sum("d") },
    });
    expect(pinTool("widget", "1.2.0", stub, file)).rejects.toThrow("HTTP 404");
    expect(parseSums(`${sum("e")}  dist/x.zip`).get("x.zip")).toBe(sum("e"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
