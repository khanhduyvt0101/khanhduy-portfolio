/**
 * Derived patched base image: the upstream image pinned by digest plus only the named distro packages upgraded
 * (a security fix the distro shipped before upstream rebuilt its image). Built locally, no registry: the result
 * is tagged `<name>:<base tag>-<image id 12>`, so the tag names its content like a digest and a compose file can
 * pin it (pull_policy never; `stateful-cli.ts` applies it). Packages that did not change fail the build.
 */

export type Run = (argv: string[], input?: string) => { ok: boolean; stdout: string; stderr: string };

export interface PatchImageOptions {
  /** Upstream image, pinned: `<repo>[:<tag>]@sha256:<digest>`. */
  base: string;
  /** Local repository name of the result (e.g. `acme/postgres`). */
  name: string;
  /** Distro packages to upgrade (`pkg` or `pkg=<version>`), nothing else. */
  packages: string[];
  run: Run;
  docker?: string;
  log?: (line: string) => void;
}

export type PatchImageResult =
  | { outcome: "built"; ref: string; id: string; versions: Record<string, [string, string]> }
  | { outcome: "unchanged"; unchanged: string[]; versions: Record<string, [string, string]> };

const PKG = /^[a-z0-9][a-z0-9+.-]*(=[A-Za-z0-9.+:~_-]+)?$/;
const BASE = /^([a-z0-9./_-]+)(?::([A-Za-z0-9._-]+))?@sha256:[0-9a-f]{64}$/;

/** `apt` (Debian/Ubuntu) or `apk` (Alpine) image, from its own files. */
export function packageTool(run: Run, docker: string, image: string): "apt" | "apk" {
  const r = run([docker, "run", "--rm", "--entrypoint", "sh", image, "-c", "command -v apt-get || command -v apk"]);
  if (r.stdout.includes("apt-get")) return "apt";
  if (r.stdout.includes("apk")) return "apk";
  throw new Error(`${image}: neither apt-get nor apk found (${r.stderr.trim() || "no shell?"})`);
}

export function dockerfile(base: string, tool: "apt" | "apk", packages: string[], user: string): string {
  const step =
    tool === "apt"
      ? `apt-get update && apt-get install -y --no-install-recommends --only-upgrade ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*`
      : `apk upgrade --no-cache ${packages.join(" ")}`;
  const digest = base.slice(base.indexOf("@") + 1);
  return [
    `FROM ${base}`,
    `LABEL org.opencontainers.image.base.name="${base}" org.opencontainers.image.base.digest="${digest}" kit.patched-packages="${packages.join(" ")}"`,
    "USER root",
    `RUN ${step}`,
    ...(user && user !== "root" && user !== "0" ? [`USER ${user}`] : []),
    "",
  ].join("\n");
}

function versions(run: Run, docker: string, image: string, tool: "apt" | "apk", names: string[]) {
  const cmd =
    tool === "apt"
      ? `dpkg-query -W -f '\${Package} \${Version}\\n' ${names.join(" ")}`
      : `apk info -v ${names.join(" ")} 2>/dev/null | sed -E 's/^(.*)-([^-]+-r[0-9]+)$/\\1 \\2/'`;
  const r = run([docker, "run", "--rm", "--entrypoint", "sh", image, "-c", cmd]);
  const out: Record<string, string> = {};
  for (const line of r.stdout.split("\n")) {
    const [pkg, ver] = line.trim().split(/\s+/);
    if (pkg && ver) out[pkg] = ver;
  }
  return out;
}

export function patchImage(o: PatchImageOptions): PatchImageResult {
  const docker = o.docker ?? "docker";
  const log = o.log ?? (() => {});
  const m = BASE.exec(o.base);
  if (!m) throw new Error(`base must be pinned by digest: <repo>[:<tag>]@sha256:<64 hex> (got ${o.base})`);
  if (!o.packages.length || !o.packages.every((p) => PKG.test(p)))
    throw new Error(`packages: one or more distro package names (pkg or pkg=version), got ${o.packages.join(" ")}`);
  if (!/^[a-z0-9][a-z0-9./_-]*$/.test(o.name)) throw new Error(`name: a lower-case local repository (got ${o.name})`);
  const names = o.packages.map((p) => p.split("=")[0] as string);
  const userOf = () => o.run([docker, "image", "inspect", "-f", "{{.Config.User}}", o.base]);
  let inspect = userOf();
  if (!inspect.ok) {
    if (!o.run([docker, "pull", o.base]).ok) throw new Error(`pull of ${o.base} failed`);
    inspect = userOf();
  }
  const user = inspect.stdout.trim();
  const tool = packageTool(o.run, docker, o.base);
  const before = versions(o.run, docker, o.base, tool, names);
  const missing = names.filter((n) => !before[n]);
  if (missing.length)
    throw new Error(`not installed in ${o.base}: ${missing.join(" ")} (only upgrades, no new packages)`);
  const file = dockerfile(o.base, tool, o.packages, user);
  log(file.trimEnd());
  const b = o.run([docker, "build", "--quiet", "--pull=false", "-"], file);
  if (!b.ok) throw new Error(`build failed: ${(b.stderr || b.stdout).trim().split("\n").slice(-5).join(" | ")}`);
  const id = b.stdout.trim().split("\n").at(-1)?.trim() ?? "";
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new Error(`build gave no image id (${id || "empty"})`);
  const after = versions(o.run, docker, id, tool, names);
  const table: Record<string, [string, string]> = {};
  for (const n of names) table[n] = [before[n] as string, after[n] ?? "?"];
  for (const [n, [a, z]] of Object.entries(table)) log(`${n} ${a} -> ${z}`);
  const unchanged = names.filter((n) => !after[n] || after[n] === before[n]);
  if (unchanged.length) {
    o.run([docker, "image", "rm", id]);
    return { outcome: "unchanged", unchanged, versions: table };
  }
  const ref = `${o.name}:${m[2] ?? "patched"}-${id.slice(7, 19)}`;
  if (!o.run([docker, "tag", id, ref]).ok) throw new Error(`docker tag ${id} ${ref} failed`);
  return { outcome: "built", ref, id, versions: table };
}
