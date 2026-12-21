import { agentInternalLink } from "../panels/agent-links.ts";
import { cleanToolViewContext, type ToolViewContext } from "./tool-view-context.ts";

const TOOL_REFERENCE_LINE = /^\[(?:来源工具 · |Source tool · )(?:\\.|[^\[\]\\])+\]\(<(keyline:\/\/tool\/[^<>\s]+)>\)$/u;

export function formatToolTaskReference({
  toolId,
  toolTitle,
  context,
  isEnglish = false,
}: {
  toolId: string;
  toolTitle: string;
  context?: ToolViewContext;
  isEnglish?: boolean;
}): string {
  const title = (toolTitle.trim() || toolId).replace(/\s+/gu, " ").replace(/[\\[\]]/gu, "\\$&");
  const sourceLabel = isEnglish ? "Source tool" : "来源工具";
  const source = `[${sourceLabel} · ${title}](<keyline://tool/${encodeURIComponent(toolId)}>)`;
  const { selection, visibleText } = cleanToolViewContext(context);
  const quote = (label: string, text: string | undefined, limit: number) => {
    const content = text?.trim();
    if (!content) return "";
    const bounded = content.length > limit ? content.slice(0, limit) + "…" : content;
    const lines = bounded.replace(/\r\n?/gu, "\n").split("\n")
      .map((line) => "> " + line.replace(/[\\`*_\[\]<>()|]/gu, "\\$&"));
    return [label, ...lines].join("\n");
  };
  return [
    source,
    quote(isEnglish ? "Selection when asked" : "发问时选中的内容", selection, 800),
    quote(isEnglish ? "View when asked" : "发问时的界面内容", visibleText, 2_000),
  ].filter(Boolean).join("\n\n");
}

export function parseToolTaskReference(text: string): string | undefined {
  let toolId: string | undefined;
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fenceMarker) {
      const [marker, rest] = fenceMarker.slice(1);
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !rest.trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const match = TOOL_REFERENCE_LINE.exec(line);
    if (!match) continue;
    const target = agentInternalLink(match[1]);
    if (target?.kind === "tool" && target.id) toolId = target.id;
  }
  return toolId;
}
