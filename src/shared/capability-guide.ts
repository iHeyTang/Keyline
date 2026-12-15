export type CapabilitySurfaceId = "shortcut" | "micro_tool" | "automation" | "skill";
export type CapabilityGroupId = "manual" | "automatic";

export interface CapabilityGuideExample {
  scope: string;
  label: string;
}

export interface CapabilityGuideEntrySegment {
  text: string;
  code?: boolean;
}

export interface CapabilityGuideGroup {
  id: CapabilityGroupId;
  label: string;
  hint: string;
}

export interface CapabilityGuideItem {
  id: CapabilitySurfaceId;
  group: CapabilityGroupId;
  title: string;
  titleBadge?: string;
  tagline: string;
  summary: string;
  examples: readonly CapabilityGuideExample[];
  entryItems: readonly (readonly CapabilityGuideEntrySegment[])[];
  actionLabel: string;
  shortActionLabel: string;
}

export const CAPABILITY_GUIDE_GROUPS: readonly CapabilityGuideGroup[] = [
  {
    id: "manual",
    label: "你主动触发",
    hint: "需要时随手调出，立即拿到结果",
  },
  {
    id: "automatic",
    label: "自动推进 · 长期生效",
    hint: "配好一次，后台自动跑或让伙伴长期遵守",
  },
];

export const CAPABILITY_GUIDE_ITEMS: readonly CapabilityGuideItem[] = [
  {
    id: "shortcut",
    group: "manual",
    title: "快捷指令",
    tagline: "一键模板 · 调用 AI",
    summary: "把常用 AI 提问存成一键模板；支持日常通用、限定飞书等指定应用，或归入项目工具箱。",
    examples: [
      { scope: "日常通用", label: "翻译并润色选中段落" },
      { scope: "限定应用", label: "仅在飞书里显示「整理成会议纪要」" },
      { scope: "项目专属", label: "按本项目规范生成发版检查清单" },
    ],
    entryItems: [
      [{ text: "对话输入 " }, { text: "/", code: true }],
      [{ text: "右键 / 截屏 / 浮窗闪派" }],
    ],
    actionLabel: "打开快捷指令",
    shortActionLabel: "打开",
  },
  {
    id: "micro_tool",
    group: "manual",
    title: "微工具",
    tagline: "纯本地运行 · 零 AI 额度",
    summary: "离线秒开的本地小工具，不消耗 AI 额度；支持日常通用、单项目专属和多项目复用。",
    examples: [
      { scope: "日常通用", label: "JSON 格式化 / 剪贴板历史" },
      { scope: "单项目专属", label: "业务项目的发布前检查面板" },
      { scope: "多项目复用", label: "Git 分支管理看板（各项目数据独立）" },
    ],
    entryItems: [
      [{ text: "工具台" }],
      [{ text: "项目工具箱" }],
      [{ text: "浮窗自动命中" }],
      [{ text: "置顶小窗" }],
    ],
    actionLabel: "打开微工具",
    shortActionLabel: "打开",
  },
  {
    id: "automation",
    group: "automatic",
    title: "自动化",
    tagline: "定时 / 监听触发 · 后台自动跑",
    summary: "到点巡检、监控网页或监听目录新文件自动触发；支持先用微工具预筛，有变化再交给伙伴。",
    examples: [
      { scope: "定时巡检", label: "工作日 9:00 汇总昨日动态" },
      { scope: "文件监听", label: "下载目录新 PDF 发票自动归档提取" },
      { scope: "网页监控", label: "监控竞品官网更新并推送提醒" },
    ],
    entryItems: [
      [{ text: "每日 / 每周定时" }],
      [{ text: "文件夹新文件" }],
      [{ text: "网页变化监控" }],
    ],
    actionLabel: "打开自动化",
    shortActionLabel: "打开",
  },
  {
    id: "skill",
    group: "automatic",
    title: "技能",
    titleBadge: "SKILL",
    tagline: "长期方法论 · 教给伙伴",
    summary: "装给伙伴的专家手册、输出规范与配套脚本；不是单次提问，而是跨任务长期记住并自动遵守。",
    examples: [
      { scope: "协作规范", label: "飞书协作与文档输出规范" },
      { scope: "绘制标准", label: "图表与 Mermaid 绘制规范" },
      { scope: "研发手册", label: "团队代码评审手册与脚本" },
    ],
    entryItems: [
      [{ text: "伙伴按需自动加载" }],
      [{ text: "对话用 " }, { text: "$技能名", code: true }, { text: " 显式点名" }],
    ],
    actionLabel: "管理技能",
    shortActionLabel: "管理",
  },
];

export function getCapabilityGuideItem(id: CapabilitySurfaceId): CapabilityGuideItem {
  return CAPABILITY_GUIDE_ITEMS.find((item) => item.id === id) ?? CAPABILITY_GUIDE_ITEMS[0]!;
}
