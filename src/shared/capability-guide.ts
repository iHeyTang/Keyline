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
    tag: "一键提问 · AI",
    oneLiner: "把常用的 AI 提问存成一键模板；日常通用的放全局，项目专用的放项目工具箱。",
    whenToUse: "日常翻译、润色、查报错放「日常通用」，还可限定只在飞书、浏览器等指定软件里出现；只服务单个项目的指令归入对应项目的「工具箱」。",
    triggerHint: "对话输入 `/`（项目内优先项目指令） · 右键 / 截屏 / 浮窗闪派",
    examples: ["日常：翻译并润色选中段落", "限定应用：仅在飞书里显示「整理成会议纪要」", "项目：按本项目规范生成发版检查清单"],
    actionLabel: "打开快捷指令",
  },
  {
    id: "micro_tool",
    title: "微工具",
    tag: "纯本地 · 秒开",
    oneLiner: "离线就能秒开的本地小工具，不消耗 AI 额度；支持日常通用、单项目专属和所有项目复用。",
    whenToUse: "跨场景的 JSON/二维码/剪贴板放「日常通用」；只服务单个项目的专属工具放该项目「工具箱」；需要多个项目共同使用但各自独立存数据的工具（如分支管理看板）可设为「所有项目复用」。",
    triggerHint: "工具台 · 项目工具箱 · 浮窗自动命中当前项目 · 独立置顶小窗",
    examples: ["日常：JSON 格式化 / 剪贴板历史", "单项目：某业务项目的专属发布检查", "多项目复用：通用 Git 分支管理看板（各项目数据独立）"],
    actionLabel: "打开微工具",
  },
  {
    id: "automation",
    title: "自动化",
    tag: "无人值守 · 自动跑",
    oneLiner: "按时间表自动推进任务，或监听本地文件夹有新文件即触发。",
    whenToUse: "想在后台自动巡检、到点出简报、监控网页变化，或下载目录一进发票/PDF 就自动归档；支持先用本地微工具预筛，有变化再让伙伴处理。",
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
