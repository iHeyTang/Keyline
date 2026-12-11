import type { SkillUpstreamSource } from "../../packages/agent/protocol";

export type SkillUpstreamUrlTarget = Pick<
  SkillUpstreamSource,
  "kind" | "repoUrl" | "repoSlug" | "ref" | "subpath" | "skillhubSlug"
>;

const GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SSH_SCP_RE = /^git@([A-Za-z0-9.-]+):([A-Za-z0-9_./-]+?)(?:\.git)?$/;

function safeWebUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:")
    || !parsed.hostname
    || parsed.username
    || parsed.password) {
    return null;
  }
  return parsed.toString();
}

function encodePathSegments(raw?: string): string {
  if (!raw) return "";
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return "";
  }
  return segments.map((seg) => encodeURIComponent(seg)).join("/");
}

interface NormalizedGitBase {
  origin: string;
  host: string;
  path: string;
}

function normalizeGitBaseUrl(repoUrl: string): NormalizedGitBase | null {
  const trimmed = repoUrl.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    const valid = safeWebUrl(trimmed);
    if (!valid) return null;
    const parsed = new URL(valid);
    const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    if (!cleanPath || cleanPath === "/") return null;
    return {
      origin: parsed.origin,
      host: parsed.hostname.toLowerCase(),
      path: cleanPath,
    };
  }

  const scpMatch = trimmed.match(SSH_SCP_RE);
  if (scpMatch) {
    const host = scpMatch[1]!.toLowerCase();
    const rawPath = scpMatch[2]!.replace(/^\/+|\/+$/g, "");
    if (!rawPath || rawPath.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
      return null;
    }
    return {
      origin: `https://${host}`,
      host,
      path: `/${rawPath}`,
    };
  }

  if (/^ssh:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (!parsed.hostname) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    if (!cleanPath || cleanPath === "/" || cleanPath.split("/").some((seg) => seg === "." || seg === "..")) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    return {
      origin: `https://${host}`,
      host,
      path: cleanPath,
    };
  }

  return null;
}

export function formatSkillUpstreamLabel(
  upstream: Pick<SkillUpstreamSource, "kind" | "repoUrl" | "repoSlug">,
): string {
  if (upstream.kind === "skillhub") {
    return "SkillHub";
  }
  return upstream.repoSlug?.trim() || upstream.repoUrl.trim();
}

export function resolveSkillUpstreamUrl(upstream?: SkillUpstreamUrlTarget | null): string | null {
  if (!upstream) return null;

  if (upstream.kind === "skillhub") {
    const direct = safeWebUrl(upstream.repoUrl);
    if (direct) return direct;
    const slug = (upstream.skillhubSlug ?? upstream.subpath ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!slug || slug.includes("/") || slug === "." || slug === "..") return null;
    return safeWebUrl(`https://skillhub.cn/skills/${encodeURIComponent(slug)}`);
  }

  const subpath = encodePathSegments(upstream.subpath);
  const ref = encodePathSegments(upstream.ref);

  if (upstream.kind === "github") {
    let base: string | null = null;
    const slug = upstream.repoSlug?.trim();
    if (slug && GITHUB_SLUG_RE.test(slug)) {
      base = `https://github.com/${slug}`;
    } else {
      const normalized = normalizeGitBaseUrl(upstream.repoUrl);
      if (normalized) {
        base = `${normalized.origin}${normalized.path}`;
      }
    }
    if (!base) return null;
    if (subpath) {
      return safeWebUrl(`${base}/tree/${ref || "HEAD"}/${subpath}`);
    }
    return safeWebUrl(base);
  }

  const normalized = normalizeGitBaseUrl(upstream.repoUrl);
  if (!normalized) return null;
  const base = `${normalized.origin}${normalized.path}`;
  if (subpath) {
    if (normalized.host === "github.com" || normalized.host === "www.github.com" || normalized.host === "gitee.com") {
      return safeWebUrl(`${base}/tree/${ref || "HEAD"}/${subpath}`);
    }
    if (normalized.host === "gitlab.com") {
      return safeWebUrl(`${base}/-/tree/${ref || "HEAD"}/${subpath}`);
    }
  }
  return safeWebUrl(base);
}
