import type { BuiltinToolSyncItem, MicroToolTriggerIntent } from "./protocol.ts";

export interface BuiltinA2UIToolDefinition {
  id: string;
  slug: string;
  title: string;
  description: string;
  keywords: string[];
  triggers?: MicroToolTriggerIntent[];
  icon: "clipboard" | "json" | "qr" | "diff" | "color" | "calc" | "image" | "files";
  defaultWindowSize: { width: number; height: number };
  permissions: string[];
  inputSchema: Record<string, unknown>;
}

export const BUILTIN_A2UI_TOOLS: readonly BuiltinA2UIToolDefinition[] = [];

export const BUILTIN_TOOL_SYNC_ITEMS: BuiltinToolSyncItem[] = BUILTIN_A2UI_TOOLS.map((tool) => ({
  id: tool.id,
  title: tool.title,
  description: tool.description,
  hasCustomView: true,
  keywords: [...tool.keywords],
  ...(tool.triggers ? { triggers: [...tool.triggers] } : {}),
  defaultWindowSize: { ...tool.defaultWindowSize },
  inputSchema: tool.inputSchema,
  permissions: [...tool.permissions],
  enabled: true,
}));

export function findBuiltinTool(idOrSlug: string): BuiltinA2UIToolDefinition | undefined {
  const key = idOrSlug.trim().toLowerCase();
  return BUILTIN_A2UI_TOOLS.find(
    (t) => t.id.toLowerCase() === key || t.slug.toLowerCase() === key,
  );
}

export interface HeadlessBuiltinRunResult {
  output: unknown;
  artifacts: { name: string; mimeType: string; text?: string; base64?: string }[];
  durationMs: number;
}

/**
 * Pure 0-Token headless execution for built-in tools (used by Agent MCP `keyline_run_tool`
 * and non-UI scheduled/automation pipelines).
 */
export function runBuiltinToolHeadless(
  idOrSlug: string,
  _input: Record<string, unknown>,
): HeadlessBuiltinRunResult {
  const def = findBuiltinTool(idOrSlug);
  if (!def) {
    throw new Error(`未找到内置工具：${idOrSlug}（其他官方效率工具请从模板广场安装对应的 .ktool / .kplugin）`);
  }

  throw new Error(`内置工具「${def.title}」暂不支持无界面运行。`);
}
