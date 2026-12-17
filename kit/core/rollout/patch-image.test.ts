import { describe, expect, test } from "bun:test";
import { dockerfile, patchImage } from "./src/patch-image.ts";

const BASE = `postgres:18-trixie@sha256:${"a".repeat(64)}`;
const NEW = `sha256:${"b".repeat(64)}`;

/** A fake docker host: package versions per image, a base that may need a pull, a build that may upgrade nothing. */
function world(o: { upgrades?: boolean; present?: boolean; tool?: "apt" | "apk"; user?: string } = {}) {
  const calls: string[] = [];
  let present = o.present ?? true;
  let built = "";
  const vers: Record<string, string> = { passwd: "1:4.17.4-2", "login.defs": "1:4.17.4-2" };
  const run = (argv: string[], input?: string) => {
    const cmd = argv.join(" ");
    calls.push(cmd);
    const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
    if (cmd.startsWith("docker image inspect"))
      return present ? ok(`${o.user ?? ""}\n`) : { ok: false, stdout: "", stderr: "no such image" };
    if (cmd.startsWith("docker pull")) {
      present = true;
      return ok();
    }
    if (cmd.includes("command -v apt-get"))
      return ok((o.tool ?? "apt") === "apt" ? "/usr/bin/apt-get\n" : "/sbin/apk\n");
    if (cmd.startsWith("docker build")) {
      built = input ?? "";
      return ok(`${NEW}\n`);
    }
    if (cmd.startsWith("docker run")) {
      const image = argv[5];
      const up = image === NEW && o.upgrades !== false;
      return ok(
        Object.entries(vers)
          .filter(([p]) => argv.at(-1)?.includes(p))
          .map(([p, v]) => `${p} ${up ? "1:4.17.5-0+deb13u1" : v}`)
          .join("\n"),
      );
    }
    if (cmd.startsWith("docker tag") || cmd.startsWith("docker image rm")) return ok();
    return { ok: false, stdout: "", stderr: `unexpected ${cmd}` };
  };
  return { run, calls, built: () => built };
}

describe("patchImage", () => {
  test("upgrades only the named packages on the pinned base and tags by image id", () => {
    const w = world();
    const r = patchImage({ base: BASE, name: "acme/postgres", packages: ["passwd", "login.defs"], run: w.run });
    expect(r).toEqual({
      outcome: "built",
      ref: `acme/postgres:18-trixie-${"b".repeat(12)}`,
      id: NEW,
      versions: { passwd: ["1:4.17.4-2", "1:4.17.5-0+deb13u1"], "login.defs": ["1:4.17.4-2", "1:4.17.5-0+deb13u1"] },
    });
    expect(w.built()).toContain(`FROM ${BASE}\n`);
    expect(w.built()).toContain("apt-get install -y --no-install-recommends --only-upgrade passwd login.defs");
    expect(w.built()).not.toContain("apt-get upgrade");
    expect(w.calls).toContain(`docker tag ${NEW} acme/postgres:18-trixie-${"b".repeat(12)}`);
  });

  test("a package the mirror has no fix for: exit path unchanged, built image removed, nothing tagged", () => {
    const w = world({ upgrades: false });
    const r = patchImage({ base: BASE, name: "acme/postgres", packages: ["passwd"], run: w.run });
    expect(r.outcome).toBe("unchanged");
    expect(w.calls).toContain(`docker image rm ${NEW}`);
    expect(w.calls.some((c) => c.startsWith("docker tag"))).toBe(false);
  });

  test("refuses a base without a digest, odd package names and packages the base lacks", () => {
    const w = world();
    const go = (base: string, packages: string[]) => () => patchImage({ base, name: "acme/pg", packages, run: w.run });
    expect(go("postgres:18-trixie", ["passwd"])).toThrow("pinned by digest");
    expect(go(BASE, ["passwd; rm -rf /"])).toThrow("packages");
    expect(go(BASE, ["curl"])).toThrow("not installed");
    expect(w.calls.some((c) => c.startsWith("docker build"))).toBe(false);
  });

  test("pulls a missing base; Alpine uses apk; a non-root base user is restored", () => {
    const w = world({ present: false, tool: "apk", user: "app" });
    patchImage({ base: BASE, name: "acme/pg", packages: ["passwd"], run: w.run });
    expect(w.calls).toContain(`docker pull ${BASE}`);
    expect(w.built()).toContain("RUN apk upgrade --no-cache passwd\nUSER app\n");
    expect(dockerfile(BASE, "apt", ["passwd"], "0")).not.toContain("USER 0");
  });
});
