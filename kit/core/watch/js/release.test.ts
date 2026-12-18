import { expect, test } from "bun:test";
import { RELEASE_FORMAT, releaseId, releaseProblem } from "./kit/config.ts";

test("release ids: <product>-<unit>@<semver+build|12-char sha>; blank, dev, unknown and other shapes are refused", () => {
  expect(releaseId("acme", "website", "0123456789abcdef0123456789abcdef01234567")).toBe("acme-website@0123456789ab");
  expect(releaseId("acme", "ios", "1.25.1+1")).toBe("acme-ios@1.25.1+1");
  for (const ok of ["acme-website@0123456789ab", "acme-ios@1.25.1+1", "acme-android@2.0.0+20031.rc1"]) {
    expect(RELEASE_FORMAT.test(ok)).toBe(true);
    expect(releaseProblem(ok)).toBeNull();
  }
  for (const bad of [
    undefined,
    "",
    " ",
    "dev",
    "unknown",
    "abc1234",
    "acme@1.2.3",
    "Acme-web@0123456789ab",
    "acme-web@0123456",
  ])
    expect(releaseProblem(bad)).not.toBeNull();
});
