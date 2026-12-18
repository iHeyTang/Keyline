export type PluginVersionState = "not_installed" | "upgrade" | "up_to_date" | "local_newer";

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string | undefined | null): ParsedSemver | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
  const match = trimmed.match(/^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/);
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  const prerelease = match[4] ? match[4].split(".").filter(Boolean) : [];
  return { major, minor, patch, prerelease };
}

/**
 * Compares two SemVer strings (supporting optional `v` prefix, build metadata, and prerelease tags).
 * Returns `1` if `a > b`, `-1` if `a < b`, or `0` if equal.
 */
export function comparePluginVersions(a: string | undefined | null, b: string | undefined | null): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const sa = (a ?? "").trim().replace(/^v/i, "");
    const sb = (b ?? "").trim().replace(/^v/i, "");
    if (!sa || !sb || sa === sb) return 0;
    return sa.localeCompare(sb, undefined, { numeric: true });
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  // Release version > prerelease version (e.g. 1.0.0 > 1.0.0-beta.1)
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number.parseInt(ia, 10) : null;
    const nb = /^\d+$/.test(ib) ? Number.parseInt(ib, 10) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

/**
 * Resolves the installation/update state of a candidate (Marketplace or package) plugin
 * version relative to the locally installed version.
 */
export function resolvePluginVersionState(
  candidateVersion: string | undefined | null,
  existingVersion: string | undefined | null,
): PluginVersionState {
  const installed = (existingVersion ?? "").trim();
  if (!installed) return "not_installed";
  const cmp = comparePluginVersions(candidateVersion, installed);
  if (cmp > 0) return "upgrade";
  if (cmp < 0) return "local_newer";
  return "up_to_date";
}
