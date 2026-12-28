import {
  coerceA2UIBadge,
  coerceA2UIText,
  isCloseMatterA2UIAction,
  isSafeA2UIHref,
  parseInlineA2UIBlock,
  parseInlineA2UIToolEmbed,
  resolveA2UIChildren,
  resolveA2UIValue,
  resolveActionContext,
  type A2UIComponent,
  type A2UIKeyValueItem,
  type A2UIMenuItem,
  type A2UISurfaceState,
  type A2UITimelineItem,
  type A2UIToolEmbedSpec,
} from "./a2ui.ts";
import {
  detectUnfencedCodeBlock,
  formatCode,
  normalizeCodeLanguage,
  shouldAutoFormatCode,
} from "./code-syntax.ts";

/**
 * Pure text sanitization utilities shared by the Agent backend and frontend UI.
 * Strips leaked internal tool directives (e.g. `::browser-complete{title="..."}`)
 * outside fenced code blocks and extracts clean 1-line readable summaries.
 */

const DIRECTIVE_TOKEN_RE = /^([ \t]*)::[a-z][a-z0-9_-]*\{[^{}\r\n]*\}[ \t]*/i;
const HANDOFF_BLOCK_RE = /```[ \t]*keyline-handoff[ \t]*\r?\n[\s\S]*?```/gi;
const LEDGER_BLOCK_RE = /```[ \t]*keyline-ledger[ \t]*\r?\n[\s\S]*?```/gi;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

function isProactivePayload(body: string, streaming: boolean): boolean {
  // Recognize the prescribed prefix even if the stream ends partway through
  // the JSON. A user-facing card with a different type keeps its normal UI.
  if (/^\s*\{\s*"type"\s*:\s*"proactive"/i.test(body)) return true;
  if (streaming && '{"type":"proactive"'.startsWith(body.replace(/\s/g, "").toLowerCase())) return true;
  if (!/"proactive"/i.test(body)) return false;
  try {
    const parsed = JSON.parse(body);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.length > 0 && items.every(item => item?.type?.toLowerCase() === "proactive");
  } catch {
    return false;
  }
}

/** Remove private suggestions before displaying, copying or sharing a reply.
 * Keep regular cards and examples inside longer Markdown fences intact. */
export function stripProactiveHints(raw: string, streaming = false): string {
  if (!raw || !/keyline-card/i.test(raw)) return raw;
  let open: { marker: string; start: number; body: number; card: boolean } | undefined;
  let kept = "";
  let cursor = 0;
  for (const match of raw.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/gm)) {
    const [, marker, language] = match;
    if (!open) {
      open = {
        marker, start: match.index, body: match.index + match[0].length,
        card: language.trim().toLowerCase() === "keyline-card",
      };
    } else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && !language.trim()) {
      if (open.card && isProactivePayload(raw.slice(open.body, match.index), false)) {
        kept += raw.slice(cursor, open.start);
        cursor = match.index + match[0].length;
        if (raw[cursor] === "\r") cursor++;
        if (raw[cursor] === "\n") cursor++;
      }
      open = undefined;
    }
  }
  if (open?.card && isProactivePayload(raw.slice(open.body), streaming)) {
    return (kept + raw.slice(cursor, open.start)).trimEnd();
  }
  if (!cursor) return raw;
  return raw.slice(cursor).trim() ? kept + raw.slice(cursor) : kept.trimEnd();
}

