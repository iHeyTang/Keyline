export type QuickActionScenario = "image" | "text" | "code" | "file" | "general";

export type QuickActionSurface = "context" | "screenshot" | "launcher";

export interface QuickActionScenarioMeta {
  id: QuickActionScenario;
  label: string;
  description: string;
}

export interface QuickActionRouteSpec {
  id: string;
  scenario: QuickActionScenario;
  label: string;
  description: string;
  surfaces: readonly QuickActionSurface[];
}

export interface QuickActionRoutingConfig {
  /** Org-level default agent for quick actions (auto-bound to first agent). */
  defaultAgentId?: string;
  /** Optional per-action override: actionId -> agentId. Empty/omitted inherits defaultAgentId. */
  actionAgents: Record<string, string>;
}

export const QUICK_ACTION_SCENARIOS: readonly QuickActionScenarioMeta[] = [
  { id: "image", label: "图片与截屏", description: "截屏浮条与随境面板的图片处理操作" },
  { id: "text", label: "文字处理", description: "随境面板选中文字与网页的快捷处理" },
  { id: "code", label: "代码与报错", description: "选中代码片段或报错堆栈时的诊断与优化" },
  { id: "file", label: "文件与文档", description: "拖入或选中文件时的摘要与分析" },
  { id: "general", label: "自由快答", description: "截屏浮条或闪派框中直接提问与追问" },
];

export const QUICK_ACTION_ROUTE_SPECS: readonly QuickActionRouteSpec[] = [
  // Image & Screenshot
  {
    id: "ocr_image",
    scenario: "image",
    label: "提取文字",
    description: "高精度识别截图或图片中的全部文字与排版",
    surfaces: ["screenshot", "context", "launcher"],
  },
  {
    id: "translate_image",
    scenario: "image",
    label: "翻译图文",
    description: "识别图中文字并默认翻译为自然流畅的中文",
    surfaces: ["screenshot", "context", "launcher"],
  },
  {
    id: "explain_image",
    scenario: "image",
    label: "解释界面",
    description: "解读截图中的界面、图表、代码或报错弹窗",
    surfaces: ["screenshot", "context", "launcher"],
  },
  // Text
  {
    id: "translate",
    scenario: "text",
    label: "译为中文",
    description: "自动识别语种并默认译为简体中文",
    surfaces: ["context"],
  },
  {
    id: "polish",
    scenario: "text",
    label: "润色表达",
    description: "保留原意并提升流畅度与专业质感",
    surfaces: ["context"],
  },
  {
    id: "summarize",
    scenario: "text",
    label: "提炼要点",
    description: "快速提炼核心结论与行动项",
    surfaces: ["context"],
  },
  {
    id: "draft_reply",
    scenario: "text",
    label: "拟定回复",
    description: "结合上下文草拟自然得体的简短回复",
    surfaces: ["context"],
  },
  // Code & Errors
  {
    id: "explain_error",
    scenario: "code",
    label: "排查原因",
    description: "定位代码或报错根因并给出最短修复路径",
    surfaces: ["context", "launcher"],
  },
  {
    id: "improve_code",
    scenario: "code",
    label: "优化建议",
    description: "指出关键可改进点并给出精简代码片段",
    surfaces: ["context"],
  },
  // Files
  {
    id: "summarize_file",
    scenario: "file",
    label: "总结文件",
    description: "提炼文档或代码文件的核心内容与结论",
    surfaces: ["context", "launcher"],
  },
  // Freeform Quick Peek
  {
    id: "quick_peek",
    scenario: "general",
    label: "原地快答",
    description: "在截屏浮条或闪派框直接自由提问与多轮追问",
    surfaces: ["screenshot", "launcher"],
  },
];

const SAFE_ACTION_KEY = /^[a-zA-Z0-9:_-]{1,64}$/;

export function normalizeQuickActionRouting(raw: unknown): QuickActionRoutingConfig {
  if (!raw || typeof raw !== "object") {
    return { actionAgents: {} };
  }
  const obj = raw as Record<string, unknown>;
  const defaultAgentId = typeof obj.defaultAgentId === "string" && obj.defaultAgentId.trim()
    ? obj.defaultAgentId.trim().slice(0, 64)
    : undefined;
  const actionAgents: Record<string, string> = {};
  if (obj.actionAgents && typeof obj.actionAgents === "object" && !Array.isArray(obj.actionAgents)) {
    for (const [key, val] of Object.entries(obj.actionAgents as Record<string, unknown>)) {
      const cleanKey = key.trim();
      const cleanVal = typeof val === "string" ? val.trim().slice(0, 64) : "";
      if (SAFE_ACTION_KEY.test(cleanKey) && cleanVal) {
        actionAgents[cleanKey] = cleanVal;
      }
    }
  }
  return {
    ...(defaultAgentId ? { defaultAgentId } : {}),
    actionAgents,
  };
}

export function formatSurfaceLabels(surfaces: readonly QuickActionSurface[]): string {
  const map: Record<QuickActionSurface, string> = {
    screenshot: "截屏浮条",
    context: "随境面板",
    launcher: "闪派框",
  };
  return surfaces.map((s) => map[s]).join(" · ");
}
