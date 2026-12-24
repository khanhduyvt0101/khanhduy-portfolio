import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type CohortDriver,
  checkHealth,
  cohortRollout,
  composeDriver,
  deployAll,
  errorsQuery,
  errorsSince,
  mergeImmutableAssets,
  observePublication,
  observeSwitched,
  type RolloutDriver,
  type Runner,
  rollout,
  type Split,
  waitForIdentity,
} from "./src/index.ts";

test("withdraws a phased publication on a late error or unverified health", async () => {
  for (const scenario of ["healthy", "error", "unchecked", "unverified-rollback", "deadline"] as const) {
    let clock = 0;
    const steps: string[] = [];
    const result = await observePublication({
      publish: async () => {
        steps.push("publish");
      },
      check: async () => {
        steps.push(`check:${clock}`);
        if (clock === 20 && scenario === "unchecked") throw new Error("watch unavailable");
        return clock === 20 && scenario !== "healthy" ? "new error" : undefined;
      },
      restore: async () => {
        steps.push("restore");
        if (scenario === "unverified-rollback") throw new Error("feed did not revert");
      },
      observeMs: 20,
      deadlineMs: scenario === "deadline" ? 20 : undefined,
      pollMs: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(steps).toEqual([
      "publish",
      "check:0",
      "check:10",
      ...(scenario === "deadline" ? [] : ["check:20"]),
      ...(scenario === "healthy" ? [] : ["restore"]),
    ]);
    expect(result.status).toBe(
      scenario === "healthy" ? "ok" : scenario === "unverified-rollback" ? "rollback-failed" : "rolled-back",
    );
  }
});

/** A fake host: records every split, serves one health answer per version. */
function fakeHost(healthy: (version: string | undefined) => boolean) {
  const splits: Split[][] = [];
  const driver: RolloutDriver = {
    current: () => "v1",
    upload: () => "v2",
    split: (parts) => {
      splits.push(parts);
      return true;
    },
  };
  let clock = 0;
  const options = {
    name: "demo-api",
    release: "abc123",
    driver,
    health: async (version?: string) => ({ ok: healthy(version), detail: healthy(version) ? "ok" : "status 503" }),
    observeMs: 30_000,
    pollMs: 15_000,
    waitMs: 4_000,
    log: () => {},
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
  return { splits, options };
}

const answer = (status: number, body: unknown): typeof fetch =>
  (async () => new Response(body === undefined ? "ok" : JSON.stringify(body), { status })) as unknown as typeof fetch;

test("health: a 2xx answer without a version field passes; a wrong version or release fails; 5xx fails", async () => {
  expect((await checkHealth("https://x.example/healthz", { version: "v2", fetch: answer(200, { ok: true }) })).ok).toBe(
    true,
  );
  expect((await checkHealth("https://x.example/healthz", { version: "v2", fetch: answer(204, undefined) })).ok).toBe(
    true,
  );
  const wrong = await checkHealth("https://x.example/healthz", {
    version: "v2",
    fetch: answer(200, { ok: true, version: "v1" }),
  });
  expect(wrong).toEqual({ ok: false, detail: "version v1 answered (expected v2)", otherVersion: "v1" });
  for (const release of ["old", undefined, "abc"]) {
    const fetch = answer(200, { ok: true, version: "v2", release });
    expect((await checkHealth("https://x.example/healthz", { version: "v2", release: "abc", fetch })).ok).toBe(
      release === "abc",
    );
  }
  // no version field: another release answering a pinned probe counts as the other version (retried, bounded)
  expect(
    await checkHealth("https://x.example/healthz", {
      version: "v2",
      worker: "w",
      release: "abc",
      fetch: answer(200, { ok: true, release: "old" }),
    }),
  ).toEqual({ ok: false, detail: "release old (expected abc)", otherVersion: "release old" });
  expect(
    await checkHealth("https://x.example/healthz", {
      release: "abc",
      fetch: answer(200, { ok: true, release: "old" }),
    }),
  ).toEqual({ ok: false, detail: "release old (expected abc)" });
  expect(
    (await checkHealth("https://x.example/healthz", { fetch: answer(200, { ok: false, checks: { db: false } }) })).ok,
  ).toBe(false);
  expect((await checkHealth("https://x.example/healthz", { fetch: answer(503, { ok: true }) })).ok).toBe(false);
});

test("exact smoke retries a healthy but stale response, then requires every identity field", async () => {
  let requests = 0;
  const result = await waitForIdentity("https://x.example/version.json", {
    expected: { commit: "exact-sha", env: "production" },
    timeoutMs: 1000,
    intervalMs: 1,
    fetch: (async () =>
      Response.json({
        commit: ++requests === 1 ? "old-sha" : "exact-sha",
        env: "production",
      })) as unknown as typeof fetch,
  });
  expect(result.ok).toBe(true);
  expect(requests).toBe(2);
  const missing = await waitForIdentity("https://x.example/version.json", {
    expected: { commit: "exact-sha", env: "production" },
    timeoutMs: 30,
    fetch: (async () =>
      Response.json({ commit: "exact-sha" }, { headers: { "cf-ray": "test-ray" } })) as unknown as typeof fetch,
  });
  expect(missing.ok).toBe(false);
  expect(missing.detail).toContain("env=missing");
  expect(missing.detail).toContain("test-ray");
});

test("rollout: mixed HTML and immutable asset requests survive canary, promotion and rollback", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-static-"));
  try {
    const old = join(root, "old");
    const next = join(root, "next");
    const assets = ["chunks/app.js", "style.css", "font.woff2", "chunks/lazy.js"];
    for (const [dir, label] of [
      [old, "old"],
      [next, "next"],
    ] as const) {
      for (const asset of assets) {
        const p = join(dir, "immutable", label, asset);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, `${label}:${asset}`);
      }
      writeFileSync(join(dir, "index.html"), label);
    }
    const bridge = join(root, "bridge");
    cpSync(old, bridge, { recursive: true });
    const dirs = { old, bridge, next };
    const verify = (html: keyof typeof dirs, target: keyof typeof dirs) => {
      const label = readFileSync(join(dirs[html], "index.html"), "utf8");
      for (const asset of assets)
        expect(readFileSync(join(dirs[target], "immutable", label, asset), "utf8")).toBe(`${label}:${asset}`);
    };
    expect(() => verify("old", "next")).toThrow();
    expect(() => verify("next", "old")).toThrow();
    mergeImmutableAssets(bridge, next, ["immutable"]);
    mergeImmutableAssets(next, bridge, ["immutable"]);
    for (const failPromotion of [false, true]) {
      const { options } = fakeHost(() => true);
      const stages: string[] = [];
      const result = await rollout({
        ...options,
        driver: {
          current: () => "old",
          upload: () => "next",
          split: (parts) => {
            stages.push(parts.map((p) => p.id).join("+"));
            for (const target of parts) {
              verify("bridge", target.id as keyof typeof dirs);
              if (stages.length > 1) verify("next", target.id as keyof typeof dirs);
            }
            return true;
          },
        },
        compatiblePrevious: { upload: () => "bridge", verify: async () => ({ ok: true, detail: "bridge ready" }) },
        promoted: async () => ({ ok: !failPromotion, detail: "exact release smoke" }),
      });
      expect(result.outcome).toBe(failPromotion ? "rolled-back" : "deployed");
      expect(stages).toEqual(
        failPromotion ? ["bridge", "next+bridge", "next", "bridge"] : ["bridge", "next+bridge", "next"],
      );
    }
    writeFileSync(join(next, "immutable/old/style.css"), "changed at immutable path");
    expect(() => mergeImmutableAssets(bridge, next, ["immutable"])).toThrow("immutable asset collision");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollout: with an asset bridge the newest upload is the version that ends at 100%", async () => {
  for (const failPromotion of [false, true]) {
    const { options } = fakeHost(() => true);
    const uploads: string[] = [];
    const splits: Split[][] = [];
    const result = await rollout({
      ...options,
      driver: {
        current: () => "old",
        upload: () => {
          uploads.push("next");
          return "next";
        },
        split: (parts) => {
          splits.push(parts);
          return true;
        },
      },
      compatiblePrevious: {
        upload: () => {
          uploads.push("bridge");
          return "bridge";
        },
        verify: async () => ({ ok: true, detail: "bridge ready" }),
      },
      promoted: async () => ({ ok: !failPromotion, detail: "exact release smoke" }),
    });
    expect(uploads).toEqual(["bridge", "next"]);
    const final = splits.at(-1);
    if (failPromotion) {
      expect(result.outcome).toBe("rolled-back");
      expect(final).toEqual([{ id: "bridge", percentage: 100 }]);
    } else {
      expect(result.outcome).toBe("deployed");
      // a host refuses secret writes while its latest upload is not deployed: the latest must be the live one
      expect(final).toEqual([{ id: uploads.at(-1) as string, percentage: 100 }]);
    }
  }
  const { options } = fakeHost(() => true);
  let uploaded = false;
  const failed = await rollout({
    ...options,
    driver: {
      ...options.driver,
      upload: () => {
        uploaded = true;
        return "v2";
      },
    },
    compatiblePrevious: {
      upload: () => {
        throw new Error("upload refused");
      },
      verify: async () => ({ ok: true, detail: "" }),
    },
  });
  expect(failed).toMatchObject({ outcome: "failed", reached: [] });
  expect(failed.detail).toContain("asset bridge upload threw");
  expect(uploaded).toBe(false);
});

test("rollout: an unreadable live version before warming a bridge does not move traffic", async () => {
  const { splits, options } = fakeHost(() => true);
  let reads = 0;
  const result = await rollout({
    ...options,
    driver: {
      ...options.driver,
      current: () => {
        if (++reads === 1) return "v1";
        throw new Error("live version changed after preparation");
      },
    },
    compatiblePrevious: {
      upload: () => "bridge",
      verify: async () => ({ ok: true, detail: "" }),
    },
  });
  expect(result).toMatchObject({ outcome: "failed", reached: [] });
  expect(result.detail).toContain("live version changed after preparation");
  expect(splits).toEqual([]);
});

test("rollout: healthy canary goes 10% -> 100% on the fake deploy API", async () => {
  const { splits, options } = fakeHost(() => true);
  const result = await rollout(options);
  expect(result).toMatchObject({ outcome: "deployed", previous: "v1", next: "v2", reached: [10, 100] });
  expect(splits).toEqual([
    [
      { id: "v2", percentage: 10 },
      { id: "v1", percentage: 90 },
    ],
    [{ id: "v2", percentage: 100 }],
  ]);
});

test("rollout: a failing health at 10% sends all traffic back to the previous version", async () => {
  const { splits, options } = fakeHost((version) => version !== "v2");
  const result = await rollout(options);
  expect(result.outcome).toBe("rolled-back");
  expect(result.reached).toEqual([10]);
  expect(splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
  expect(splits.some((parts) => parts.some((p) => p.id === "v2" && p.percentage === 100))).toBe(false);
});

test("rollout: a stop (SIGTERM) during the canary sends all traffic back and exits 5", async () => {
  const { splits, options } = fakeHost(() => true);
  let stop: ((signal: string) => void) | undefined;
  let unwatched = false;
  const exited = new Promise<{ outcome: string; rollbackFailed?: boolean }>((done) => {
    void rollout({
      ...options,
      sleep: async (ms: number) => {
        // the release is stopped while the 10% canary is observed
        if (splits.length === 1) stop?.("SIGTERM");
        await options.sleep(ms);
      },
      stopSignals: {
        watch: (s) => {
          stop = s;
          return () => {
            unwatched = true;
          };
        },
        exit: (r) => done(r),
      },
    });
  });
  const r = await exited;
  expect(r).toMatchObject({ outcome: "rolled-back" });
  expect(r.rollbackFailed).toBeUndefined();
  expect(splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
  // no move to 100% after the stop
  expect(splits.some((parts) => parts.some((p) => p.id === "v2" && p.percentage === 100))).toBe(false);
  expect(unwatched).toBe(false); // the process ends in exit(); nothing else runs
});

test("rollout: SIGTERM to a real process mid-canary restores the previous version, then exits 5", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rollout-stop-"));
  try {
    const script = join(dir, "stop.ts");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { rollout } from ${JSON.stringify(join(import.meta.dir, "src/rollout.ts"))};
const log = ${JSON.stringify(join(dir, "splits.log"))};
await rollout({
  name: "demo-api", release: "abc", observeMs: 60_000, pollMs: 50, waitMs: 1_000, log: () => {},
  health: async () => ({ ok: true, detail: "ok" }),
  driver: { current: () => "v1", upload: () => "v2",
    split: (parts) => { appendFileSync(log, JSON.stringify(parts) + "\\n"); if (parts.length === 2) console.log("canary"); return true; } },
});
console.log("finished");
`,
    );
    const child = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "inherit" });
    const reader = child.stdout.getReader();
    let out = "";
    while (!out.includes("canary")) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    child.kill("SIGTERM");
    expect(await child.exited).toBe(5);
    const splits = readFileSync(join(dir, "splits.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("rollout: a finished rollout stops watching signals; a dry run never watches", async () => {
  const { options } = fakeHost(() => true);
  let watched = 0;
  let unwatched = 0;
  const stopSignals = {
    watch: () => {
      watched++;
      return () => {
        unwatched++;
      };
    },
    exit: () => {},
  };
  expect((await rollout({ ...options, stopSignals })).outcome).toBe("deployed");
  expect([watched, unwatched]).toEqual([1, 1]);
  await rollout({ ...options, stopSignals, dryRun: true });
  expect(watched).toBe(1);
});

test("rollout: too many error events during observation roll back", async () => {
  const { splits, options } = fakeHost(() => true);
  const result = await rollout({ ...options, errors: async () => ({ errors: 9, checked: true, detail: "9" }) });
  expect(result.outcome).toBe("rolled-back");
  expect(splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
});

test("canary and post-promotion proof use the same deadline", async () => {
  const { splits, options } = fakeHost(() => true);
  const result = await rollout({
    ...options,
    stages: [10, 50, 100],
    observeMs: 600_000,
    promoted: async () => {
      expect(options.now()).toBe(240_000);
      await options.sleep(60_000);
      return { ok: true, detail: "too late" };
    },
  });
  expect(result).toMatchObject({ outcome: "rolled-back", reached: [10, 50, 100] });
  expect(result.detail).toContain("monitoring deadline exceeded");
  expect(splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
});

/** A compose project in a temp dir with a pin file and a fake docker runner that records every call. */
function fakeCompose(pinned = "registry.example/api:v1") {
  const dir = mkdtempSync(join(tmpdir(), "kit-compose-"));
  const pins = join(dir, "images.env");
  writeFileSync(pins, `# image pins\nAPI_IMAGE=${pinned}\nWORKER_IMAGE=registry.example/worker:v7\n`);
  const calls: string[] = [];
  const run: Runner = (argv, env) => {
    calls.push(
      `${
        env
          ? `${Object.entries(env)
              .map(([k, v]) => `${k}=${v}`)
              .join(" ")} `
          : ""
      }${argv.join(" ")}`,
    );
    return { ok: true, stdout: "sha256:abc\n", stderr: "" };
  };
  const unit = {
    files: [join(dir, "compose.yaml")],
    envFiles: [join(dir, ".env")],
    service: "api",
    imageVar: "API_IMAGE",
    pins,
    image: "registry.example/api:v2",
  };
  let clock = 0;
  const timing = {
    log: () => {},
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
  return { dir, pins, calls, run, unit, timing, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("compose: switch + healthy -> deployed; failing health switches back to the previous pin", async () => {
  for (const healthy of [true, false]) {
    const host = fakeCompose();
    try {
      const health = async () => ({ ok: healthy, detail: healthy ? "ok" : "status 503" });
      const result = await rollout({
        name: "api",
        release: "abc123",
        driver: composeDriver({ dryRun: false, run: host.run, log: () => {} }, host.unit),
        health,
        promoted: observeSwitched({ health, waitMs: 4_000, observeMs: 30_000, pollMs: 15_000, ...host.timing }),
        stages: [100],
        ...host.timing,
      });
      const up = (image: string) =>
        `API_IMAGE=${image} docker compose -f ${host.unit.files[0]} --env-file ${host.unit.envFiles[0]} up -d --no-deps api`;
      expect(host.calls[0]).toBe("docker image inspect --format {{.Id}} registry.example/api:v2");
      expect(host.calls.slice(1)).toEqual(
        healthy ? [up("registry.example/api:v2")] : [up("registry.example/api:v2"), up("registry.example/api:v1")],
      );
      expect(result).toMatchObject({
        outcome: healthy ? "deployed" : "rolled-back",
        previous: "registry.example/api:v1",
        next: "registry.example/api:v2",
        reached: [100],
      });
      const text = readFileSync(host.pins, "utf8");
      expect(text).toBe(
        `# image pins\nAPI_IMAGE=registry.example/api:${healthy ? "v2" : "v1"}\nWORKER_IMAGE=registry.example/worker:v7\n`,
      );
    } finally {
      host.cleanup();
    }
  }
});

test("compose: a canary split is refused without touching pins or docker; a missing image fails the upload", async () => {
  const host = fakeCompose();
  const lines: string[] = [];
  try {
    const driver = composeDriver({ dryRun: false, run: host.run, log: (l) => lines.push(l) }, host.unit);
    const before = readFileSync(host.pins, "utf8");
    const ok = await driver.split(
      [
        { id: "registry.example/api:v2", percentage: 10 },
        { id: "registry.example/api:v1", percentage: 90 },
      ],
      "stage 10%",
    );
    expect(ok).toBe(false);
    expect(lines.join("\n")).toContain("cannot split traffic");
    expect(readFileSync(host.pins, "utf8")).toBe(before);
    expect(host.calls).toEqual([]);
    const missing = composeDriver(
      { dryRun: false, run: () => ({ ok: false, stdout: "", stderr: "No such image" }), log: () => {} },
      host.unit,
    );
    await expect(Promise.resolve(missing.upload())).rejects.toThrow("not available locally");
  } finally {
    host.cleanup();
  }
});

test("compose: no pin -> running container image; none running -> first deploy writes the pin", async () => {
  const host = fakeCompose();
  try {
    writeFileSync(host.pins, "OTHER=1");
    const running = composeDriver(
      {
        dryRun: false,
        run: (argv) => ({ ok: true, stdout: argv.includes("ps") ? "c0ffee\n" : "img:live\n", stderr: "" }),
      },
      host.unit,
    );
    expect(await running.current()).toBe("img:live");
    const driver = composeDriver(
      { dryRun: false, run: (argv, env) => (host.run(argv, env), { ok: true, stdout: "", stderr: "" }), log: () => {} },
      host.unit,
    );
    expect(await driver.current()).toBeUndefined();
    const result = await rollout({
      name: "api",
      release: "abc",
      driver,
      health: async () => ({ ok: true, detail: "ok" }),
      stages: [100],
      ...host.timing,
    });
    expect(result).toMatchObject({ outcome: "deployed", reached: [100] });
    expect(readFileSync(host.pins, "utf8")).toBe("OTHER=1\nAPI_IMAGE=registry.example/api:v2\n");
  } finally {
    host.cleanup();
  }
});

test("compose: dry run touches nothing and prints the commands", async () => {
  const host = fakeCompose();
  const lines: string[] = [];
  try {
    const before = readFileSync(host.pins, "utf8");
    const result = await rollout({
      name: "api",
      release: "abc",
      driver: composeDriver({ dryRun: true, run: host.run, log: (l) => lines.push(l) }, host.unit),
      health: async () => ({ ok: false, detail: "must not be called" }),
      stages: [100],
      dryRun: true,
      ...host.timing,
    });
    expect(result.outcome).toBe("deployed");
    expect(host.calls).toEqual([]);
    expect(readFileSync(host.pins, "utf8")).toBe(before);
    expect(lines.join("\n")).toContain("[dry-run] set API_IMAGE=registry.example/api:v2 in");
    expect(lines.join("\n")).toContain("up -d --no-deps api");
  } finally {
    host.cleanup();
  }
});

test("compose CLI: unhealthy after the switch -> previous pin restored, exit 5; canary stages refused", () => {
  const host = fakeCompose();
  try {
    const docker = join(host.dir, "docker");
    const log = join(host.dir, "docker.log");
    writeFileSync(docker, `#!/bin/sh\necho "API_IMAGE=$API_IMAGE $*" >> "${log}"\nexit 0\n`);
    chmodSync(docker, 0o755);
    const cli = (...extra: string[]) =>
      Bun.spawnSync(
        [
          "bun",
          join(import.meta.dir, "cli.ts"),
          "--compose",
          host.unit.files[0] as string,
          "--compose-service",
          "api",
          "--image",
          "registry.example/api:v2",
          "--image-var",
          "API_IMAGE",
          "--pins",
          host.pins,
          "--env",
          "production",
          "--health",
          "http://127.0.0.1:1/healthz",
          "--release",
          "abc",
          "--docker",
          docker,
          "--wait",
          "0",
          ...extra,
        ],
        { env: { ...process.env, WATCH_URL: "", WATCH_READ_TOKEN: "" } },
      );
    const failed = cli();
    expect(failed.exitCode).toBe(5);
    expect(failed.stdout.toString()).toContain("api: rolled-back");
    expect(readFileSync(host.pins, "utf8")).toContain("API_IMAGE=registry.example/api:v1\n");
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls.filter((c) => c.includes(" up -d --no-deps api")).map((c) => c.split(" ")[0])).toEqual([
      "API_IMAGE=registry.example/api:v2",
      "API_IMAGE=registry.example/api:v1",
    ]);
    const canary = cli("--stages", "10,100");
    expect(canary.exitCode).toBe(1);
    expect(canary.stderr.toString()).toContain("no canary");
  } finally {
    host.cleanup();
  }
});

test("--no-bundle: the CLI dry run uploads the prebuilt bundle as is; deployAll passes it too", () => {
  const args = [
    "--worker",
    "demo-api",
    "--env",
    "production",
    "--health",
    "https://x.example/healthz",
    "--release",
    "abc",
  ];
  const run = (...extra: string[]) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), ...args, ...extra, "--dry-run"], {
      env: { ...process.env },
    }).stdout.toString();
  expect(run("--no-bundle")).toContain("wrangler versions upload -c wrangler.jsonc --no-bundle --tag abc");
  expect(run()).not.toContain("--no-bundle");
  const log = spyOn(console, "log").mockImplementation(() => {});
  deployAll({ dryRun: true }, { cwd: ".", config: "w.json", name: "demo-api", noBundle: true }, "abc");
  expect(log.mock.calls.flat().join(" ")).toContain("wrangler deploy -c w.json --no-bundle --message release abc");
  log.mockRestore();
});

test("--wrangler-env: every upload and deploy call names the config's environment section", () => {
  const args = [
    "--worker",
    "demo-api",
    "--env",
    "production",
    "--health",
    "https://x.example/healthz",
    "--release",
    "abc",
  ];
  const run = (...extra: string[]) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), ...args, ...extra, "--dry-run"], {
      env: { ...process.env },
    }).stdout.toString();
  const out = run("--wrangler-env", "production");
  expect(out).toContain("wrangler versions upload -c wrangler.jsonc --env production --tag abc");
  expect(out).toMatch(/wrangler versions deploy \S+ -c wrangler\.jsonc --env production -y/);
  expect(run()).not.toContain("--env production");
  // Routes, custom domains and crons belong to the Worker, not the version: applied after each upload.
  expect(out).toContain("wrangler triggers deploy -c wrangler.jsonc --env production");
  expect(out.indexOf("wrangler triggers deploy")).toBeGreaterThan(out.indexOf("wrangler versions upload"));
  expect(out.indexOf("wrangler triggers deploy")).toBeLessThan(out.indexOf("wrangler versions deploy"));
  const log = spyOn(console, "log").mockImplementation(() => {});
  deployAll({ dryRun: true }, { cwd: ".", config: "w.json", name: "demo-api", wranglerEnv: "production" }, "abc");
  expect(log.mock.calls.flat().join(" ")).toContain("wrangler deploy -c w.json --env production --message release abc");
  log.mockRestore();
});

test("--var: upload and first deploy carry each deploy-time var; printed commands mask the value", () => {
  const cli = (...extra: string[]) =>
    Bun.spawnSync(
      [
        "bun",
        join(import.meta.dir, "cli.ts"),
        "--worker",
        "demo-api",
        "--env",
        "production",
        "--health",
        "https://x.example/healthz",
        "--release",
        "abc",
        ...extra,
        "--dry-run",
      ],
      { env: { ...process.env } },
    );
  const ok = cli("--var", "RELEASE:abc", "--var=WATCH_KEY:pk_secret");
  const out = ok.stdout.toString();
  expect(out).toContain("wrangler versions upload -c wrangler.jsonc --var RELEASE:*** --var WATCH_KEY:*** --tag abc");
  expect(out).not.toContain("pk_secret");
  expect(out).toMatch(/wrangler versions deploy \S+ -c wrangler\.jsonc -y/);
  const bad = cli("--var", "NOCOLON");
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toContain("--var takes KEY:VALUE");
  const log = spyOn(console, "log").mockImplementation(() => {});
  deployAll({ dryRun: true }, { cwd: ".", config: "w.json", name: "demo-api", vars: { WATCH_KEY: "pk_x" } }, "abc");
  expect(log.mock.calls.flat().join(" ")).toContain(
    "wrangler deploy -c w.json --var WATCH_KEY:*** --message release abc",
  );
  log.mockRestore();
});

/** A fake watch `/v1/sql`: runs the posted SELECT on an in-memory SQLite `errors` table with the given rows. */
function fakeWatch(rows: [issue: number, release: string, service: string, ts: number, level?: string][]) {
  const db = new Database(":memory:");
  db.run("create table errors (issue_id integer, release text, service text, ts integer, level text)");
  for (const [issue, release, service, ts, level] of rows)
    db.run("insert into errors values (?, ?, ?, ?, ?)", [issue, release, service, ts, level ?? "error"]);
  const posted: { project: string; query: string; params: unknown[] }[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    posted.push(body);
    const stmt = db.query(body.query);
    const result = { columns: stmt.columnNames, rows: stmt.values(...body.params) };
    stmt.finalize();
    return Response.json(result);
  }) as unknown as typeof fetch;
  return { fetcher, posted, close: () => db.close() };
}

