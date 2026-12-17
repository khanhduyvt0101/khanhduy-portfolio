const PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

export function isVersion(value: string): boolean {
  return PATTERN.test(value);
}

/**
 * True when a version tag `tag` may sit on a commit whose kit.json says `kitJson`: the same version, or a later patch
 * of the same major.minor line (kit tags count patches per merge while kit.json holds the line, naming.md rule 11).
 */
export function tagHoldsLine(tag: string, kitJson: string): boolean {
  if (tag === kitJson) return true;
  const [a, b] = [PATTERN.exec(tag), PATTERN.exec(kitJson)];
  return !!a && !!b && a[1] === b[1] && a[2] === b[2] && Number(a[3]) > Number(b[3]);
}

export function compareVersions(a: string, b: string): number {
  const pa = PATTERN.exec(a)?.slice(1).map(Number) ?? [0, 0, 0];
  const pb = PATTERN.exec(b)?.slice(1).map(Number) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function sortVersions(versions: string[]): string[] {
  return [...new Set(versions.filter(isVersion))].sort(compareVersions);
}

/** Versions `v` with from < v <= to, ascending. */
export function versionsBetween(versions: string[], from: string, to: string): string[] {
  return sortVersions(versions).filter((v) => compareVersions(v, from) > 0 && compareVersions(v, to) <= 0);
}
