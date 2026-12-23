import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

/**
 * Extracts `major.minor.patch` from version strings like `"0.4.0"`, `"0.4.0-beta"`,
 * `"v0.5.1"`, or `"web-0.4.0"`. Returns `null` when unparseable.
 */
export function parseSemverTriplet(raw: string | undefined | null): ParsedSemver | null {
  if (!raw || typeof raw !== "string") return null;
  const match = raw.trim().match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  return { major, minor, patch };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverTriplet(a);
  const pb = parseSemverTriplet(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
}

function normalizeTriplet(raw: string | undefined | null): string | undefined {
  const p = parseSemverTriplet(raw);
  return p ? `${p.major}.${p.minor}.${p.patch}` : undefined;
}

/**
 * Extracts the canonical lower-bound Keyline version (`major.minor.patch`) from
 * `minAppVersion` and/or `engines.keyline` (e.g. `">=0.4.3"`, `"^0.4.0"`, `"0.4.2"`).
 * When both are present, returns the higher minimum bound.
 */
export function extractMinAppVersion(input: {
  minAppVersion?: string | null;
  enginesKeyline?: string | null;
}): string | undefined {
  const candidates: string[] = [];
  const direct = normalizeTriplet(input.minAppVersion);
  if (direct) candidates.push(direct);
  if (typeof input.enginesKeyline === "string" && input.enginesKeyline.trim()) {
    const branches = input.enginesKeyline.split("||").map((b) => b.trim()).filter(Boolean);
    const branchMins: string[] = [];
    for (const branch of branches) {
      let branchMin: string | undefined;
      for (const tok of branch.split(/\s+/).filter(Boolean)) {
        if (tok.startsWith("<")) continue;
        const ver = normalizeTriplet(tok.replace(/^(?:>=|>|\^|~|=)\s*/, ""));
        if (ver && (!branchMin || compareSemver(ver, branchMin) > 0)) {
          branchMin = ver;
        }
      }
      if (branchMin) branchMins.push(branchMin);
    }
    // For OR branches (`>=0.4.0 || >=0.5.0`), the lowest branch minimum is the overall minimum.
    if (branchMins.length > 0) {
      branchMins.sort(compareSemver);
      candidates.push(branchMins[0]!);
    }
  }
  return maxMinAppVersion(candidates);
}

/** Returns the highest minimum Keyline version among a list of candidates. */
export function maxMinAppVersion(versions: ReadonlyArray<string | undefined | null>): string | undefined {
  let highest: string | undefined;
  for (const raw of versions) {
    const ver = normalizeTriplet(raw);
    if (ver && (!highest || compareSemver(ver, highest) > 0)) {
      highest = ver;
    }
  }
  return highest;
}

export function formatMinAppVersionLabel(minAppVersion: string): string {
  const clean = normalizeTriplet(minAppVersion) ?? minAppVersion.replace(/^>=?\s*/, "").trim();
  return `Keyline ≥ ${clean}`;
}

function checkSingleComparator(current: string, token: string): boolean {
  const clean = token.trim();
  if (!clean || clean === "*" || clean.toLowerCase() === "latest") return true;

  if (clean.startsWith(">=")) {
    const target = clean.slice(2).trim();
    return parseSemverTriplet(target) ? compareSemver(current, target) >= 0 : true;
  }
  if (clean.startsWith("<=")) {
    const target = clean.slice(2).trim();
    return parseSemverTriplet(target) ? compareSemver(current, target) <= 0 : true;
  }
  if (clean.startsWith(">")) {
    const target = clean.slice(1).trim();
    return parseSemverTriplet(target) ? compareSemver(current, target) > 0 : true;
  }
  if (clean.startsWith("<")) {
    const target = clean.slice(1).trim();
    return parseSemverTriplet(target) ? compareSemver(current, target) < 0 : true;
  }
  if (clean.startsWith("^")) {
    const target = clean.slice(1).trim();
    const parsed = parseSemverTriplet(target);
    if (!parsed) return true;
    if (compareSemver(current, target) < 0) return false;
    const upper = parsed.major === 0 ? `${parsed.major + 1}.0.0` : `${parsed.major + 1}.0.0`;
    return compareSemver(current, upper) < 0;
  }
  if (clean.startsWith("~")) {
    const target = clean.slice(1).trim();
    const parsed = parseSemverTriplet(target);
    if (!parsed) return true;
    if (compareSemver(current, target) < 0) return false;
    const upper = `${parsed.major}.${parsed.minor + 1}.0`;
    return compareSemver(current, upper) < 0;
  }
  if (clean.startsWith("=")) {
    const target = clean.slice(1).trim();
    return parseSemverTriplet(target) ? compareSemver(current, target) === 0 : true;
  }
  // Bare version string (e.g. "0.5.0") is interpreted as minimum version ">=0.5.0"
  return parseSemverTriplet(clean) ? compareSemver(current, clean) >= 0 : true;
}

/**
 * Evaluates a semver requirement expression (such as `">=0.5.0"`, `"^0.4.0"`, `"~0.4.1"`,
 * `">=0.4.0 <2.0.0"`, or bare `"0.5.0"`) against the current Keyline version.
 */
export function satisfiesVersionRequirement(currentVersion: string, requirement: string | undefined | null): boolean {
  if (!requirement || typeof requirement !== "string") return true;
  const trimmed = requirement.trim();
  if (!trimmed || trimmed === "*") return true;
  // Support OR branches (`||`) and space-separated AND comparators
  const orBranches = trimmed.split("||").map((b) => b.trim()).filter(Boolean);
  if (orBranches.length === 0) return true;
  return orBranches.some((branch) => {
    const tokens = branch.split(/\s+/).filter(Boolean);
    return tokens.every((tok) => checkSingleComparator(currentVersion, tok));
  });
}

export class IncompatibleAppVersionError extends Error {
  readonly code = "APP_VERSION_INCOMPATIBLE" as const;
  readonly required: string;
  readonly currentAppVersion: string;
  readonly itemLabel: string;

  constructor(params: { itemLabel: string; required: string; currentAppVersion: string }) {
    super(
      `「${params.itemLabel}」需要 Keyline ${params.required}（当前版本 ${params.currentAppVersion}），请先升级 Keyline 后再安装或导入。`,
    );
    this.name = "IncompatibleAppVersionError";
    this.required = params.required;
    this.currentAppVersion = params.currentAppVersion;
    this.itemLabel = params.itemLabel;
  }
}

export function assertAppVersionCompatible(params: {
  minAppVersion?: string | null;
  enginesKeyline?: string | null;
  currentAppVersion?: string;
  itemLabel: string;
}): void {
  const current = params.currentAppVersion ?? KEYLINE_APP_VERSION;
  const minVer = typeof params.minAppVersion === "string" ? params.minAppVersion.trim() : "";
  if (minVer && !satisfiesVersionRequirement(current, minVer)) {
    throw new IncompatibleAppVersionError({
      itemLabel: params.itemLabel,
      required: `>=${minVer.replace(/^>=?\s*/, "")}`,
      currentAppVersion: current,
    });
  }
  const engineReq = typeof params.enginesKeyline === "string" ? params.enginesKeyline.trim() : "";
  if (engineReq && !satisfiesVersionRequirement(current, engineReq)) {
    throw new IncompatibleAppVersionError({
      itemLabel: params.itemLabel,
      required: engineReq,
      currentAppVersion: current,
    });
  }
}
