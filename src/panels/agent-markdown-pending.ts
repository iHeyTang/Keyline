import { tr } from "../shared/i18n.ts";

export type PendingInlineBlockKind = "a2ui" | "tool" | "card" | "visual";

function extractLeadingBlockType(source: string): string | undefined {
  const trimmed = source.trimStart();
  const body = trimmed.startsWith("[") ? trimmed.slice(1).trimStart() : trimmed;
  if (!body.startsWith("{")) return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let topLevelSlice = "";

  for (let i = 0; i < body.length && i < 256; i += 1) {
    const ch = body[i];
    if (inString) {
      if (depth === 1) topLevelSlice += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      if (depth === 1) topLevelSlice += ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      if (depth === 1) topLevelSlice += ch;
      continue;
    }
    if (ch === "}" || ch === "]") {
      if (depth === 1) topLevelSlice += ch;
      depth -= 1;
      if (depth <= 0) break;
      continue;
    }
    if (depth === 1) topLevelSlice += ch;
  }

  const match = topLevelSlice.match(/"type"\s*:\s*"([^"]+)"/i);
  return match?.[1]?.trim().toLowerCase();
}

/**
 * Returns a plain, non-technical status hint while an inline structured block
 * is still streaming in the chat transcript.
 */
export function pendingInlineBlockLabel(kind: PendingInlineBlockKind, source = ""): string {
  if (kind === "visual") return tr("正在生成图表…", "Generating chart…");
  if (kind === "tool") return tr("正在准备工具…", "Preparing tool…");

  const blockType = extractLeadingBlockType(source);
  if (kind === "a2ui") {
    if (blockType === "tool" || blockType === "toolwindow" || blockType === "toolembed") {
      return tr("正在准备工具…", "Preparing tool…");
    }
    if (blockType === "chart") return tr("正在生成图表…", "Generating chart…");
    if (blockType === "table") return tr("正在整理表格…", "Organizing table…");
    return tr("正在整理内容…", "Organizing content…");
  }

  // kind === "card" (keyline-card / keyline-snippet / keyline)
  if (blockType === "connector_qr") return tr("正在生成二维码…", "Generating QR code…");
  if (blockType === "table") return tr("正在整理表格…", "Organizing table…");
  if (blockType === "micro_tool") return tr("正在准备工具…", "Preparing tool…");
  return tr("正在整理内容…", "Organizing content…");
}
