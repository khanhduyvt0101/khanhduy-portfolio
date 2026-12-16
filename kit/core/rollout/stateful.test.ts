import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyStateful, checkStateful } from "./src/stateful.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A fake docker host: tags -> image IDs, one container per service, and images that never get healthy. */
function world(o: {
  pinned: string;
  tags: Record<string, string>;
  running?: { ref: string; id: string };
  bad?: string[];
}) {
  const tags = { ...o.tags };
  let container = o.running ? { ...o.running } : undefined;
  let t = 0;
  const calls: string[] = [];
  const run = (argv: string[]) => {
    const cmd = argv.join(" ");
    calls.push(cmd);
    const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
    const no = { ok: false, stdout: "", stderr: "no" };
    if (cmd.endsWith("config --format json")) return ok(JSON.stringify({ services: { db: { image: o.pinned } } }));
    if (cmd.includes(" ps -a -q db")) return ok(container ? "c1" : "");
    if (cmd.startsWith("docker image inspect")) {
      const id = tags[argv.at(-1) as string];
      return id ? ok(id) : no;
    }
    if (cmd.startsWith("docker inspect -f {{.Config.Image}}")) return ok(`${container?.ref} ${container?.id}`);
    if (cmd.startsWith("docker inspect -f {{if"))
      return ok(o.bad?.includes(container?.id ?? "") ? "starting" : "healthy");
    if (cmd.startsWith("docker pull")) {
      tags[argv[2] as string] = "sha256:pulled";
      return ok();
    }
    if (cmd.startsWith("docker tag")) {
      tags[argv[3] as string] = argv[2] as string;
      return ok();
    }
    if (cmd.includes(" up -d --no-deps --no-build --pull never")) {
      container = { ref: o.pinned, id: tags[o.pinned] as string };
      return ok();
    }
    return no;
  };
  const opts = (extra: Record<string, unknown> = {}) => {
    const stateDir = mkdtempSync(join(tmpdir(), "kit-stateful-"));
    dirs.push(stateDir);
    return {
      compose: ["sh", "compose.sh", "production"],
      services: ["db"],
      run,
      stateDir,
      maxDownS: 10,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
      ...extra,
    };
  };
  return { run, calls, opts, tags, container: () => container };
}

describe("stateful compose services", () => {
  test("a pin that differs from the running image is drift; the same image is not", async () => {
    const same = world({
      pinned: "postgres:17.12-trixie",
      tags: { "postgres:17.12-trixie": "sha256:new" },
      running: { ref: "postgres:17.12-trixie", id: "sha256:new" },
    });
    expect(await checkStateful(same.opts())).toEqual([]);
    const moved = world({
      pinned: "postgres:17.12-trixie",
      tags: { "postgres:17": "sha256:old", "postgres:17.12-trixie": "sha256:new" },
      running: { ref: "postgres:17", id: "sha256:old" },
    });
    const [d] = await checkStateful(moved.opts());
    expect(d).toMatchObject({
      service: "db",
      pinned: "postgres:17.12-trixie",
      pinnedId: "sha256:new",
      runningId: "sha256:old",
    });
    // the product's own compose command is used (secrets wrapper), never a bare `docker compose`
    expect(moved.calls[0]).toBe("sh compose.sh production config --format json");
  });

  test("apply recreates only the stateful service with --no-deps, healthy within the budget", async () => {
    const w = world({
      pinned: "postgres:17.12-trixie",
      tags: { "postgres:17": "sha256:old", "postgres:17.12-trixie": "sha256:new" },
      running: { ref: "postgres:17", id: "sha256:old" },
    });
    const r = await applyStateful(w.opts());
    expect(r).toEqual([{ service: "db", outcome: "applied", downS: 0 }]);
    expect(w.calls).toContain("sh compose.sh production up -d --no-deps --no-build --pull never db");
    expect(w.container()?.id).toBe("sha256:new");
    // nothing left to do on the next night
    expect(await applyStateful(w.opts())).toEqual([]);
  });

  test("a pin that is not pulled yet is pulled first", async () => {
    const w = world({
      pinned: "postgres:17.13",
      tags: { "postgres:17": "sha256:old" },
      running: { ref: "postgres:17", id: "sha256:old" },
    });
    expect((await applyStateful(w.opts()))[0]?.outcome).toBe("applied");
    expect(w.calls).toContain("docker pull postgres:17.13");
  });

  test("an image that is not healthy in time: back on the earlier image, the pin is not retried, the ref is restored", async () => {
    const w = world({
      pinned: "postgres:17.12-trixie",
      tags: { "postgres:17": "sha256:old", "postgres:17.12-trixie": "sha256:bad" },
      running: { ref: "postgres:17", id: "sha256:old" },
      bad: ["sha256:bad"],
    });
    const o = w.opts();
    const [r] = await applyStateful(o);
    expect(r?.outcome).toBe("rolled-back");
    expect(r?.downS).toBeLessThanOrEqual(11);
    expect(w.container()?.id).toBe("sha256:old");
    expect(w.calls).toContain("sh compose.sh production up -d --no-deps --no-build --pull never --force-recreate db");
    expect(w.tags["postgres:17.12-trixie"]).toBe("sha256:bad");
    // the next night: still drift, but the same failed pin costs no second outage
    const ups = w.calls.filter((c) => c.includes(" up -d")).length;
    expect((await applyStateful(o))[0]?.outcome).toBe("skipped-failed-before");
    expect(w.calls.filter((c) => c.includes(" up -d")).length).toBe(ups);
  });

  test("apply needs a state dir; an unknown service is an error, not a silent skip", async () => {
    const w = world({ pinned: "postgres:17", tags: {}, running: { ref: "postgres:17", id: "x" } });
    await expect(applyStateful({ ...w.opts(), stateDir: undefined })).rejects.toThrow(/state dir/);
    await expect(checkStateful({ ...w.opts(), services: ["cache"] })).rejects.toThrow(/cache/);
  });
});