test("errorsSince: another service's errors and an issue older releases had are not counted (K5 incident)", async () => {
  const saved = { url: process.env.WATCH_URL, token: process.env.WATCH_READ_TOKEN };
  process.env.WATCH_URL = "https://watch.example";
  process.env.WATCH_READ_TOKEN = "read";
  const since = 1_000_000_000_000;
  const hour = 3600_000;
  // Release new1 is rolling out on the web Worker (service "website-worker"). The api Worker of the same release
  // and the previous releases all report issue 1 (an upstream provider error); the web Worker itself is clean.
  const incident: Parameters<typeof fakeWatch>[0] = [
    ...Array.from(
      { length: 6 },
      (_, i) => [1, "new1", "worker-api", since + i * 1000] as [number, string, string, number],
    ),
    [1, "old2", "worker-api", since - 5 * hour],
    [1, "old2", "worker-api", since + 2000],
    [1, "old1", "worker-api", since - 3 * 24 * hour],
    [2, "new1", "website-worker", since + 500, "warning"],
  ];
  const watch = fakeWatch(incident);
  const web = await errorsSince("demo", "new1", since, watch.fetcher, { service: "website-worker" });
  expect(web).toEqual({ errors: 0, checked: true, detail: "0 new error events for new1 on website-worker" });
  // The api Worker of the same release: issue 1 is pre-existing, so its 6 events do not count either.
  expect((await errorsSince("demo", "new1", since, watch.fetcher, { service: "worker-api" })).errors).toBe(0);
  // The old count (every event of the release) is still available and reproduces the false positive.
  const all = await errorsSince("demo", "new1", since, watch.fetcher, { newIssuesOnly: false });
  expect(all.errors).toBe(6);
  expect(watch.posted[0]).toMatchObject({ project: "demo" });
  watch.close();

  // A new issue on the rolled-out service counts and still rolls the canary back above the limit.
  const broken = fakeWatch([
    ...incident,
    ...Array.from(
      { length: 4 },
      (_, i) => [3, "new1", "website-worker", since + i] as [number, string, string, number],
    ),
    [4, "new1", "website-worker", since + 9, "fatal"],
    [5, "new1", "website-worker", since - 1],
    [6, "old1", "website-worker", since - 8 * 24 * hour],
    [6, "new1", "website-worker", since + 10],
  ]);
  const check = await errorsSince("demo", "new1", since, broken.fetcher, { service: ["website-worker", "web"] });
  // 4 x issue 3 + 1 fatal issue 4 + issue 6 (last seen on another release before the 7-day lookback); issue 5 is
  // before the stage start.
  expect(check).toEqual({ errors: 6, checked: true, detail: "6 new error events for new1 on website-worker, web" });
  const { splits, options } = fakeHost(() => true);
  const result = await rollout({
    ...options,
    errors: (s) => errorsSince("demo", "new1", s + since, broken.fetcher, { service: "website-worker" }),
  });
  expect(result).toMatchObject({ outcome: "rolled-back", detail: expect.stringContaining("6 error events") });
  expect(splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
  broken.close();
  for (const [key, value] of [
    ["WATCH_URL", saved.url],
    ["WATCH_READ_TOKEN", saved.token],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

// Kit repo only: an installed copy (product `kit/core/rollout`) has no `packs/` beside it.
const packTemplates = join(import.meta.dir, "../../packs");
// A product vendors only some packs (e.g. the channels module as kit/packs/channels): run only where the templates are.
test.skipIf(
  !existsSync(join(packTemplates, "discord/template")) || !existsSync(join(packTemplates, "service/template")),
)("errorsQuery: pack templates that cannot import the module run the same filters", async () => {
  const { query } = errorsQuery("r", 0, { service: "bot" });
  for (const pack of ["discord/template/bot", "service/template/service"]) {
    const text = await Bun.file(join(packTemplates, pack, "scripts/lib/watch-errors.ts")).text();
    const flat = text.replace(/"\s*\+\s*"/g, "");
    expect(flat).toContain(query);
  }
});

/** A fake bot runtime: two builds, each server owned by one of them; a build may fail hand-offs or report errors. */
function fakeBot(servers: string[], newBuild: { errorsAfterMoved?: number; failHandOff?: string } = {}) {
  const owner = new Map(servers.map((id) => [id, "old"]));
  const calls: string[] = [];
  let running = { old: true, new: true };
  const driver: CohortDriver = {
    units: () => servers,
    move: (ids) => {
      calls.push(`move ${ids.join(",")}`);
      for (const id of ids) owner.set(id, "new");
      const failed = ids.find((id) => id === newBuild.failHandOff);
      return failed ? { ok: false, detail: `${failed} not adopted in time` } : { ok: true, detail: "adopted" };
    },
    promote: () => {
      calls.push("promote");
      running = { old: false, new: true };
    },
    rollback: (ids) => {
      calls.push(`rollback ${ids.length}`);
      for (const id of ids) owner.set(id, "old");
      running = { old: true, new: false };
      return true;
    },
  };
  let clock = 0;
  const onNew = () => [...owner.values()].filter((build) => build === "new").length;
  const options = {
    name: "demo-bot",
    release: "abc123",
    driver,
    health: async () => ({ ok: true, detail: "ok" }),
    errors: async () => {
      const errors = newBuild.errorsAfterMoved !== undefined && onNew() > newBuild.errorsAfterMoved ? 9 : 0;
      return { errors, checked: true, detail: `${errors} errors` };
    },
    canary: 2,
    stages: [50, 100],
    batch: 3,
    observeMs: 60_000,
    pollMs: 30_000,
    log: () => undefined,
    sleep: async (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { owner, calls, options, running: () => running };
}

const SERVERS = ["test", "s1", "s2", "s3", "s4", "s5", "s6", "s7"];

test("server rollout: canary -> 50% -> 100% in batches, then the new build is promoted and the old one stops", async () => {
  const bot = fakeBot(SERVERS);
  const result = await cohortRollout(bot.options);
  expect(result).toMatchObject({ outcome: "deployed", units: 8, reached: ["canary", "50%", "100%"] });
  expect(bot.calls).toEqual(["move test,s1", "move s2,s3", "move s4,s5,s6", "move s7", "promote"]);
  expect([...bot.owner.values()].every((build) => build === "new")).toBe(true);
  expect(bot.running()).toEqual({ old: false, new: true });
});

test("server rollout: errors after the widening roll every moved server back; the old build keeps serving", async () => {
  const bot = fakeBot(SERVERS, { errorsAfterMoved: 2 });
  const result = await cohortRollout(bot.options);
  expect(result).toMatchObject({ outcome: "rolled-back", reached: ["canary", "50%"], moved: SERVERS.slice(0, 4) });
  expect(result.detail).toContain("error events");
  expect(bot.calls).toEqual(["move test,s1", "move s2,s3", "rollback 4"]);
  expect([...bot.owner.values()].every((build) => build === "old")).toBe(true);
  expect(bot.running()).toEqual({ old: true, new: false });
});

test("server rollout: a failed hand-off in the canary rolls back before any wider stage", async () => {
  const bot = fakeBot(SERVERS, { failHandOff: "s1" });
  const result = await cohortRollout(bot.options);
  expect(result).toMatchObject({ outcome: "rolled-back", reached: [], moved: ["test", "s1"] });
  expect(bot.calls).toEqual(["move test,s1", "rollback 2"]);
});

test("server rollout: a server that fell back moves on a retry; a dead old build makes the new one take everything", async () => {
  const bot = fakeBot(SERVERS, { failHandOff: "s3" });
  let slow = true;
  const move = bot.options.driver.move;
  bot.options.driver.move = (ids) => {
    const result = move(ids) as { ok: boolean; detail: string };
    if (ids.includes("s3") && slow) return { ...result, failed: ["s3"] };
    return { ok: true, detail: "adopted" };
  };
  bot.options.driver.fallback = (ids) => {
    bot.calls.push(`fallback ${ids.join(",")}`);
    for (const id of ids) bot.owner.set(id, "old");
    slow = false;
    return true;
  };
  const retried = await cohortRollout({ ...bot.options, retryMs: [30_000] });
  expect(retried).toMatchObject({ outcome: "deployed", fellBack: ["s3"], reached: ["canary", "50%", "100%", "retry"] });
  expect(bot.calls).toEqual([
    "move test,s1",
    "move s2,s3",
    "fallback s3",
    "move s4,s5,s6",
    "move s7",
    "move s3",
    "promote",
  ]);

  const dead = fakeBot(SERVERS, { errorsAfterMoved: 2 });
  dead.options.driver.oldAlive = () => false;
  dead.options.driver.rescue = (units) => (dead.calls.push(`rescue ${units.length}`), true);
  const rescued = await cohortRollout(dead.options);
  expect(rescued).toMatchObject({ outcome: "deployed", rescued: true, moved: SERVERS });
  expect(dead.calls).toEqual(["move test,s1", "rescue 8"]);
});
