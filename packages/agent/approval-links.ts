export type ApprovalTextSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; label: string; href: string; external: boolean };

const COMMON_WEB_TLDS = new Set([
  "com", "org", "net", "io", "dev", "app", "ai", "cn", "co", "me", "so", "gg",
  "cloud", "tech", "info", "gov", "edu", "uk", "jp", "de", "fr", "kr", "sg",
  "hk", "tw", "au", "ca", "eu", "us", "ch", "nl", "se", "no", "fi", "es", "it",
  "br", "in", "pl", "cz", "be", "at", "nz", "mx", "il", "ae", "site", "online",
  "store", "live", "pro", "tools", "page", "link", "wiki", "run", "build",
  "design", "studio", "space", "team", "work", "chat", "bot", "im", "to", "tv",
  "xyz", "cc",
]);

const PATHLESS_WEB_TLDS = new Set([
  "com", "org", "net", "gov", "edu", "cn",
]);

const INTERNAL_KEYLINE_HREF_RE = /^keyline:\/\/[a-z0-9._:/?=&%#-]+$/i;

const TRAILING_PUNCT_RE = /[.,;:!?'"`\]}>）】」』》》、，。；：！？]+$/;

function trimBalancedUrlToken(raw: string): string {
  let token = raw;
  while (token.length > 0) {
    const trimmed = token.replace(TRAILING_PUNCT_RE, "");
    if (trimmed !== token) {
      token = trimmed;
      continue;
    }
    if (token.endsWith(")")) {
      const opens = (token.match(/\(/g) ?? []).length;
      const closes = (token.match(/\)/g) ?? []).length;
      if (closes > opens) {
        token = token.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return token;
}

function isValidBareHost(host: string, hasPath: boolean): boolean {
  const lower = host.toLowerCase();
  const labels = lower.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) {
      return false;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (!COMMON_WEB_TLDS.has(tld)) return false;
  if (hasPath) return true;
  return labels[0] === "www" || PATHLESS_WEB_TLDS.has(tld);
}

/**
 * Validates and normalizes an external HTTP(S) URL for approval cards and guidance.
 * Accepts explicit `https://`/`http://` URLs as well as safe bare domain URLs
 * (e.g. `github.com/settings/personal-access-tokens/new`).
 */
export function normalizeApprovalExternalUrl(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return undefined;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
        return undefined;
      }
      if (parsed.username || parsed.password) return undefined;
      return parsed.href;
    } catch {
      return undefined;
    }
  }

  // Reject other schemes (javascript:, file:, data:, mailto:, etc.) or relative paths.
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith(".")) {
    return undefined;
  }

  const slashIdx = trimmed.indexOf("/");
  const hostAndPort = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const colonIdx = hostAndPort.indexOf(":");
  const host = colonIdx >= 0 ? hostAndPort.slice(0, colonIdx) : hostAndPort;
  const hasPath = slashIdx >= 0 && slashIdx < trimmed.length - 1;
  if (!isValidBareHost(host, hasPath)) return undefined;

  try {
    const parsed = new URL(`https://${trimmed}`);
    if (!parsed.hostname || parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function isSafeApprovalInternalUrl(raw?: string | null): boolean {
  if (typeof raw !== "string") return false;
  return INTERNAL_KEYLINE_HREF_RE.test(raw.trim());
}

// Combined scanner:
// 1. Markdown link: [label](url)
// 2. Explicit http(s):// or keyline:// URL
// 3. Bare domain URL (e.g. github.com/settings/personal-access-tokens/new)
const LINK_TOKEN_RE = /\[([^\]\r\n]+)\]\(((?:[^\s()\r\n]+|\([^\s()\r\n]*\))+)\)|(https?:\/\/[^\s<>"'「」『』【】（）[\]，。；：！？、]+)|(keyline:\/\/[^\s<>"'「」『』【】（）[\]，。；：！？、]+)|((?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,12}(?:\/[^\s<>"'「」『』【】（）[\]，。；：！？、]*)?)/g;

const BARE_URL_PRECEDING_BLOCK_RE = /[a-zA-Z0-9_@/:.-]/;

/**
 * Splits plain text into alternating text and clickable link segments.
 * Handles Markdown links, explicit `https://` / `http://` / `keyline://` URLs,
 * and bare domain URLs such as `github.com/settings/personal-access-tokens/new`.
 */
export function extractApprovalTextSegments(text: string): ApprovalTextSegment[] {
  if (!text) return [];
  const segments: ApprovalTextSegment[] = [];
  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === "text") {
      prev.text += chunk;
    } else {
      segments.push({ kind: "text", text: chunk });
    }
  };

  let cursor = 0;
  LINK_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LINK_TOKEN_RE.exec(text)) !== null) {
    const start = match.index;
    const full = match[0];

    // 1. Markdown [label](url)
    if (match[1] !== undefined && match[2] !== undefined) {
      const label = match[1];
      const rawHref = match[2];
      if (isSafeApprovalInternalUrl(rawHref)) {
        pushText(text.slice(cursor, start));
        segments.push({ kind: "link", label, href: rawHref.trim(), external: false });
        cursor = start + full.length;
        continue;
      }
      const normalized = normalizeApprovalExternalUrl(rawHref);
      if (normalized) {
        pushText(text.slice(cursor, start));
        segments.push({ kind: "link", label, href: normalized, external: true });
        cursor = start + full.length;
        continue;
      }
      continue;
    }

    // 2. Explicit http(s)://
    if (match[3] !== undefined) {
      const candidate = trimBalancedUrlToken(match[3]);
      const normalized = normalizeApprovalExternalUrl(candidate);
      if (normalized) {
        pushText(text.slice(cursor, start));
        segments.push({ kind: "link", label: candidate, href: normalized, external: true });
        cursor = start + candidate.length;
        LINK_TOKEN_RE.lastIndex = cursor;
      }
      continue;
    }

    // 3. Explicit keyline://
    if (match[4] !== undefined) {
      const candidate = trimBalancedUrlToken(match[4]);
      if (isSafeApprovalInternalUrl(candidate)) {
        pushText(text.slice(cursor, start));
        segments.push({ kind: "link", label: candidate, href: candidate, external: false });
        cursor = start + candidate.length;
        LINK_TOKEN_RE.lastIndex = cursor;
      }
      continue;
    }

    // 4. Bare domain URL
    if (match[5] !== undefined) {
      const prevChar = start > 0 ? text[start - 1]! : "";
      if (prevChar && BARE_URL_PRECEDING_BLOCK_RE.test(prevChar)) {
        continue;
      }
      const candidate = trimBalancedUrlToken(match[5]);
      const normalized = normalizeApprovalExternalUrl(candidate);
      if (normalized) {
        pushText(text.slice(cursor, start));
        segments.push({ kind: "link", label: candidate, href: normalized, external: true });
        cursor = start + candidate.length;
        LINK_TOKEN_RE.lastIndex = cursor;
      }
    }
  }

  pushText(text.slice(cursor));
  return segments;
}

