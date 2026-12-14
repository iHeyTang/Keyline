/**
 * Pure text sanitization utilities shared by the Agent backend and frontend UI.
 * Strips leaked internal tool directives (e.g. `::browser-complete{title="..."}`)
 * outside fenced code blocks and extracts clean 1-line readable summaries.
 */

const DIRECTIVE_TOKEN_RE = /^([ \t]*)::[a-z][a-z0-9_-]*\{[^{}\r\n]*\}[ \t]*/i;
const HANDOFF_BLOCK_RE = /```[ \t]*keyline-handoff[ \t]*\r?\n[\s\S]*?```/gi;
const LEDGER_BLOCK_RE = /```[ \t]*keyline-ledger[ \t]*\r?\n[\s\S]*?```/gi;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

export function stripAgentDirectives(raw: string): string {
  if (!raw) return raw;
  let source = raw;
  const lower = source.toLowerCase();
  if (lower.includes("keyline-handoff")) {
    source = source.replace(HANDOFF_BLOCK_RE, "").replace(/\n{3,}/g, "\n\n").trimEnd();
  }
  if (lower.includes("keyline-ledger")) {
    source = source.replace(LEDGER_BLOCK_RE, "").replace(/\n{3,}/g, "\n\n").trimEnd();
  }
  if (!source.includes("::")) return source;
  const lines = source.split(/\r?\n/);
  const out: string[] = [];
  let activeFence: { ch: string; len: number } | null = null;

  for (const line of lines) {
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!activeFence) {
        activeFence = { ch: marker[0]!, len: marker.length };
      } else if (marker[0] === activeFence.ch && marker.length >= activeFence.len && line.trim() === marker) {
        activeFence = null;
      }
      out.push(line);
      continue;
    }

    if (activeFence) {
      out.push(line);
      continue;
    }

    let cleaned = line;
    let stripped = false;
    while (DIRECTIVE_TOKEN_RE.test(cleaned)) {
      cleaned = cleaned.replace(DIRECTIVE_TOKEN_RE, "$1");
      stripped = true;
    }
    if (stripped && !cleaned.trim()) {
      continue;
    }
    out.push(cleaned);
  }

  return out.join("\n").replace(/^\n+/, "");
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(`+)([^`]+)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractReadableSummary(raw: string | null | undefined, maxChars = 140): string {
  if (!raw) return "";
  const cleaned = stripAgentDirectives(raw);
  const lines = cleaned.split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (FENCE_RE.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    const plain = stripInlineMarkdown(trimmed);
    if (!plain) continue;
    if (plain.length <= maxChars) return plain;
    return `${plain.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return "";
}