export function stripAgentDirectives(raw: string, streaming = false): string {
  if (!raw) return raw;
  let source = stripProactiveHints(raw, streaming);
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

const A2UI_BLOCK_RE = /```[ \t]*(?:a2ui|keyline-a2ui|keyline-tool|a2ui-tool)[ \t]*\r?\n([\s\S]*?)```/gi;
const KEYLINE_CARD_BLOCK_RE = /```[ \t]*(?:keyline-card|keyline-snippet)[ \t]*\r?\n([\s\S]*?)```/gi;

export interface ResolvedExternalToolEmbed {
  title?: string;
  subtitle?: string;
  fallbackMarkdown?: string;
  input?: Record<string, unknown>;
}

export interface ExternalInlineRenderOptions {
  resolveToolEmbed?: (embedId: string) => ResolvedExternalToolEmbed | undefined;
}

function summarizeToolEmbedToMarkdown(
  spec: A2UIToolEmbedSpec,
  options?: ExternalInlineRenderOptions,
): string {
  const resolved = spec.embedId && options?.resolveToolEmbed
    ? options.resolveToolEmbed(spec.embedId)
    : undefined;
  if (resolved?.fallbackMarkdown?.trim()) {
    return resolved.fallbackMarkdown.trim();
  }
  const title = (spec.title ?? resolved?.title ?? "").trim();
  const subtitle = (spec.subtitle ?? resolved?.subtitle ?? "").trim();
  const input = spec.input ?? resolved?.input;
  const toolKey = spec.toolId.trim().toLowerCase();

  if (input) {
    if (toolKey === "keyline.json-viewer" || toolKey === "json-viewer") {
      let jsonText = typeof input.text === "string" ? input.text.trim() : "";
      if (!jsonText && input.data !== undefined) {
        try { jsonText = JSON.stringify(input.data, null, 2); } catch { /* ignore */ }
      } else if (!jsonText && input.json !== undefined) {
        try { jsonText = JSON.stringify(input.json, null, 2); } catch { /* ignore */ }
      } else if (jsonText) {
        try { jsonText = JSON.stringify(JSON.parse(jsonText), null, 2); } catch { /* keep raw */ }
      }
      if (jsonText) {
        const clipped = jsonText.length > 3_800 ? `${jsonText.slice(0, 3_800)}\n// …已截断` : jsonText;
        const head = title ? `**${title}**${subtitle ? `（${subtitle}）` : ""}\n` : "";
        return `${head}\`\`\`json\n${clipped}\n\`\`\``;
      }
    } else if (toolKey === "keyline.qr-code" || toolKey === "qr-code") {
      const qrText = typeof input.text === "string" ? input.text.trim() : "";
      if (qrText) {
        return `${title ? `**${title}**\n` : ""}> 二维码内容：${qrText}`;
      }
    } else if (toolKey === "keyline.color-picker" || toolKey === "color-picker") {
      const color = typeof input.color === "string" ? input.color.trim() : "";
      if (color) {
        return `**${title || "色值"}**：\`${color}\`${subtitle ? `（${subtitle}）` : ""}`;
      }
    } else if (toolKey === "keyline.calc-converter" || toolKey === "calc-converter") {
      const expr = typeof input.expression === "string" ? input.expression.trim() : "";
      if (expr) {
        return `**${title || "计算表达式"}**：\`${expr}\`${subtitle ? `（${subtitle}）` : ""}`;
      }
    }
  }

  const parts: string[] = [];
  if (title) parts.push(`**${title}**`);
  else parts.push(`**${spec.toolId}**`);
  if (subtitle) parts.push(`（${subtitle}）`);
  if (spec.summary) parts.push(`：${spec.summary}`);
  return parts.join("");
}

function formatMarkdownCodeFence(code: string, language?: string): string {
  const normalizedLang = normalizeCodeLanguage(language);
  const langTag = normalizedLang !== "plain" ? normalizedLang : "";
  const display = shouldAutoFormatCode(code, normalizedLang)
    ? (formatCode(code, normalizedLang) ?? code)
    : code;
  const maxBackticks = Math.max(2, ...(display.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(maxBackticks + 1);
  return `${fence}${langTag}\n${display.trimEnd()}\n${fence}`;
}

function summarizeA2UISurfaceToMarkdown(
  surface: A2UISurfaceState,
  options?: ExternalInlineRenderOptions,
): string {
  const lines: string[] = [];
  const nextStepLabels: string[] = [];
  const dm = surface.dataModel;

  const visit = (nodeId: string, visited: Set<string>, scopePath?: string) => {
    const visitKey = `${nodeId}@${scopePath ?? ""}`;
    if (visited.has(visitKey) || visited.size > 40) return;
    const comp: A2UIComponent | undefined = surface.components[nodeId];
    if (!comp) return;
    if (comp.visible !== undefined && !resolveA2UIValue<boolean>(comp.visible, dm, scopePath)) return;
    const nextVisited = new Set(visited);
    nextVisited.add(visitKey);

    switch (comp.type) {
      case "Column":
      case "Grid":
        for (const child of resolveA2UIChildren(comp.children, dm, scopePath)) {
          visit(child.componentId, nextVisited, child.scopePath);
        }
        break;
      case "Drawer": {
        if (!resolveA2UIValue<boolean>(comp.open, dm, scopePath)) break;
        const title = (coerceA2UIText(resolveA2UIValue(comp.title, dm, scopePath)) ?? "").trim();
        if (title) lines.push(`**${title}**`);
        for (const child of resolveA2UIChildren(comp.children, dm, scopePath)) {
          visit(child.componentId, nextVisited, child.scopePath);
        }
        break;
      }
      case "Row": {
        const inlineParts: string[] = [];
        const restChildren: Array<{ componentId: string; scopePath?: string }> = [];
        for (const childRef of resolveA2UIChildren(comp.children, dm, scopePath)) {
          const child = surface.components[childRef.componentId];
          if (child?.type === "Text") {
            const t = (coerceA2UIText(resolveA2UIValue(child.text, dm, childRef.scopePath)) ?? "").trim();
            if (t) inlineParts.push(t);
          } else if (child?.type === "Badge") {
            const b = coerceA2UIBadge(
              resolveA2UIValue(child.label, dm, childRef.scopePath),
              resolveA2UIValue(child.tone, dm, childRef.scopePath),
            ).label ?? "";
            if (b) inlineParts.push(`[${b}]`);
          } else {
            restChildren.push(childRef);
          }
        }
        if (inlineParts.length > 0) lines.push(`**${inlineParts.join(" · ")}**`);
        for (const childRef of restChildren) visit(childRef.componentId, nextVisited, childRef.scopePath);
        break;
      }
      case "Card": {
        const title = (coerceA2UIText(resolveA2UIValue(comp.title, dm, scopePath)) ?? "").trim();
        const badge = coerceA2UIBadge(
          resolveA2UIValue(comp.badge, dm, scopePath),
          resolveA2UIValue(comp.badgeTone, dm, scopePath),
        ).label ?? "";
        const sub = (coerceA2UIText(resolveA2UIValue(comp.subtitle, dm, scopePath)) ?? "").trim();
        if (title || badge) {
          lines.push(`**${[title, badge ? `[${badge}]` : ""].filter(Boolean).join(" ")}**`);
        }
        if (sub) lines.push(sub);
        for (const child of resolveA2UIChildren(comp.children, dm, scopePath)) {
          visit(child.componentId, nextVisited, child.scopePath);
        }
        break;
      }
      case "Collapsible": {
        const title = (coerceA2UIText(resolveA2UIValue(comp.title, dm, scopePath)) ?? "").trim();
        const badge = coerceA2UIBadge(
          resolveA2UIValue(comp.badge, dm, scopePath),
          resolveA2UIValue(comp.badgeTone, dm, scopePath),
        ).label ?? "";
        const content = (coerceA2UIText(resolveA2UIValue(comp.content, dm, scopePath)) ?? "").trim();
        const rawCode = comp.code !== undefined ? resolveA2UIValue<unknown>(comp.code, dm, scopePath) : undefined;
        const code = rawCode === undefined || rawCode === null
          ? ""
          : typeof rawCode === "string"
            ? rawCode.trim()
            : typeof rawCode === "object"
              ? JSON.stringify(rawCode, null, 2)
              : String(rawCode).trim();
        if (title) {
          lines.push(`**${title}${badge ? `（${badge}）` : ""}**`);
        }
        if (content) {
          const explicitLang = comp.language && normalizeCodeLanguage(comp.language) !== "plain"
            ? comp.language
            : undefined;
          const hasFences = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})/.test(content);
          if (!code && explicitLang && !hasFences) {
            lines.push(formatMarkdownCodeFence(content, explicitLang));
          } else if (!code) {
            const detected = detectUnfencedCodeBlock(content, title);
            lines.push(detected ? formatMarkdownCodeFence(detected.code, detected.language) : content);
          } else {
            lines.push(content);
          }
        }
        if (code) {
          lines.push(formatMarkdownCodeFence(code, comp.language));
        }
        for (const child of resolveA2UIChildren(comp.children, dm, scopePath)) {
          visit(child.componentId, nextVisited, child.scopePath);
        }
        break;
      }
      case "CodeBlock": {
        const title = (coerceA2UIText(resolveA2UIValue(comp.title, dm, scopePath)) ?? "").trim();
        const rawCode = resolveA2UIValue<unknown>(comp.code, dm, scopePath);
        const code = typeof rawCode === "string"
          ? rawCode.trim()
          : rawCode && typeof rawCode === "object"
            ? JSON.stringify(rawCode, null, 2)
            : String(rawCode ?? "").trim();
        if (title) lines.push(`**${title}**`);
        if (code) lines.push(formatMarkdownCodeFence(code, comp.language));
        break;
      }
      case "Text": {
        const t = (coerceA2UIText(resolveA2UIValue(comp.text, dm, scopePath)) ?? "").trim();
        if (t) lines.push(t);
        break;
      }
      case "Callout": {
        const title = (coerceA2UIText(resolveA2UIValue(comp.title, dm, scopePath)) ?? "").trim();
        const msg = (coerceA2UIText(resolveA2UIValue(comp.message, dm, scopePath)) ?? "").trim();
        if (title || msg) lines.push(`> ${title ? `**${title}**：` : ""}${msg}`);
        break;
      }
      case "KeyValue": {
        const title = (coerceA2UIText(resolveA2UIValue(comp.title, dm, scopePath)) ?? "").trim();
        const subtitle = (coerceA2UIText(resolveA2UIValue(comp.subtitle, dm, scopePath)) ?? "").trim();
        if (title) {
          lines.push(`**${title}**${subtitle ? `（${subtitle}）` : ""}`);
        } else if (subtitle) {
          lines.push(subtitle);
        }
        const rawItems = resolveA2UIValue<A2UIKeyValueItem[]>(comp.items, dm, scopePath);
        const items = Array.isArray(rawItems) ? rawItems : [];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const label = (coerceA2UIText(item.label) ?? "").trim();
          const value = (coerceA2UIText(item.value) ?? "").trim();
          const trendText = (coerceA2UIText(item.trend) ?? "").trim();
          const noteText = (coerceA2UIText(item.note) ?? "").trim();
          const trend = trendText ? ` ${trendText}` : "";
          const note = noteText ? `（${noteText}）` : "";
          if (label || value) {
            lines.push(`- **${label}**：${value}${trend}${note}`);
          }
        }
        break;
      }
      case "Timeline": {
        const rawItems = resolveA2UIValue<A2UITimelineItem[]>(comp.items, dm, scopePath);
        const items = Array.isArray(rawItems) ? rawItems : [];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const title = (coerceA2UIText(item.title) ?? "").trim();
          const tail = [coerceA2UIText(item.time)?.trim(), coerceA2UIText(item.detail)?.trim()].filter(Boolean).join(" · ");
          if (title || tail) {
            lines.push(`- ${title}${tail ? `：${tail}` : ""}`);
          }
        }
        break;
      }
      case "Table": {
        const rawRows = resolveA2UIValue<Record<string, unknown>[]>(comp.rows, dm, scopePath);
        const rows = Array.isArray(rawRows) ? rawRows : [];
        const rawCols = resolveA2UIValue(comp.columns, dm, scopePath);
        const columns = Array.isArray(rawCols) ? rawCols : [];
        if (columns.length > 0 && rows.length > 0) {
          const cellText = (raw: unknown): string => (coerceA2UIText(raw) ?? "").replace(/\|/g, "\\|").trim();
          lines.push(`| ${columns.map((c) => coerceA2UIText(c.label) ?? c.key).join(" | ")} |`);
          lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
          for (const row of rows.slice(0, 20)) {
            if (!row || typeof row !== "object") continue;
            lines.push(`| ${columns.map((c) => cellText(row[c.key])).join(" | ")} |`);
          }
        }
        break;
      }
      case "Markdown": {
        const content = (coerceA2UIText(resolveA2UIValue(comp.content, dm, scopePath)) ?? "").trim();
        if (content) lines.push(content);
        break;
      }
      case "Button": {
        const label = (coerceA2UIText(resolveA2UIValue(comp.label, dm, scopePath)) ?? "").trim();
        const rawMenu = resolveA2UIValue<A2UIMenuItem[]>(comp.menu, dm, scopePath);
        if (Array.isArray(rawMenu) && rawMenu.length > 0) {
          for (const item of rawMenu) {
            const itemLabel = (coerceA2UIText(item?.label) ?? "").trim();
            if (itemLabel) nextStepLabels.push(itemLabel);
          }
          break;
        }
        const name = typeof comp.action?.name === "string" ? comp.action.name.trim().toLowerCase() : "";
        if (!name) break;
        if (name === "open_link" || name === "open_url" || name === "open") {
          const ctx = resolveActionContext(comp.action?.context, dm, scopePath);
          const href = isSafeA2UIHref(ctx.href ?? ctx.url);
          if (href && /^https?:\/\//i.test(href)) {
            lines.push(`- [${label || href}](${href})`);
          }
        } else if (!isCloseMatterA2UIAction(name) && label) {
          nextStepLabels.push(label);
        }
        break;
      }
      case "ToolEmbed": {
        const rendered = summarizeToolEmbedToMarkdown(
          {
            toolId: comp.toolId,
            ...(comp.embedId ? { embedId: comp.embedId } : {}),
            ...(comp.title !== undefined ? { title: coerceA2UIText(resolveA2UIValue(comp.title, dm, scopePath)) } : {}),
            ...(comp.subtitle !== undefined ? { subtitle: coerceA2UIText(resolveA2UIValue(comp.subtitle, dm, scopePath)) } : {}),
            ...(comp.projectId ? { projectId: comp.projectId } : {}),
            ...(comp.input ? { input: comp.input } : {}),
            ...(comp.summary ? { summary: comp.summary } : {}),
            ...(comp.height !== undefined ? { height: comp.height } : {}),
          },
          options,
        );
        if (rendered) lines.push(rendered);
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
    if (type === "proactive") continue;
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
export function renderInlineBlocksForExternalText(
  raw: string,
  options?: ExternalInlineRenderOptions,
): string {
  if (!raw) return raw;
  let text = stripAgentDirectives(raw);
  const lower = text.toLowerCase();
  const hasA2UI = lower.includes("```a2ui")
    || lower.includes("```keyline-a2ui")
    || lower.includes("```keyline-tool")
    || lower.includes("```a2ui-tool")
    || /```[ \t]*(?:a2ui|keyline-a2ui|keyline-tool|a2ui-tool)\b/i.test(text);
  const hasCard = lower.includes("keyline-card") || lower.includes("keyline-snippet");
  const hasDetails = lower.includes("<details");
  if (!hasA2UI && !hasCard && !hasDetails) return text;

  if (hasA2UI) {
    text = text.replace(A2UI_BLOCK_RE, (_full, body: string) => {
      const toolEmbed = parseInlineA2UIToolEmbed(body);
      if (toolEmbed) {
        const rendered = summarizeToolEmbedToMarkdown(toolEmbed, options);
        return rendered ? `\n${rendered}\n` : "";
      }
      const surface = parseInlineA2UIBlock(body, "ext");
      if (!surface) return "";
      const rendered = summarizeA2UISurfaceToMarkdown(surface, options);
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