export function extractFirstApprovalExternalUrl(text?: string | null): string | undefined {
  if (!text) return undefined;
  const segments = extractApprovalTextSegments(text);
  for (const seg of segments) {
    if (seg.kind === "link" && seg.external) return seg.href;
  }
  return undefined;
}

export function formatCompactExternalUrl(url: string, maxChars = 56): string {
  const cleaned = url.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(12, maxChars - 1))}…`;
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[[\]]/g, "\\$&");
}

function linkifyPlainProseChunk(chunk: string): string {
  const segments = extractApprovalTextSegments(chunk);
  if (segments.length === 0) return chunk;
  return segments
    .map((seg) => (
      seg.kind === "text"
        ? seg.text
        : `[${escapeMarkdownLinkLabel(seg.label)}](${seg.href})`
    ))
    .join("");
}

/**
 * Converts bare domains and explicit URLs inside plain text into explicit Markdown links
 * `[label](href)` so `AgentMarkdown` renders every link reliably (including inside CJK
 * parentheses or without an `https://` scheme), while leaving code blocks and inline code untouched.
 */
export function linkifyApprovalTextToMarkdown(text: string): string {
  if (!text) return "";
  const codeChunkRe = /(```[\s\S]*?```|`[^`\r\n]+`)/g;
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = codeChunkRe.exec(text)) !== null) {
    out += linkifyPlainProseChunk(text.slice(cursor, match.index));
    out += match[0];
    cursor = match.index + match[0].length;
  }
  out += linkifyPlainProseChunk(text.slice(cursor));
  return out;
}

function normalizeUrlForCompare(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

function formatActionLinkLabel(actionUrl: string, actionLabel?: string): string {
  const trimmed = actionLabel?.trim();
  if (trimmed) return trimmed;
  return `打开 ${formatCompactExternalUrl(actionUrl, 44)}`;
}

/**
 * Formats user-facing operational guidance for a `secret_input` request as clean Markdown
 * suitable for rendering inside the chat/matter message stream via `AgentMarkdown`.
 * Never includes secret values.
 */
export function formatSecretGuidanceMarkdown(input: {
  title?: string;
  summary?: string;
  actionUrl?: string;
  actionLabel?: string;
  includeTitle?: boolean;
}): string {
  const rawSummary = input.summary?.trim() ?? "";
  const normalizedActionUrl = normalizeApprovalExternalUrl(input.actionUrl);
  const linkifiedSummary = rawSummary ? linkifyApprovalTextToMarkdown(rawSummary) : "";

  const parts: string[] = [];
  if (input.includeTitle && input.title?.trim()) {
    parts.push(`**${input.title.trim()}**`);
  }
  if (linkifiedSummary) {
    parts.push(linkifiedSummary);
  }
  if (normalizedActionUrl) {
    const existingUrls = extractApprovalTextSegments(rawSummary)
      .filter((seg): seg is Extract<ApprovalTextSegment, { kind: "link" }> => seg.kind === "link" && seg.external)
      .map((seg) => normalizeUrlForCompare(seg.href));
    if (!existingUrls.includes(normalizeUrlForCompare(normalizedActionUrl))) {
      const label = formatActionLinkLabel(normalizedActionUrl, input.actionLabel);
      parts.push(`[${escapeMarkdownLinkLabel(label)} ↗](${normalizedActionUrl})`);
    }
  }
  return parts.join("\n\n").trim();
}
