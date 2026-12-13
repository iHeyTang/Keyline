export type CapabilitySurfaceId = "shortcut" | "micro_tool" | "automation" | "skill";

export interface CapabilityGuideItem {
  id: CapabilitySurfaceId;
  title: string;
  tag: string;
  oneLiner: string;
  whenToUse: string;
  triggerHint: string;
  examples: readonly string[];
  actionLabel: string;
}

export const CAPABILITY_GUIDE_ITEMS: readonly CapabilityGuideItem[] = [
  {
    id: "shortcut",
    title: "快捷指令",
    tag: "手动一键 · AI",
    oneLiner: "把高频 AI 提问或固定提示词存成模板，支持全局通用与项目专属两层归属。",
    whenToUse: "日常通用的翻译、润色、查报错放全局；只服务单个项目（如按项目规范梳理需求、查发版清单）的指令归属到对应「项目 · 工具箱」。",
    triggerHint: "对话输入 `/`（项目内优先项目指令） · 右键 / 截屏 / 浮窗闪派",
    examples: ["全局：翻译并润色选中段落", "全局：提取报错根因与修复步骤", "项目：按 superun 规范生成需求分支清单"],
    actionLabel: "打开快捷指令",
  },
  {
    id: "micro_tool",
    title: "微工具",
    tag: "纯本地 · 0 Token",
    oneLiner: "确定性本地小工具与脚本，零模型消耗；区分全局日用工具与项目专属工具箱。",
    whenToUse: "跨场景通用的 JSON/二维码/剪贴板放全局工具台；绑定特定项目仓库与工作流的工具（如某项目分支管理）放进该项目「工具箱」，自动接入项目目录。",
    triggerHint: "全局工具台 · 项目工具箱 · 浮窗搜索 · 独立置顶小窗 · 伙伴按项目调用",
    examples: ["全局：JSON 格式化 / 剪贴板历史", "项目：superun 分支与需求管理看板", "项目：发版前自动检查工具"],
    actionLabel: "打开微工具",
  },
  {
    id: "automation",
    title: "自动化",
    tag: "无人值守 · 自动跑",
    oneLiner: "按时间表自动推进任务，或监听本地文件夹有新文件即触发。",
    whenToUse: "想在后台自动巡检、到点出简报、监控网页变化，或下载目录一进发票/PDF 就自动归档；支持先跑微工具预筛省流。",
    triggerHint: "每日/每周定时触发 · 文件夹新文件触发 · 网页变化监控",
    examples: ["工作日 9:00 汇总昨日动态", "下载目录新 PDF 发票自动提取", "监控竞品官网更新"],
    actionLabel: "打开自动化",
  },
  {
    id: "skill",
    title: "技能 (SKILL)",
    tag: "长期方法论 · 教伙伴",
    oneLiner: "装给伙伴的专家手册与参考规范，遇到同类任务自动按标准执行。",
    whenToUse: "不是单次提问，而是完整工作方法、输出规范与配套脚本，希望伙伴长期记住并在相关场景自动应用。",
    triggerHint: "伙伴按需自动加载 · 对话中用 `$技能名` 显式点名",
    examples: ["飞书协作规范", "图表与 Mermaid 绘制规范", "团队代码评审手册"],
    actionLabel: "管理技能",
  },
];

export function getCapabilityGuideItem(id: CapabilitySurfaceId): CapabilityGuideItem {
  return CAPABILITY_GUIDE_ITEMS.find((item) => item.id === id) ?? CAPABILITY_GUIDE_ITEMS[0]!;
}
