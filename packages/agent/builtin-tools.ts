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

/**
 * Core built-in A2UI micro-tools shipped directly with Keyline.
 * Only system-resident Clipboard History remains built-in; standalone utility tools
 * (JSON Viewer, Text Diff, Calc Converter, QR Code, Color Picker, Quick Files,
 * Image Compressor) are distributed as official `.ktool` / `.kplugin` packages in the Marketplace.
 */
export const BUILTIN_A2UI_TOOLS: readonly BuiltinA2UIToolDefinition[] = [
  {
    id: "keyline.clipboard-history",
    slug: "clipboard-history",
    title: "剪贴板历史",
    description: "浏览、搜索、预览并一键回填本机复制过的文本与图片记录（0 Token）。",
    keywords: ["剪贴板", "剪切板", "复制历史", "clipboard", "paste", "history"],
    triggers: ["clipboard"],
    icon: "clipboard",
    defaultWindowSize: { width: 880, height: 600 },
    permissions: ["clipboard:read", "clipboard:write"],
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", title: "搜索关键词", description: "按文本内容筛选历史记录" },
      },
    },
  },
];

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
  const startedAt = Date.now();
  const def = findBuiltinTool(idOrSlug);
  if (!def) {
    throw new Error(`未找到内置工具：${idOrSlug}（其他官方效率工具请从模板广场安装对应的 .ktool / .kplugin）`);
  }

  if (def.id === "keyline.clipboard-history") {
    return {
      output: {
        notice: "剪贴板历史为桌面交互面板工具，请在 Keyline 桌面界面打开查看。",
      },
      artifacts: [],
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  throw new Error(`内置工具「${def.title}」暂不支持无界面运行。`);
}
