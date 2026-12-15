import {
  isCloseMatterA2UIAction,
  isSafeA2UIHref,
  parseInlineA2UIBlock,
  resolveA2UIValue,
  resolveActionContext,
  type A2UIComponent,
  type A2UIKeyValueItem,
  type A2UISurfaceState,
  type A2UITimelineItem,
} from "./a2ui.ts";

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

const A2UI_BLOCK_RE = /```[ \t]*(?:a2ui|keyline-a2ui)[ \t]*\r?\n([\s\S]*?)```/gi;
const KEYLINE_CARD_BLOCK_RE = /```[ \t]*(?:keyline-card|keyline-snippet)[ \t]*\r?\n([\s\S]*?)```/gi;

function summarizeA2UISurfaceToMarkdown(surface: A2UISurfaceState): string {
  const lines: string[] = [];
  const nextStepLabels: string[] = [];
  const dm = surface.dataModel;

  const visit = (nodeId: string, visited: Set<string>) => {
    if (visited.has(nodeId)) return;
    const comp: A2UIComponent | undefined = surface.components[nodeId];
    if (!comp) return;
    if (comp.visible !== undefined && !resolveA2UIValue<boolean>(comp.visible, dm)) return;
    const nextVisited = new Set(visited);
    nextVisited.add(nodeId);

    switch (comp.type) {
      case "Column":
        for (const cid of comp.children) visit(cid, nextVisited);
        break;
      case "Row": {
        const inlineParts: string[] = [];
        const restIds: string[] = [];
        for (const cid of comp.children) {
          const child = surface.components[cid];
          if (child?.type === "Text") {
            const t = String(resolveA2UIValue<string>(child.text, dm) ?? "").trim();
            if (t) inlineParts.push(t);
          } else if (child?.type === "Badge") {
            const b = String(resolveA2UIValue<string>(child.label, dm) ?? "").trim();
            if (b) inlineParts.push(`[${b}]`);
          } else {
            restIds.push(cid);
          }
        }
        if (inlineParts.length > 0) lines.push(`**${inlineParts.join(" · ")}**`);
        for (const cid of restIds) visit(cid, nextVisited);
        break;
      }
      case "Card": {
        const title = String(resolveA2UIValue<string>(comp.title, dm) ?? "").trim();
        const badge = String(resolveA2UIValue<string>(comp.badge, dm) ?? "").trim();
        const sub = String(resolveA2UIValue<string>(comp.subtitle, dm) ?? "").trim();
        if (title || badge) {
          lines.push(`**${[title, badge ? `[${badge}]` : ""].filter(Boolean).join(" ")}**`);
        }
        if (sub) lines.push(sub);
        for (const cid of comp.children) visit(cid, nextVisited);
        break;
      }
      case "Collapsible": {
        const title = String(resolveA2UIValue<string>(comp.title, dm) ?? "").trim();
        const badge = String(resolveA2UIValue<string>(comp.badge, dm) ?? "").trim();
        const content = String(resolveA2UIValue<string>(comp.content, dm) ?? "").trim();
        if (title) {
          lines.push(`**${title}${badge ? `（${badge}）` : ""}**`);
        }
        if (content) lines.push(content);
        for (const cid of comp.children ?? []) visit(cid, nextVisited);
        break;
      }
      case "Text": {
        const t = String(resolveA2UIValue<string>(comp.text, dm) ?? "").trim();
        if (t) lines.push(t);
        break;
      }
      case "Callout": {
        const title = String(resolveA2UIValue<string>(comp.title, dm) ?? "").trim();
        const msg = String(resolveA2UIValue<string>(comp.message, dm) ?? "").trim();
        if (title || msg) lines.push(`> ${title ? `**${title}**：` : ""}${msg}`);
        break;
      }
      case "KeyValue": {
        const items = resolveA2UIValue<A2UIKeyValueItem[]>(comp.items, dm) ?? [];
        for (const item of items) {
          const note = item.note ? `（${item.note}）` : "";
          lines.push(`- **${item.label}**：${item.value}${note}`);
        }
        break;
      }
      case "Timeline": {
        const items = resolveA2UIValue<A2UITimelineItem[]>(comp.items, dm) ?? [];
        for (const item of items) {
          const tail = [item.time, item.detail].filter(Boolean).join(" · ");
          lines.push(`- ${item.title}${tail ? `：${tail}` : ""}`);
        }
        break;
      }
      case "Table": {
        const rows = resolveA2UIValue<Record<string, unknown>[]>(comp.rows, dm) ?? [];
        if (comp.columns.length > 0 && rows.length > 0) {
          const cellText = (raw: unknown): string => {
            if (raw === null || raw === undefined) return "";
            if (typeof raw === "object" && !Array.isArray(raw)) {
              const o = raw as Record<string, unknown>;
              return String(o.text ?? o.label ?? o.value ?? "").replace(/\|/g, "\\|").trim();
            }
            return String(raw).replace(/\|/g, "\\|").trim();
          };
          lines.push(`| ${comp.columns.map((c) => c.label).join(" | ")} |`);
          lines.push(`| ${comp.columns.map(() => "---").join(" | ")} |`);
          for (const row of rows.slice(0, 20)) {
            lines.push(`| ${comp.columns.map((c) => cellText(row[c.key])).join(" | ")} |`);
          }
        }
        break;
      }
      case "Markdown": {
        const content = String(resolveA2UIValue<string>(comp.content, dm) ?? "").trim();
        if (content) lines.push(content);
        break;
      }
      case "Button": {
        const label = String(resolveA2UIValue<string>(comp.label, dm) ?? "").trim();
        const name = comp.action.name.trim().toLowerCase();
        if (name === "open_link" || name === "open_url" || name === "open") {
          const ctx = resolveActionContext(comp.action.context, dm);
          const href = isSafeA2UIHref(ctx.href ?? ctx.url);
          if (href && /^https?:\/\//i.test(href)) {
            lines.push(`- [${label || href}](${href})`);
          }
        } else if (!isCloseMatterA2UIAction(name) && label) {
          nextStepLabels.push(label);
        }
        break;
      }
      default:
        break;
    }
  };

  visit(surface.rootId, new Set());
  if (nextStepLabels.length > 0) {
    lines.push(`**建议下一步**：${nextStepLabels.join(" / ")}`);
  }
  return lines.join("\n").trim();
}

