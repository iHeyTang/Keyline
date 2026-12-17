import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type {
  AgentProfile,
  FulltextWikiHit,
  MatterDocument,
  MatterSummary,
  Organization,
  QuickAction,
  TaskProject,
  TaskSchedule,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { matchAgentMentionQuery } from "../../packages/agent/agent-mention.ts";
import {
  matchDocumentQuery,
  matchPlaybookQuery,
  playbookSlashLabel,
} from "../../packages/agent/composer-commands.ts";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import { toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import type { SettingsPageId } from "./PaperclipViews";
import { PartnerAvatar } from "./PartnerAvatar";
import { describeScheduleRule } from "../shared/schedule-helpers";
import { useThemeSettings } from "../shared/theme-runtime";

interface FulltextMessageHit {
  messageId: string;
  runId: string;
  channelId: string;
  agentId?: string;
  channelTitle: string;
  role: string;
  snippet: string;
  createdAt: number;
}

interface FulltextMemoryHit {
  scope: string;
  key: string;
  value: string;
  updatedAt: number;
}

interface FulltextDocumentHit {
  documentId: string;
  title: string;
  docKey: string;
  kind: string;
  rootTaskId?: string;
  snippet: string;
  updatedAt: number;
}

interface FulltextTaskHit {
  taskId: string;
  title: string;
  snippet: string;
  disposition: string;
  updatedAt: number;
}

interface FulltextSearchResult {
  messages: FulltextMessageHit[];
  memories: FulltextMemoryHit[];
  documents?: FulltextDocumentHit[];
  tasks?: FulltextTaskHit[];
  wiki?: FulltextWikiHit[];
}

export interface CommandPaletteActionItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  badge?: string;
  shortcut?: string;
  agent?: AgentProfile;
  keywords?: string[];
  onSelect: () => void;
}

export function CommandPaletteModal({
  open,
  onClose,
  organizations = [],
  activeOrgId,
  agents,
  projects = [],
  matters,
  documents,
  playbooks,
  schedules,
  tools = [],
  petOpen,
  onOpenBrowser,
  onSelectOrg,
  onOpenOrgSwitcher,
  onSelectAgent,
  onSelectProject,
  onSelectMatter,
  onSelectDocument,
  onRunPlaybook,
  onSelectSchedule,
  onSelectMessage,
  onSelectMemory,
  onRunTool,
  onNewTask,
  onNewProject,
  onNewPartner,
  onNewSchedule,
  onNewPlaybook,
  onNewMicroTool,
  onNavigate,
  onTogglePet,
  onOpenCheatsheet,
  onOpenQuickStart,
}: {
  open: boolean;
  onClose: () => void;
  organizations?: Organization[];
  activeOrgId?: string;
  agents: AgentProfile[];
  projects?: TaskProject[];
  matters: MatterSummary[];
  documents: MatterDocument[];
  playbooks: QuickAction[];
  schedules: TaskSchedule[];
  tools?: ToolRegistryRecord[];
  petOpen: boolean;
  onOpenBrowser?: () => void;
  onSelectOrg?: (orgId: string) => void;
  onOpenOrgSwitcher?: () => void;
  onSelectAgent: (agentId: string) => void;
  onSelectProject?: (projectId: string, opts?: { openWiki?: boolean; wikiPath?: string; wikiRootKey?: string }) => void;
  onSelectMatter: (taskId: string) => void;
  onSelectDocument: (doc: MatterDocument) => void;
  onRunPlaybook: (playbook: QuickAction) => void;
  onSelectSchedule: (schedule: TaskSchedule) => void;
  onSelectMessage?: (hit: { messageId: string; channelId: string; agentId?: string }) => void;
  onSelectMemory?: (hit: { scope: string; key: string }) => void;
  onRunTool?: (tool: ToolRegistryRecord) => void;
  onNewTask: () => void;
  onNewProject?: () => void;
  onNewPartner: () => void;
  onNewSchedule: () => void;
  onNewPlaybook: () => void;
  onNewMicroTool?: () => void;
  onNavigate: (section: "chat" | "inbox" | "tasks" | "tools" | "automations" | "marketplace" | "settings", settingsPage?: SettingsPageId) => void;
  onTogglePet: () => void;
  onOpenCheatsheet?: () => void;
  onOpenQuickStart?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [fulltext, setFulltext] = useState<FulltextSearchResult>({ messages: [], memories: [] });
  const [fulltextLoading, setFulltextLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const ime = useImeCompositionGuard();
  const caps = usePlatformCapabilities();
  const themeState = useThemeSettings();
  const isMac = caps.platform === "macos" || navigator.platform.toLowerCase().includes("mac");
  const modKey = isMac ? "⌘" : "Ctrl+";

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIdx(0);
    setFulltext({ messages: [], memories: [] });
    setFulltextLoading(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  const canFulltext = useMemo(() => {
    const clean = query.trim();
    return clean.length >= 2 || /[\u4e00-\u9fff]/.test(clean);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const clean = query.trim();
    if (!canFulltext) {
      setFulltext({ messages: [], memories: [] });
      setFulltextLoading(false);
      return;
    }
    let active = true;
    setFulltextLoading(true);
    const timer = window.setTimeout(() => {
      void invoke<FulltextSearchResult>("agent_workspace_rpc", {
        method: "workspace_fulltext_search",
        args: { query: clean, limit: 6 },
      })
        .then((res) => {
          if (active && res) {
            setFulltext({
              messages: Array.isArray(res.messages) ? res.messages : [],
              memories: Array.isArray(res.memories) ? res.memories : [],
              documents: Array.isArray(res.documents) ? res.documents : [],
              tasks: Array.isArray(res.tasks) ? res.tasks : [],
              wiki: Array.isArray(res.wiki) ? res.wiki : [],
            });
          }
        })
        .catch(() => {
          if (active) setFulltext({ messages: [], memories: [] });
        })
        .finally(() => {
          if (active) setFulltextLoading(false);
        });
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, query, canFulltext]);

  const items = useMemo<CommandPaletteActionItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: CommandPaletteActionItem[] = [];

    const quickCommands: CommandPaletteActionItem[] = [
      {
        id: "cmd:new-task",
        group: "快捷操作",
        title: "新建后台任务",
        subtitle: "交办给最合适的伙伴在后台自动推进",
        keywords: ["task", "renwu", "新建", "任务", "派发"],
        onSelect: onNewTask,
      },
      ...(onNewProject
        ? [{
            id: "cmd:new-project",
            group: "快捷操作",
            title: "新建项目空间",
            subtitle: "隔离业务目录、AGENTS.md 规范、Wiki 资料库与任务流",
            keywords: ["project", "xiangmu", "wiki", "agents", "新建项目", "项目", "空间"],
            onSelect: onNewProject,
          }]
        : []),
      {
        id: "cmd:new-partner",
        group: "快捷操作",
        title: "一句话新建伙伴",
        subtitle: "用自然语言自动装配人设、提示词与技能",
        keywords: ["partner", "agent", "huoban", "新建伙伴", "智能体"],
        onSelect: onNewPartner,
      },
      {
        id: "cmd:new-playbook",
        group: "快捷操作",
        title: "新建快捷指令（手动一键 · AI）",
        subtitle: "把常用提问存成 `/` 指令，在对话、右键与闪派里一键调用",
        keywords: ["playbook", "workflow", "slash", "流程", "指令", "模板", "快捷指令"],
        onSelect: onNewPlaybook,
      },
      ...(onNewMicroTool
        ? [{
            id: "cmd:new-micro-tool",
            group: "快捷操作",
            title: "新建小工具（纯本地 · 0 Token）",
            subtitle: "把固定规则加工做成离线小工具，零消耗秒出结果，人和伙伴都能用",
            keywords: ["micro", "tool", "vibe", "小工具", "工具", "脚本"],
            onSelect: onNewMicroTool,
          }]
        : []),
      {
        id: "cmd:new-schedule",
        group: "快捷操作",
        title: "新建自动化（定时 / 监听自动跑）",
        subtitle: "无人值守按周期执行或监听新文件，支持先过小工具预筛省流",
        keywords: ["schedule", "cron", "dingshi", "定时", "周期", "自动化"],
        onSelect: onNewSchedule,
      },
      {
        id: "cmd:inbox",
        group: "快捷操作",
        title: "打开任务 · 待我处理",
        subtitle: "集中处理待拍板审批、待验收交付与已看未处理事项",
        shortcut: `${modKey}1`,
        keywords: ["inbox", "shoujianxiang", "收件箱", "任务", "待我处理", "审批", "待办"],
        onSelect: () => onNavigate("inbox"),
      },
      {
        id: "cmd:tasks",
        group: "快捷操作",
        title: "打开任务工作台",
        subtitle: "查看推进中大盘、已搁置任务与项目视角",
        keywords: ["tasks", "renwu", "任务列表", "推进中", "已搁置", "搁置", "等待中"],
        onSelect: () => onNavigate("tasks"),
      },
      {
        id: "cmd:chat",
        group: "快捷操作",
        title: "切换到伙伴对话",
        subtitle: "与数字伙伴一对一沟通或管理伙伴配置",
        shortcut: `${modKey}2`,
        keywords: ["chat", "partner", "huoban", "对话", "伙伴"],
        onSelect: () => onNavigate("chat"),
      },
      {
        id: "cmd:tools",
        group: "快捷操作",
        title: "打开工具工作台",
        subtitle: "直接使用 0-Token A2UI 小工具、导入 .ktool 或管理自建工具",
        shortcut: `${modKey}3`,
        keywords: ["tool", "micro", "a2ui", "小工具", "工具", "剪贴板", "json", "二维码", "diff"],
        onSelect: () => onNavigate("tools"),
      },
      {
        id: "cmd:automations",
        group: "快捷操作",
        title: "打开自动化工作台",
        subtitle: "查看定时执行、文件夹与 GitHub 监听规则及自动拉起的任务",
        shortcut: `${modKey}4`,
        keywords: ["automation", "schedule", "watcher", "cron", "zidonghua", "自动化", "定时", "监听"],
        onSelect: () => onNavigate("automations"),
      },
      {
        id: "cmd:marketplace",
        group: "快捷操作",
        title: "打开模板广场与 Remix",
        subtitle: "浏览官方与社区模板、导入 .kpack 或一键打包分享伙伴与工具",
        shortcut: `${modKey}5`,
        keywords: ["marketplace", "market", "template", "remix", "kpack", "share", "广场", "模板", "分享"],
        onSelect: () => onNavigate("marketplace"),
      },
      ...(onOpenOrgSwitcher
        ? [{
            id: "cmd:org-switch",
            group: "快捷操作",
            title: "切换组织工作区",
            subtitle: organizations.length > 1 ? `当前共 ${organizations.length} 个组织` : "管理或新建组织工作区",
            shortcut: isMac ? "⌘⇧O" : "Ctrl+Shift+O",
            keywords: ["org", "workspace", "zuzhi", "组织", "空间", "切换"],
            onSelect: onOpenOrgSwitcher,
          }]
        : []),
      ...(caps.screenshotOverlay
        ? [{
            id: "cmd:screenshot",
            group: "快捷操作",
            title: "发起全局框选截屏",
            subtitle: "框选屏幕区域后直接悬浮提问或 OCR 提取",
            keywords: ["screenshot", "capture", "jietu", "截屏", "截图", "ocr"],
            onSelect: () => { void invoke("trigger_screenshot_capture").catch(() => {}); },
          }]
        : []),
      {
        id: "cmd:embedded-browser",
        group: "快捷操作",
        title: "打开内置浏览器",
        subtitle: "在对话流侧边栏中浏览网页，按任务与伙伴自动隔离页签",
        keywords: ["browser", "web", "tab", "浏览器", "内置浏览器", "网页", "页签", "接管"],
        onSelect: () => {
          if (onOpenBrowser) onOpenBrowser();
          else window.dispatchEvent(new CustomEvent("keyline:open-browser-tab", { detail: {} }));
        },
      },
      {
        id: "cmd:browser-settings",
        group: "快捷操作",
        title: "浏览器设置",
        subtitle: "统一配置默认搜索引擎、书签栏、常用网站、Chrome 导入与会话数据",
        keywords: ["browser", "chrome", "bookmark", "history", "search", "浏览器设置", "书签", "导入"],
        onSelect: () => onNavigate("settings", "browser"),
      },
      {
        id: "cmd:pet",
        group: "快捷操作",
        title: petOpen ? "隐藏桌面宠物" : "召唤桌面宠物",
        subtitle: "悬浮在桌面的常驻进度与快捷入口",
        keywords: ["pet", "mofli", "zhuochong", "桌宠"],
        onSelect: onTogglePet,
      },
      {
        id: "cmd:account",
        group: "快捷操作",
        title: "Keyline 账号与在线设备",
        subtitle: "登录或管理统一的 Keyline 云账号、在线同事工位与跨设备审批",
        keywords: ["account", "cloud", "login", "device", "zhanghao", "denglu", "账号", "登录", "官方云", "设备", "同事工位"],
        onSelect: () => onNavigate("settings", "account"),
      },
      {
        id: "cmd:runtimes",
        group: "快捷操作",
        title: "管理执行引擎（CLI / ACP）",
        subtitle: "安装、登录或检测 Codex、Claude Code、Gemini CLI 等外部引擎",
        keywords: ["runtime", "cli", "acp", "codex", "claude", "engine", "执行引擎", "引擎"],
        onSelect: () => onNavigate("settings", "runtimes"),
      },
      {
        id: "cmd:connections",
        group: "快捷操作",
        title: "管理外部连接（GitHub / 飞书 / 微信）",
        subtitle: "在软件层统一接入或切换 GitHub、飞书、微信、企微、钉钉等外部连接",
        keywords: ["connection", "connector", "github", "feishu", "wechat", "wecom", "dingtalk", "webhook", "外部连接", "渠道", "飞书", "微信"],
        onSelect: () => onNavigate("settings", "connections"),
      },
      {
        id: "cmd:appearance",
        group: "快捷操作",
        title: "外观与主题设置",
        subtitle: `当前：${themeState.activeTheme.name} · ${themeState.settings.appearanceMode === "system" ? "跟随系统" : themeState.settings.appearanceMode === "dark" ? "深色" : "浅色"}`,
        keywords: ["theme", "appearance", "color", "dark", "light", "zhuti", "waiguan", "主题", "外观", "配色", "自定义主题", "皮肤"],
        onSelect: () => onNavigate("settings", "appearance"),
      },
      {
        id: "cmd:appearance-system",
        group: "外观与主题",
        title: "外观模式：跟随系统",
        subtitle: "自动同步操作系统的浅色或深色外观",
        badge: themeState.settings.appearanceMode === "system" ? "当前" : undefined,
        keywords: ["theme", "appearance", "system", "auto", "外观", "跟随系统", "深浅色"],
        onSelect: () => { void themeState.setAppearanceMode("system"); },
      },
      {
        id: "cmd:appearance-light",
        group: "外观与主题",
        title: "外观模式：切换为浅色",
        subtitle: "强制所有 Keyline 窗口保持浅色外观",
        badge: themeState.settings.appearanceMode === "light" ? "当前" : undefined,
        keywords: ["theme", "appearance", "light", "day", "浅色", "亮色", "日间", "外观"],
        onSelect: () => { void themeState.setAppearanceMode("light"); },
      },
      {
        id: "cmd:appearance-dark",
        group: "外观与主题",
        title: "外观模式：切换为深色",
        subtitle: "强制所有 Keyline 窗口保持深色外观",
        badge: themeState.settings.appearanceMode === "dark" ? "当前" : undefined,
        keywords: ["theme", "appearance", "dark", "night", "深色", "暗黑", "夜间", "外观"],
        onSelect: () => { void themeState.setAppearanceMode("dark"); },
      },
      ...themeState.allThemes.map((t): CommandPaletteActionItem => ({
        id: `cmd:theme:${t.id}`,
        group: "外观与主题",
        title: `切换主题：${t.name}`,
        subtitle: t.description || (t.builtin ? "内置配色主题" : "自定义配色主题"),
        badge: themeState.settings.activeThemeId === t.id ? "使用中" : (t.tag || (t.builtin ? "内置" : "自定义")),
        keywords: ["theme", "zhuti", "主题", "配色", "皮肤", t.id, t.name, t.tag ?? ""],
        onSelect: () => { void themeState.setActiveThemeId(t.id); },
      })),
      {
        id: "cmd:notifications",
        group: "快捷操作",
        title: "配置通知与提醒",
        subtitle: "管理系统横幅通知开关与测试通知",
        keywords: ["notification", "tongzhi", "通知", "提醒"],
        onSelect: () => onNavigate("settings", "notifications"),
      },
      {
        id: "cmd:permissions",
        group: "快捷操作",
        title: "管理系统权限",
        subtitle: "统一查看麦克风、语音识别、屏幕录制、辅助功能、输入监控与通知授权",
        keywords: ["permission", "permissions", "privacy", "quanxian", "权限", "麦克风", "语音", "截屏", "辅助功能", "隐私"],
        onSelect: () => onNavigate("settings", "permissions"),
      },
      ...(onOpenCheatsheet
        ? [{
            id: "cmd:cheatsheet",
            group: "快捷操作",
            title: "使用指南 · 快捷键",
            subtitle: "查看全局热键、手势、对话指令与工作台快捷键",
            shortcut: `${modKey}/`,
            keywords: ["shortcut", "cheatsheet", "help", "kuaijiejian", "快捷键", "速查", "帮助", "手势", "指南"],
            onSelect: onOpenCheatsheet,
          }]
        : []),
      ...(onOpenQuickStart
        ? [{
            id: "cmd:quickstart",
            group: "快捷操作",
            title: "使用指南 · 快速上手",
            subtitle: "掌握浮窗闪派、框选截屏、右键随境与对话指令",
            keywords: ["quickstart", "onboarding", "guide", "tutorial", "shangshou", "新手", "引导", "指南", "教程"],
            onSelect: onOpenQuickStart,
          }]
        : []),
      {
        id: "cmd:open-launcher",
        group: "快捷操作",
        title: "唤出浮窗闪派",
        subtitle: "快速搜索本机应用/文件、零消耗速算或向伙伴快问",
        keywords: ["launcher", "flash", "shanpai", "浮窗", "闪派", "启动器"],
        onSelect: () => { void invoke("trigger_launcher_open").catch(() => {}); },
      },
      {
        id: "cmd:settings",
        group: "快捷操作",
        title: "打开系统设置",
        shortcut: `${modKey},`,
        keywords: ["settings", "shezhi", "设置", "引擎", "通知"],
        onSelect: () => onNavigate("settings", "runtimes"),
      },
    ];

    const matchesSimple = (text: string, sub = "", keywords: string[] = []) => {
      if (!q) return true;
      const hay = `${text} ${sub} ${keywords.join(" ")}`.toLowerCase();
      return hay.includes(q);
    };

    // 1. Playbooks
    const matchedPlaybooks = playbooks
      .filter((p) => p.kind === "agent_prompt")
      .map((p) => ({ p, rank: matchPlaybookQuery(p, q) }))
      .filter((item) => item.rank < Infinity)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, q ? 6 : 4);
    for (const { p } of matchedPlaybooks) {
      out.push({
        id: `pb:${p.id}`,
        group: "快捷指令",
        title: p.title,
        subtitle: p.description || p.promptTemplate?.slice(0, 64),
        badge: playbookSlashLabel(p),
        onSelect: () => onRunPlaybook(p),
      });
    }

    // 2. Partners
    const matchedAgents = agents
      .filter((a) => !a.archived)
      .map((a) => ({ a, rank: q ? matchAgentMentionQuery(a, q) : 0 }))
      .filter((item) => item.rank < Infinity)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, q ? 6 : 5);
    for (const { a } of matchedAgents) {
      out.push({
        id: `agent:${a.id}`,
        group: "伙伴",
        title: a.name,
        subtitle: a.roleTitle || a.description,
        agent: a,
        onSelect: () => onSelectAgent(a.id),
      });
    }

    // 3. Matters / Tasks
    const matchedMatters = matters
      .filter((m) => matchesSimple(m.task.title, m.task.text))
      .slice(0, q ? 6 : 4);
    for (const m of matchedMatters) {
      out.push({
        id: `matter:${m.task.id}`,
        group: "任务",
        title: m.task.title,
        subtitle: m.task.text.slice(0, 64),
        badge: m.matterPhase === "completed"
          ? "已完成"
          : m.matterPhase === "stopped"
            ? "已停止"
            : m.matterPhase === "cancelled"
              ? "已终止"
              : m.matterPhase === "needs_boss"
                ? "待确认"
                : (m.matterPhase === "running" || m.matterPhase === "planning" || m.matterPhase === "finalizing")
                  ? "进行中"
                  : undefined,
        onSelect: () => onSelectMatter(m.task.id),
      });
    }

    // 4. Documents
    const matchedDocs = documents
      .map((doc) => ({ doc, rank: matchDocumentQuery(doc, q) }))
      .filter((item) => item.rank < Infinity)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, q ? 5 : 3);
    for (const { doc } of matchedDocs) {
      out.push({
        id: `doc:${doc.id}`,
        group: "文档与计划",
        title: doc.title,
        subtitle: (doc.kind === "plan" ? "实施计划" : "交付文档"),
        badge: doc.kind === "plan" ? "计划" : "文档",
        onSelect: () => onSelectDocument(doc),
      });
    }

    // 5. Schedules
    const matchedSchedules = schedules
      .filter((s) => matchesSimple(s.title, s.text, [describeScheduleRule(s)]))
      .slice(0, q ? 4 : 2);
    for (const s of matchedSchedules) {
      out.push({
        id: `sched:${s.id}`,
        group: "定时任务",
        title: s.title,
        subtitle: describeScheduleRule(s),
        badge: s.enabled ? "已启用" : "已暂停",
        onSelect: () => onSelectSchedule(s),
      });
    }

    // 5.5 Builtin A2UI Tools & Custom 0-Token Micro-Tools
    const matchedTools = tools
      .filter((t) => t.enabled)
      .filter((t) => {
        const builtin = findBuiltinTool(t.id);
        return matchesSimple(t.title, t.description, [t.slug, t.id, ...(builtin?.keywords ?? [])]);
      })
      .slice(0, q ? 8 : 5);
    for (const tool of matchedTools) {
      out.push({
        id: `tool:${tool.id}`,
        group: "0-Token 小工具",
        title: tool.title,
        subtitle: tool.description || tool.slug,
        badge: tool.sourceKind === "builtin"
          ? "A2UI 内置"
          : toolSupportsA2UIPanel(tool)
            ? "A2UI"
            : tool.sourceKind === "agent_authored"
              ? "伙伴自产"
              : "小工具",
        onSelect: () => { onRunTool?.(tool); },
      });
    }

    // 5.6 Projects & Project Wikis
    if (onSelectProject && projects.length > 0) {
      const matchedProjects = projects
        .filter((p) => !p.archived)
        .filter((p) => matchesSimple(p.name, p.summary || p.description, [p.slug ?? "", "项目", "project", "wiki", "agents"]))
        .slice(0, q ? 6 : 4);
      for (const proj of matchedProjects) {
        out.push({
          id: `proj:${proj.id}`,
          group: "项目",
          title: proj.name,
          subtitle: proj.summary || proj.description || proj.defaultCwd || "进入项目任务盘面",
          badge: proj.activeMatterCount ? `${proj.activeMatterCount} 进行中` : "项目",
          onSelect: () => onSelectProject(proj.id),
        });
        if (q && (q.includes("wiki") || q.includes("agent") || q.includes("资料") || q.includes("规范") || proj.name.toLowerCase().includes(q))) {
          out.push({
            id: `proj-wiki:${proj.id}`,
            group: "项目",
            title: `${proj.name} · 资料库（AGENTS.md & Wiki）`,
            subtitle: "查看或编辑项目规范与文档型 Wiki",
            badge: "Wiki",
            onSelect: () => onSelectProject(proj.id, { openWiki: true, wikiPath: "AGENTS.md" }),
          });
        }
      }
    }

    // 5.7 Organizations (when switching between multiple orgs)
    if (organizations.length > 1 && onSelectOrg) {
      for (const org of organizations) {
        if (org.id === activeOrgId) continue;
        if (!matchesSimple(org.name, org.mission ?? "", ["组织", "org", "workspace", "切换"])) continue;
        out.push({
          id: `org:${org.id}`,
          group: "切换组织",
          title: `切换到「${org.name}」`,
          subtitle: org.mission || org.workspaceDir,
          badge: "组织",
          onSelect: () => onSelectOrg(org.id),
        });
      }
    }

    // 5.8 Fulltext History Messages, Tasks, Documents, Project Wiki & Memories (FTS5 Hybrid)
    if (canFulltext) {
      if (onSelectProject) {
        for (const hit of (fulltext.wiki ?? []).slice(0, 6)) {
          out.push({
            id: `ft-wiki:${hit.projectId}:${hit.relativePath}`,
            group: "全文命中 · 项目 Wiki",
            title: `${hit.title}`,
            subtitle: `${hit.projectName} · ${hit.relativePath}${hit.snippet ? ` — ${hit.snippet}` : ""}`,
            badge: hit.relativePath === "AGENTS.md" ? "AGENTS.md" : "Wiki",
            onSelect: () => onSelectProject(hit.projectId, {
              openWiki: true,
              wikiRootKey: hit.rootKey,
              wikiPath: hit.relativePath,
            }),
          });
        }
      }
      const seenTaskIds = new Set(matchedMatters.map((m) => m.task.id));
      for (const hit of (fulltext.tasks ?? []).slice(0, 5)) {
        if (seenTaskIds.has(hit.taskId)) continue;
        seenTaskIds.add(hit.taskId);
        out.push({
          id: `ft-task:${hit.taskId}`,
          group: "全文命中 · 任务",
          title: hit.title,
          subtitle: hit.snippet,
          onSelect: () => onSelectMatter(hit.taskId),
        });
      }
      const docsById = new Map(documents.map((d) => [d.id, d]));
      for (const hit of (fulltext.documents ?? []).slice(0, 5)) {
        const docObj = docsById.get(hit.documentId);
        if (!docObj && !hit.rootTaskId) continue;
        out.push({
          id: `ft-doc:${hit.documentId}`,
          group: "全文命中 · 文档",
          title: hit.title,
          subtitle: hit.snippet,
          badge: hit.kind.toUpperCase(),
          onSelect: () => {
            if (docObj) onSelectDocument(docObj);
            else if (hit.rootTaskId) onSelectMatter(hit.rootTaskId);
          },
        });
      }
      const agentsById = new Map(agents.map((a) => [a.id, a]));
      for (const hit of fulltext.messages.slice(0, 5)) {
        const hitAgent = hit.agentId ? agentsById.get(hit.agentId) : undefined;
        out.push({
          id: `msg:${hit.messageId}`,
          group: "历史对话",
          title: hit.snippet,
          subtitle: `${hitAgent?.name || hit.channelTitle || "对话"} · ${hit.role === "user" ? "我的消息" : "伙伴回复"}`,
          agent: hitAgent,
          onSelect: () => {
            onSelectMessage?.({ messageId: hit.messageId, channelId: hit.channelId, agentId: hit.agentId });
          },
        });
      }
      for (const mem of fulltext.memories.slice(0, 5)) {
        const scopeLabel = mem.scope === "global"
          ? "全局记忆"
          : mem.scope.startsWith("agent:")
            ? (agentsById.get(mem.scope.slice(6))?.name ?? "伙伴记忆")
            : mem.scope;
        out.push({
          id: `mem:${mem.scope}:${mem.key}`,
          group: "长期记忆",
          title: mem.value,
          subtitle: `${scopeLabel} · ${mem.key}`,
          badge: "记忆",
          onSelect: () => {
            onSelectMemory?.({ scope: mem.scope, key: mem.key });
          },
        });
      }
    }

    // 6. Quick Actions
    const matchedActions = quickCommands.filter((cmd) => matchesSimple(cmd.title, cmd.subtitle, cmd.keywords));
    if (q) {
      out.push(...matchedActions);
    } else {
      // Put quick actions at the very top when search input is empty for instant keyboard flow
      out.unshift(...matchedActions.slice(0, 7));
    }

    return out;
  }, [
    query,
    canFulltext,
    organizations,
    activeOrgId,
    isMac,
    modKey,
    caps.screenshotOverlay,
    agents,
    projects,
    matters,
    documents,
    playbooks,
    schedules,
    tools,
    fulltext,
    petOpen,
    onSelectOrg,
    onOpenOrgSwitcher,
    onSelectAgent,
    onSelectProject,
    onSelectMatter,
    onSelectDocument,
    onRunPlaybook,
    onSelectSchedule,
    onSelectMessage,
    onSelectMemory,
    onRunTool,
    onNewTask,
    onNewProject,
    onNewPartner,
    onNewSchedule,
    onNewPlaybook,
    onNewMicroTool,
    onNavigate,
    onTogglePet,
    themeState,
  ]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>('[data-palette-active="true"]');
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open]);

  if (!open) return null;

  const clampedIdx = items.length > 0 ? Math.min(activeIdx, items.length - 1) : 0;

  const executeItem = (item: CommandPaletteActionItem) => {
    onClose();
    item.onSelect();
  };

  let lastGroup = "";

  return (
    <div
      className="pp-cmd-palette-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pp-cmd-palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            if (items.length > 0) setActiveIdx((prev) => (prev + 1) % items.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (items.length > 0) setActiveIdx((prev) => (prev - 1 + items.length) % items.length);
          } else if (e.key === "Enter" && !ime.shouldIgnoreKeyDown(e)) {
            e.preventDefault();
            const chosen = items[clampedIdx];
            if (chosen) executeItem(chosen);
          }
        }}
      >
        <div className="pp-cmd-palette-input-wrap">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <circle cx="7.2" cy="7.2" r="4.6" />
            <path d="m10.8 10.8 2.8 2.8" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            className="pp-cmd-palette-input"
            value={query}
            placeholder="搜索伙伴、任务、扩展小工具、/流程、历史对话或记忆…"
            aria-label="全局搜索与命令"
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
          />
          <kbd className="pp-cmd-palette-esc">ESC</kbd>
        </div>

        <div ref={listRef} className="pp-cmd-palette-list" role="listbox">
          {fulltextLoading && (
            <div className="pp-cmd-palette-group" style={{ opacity: 0.72 }}>正在检索历史对话与长期记忆…</div>
          )}
          {items.length === 0 ? (
            <div className="pp-cmd-palette-empty">
              {fulltextLoading ? "正在检索…" : "未找到匹配结果，换个关键词试试。"}
            </div>
          ) : (
            items.map((item, idx) => {
              const showGroup = item.group !== lastGroup;
              lastGroup = item.group;
              const isActive = idx === clampedIdx;
              return (
                <div key={item.id}>
                  {showGroup && <div className="pp-cmd-palette-group">{item.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-palette-active={isActive ? "true" : undefined}
                    className="pp-cmd-palette-item"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => executeItem(item)}
                  >
                    {item.agent && (
                      <PartnerAvatar agent={item.agent} size="xs" fallbackLabel={item.agent.name.slice(0, 1)} />
                    )}
                    <div className="pp-cmd-palette-copy">
                      <span className="pp-cmd-palette-title">{item.title}</span>
                      {item.subtitle && (
                        <span className="pp-cmd-palette-sub">{item.subtitle}</span>
                      )}
                    </div>
                    {item.badge && <span className="pp-cmd-palette-badge">{item.badge}</span>}
                    {item.shortcut && <kbd className="pp-cmd-palette-kbd">{item.shortcut}</kbd>}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="pp-cmd-palette-footer">
          <span>↑↓ 选择</span>
          <span>↵ 执行</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
