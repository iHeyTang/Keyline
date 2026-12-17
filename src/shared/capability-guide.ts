import { tr } from "./i18n.ts";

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
    get label() {
      return tr("你主动触发", "Triggered by You");
    },
    get hint() {
      return tr("需要时随手调出，立即拿到结果", "Summon on demand for instant results");
    },
  },
  {
    id: "automatic",
    get label() {
      return tr("自动推进 · 长期生效", "Automatic · Always Active");
    },
    get hint() {
      return tr("配好一次，后台自动跑或让伙伴长期遵守", "Set up once to run in the background or guide Partners long-term");
    },
  },
];

export const CAPABILITY_GUIDE_ITEMS: readonly CapabilityGuideItem[] = [
  {
    id: "shortcut",
    group: "manual",
    get title() {
      return tr("快捷指令", "Quick Actions");
    },
    get tagline() {
      return tr("一键模板 · 调用 AI", "One-Click Template · Uses AI");
    },
    get summary() {
      return tr(
        "把常用 AI 提问存成一键模板；支持日常通用、限定飞书等指定应用，或归入项目工具箱。",
        "Save frequent AI prompts as one-click templates—general use, app-specific (such as Feishu), or in a project's toolbox.",
      );
    },
    get examples(): readonly CapabilityGuideExample[] {
      return [
        { scope: tr("日常通用", "Everyday"), label: tr("翻译并润色选中段落", "Translate and polish selected text") },
        { scope: tr("限定应用", "App-Specific"), label: tr("仅在飞书里显示「整理成会议纪要」", "Show \"Format as Meeting Notes\" only in Feishu") },
        { scope: tr("项目专属", "Project-Only"), label: tr("按本项目规范生成发版检查清单", "Generate a release checklist from project standards") },
      ];
    },
    get entryItems(): readonly (readonly CapabilityGuideEntrySegment[])[] {
      return [
        [{ text: tr("对话输入 ", "In chat, type ") }, { text: "/", code: true }],
        [{ text: tr("右键 / 截屏 / 浮窗闪派", "Right-click / Screenshot / Launcher Quick Dispatch") }],
      ];
    },
    get actionLabel() {
      return tr("打开快捷指令", "Open Quick Actions");
    },
    get shortActionLabel() {
      return tr("打开", "Open");
    },
  },
  {
    id: "micro_tool",
    group: "manual",
    get title() {
      return tr("小工具", "Micro-Tools");
    },
    get tagline() {
      return tr("纯本地运行 · 零 AI 额度", "Runs Locally · Zero AI Quota");
    },
    get summary() {
      return tr(
        "离线秒开的本地小工具，不消耗 AI 额度；支持日常通用、单项目专属和多项目复用。",
        "Instant offline local micro-tools using zero AI quota—available globally, per-project, or shared across projects.",
      );
    },
    get examples(): readonly CapabilityGuideExample[] {
      return [
        { scope: tr("日常通用", "Everyday"), label: tr("JSON 格式化 / 剪贴板历史", "JSON Formatter / Clipboard History") },
        { scope: tr("单项目专属", "Single-Project"), label: tr("业务项目的发布前检查面板", "Pre-release checklist panel for a project") },
        { scope: tr("多项目复用", "Multi-Project"), label: tr("Git 分支管理看板（各项目数据独立）", "Git branch board (isolated data per project)") },
      ];
    },
    get entryItems(): readonly (readonly CapabilityGuideEntrySegment[])[] {
      return [
        [{ text: tr("工具台", "Tools Hub") }],
        [{ text: tr("项目工具箱", "Project Toolbox") }],
        [{ text: tr("浮窗自动命中", "Launcher Auto-Match") }],
        [{ text: tr("置顶小窗", "Pinned Mini-Window") }],
      ];
    },
    get actionLabel() {
      return tr("打开小工具", "Open Micro-Tools");
    },
    get shortActionLabel() {
      return tr("打开", "Open");
    },
  },
  {
    id: "automation",
    group: "automatic",
    get title() {
      return tr("自动化", "Automations");
    },
    get tagline() {
      return tr("定时 / 监听触发 · 后台自动跑", "Scheduled / Watch Triggers · Runs in Background");
    },
    get summary() {
      return tr(
        "到点巡检、监控网页或监听目录新文件自动触发；支持先用小工具预筛，有变化再交给伙伴。",
        "Auto-trigger on schedules, web changes, or new files in a folder; optionally pre-filter with a Micro-Tool before handing off to a Partner.",
      );
    },
    get examples(): readonly CapabilityGuideExample[] {
      return [
        { scope: tr("定时巡检", "Scheduled"), label: tr("工作日 9:00 汇总昨日动态", "Summarize yesterday's updates on weekdays at 9:00") },
        { scope: tr("文件监听", "File Watch"), label: tr("下载目录新 PDF 发票自动归档提取", "Auto-archive and extract new PDF invoices in Downloads") },
        { scope: tr("网页监控", "Web Monitor"), label: tr("监控竞品官网更新并推送提醒", "Monitor competitor sites for updates and send alerts") },
      ];
    },
    get entryItems(): readonly (readonly CapabilityGuideEntrySegment[])[] {
      return [
        [{ text: tr("每日 / 每周定时", "Daily / Weekly Schedule") }],
        [{ text: tr("文件夹新文件", "New Folder Files") }],
        [{ text: tr("网页变化监控", "Web Change Monitor") }],
      ];
    },
    get actionLabel() {
      return tr("打开自动化", "Open Automations");
    },
    get shortActionLabel() {
      return tr("打开", "Open");
    },
  },
  {
    id: "skill",
    group: "automatic",
    get title() {
      return tr("技能", "Skills");
    },
    titleBadge: "SKILL",
    get tagline() {
      return tr("长期方法论 · 教给伙伴", "Long-Term Playbooks · Teach Your Partners");
    },
    get summary() {
      return tr(
        "装给伙伴的专家手册、输出规范与配套脚本；不是单次提问，而是跨任务长期记住并自动遵守。",
        "Expert playbooks, output standards, and scripts installed for Partners—remembered and applied automatically across tasks.",
      );
    },
    get examples(): readonly CapabilityGuideExample[] {
      return [
        { scope: tr("协作规范", "Collaboration"), label: tr("飞书协作与文档输出规范", "Feishu collaboration & document formatting standards") },
        { scope: tr("绘制标准", "Diagramming"), label: tr("图表与 Mermaid 绘制规范", "Chart & Mermaid diagram guidelines") },
        { scope: tr("研发手册", "Engineering"), label: tr("团队代码评审手册与脚本", "Team code review playbook & scripts") },
      ];
    },
    get entryItems(): readonly (readonly CapabilityGuideEntrySegment[])[] {
      return [
        [{ text: tr("伙伴按需自动加载", "Auto-loaded by Partners as needed") }],
        [{ text: tr("对话用 ", "Mention ") }, { text: tr("$技能名", "$skill-name"), code: true }, { text: tr(" 显式点名", " explicitly in chat") }],
      ];
    },
    get actionLabel() {
      return tr("管理技能", "Manage Skills");
    },
    get shortActionLabel() {
      return tr("管理", "Manage");
    },
  },
];

export function getCapabilityGuideGroups(): CapabilityGuideGroup[] {
  return CAPABILITY_GUIDE_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    hint: group.hint,
  }));
}

export function getCapabilityGuideItems(): CapabilityGuideItem[] {
  return CAPABILITY_GUIDE_ITEMS.map((item) => ({
    id: item.id,
    group: item.group,
    title: item.title,
    ...(item.titleBadge ? { titleBadge: item.titleBadge } : {}),
    tagline: item.tagline,
    summary: item.summary,
    examples: item.examples,
    entryItems: item.entryItems,
    actionLabel: item.actionLabel,
    shortActionLabel: item.shortActionLabel,
  }));
}

export function getCapabilityGuideItem(id: CapabilitySurfaceId): CapabilityGuideItem {
  const items = getCapabilityGuideItems();
  return items.find((item) => item.id === id) ?? items[0]!;
}