function summarizeKeylineCardToMarkdown(source: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.trim());
  } catch {
    return null;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const lines: string[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const type = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
    if (type === "summary" || type === "metrics" || type === "kpi") {
      if (typeof obj.title === "string" && obj.title.trim()) lines.push(`**${obj.title.trim()}**`);
      if (typeof obj.subtitle === "string" && obj.subtitle.trim()) lines.push(obj.subtitle.trim());
      const metrics = Array.isArray(obj.metrics) ? obj.metrics : [];
      for (const m of metrics) {
        if (!m || typeof m !== "object") continue;
        const mr = m as Record<string, unknown>;
        if (mr.label && mr.value !== undefined) {
          lines.push(`- **${String(mr.label)}**：${String(mr.value)}${mr.note ? `（${String(mr.note)}）` : ""}`);
        }
      }
    } else if (type === "action" || type === "actions") {
      if (typeof obj.title === "string" && obj.title.trim()) lines.push(`**${obj.title.trim()}**`);
      if (typeof obj.description === "string" && obj.description.trim()) lines.push(obj.description.trim());
      const actions = Array.isArray(obj.actions) ? obj.actions : [];
      for (const a of actions) {
        if (!a || typeof a !== "object") continue;
        const ar = a as Record<string, unknown>;
        const href = isSafeA2UIHref(ar.href ?? ar.url);
        if (href && /^https?:\/\//i.test(href)) {
          lines.push(`- [${String(ar.label ?? href)}](${href})`);
        }
      }
    } else if (typeof obj.title === "string" && obj.title.trim()) {
      lines.push(`**${obj.title.trim()}**${typeof obj.reason === "string" && obj.reason.trim() ? `：${obj.reason.trim()}` : ""}`);
    }
  }
  return lines.length > 0 ? lines.join("\n").trim() : null;
}

/**
 * Converts Keyline desktop-only inline UI blocks (```` ```a2ui ````, ```` ```keyline-card ````,
 * and `<details><summary>` disclosure wrappers) into clean readable Markdown for external
 * messaging platforms (Feishu, DingTalk, WeChat, WeCom, Reddit) so raw JSON never leaks.
 */
export function renderInlineBlocksForExternalText(raw: string): string {
  if (!raw) return raw;
  let text = stripAgentDirectives(raw);
  const lower = text.toLowerCase();
  const hasA2UI = lower.includes("```a2ui") || lower.includes("```keyline-a2ui") || /```[ \t]*(?:a2ui|keyline-a2ui)\b/i.test(text);
  const hasCard = lower.includes("keyline-card") || lower.includes("keyline-snippet");
  const hasDetails = lower.includes("<details");
  if (!hasA2UI && !hasCard && !hasDetails) return text;

  if (hasA2UI) {
    text = text.replace(A2UI_BLOCK_RE, (_full, body: string) => {
      const surface = parseInlineA2UIBlock(body, "ext");
      if (!surface) return "";
      const rendered = summarizeA2UISurfaceToMarkdown(surface);
      return rendered ? `\n${rendered}\n` : "";
    });
  }

  if (hasCard) {
    text = text.replace(KEYLINE_CARD_BLOCK_RE, (_full, body: string) => {
      const rendered = summarizeKeylineCardToMarkdown(body);
      return rendered ? `\n${rendered}\n` : "";
    });
  }

  if (hasDetails) {
    text = text.replace(/<details\b[^>]*>([\s\S]*?)<\/details\s*>/gi, (_full, inner: string) => {
      const sm = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/i);
      const title = sm?.[1] ? sm[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim() : "";
      const body = sm
        ? `${inner.slice(0, sm.index ?? 0)}\n${inner.slice((sm.index ?? 0) + sm[0].length)}`.trim()
        : inner.trim();
      return [title ? `**${title}**` : "", body].filter(Boolean).join("\n\n");
    });
  }

  return text.replace(/\n{3,}/g, "\n\n").trim();
}
