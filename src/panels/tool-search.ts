import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";

export function filterTools(tools: readonly ToolRegistryRecord[], query: string): ToolRegistryRecord[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...tools];
  return tools.filter((tool) => {
    const keywords = [...(tool.keywords ?? []), ...(findBuiltinTool(tool.id)?.keywords ?? [])].join(" ");
    return `${tool.title} ${tool.slug} ${tool.description} ${tool.id} ${keywords}`.toLowerCase().includes(q);
  });
}
