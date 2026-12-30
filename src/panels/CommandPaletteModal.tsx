import { useProviderUis } from "../plugins/provider-ui";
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
import type { ResolvedSidebarLayoutMode, SidebarLayoutMode } from "./sidebar-layout-mode";
import { useI18n } from "../shared/i18n";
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
  onOpenTeams,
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
  sidebarLayoutMode,
  resolvedSidebarLayoutMode,
  onSetSidebarLayoutMode,
  onToggleSidebarLayoutMode,
  onOpenCheatsheet,
  onOpenQuickStart,
  cloudSignedIn,
  cloudSessionExpired,
  onOpenCloudSignIn,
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
  onOpenTeams?: () => void;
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
  onNavigate: (section: "chat" | "inbox" | "tasks" | "tools" | "browser" | "automations" | "marketplace" | "settings", settingsPage?: SettingsPageId) => void;
  onTogglePet: () => void;
  sidebarLayoutMode?: SidebarLayoutMode;
  resolvedSidebarLayoutMode?: ResolvedSidebarLayoutMode;
  onSetSidebarLayoutMode?: (next: SidebarLayoutMode) => void;
  onToggleSidebarLayoutMode?: () => void;
  onOpenCheatsheet?: () => void;
  onOpenQuickStart?: () => void;
  cloudSignedIn?: boolean;
  cloudSessionExpired?: boolean;
  onOpenCloudSignIn?: () => void;
}) {
  const { tr, locale } = useI18n();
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

  const providers = useProviderUis();
  const items = useMemo<CommandPaletteActionItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: CommandPaletteActionItem[] = [];
    const quickCommandsGroup = tr("快捷操作", "Quick Commands");

    const quickCommands: CommandPaletteActionItem[] = [
      {
        id: "cmd:new-task",
        group: quickCommandsGroup,
        title: tr("新建后台任务", "New Background Task"),
        subtitle: tr("交办给伙伴在后台自动推进", "Assign to your Partner to run in the background"),
        keywords: ["task", "renwu", "新建", "任务", "派发"],
        onSelect: onNewTask,
      },
      ...(onNewProject
        ? [{
            id: "cmd:new-project",
            group: quickCommandsGroup,
            title: tr("新建项目", "New Project"),
            subtitle: tr("隔离业务目录、AGENTS.md 规范、Wiki 资料库与任务流", "Isolate working folder, AGENTS.md guidelines, Wiki, and task streams"),
            keywords: ["project", "xiangmu", "wiki", "agents", "workspace", "新建项目", "项目", "空间"],
            onSelect: onNewProject,
          }]
        : []),
      {
        id: "cmd:new-playbook",
        group: quickCommandsGroup,
        title: tr("新建快捷指令（手动一键 · AI）", "New Quick Action (One-Click · AI)"),
        subtitle: tr("把常用提问存成 `/` 指令，在对话、右键与闪派里一键调用", "Save frequent prompts as `/` commands for chat, Context Panel, and Quick Dispatch"),
        keywords: ["playbook", "workflow", "slash", "quick action", "流程", "指令", "模板", "快捷指令"],
        onSelect: onNewPlaybook,
      },
      ...(onNewMicroTool
        ? [{
            id: "cmd:new-micro-tool",
            group: quickCommandsGroup,
            title: tr("新建小工具（纯本地 · 0 Token）", "New Micro-Tool (Local · 0 Tokens)"),
            subtitle: tr("把固定规则加工做成离线小工具，零消耗秒出结果，人和伙伴都能用", "Turn deterministic workflows into offline Micro-Tools with zero token cost for you and Partners"),
            keywords: ["micro", "micro-tool", "tool", "vibe", "小工具", "工具", "脚本"],
            onSelect: onNewMicroTool,
          }]
        : []),
      {
        id: "cmd:new-schedule",
        group: quickCommandsGroup,
        title: tr("新建自动化（定时 / 监听自动跑）", "New Automation (Scheduled / Watcher)"),
        subtitle: tr("无人值守按周期执行或监听新文件，支持先过小工具预筛省流", "Run unattended on schedules or watch new files, with optional Micro-Tool pre-filtering"),
        keywords: ["schedule", "cron", "automation", "watcher", "dingshi", "定时", "周期", "自动化"],
        onSelect: onNewSchedule,
      },
      {
        id: "cmd:inbox",
        group: quickCommandsGroup,
        title: tr("打开任务 · 待我处理", "Open Tasks · Action Required"),
        subtitle: tr("集中处理待拍板审批、待验收交付与已看未处理事项", "Handle Needs Decision approvals, Pending Review deliverables, and unresolved matters"),
        shortcut: `${modKey}1`,
        keywords: ["inbox", "shoujianxiang", "needs decision", "pending review", "收件箱", "任务", "待我处理", "审批", "待办"],
        onSelect: () => onNavigate("inbox"),
      },
      {
        id: "cmd:tasks",
        group: quickCommandsGroup,
        title: tr("打开任务工作台", "Open Tasks Workspace"),
        subtitle: tr("查看推进中大盘、已搁置任务与项目视角", "View In Progress overview, paused tasks, and project views"),
        keywords: ["tasks", "matters", "renwu", "workspace", "任务列表", "推进中", "已搁置", "搁置", "等待中"],
        onSelect: () => onNavigate("tasks"),
      },
      ...(onSetSidebarLayoutMode
        ? [
            ...(sidebarLayoutMode !== "auto"
              ? [{
                  id: "cmd:sidebar-layout-auto",
                  group: quickCommandsGroup,
                  title: tr("侧边栏布局：自动（按窗口宽度适配）", "Sidebar Layout: Auto (Adaptive)"),
                  subtitle: tr("宽屏自动展开双侧栏，窄屏自动合并为单侧栏", "Use dual sidebars on wide windows and single sidebar on narrower windows"),
                  keywords: ["sidebar", "layout", "auto", "adaptive", "single", "dual", "侧边栏", "自动", "自适应", "单侧栏", "双侧栏", "布局"],
                  onSelect: () => onSetSidebarLayoutMode("auto"),
                }]
              : []),
            ...(sidebarLayoutMode !== "single"
              ? [{
                  id: "cmd:sidebar-layout-single",
                  group: quickCommandsGroup,
                  title: tr("侧边栏布局：固定单侧栏", "Sidebar Layout: Single Sidebar"),
                  subtitle: tr("空间与任务合并为一栏，为对话内容留出更宽空间", "Unify Spaces and Tasks into one sidebar for wider content area"),
                  keywords: ["sidebar", "layout", "single", "unified", "侧边栏", "单侧栏", "布局", "小屏"],
                  onSelect: () => onSetSidebarLayoutMode("single"),
                }]
              : []),
            ...(sidebarLayoutMode !== "dual"
              ? [{
                  id: "cmd:sidebar-layout-dual",
                  group: quickCommandsGroup,
                  title: tr("侧边栏布局：固定双侧栏", "Sidebar Layout: Dual Sidebars"),
                  subtitle: tr("全局导航栏与独立任务列表栏并列展示", "Split navigation rail and dedicated task list column"),
                  keywords: ["sidebar", "layout", "dual", "classic", "侧边栏", "双侧栏", "布局"],
                  onSelect: () => onSetSidebarLayoutMode("dual"),
                }]
              : []),
          ]
        : onToggleSidebarLayoutMode
          ? [{
              id: "cmd:toggle-sidebar-layout",
              group: quickCommandsGroup,
              title: sidebarLayoutMode === "auto"
                ? tr("切换侧边栏布局（当前：自动 · {resolved}）", "Switch Sidebar Layout (Current: Auto · {resolved})", {
                    resolved: resolvedSidebarLayoutMode === "dual" ? tr("双侧栏", "Dual") : tr("单侧栏", "Single"),
                  })
                : sidebarLayoutMode === "single"
                  ? tr("切换侧边栏模式：双侧栏", "Switch Sidebar Layout: Dual Sidebars")
                  : tr("切换侧边栏模式：自动", "Switch Sidebar Layout: Auto"),
              subtitle: tr("在自动、单侧栏与双侧栏之间切换", "Cycle between Auto, Single Sidebar, and Dual Sidebars"),
              keywords: ["sidebar", "layout", "auto", "single", "dual", "侧边栏", "自动", "单侧栏", "双侧栏", "布局"],
              onSelect: onToggleSidebarLayoutMode,
            }]
          : []),
      {
        id: "cmd:my-partner",
        group: quickCommandsGroup,
        title: tr("打开我的伙伴设置", "Open My Partner Settings"),
        subtitle: tr("配置伙伴名称、形象、人设指令、长期记忆与默认引擎", "Configure Partner name, appearance, persona, memory, and default runtime"),
        keywords: ["partner", "huoban", "我的伙伴", "伙伴配置", "形象", "记忆"],
        onSelect: () => onNavigate("settings", "partner"),
      },
      {
        id: "cmd:tools",
        group: quickCommandsGroup,
        title: tr("打开工具工作台", "Open Tools Workspace"),
        subtitle: tr("直接使用 0-Token A2UI 小工具、导入 .ktool 或管理自建工具", "Use 0-Token A2UI Micro-Tools, import .ktool files, or manage custom tools"),
        shortcut: `${modKey}3`,
        keywords: ["tool", "tools", "micro", "micro-tool", "a2ui", "小工具", "工具", "json", "二维码", "diff"],
        onSelect: () => onNavigate("tools"),
      },
      {
        id: "cmd:browser",
        group: quickCommandsGroup,
        title: tr("打开浏览器工作台", "Open Browser Workspace"),
        subtitle: tr("直接浏览网页、管理页签并在侧边栏呼出任务或终端", "Browse pages directly, manage tabs, and open tasks or Terminal in the sidebar"),
        shortcut: `${modKey}4`,
        keywords: ["browser", "web", "url", "tab", "liulanqi", "浏览器", "网页", "标签页"],
        onSelect: () => onNavigate("browser"),
      },
      {
        id: "cmd:automations",
        group: quickCommandsGroup,
        title: tr("打开自动化工作台", "Open Automations Workspace"),
        subtitle: tr("查看定时执行、文件夹与仓库监听规则及自动拉起的任务", "View scheduled runs, folder & repository watchers, and auto-triggered tasks"),
        shortcut: `${modKey}5`,
        keywords: ["automation", "automations", "schedule", "watcher", "cron", "zidonghua", "自动化", "定时", "监听"],
        onSelect: () => onNavigate("automations"),
      },
      {
        id: "cmd:marketplace",
        group: quickCommandsGroup,
        title: tr("打开模板广场与 Remix", "Open Marketplace & Remix"),
        subtitle: tr("浏览官方与社区模板、导入 .kpack 或一键打包分享空间、技能与工具", "Browse official & community templates, import .kpack, or package and share Spaces, skills & tools"),
        shortcut: `${modKey}6`,
        keywords: ["marketplace", "market", "template", "remix", "kpack", "share", "广场", "模板", "分享"],
        onSelect: () => onNavigate("marketplace"),
      },
      ...(onOpenTeams
        ? [{
            id: "cmd:teams",
            group: quickCommandsGroup,
            title: tr("打开团队管理", "Manage teams"),
            subtitle: tr("管理成员和分享权限，创建或加入团队", "Manage members and sharing permissions, create or join teams"),
            shortcut: isMac ? "⌘⇧O" : "Ctrl+Shift+O",
            keywords: ["team", "团队", "我的团队", "团队管理", "团队协作", "云协作", "邀请", "成员", "分享权限"],
            onSelect: onOpenTeams,
          }]
        : []),
      ...(caps.screenshotOverlay
        ? [{
            id: "cmd:screenshot",
            group: quickCommandsGroup,
            title: tr("发起全局框选截屏", "Capture Screen Region"),
            subtitle: tr("框选屏幕区域后直接悬浮提问或 OCR 提取", "Select a screen region to ask in a floating overlay or run OCR"),
            keywords: ["screenshot", "capture", "jietu", "截屏", "截图", "ocr"],
            onSelect: () => { void invoke("trigger_screenshot_capture").catch(() => {}); },
          }]
        : []),
      {
        id: "cmd:embedded-browser",
        group: quickCommandsGroup,
        title: tr("打开内置浏览器", "Open Built-in Browser"),
        subtitle: tr("在对话流侧边栏中浏览网页，按任务与空间自动隔离页签", "Browse the web in the chat sidebar with tabs isolated per task and Space"),
        keywords: ["browser", "web", "tab", "浏览器", "内置浏览器", "网页", "页签", "接管"],
        onSelect: () => {
          if (onOpenBrowser) onOpenBrowser();
          else window.dispatchEvent(new CustomEvent("keyline:open-browser-tab", { detail: {} }));
        },
      },
      {
        id: "cmd:browser-settings",
        group: quickCommandsGroup,
        title: tr("内置浏览器设置", "Built-in Browser Settings"),
        subtitle: tr("统一配置默认搜索引擎、书签栏、常用网站、Chrome 导入与会话数据", "Configure default search engine, bookmarks bar, frequent sites, Chrome import, and session data"),
        keywords: ["browser", "chrome", "bookmark", "history", "search", "浏览器设置", "内置浏览器设置", "书签", "导入"],
        onSelect: () => onNavigate("settings", "browser"),
      },
      {
        id: "cmd:pet",
        group: quickCommandsGroup,
        title: petOpen ? tr("隐藏桌面宠物", "Hide Desktop Pet") : tr("召唤桌面宠物", "Summon Desktop Pet"),
        subtitle: tr("悬浮在桌面的常驻进度与快捷入口", "Floating desktop companion for live progress and quick access"),
        keywords: ["pet", "desktop pet", "mofli", "zhuochong", "桌宠"],
        onSelect: onTogglePet,
      },
      {
        id: "cmd:general",
        group: quickCommandsGroup,
        title: tr("通用与界面语言", "General & Display Language"),
        subtitle: tr("切换简体中文、English 或跟随系统语言，所有窗口即时生效", "Switch between Follow System, Simplified Chinese, and English across all windows"),
        keywords: ["general", "language", "locale", "i18n", "english", "chinese", "yuyan", "tongyong", "语言", "中英文", "通用", "英文", "中文"],
        onSelect: () => onNavigate("settings", "general"),
      },
      ...(!cloudSignedIn && onOpenCloudSignIn
        ? [{
            id: "cmd:cloud-sign-in",
            group: quickCommandsGroup,
            title: cloudSessionExpired
              ? tr("重新登录 Keyline 账号", "Sign In Again to Keyline")
              : tr("登录 Keyline 账号", "Sign In to Keyline"),
            subtitle: cloudSessionExpired
              ? tr("上次登录已失效，重新验证以恢复远程访问与异机审批", "Previous sign-in ended — sign in again to restore remote access and approvals")
              : tr("直接打开登录窗口，开启手机/异机远程访问、异机审批与内置 AI", "Open sign-in directly for remote computer access, cross-device approvals, and built-in AI"),
            keywords: ["login", "signin", "sign in", "account", "cloud", "remote", "denglu", "zhanghao", "登录", "重新登录", "账号", "远程", "远程访问", "异机"],
            onSelect: onOpenCloudSignIn,
          }]
        : []),
      {
        id: "cmd:account",
        group: quickCommandsGroup,
        title: tr("Keyline 账号与我的设备", "Keyline Account & My Devices"),
        subtitle: tr("登录或管理统一的 Keyline 云账号、我的设备与跨设备审批", "Sign in or manage your Keyline cloud account, online workstations, and cross-device approvals"),
        keywords: ["account", "cloud", "login", "device", "remote", "zhanghao", "denglu", "账号", "登录", "官方云", "设备", "我的设备", "远程", "远程访问"],
        onSelect: () => onNavigate("settings", "account"),
      },
      {
        id: "cmd:services",
        group: quickCommandsGroup,
        title: tr("打开余额与权益", "Open Balance & Benefits"),
        subtitle: tr("查看账户余额、个人云服务和共享资源", "View your account balance, personal cloud and shared resources"),
        keywords: ["余额", "权益与用量", "余额与权益", "云服务", "增值服务", "套餐", "中转", "额度", "balance", "cloud", "services", "plans", "quota"],
        onSelect: () => onNavigate("settings", "services"),
      },
      {
        id: "cmd:backup",
        group: quickCommandsGroup,
        title: tr("备份与恢复", "Backup & Restore"),
        subtitle: tr("导出资料，或从另一台电脑的备份恢复", "Export your data or restore a backup from another computer"),
        keywords: ["backup", "restore", "sync", "备份", "恢复", "同步", "换机"],
        onSelect: () => onNavigate("settings", "backup"),
      },
      {
        id: "cmd:runtimes",
        group: quickCommandsGroup,
        title: tr("管理 AI 与模型（CLI / ACP）", "Manage AI & Models (CLI / ACP)"),
        subtitle: tr("安装、登录或检测 Codex、Claude Code、Gemini CLI 等外部引擎", "Install, sign in to, or detect Codex, Claude Code, Gemini CLI, and other external runtimes"),
        keywords: ["runtime", "runtimes", "ai", "model", "models", "cli", "acp", "codex", "claude", "engine", "AI 与模型", "执行引擎", "引擎", "模型"],
        onSelect: () => onNavigate("settings", "runtimes"),
      },
      {
        id: "cmd:connections",
        group: quickCommandsGroup,
        title: tr("管理扩展能力与外部连接", "Manage Extensions & Connections"),
        subtitle: tr("管理插件、账号接入、消息频道、技能与 MCP 服务", "Manage plugins, connected accounts, channels, skills, and MCP servers"),
        keywords: ["extension", "extensions", "plugin", "plugins", "connection", "connections", "connector", "扩展能力", "插件", "外部连接", "渠道",
          ...providers.flatMap(({platform,ui}) => [platform, ...ui.name, ...ui.settings.name, ...(ui.aliases ?? [])])],
        onSelect: () => onNavigate("settings", "extensions"),
      },
      {
        id: "cmd:appearance",
        group: quickCommandsGroup,
        title: tr("外观与主题设置", "Appearance & Theme Settings"),
        subtitle: tr(
          "当前：{name} · {mode}",
          "Current: {name} · {mode}",
          {
            name: themeState.activeTheme.name,
            mode: themeState.settings.appearanceMode === "system"
              ? tr("跟随系统", "Follow System")
              : themeState.settings.appearanceMode === "dark"
                ? tr("深色", "Dark")
                : tr("浅色", "Light"),
          },
        ),
        keywords: ["theme", "appearance", "color", "dark", "light", "zhuti", "waiguan", "主题", "外观", "配色", "自定义主题", "皮肤"],
        onSelect: () => onNavigate("settings", "appearance"),
      },
      {
        id: "cmd:appearance-system",
        group: tr("外观与主题", "Appearance & Themes"),
        title: tr("外观模式：跟随系统", "Appearance: Follow System"),
        subtitle: tr("自动同步操作系统的浅色或深色外观", "Automatically match your operating system's light or dark appearance"),
        badge: themeState.settings.appearanceMode === "system" ? tr("当前", "Active") : undefined,
        keywords: ["theme", "appearance", "system", "auto", "外观", "跟随系统", "深浅色"],
        onSelect: () => { void themeState.setAppearanceMode("system"); },
      },
      {
        id: "cmd:appearance-light",
        group: tr("外观与主题", "Appearance & Themes"),
        title: tr("外观模式：切换为浅色", "Appearance: Switch to Light"),
        subtitle: tr("强制所有 Keyline 窗口保持浅色外观", "Keep all Keyline windows in light mode"),
        badge: themeState.settings.appearanceMode === "light" ? tr("当前", "Active") : undefined,
        keywords: ["theme", "appearance", "light", "day", "浅色", "亮色", "日间", "外观"],
        onSelect: () => { void themeState.setAppearanceMode("light"); },
      },
      {
        id: "cmd:appearance-dark",
        group: tr("外观与主题", "Appearance & Themes"),
        title: tr("外观模式：切换为深色", "Appearance: Switch to Dark"),
        subtitle: tr("强制所有 Keyline 窗口保持深色外观", "Keep all Keyline windows in dark mode"),
        badge: themeState.settings.appearanceMode === "dark" ? tr("当前", "Active") : undefined,
        keywords: ["theme", "appearance", "dark", "night", "深色", "暗黑", "夜间", "外观"],
        onSelect: () => { void themeState.setAppearanceMode("dark"); },
      },
      ...themeState.allThemes.map((t): CommandPaletteActionItem => ({
        id: `cmd:theme:${t.id}`,
        group: tr("外观与主题", "Appearance & Themes"),
        title: tr("切换主题：{name}", "Switch Theme: {name}", { name: t.name }),
        subtitle: t.description || (t.builtin ? tr("内置配色主题", "Built-in color theme") : tr("自定义配色主题", "Custom color theme")),
        badge: themeState.settings.activeThemeId === t.id ? tr("使用中", "Active") : (t.tag || (t.builtin ? tr("内置", "Built-in") : tr("自定义", "Custom"))),
        keywords: ["theme", "zhuti", "主题", "配色", "皮肤", t.id, t.name, t.tag ?? ""],
        onSelect: () => { void themeState.setActiveThemeId(t.id); },
      })),
      {
        id: "cmd:notifications",
        group: quickCommandsGroup,
        title: tr("配置通知与提醒", "Notification & Alert Settings"),
        subtitle: tr("管理系统横幅通知开关与测试通知", "Manage system banner notifications and send test alerts"),
        keywords: ["notification", "notifications", "alert", "tongzhi", "通知", "提醒"],
        onSelect: () => onNavigate("settings", "notifications"),
      },
      {
        id: "cmd:permissions",
        group: quickCommandsGroup,
        title: tr("管理系统权限", "Manage System Permissions"),
        subtitle: tr("统一查看麦克风、语音识别、屏幕录制、辅助功能、输入监控与通知授权", "Review microphone, speech recognition, screen recording, accessibility, input monitoring, and notification permissions"),
        keywords: ["permission", "permissions", "privacy", "quanxian", "权限", "麦克风", "语音", "截屏", "辅助功能", "隐私"],
        onSelect: () => onNavigate("settings", "permissions"),
      },
      ...(onOpenCheatsheet
        ? [{
            id: "cmd:cheatsheet",
            group: quickCommandsGroup,
            title: tr("使用指南 · 快捷键", "Guide · Keyboard Shortcuts"),
            subtitle: tr("查看全局热键、手势、对话指令与工作台快捷键", "View global hotkeys, gestures, chat commands, and workspace shortcuts"),
            shortcut: `${modKey}/`,
            keywords: ["shortcut", "shortcuts", "hotkey", "cheatsheet", "help", "kuaijiejian", "快捷键", "速查", "帮助", "手势", "指南"],
            onSelect: onOpenCheatsheet,
          }]
        : []),
      ...(onOpenQuickStart
        ? [{
            id: "cmd:quickstart",
            group: quickCommandsGroup,
            title: tr("使用指南 · 快速上手", "Guide · Quick Start"),
            subtitle: tr("掌握浮窗闪派、框选截屏、右键随境与对话指令", "Master Quick Dispatch Launcher, screen capture, Context Panel, and chat commands"),
            keywords: ["quickstart", "onboarding", "guide", "tutorial", "shangshou", "新手", "引导", "指南", "教程"],
            onSelect: onOpenQuickStart,
          }]
        : []),
      {
        id: "cmd:open-launcher",
        group: quickCommandsGroup,
        title: tr("唤出浮窗闪派", "Open Quick Dispatch Launcher"),
        subtitle: tr("快速搜索本机应用/文件、零消耗速算或向伙伴快问", "Quickly search local apps/files, run zero-token utilities, or ask a Partner"),
        keywords: ["launcher", "quick dispatch", "flash", "shanpai", "浮窗", "闪派", "启动器"],
        onSelect: () => { void invoke("trigger_launcher_open").catch(() => {}); },
      },
      {
        id: "cmd:settings",
        group: quickCommandsGroup,
        title: tr("打开系统设置", "Open Settings"),
        shortcut: `${modKey},`,
        keywords: ["settings", "preferences", "shezhi", "设置", "引擎", "通知"],
        onSelect: () => onNavigate("settings", "general"),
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
        group: tr("快捷指令", "Quick Actions"),
        title: p.title,
        subtitle: p.description || p.promptTemplate?.slice(0, 64),
        badge: playbookSlashLabel(p),
        onSelect: () => onRunPlaybook(p),
      });
    }

    // 2. Matters / Tasks
    const matchedMatters = matters
      .filter((m) => matchesSimple(m.task.title, m.task.text))
      .slice(0, q ? 6 : 4);
    for (const m of matchedMatters) {
      out.push({
        id: `matter:${m.task.id}`,
        group: tr("任务", "Tasks"),
        title: m.task.title,
        subtitle: m.task.text.slice(0, 64),
        badge: m.matterPhase === "completed"
          ? tr("已完成", "Completed")
          : m.matterPhase === "stopped"
            ? tr("已停止", "Stopped")
            : m.matterPhase === "cancelled"
              ? tr("已终止", "Cancelled")
              : m.matterPhase === "needs_boss"
                ? tr("待确认", "Needs Decision")
                : (m.matterPhase === "running" || m.matterPhase === "planning" || m.matterPhase === "finalizing")
                  ? tr("进行中", "In Progress")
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
        group: tr("文档", "Docs"),
        title: doc.title,
        subtitle: tr("任务文档", "Document"),
        badge: tr("文档", "Doc"),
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
        group: tr("定时任务", "Schedules"),
        title: s.title,
        subtitle: describeScheduleRule(s),
        badge: s.enabled ? tr("已启用", "Enabled") : tr("已暂停", "Paused"),
        onSelect: () => onSelectSchedule(s),
      });
    }

    // 5.5 Builtin A2UI Tools & Custom 0-Token Micro-Tools
    const matchedTools = tools
      .filter((t) => t.enabled)
      .filter((t) => {
        const builtin = findBuiltinTool(t.id);
        return matchesSimple(t.title, t.description, [t.slug, t.id, ...(t.keywords ?? []), ...(builtin?.keywords ?? [])]);
      })
      .slice(0, q ? 8 : 5);
    for (const tool of matchedTools) {
      out.push({
        id: `tool:${tool.id}`,
        group: tr("0-Token 小工具", "0-Token Micro-Tools"),
        title: tool.title,
        subtitle: tool.description || tool.slug,
        badge: tool.sourceKind === "builtin"
          ? tr("A2UI 内置", "Built-in A2UI")
          : toolSupportsA2UIPanel(tool)
            ? "A2UI"
            : tool.sourceKind === "agent_authored"
              ? tr("伙伴自产", "Partner-built")
              : tr("小工具", "Micro-Tool"),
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
          group: tr("项目", "Projects"),
          title: proj.name,
          subtitle: proj.summary || proj.description || proj.defaultCwd || tr("进入项目任务盘面", "Open project task board"),
          badge: proj.activeMatterCount
            ? tr("{count} 进行中", "{count} in progress", { count: proj.activeMatterCount })
            : tr("项目", "Project"),
          onSelect: () => onSelectProject(proj.id),
        });
        if (q && (q.includes("wiki") || q.includes("agent") || q.includes("docs") || q.includes("guide") || q.includes("资料") || q.includes("规范") || proj.name.toLowerCase().includes(q))) {
          out.push({
            id: `proj-wiki:${proj.id}`,
            group: tr("项目", "Projects"),
            title: tr("{name} · 资料库（AGENTS.md & Wiki）", "{name} · Knowledge Base (AGENTS.md & Wiki)", { name: proj.name }),
            subtitle: tr("查看或编辑项目规范与文档型 Wiki", "View or edit project guidelines and documentation Wiki"),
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
        if (!matchesSimple(org.name, org.mission ?? "", ["组织", "org", "organization", "workspace", "switch", "切换"])) continue;
        out.push({
          id: `org:${org.id}`,
          group: tr("切换工作区", "Switch workspace"),
          title: tr("切换到「{name}」", "Switch to \"{name}\"", { name: org.name }),
          subtitle: org.mission || org.workspaceDir,
          badge: tr("工作区", "Workspace"),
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
            group: tr("全文命中 · 项目 Wiki", "Full-Text · Project Wiki"),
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
          group: tr("全文命中 · 任务", "Full-Text · Tasks"),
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
          group: tr("全文命中 · 文档", "Full-Text · Docs"),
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
          group: tr("历史对话", "Chat History"),
          title: hit.snippet,
          subtitle: `${hitAgent?.name || hit.channelTitle || tr("对话", "Chat")} · ${hit.role === "user" ? tr("我的消息", "My message") : tr("伙伴回复", "Partner reply")}`,
          agent: hitAgent,
          onSelect: () => {
            onSelectMessage?.({ messageId: hit.messageId, channelId: hit.channelId, agentId: hit.agentId });
          },
        });
      }
      for (const mem of fulltext.memories.slice(0, 5)) {
        const scopeLabel = mem.scope === "global"
          ? tr("全局记忆", "Global Memory")
          : mem.scope.startsWith("agent:")
            ? (agentsById.get(mem.scope.slice(6))?.name ?? tr("伙伴记忆", "Partner Memory"))
            : mem.scope;
        out.push({
          id: `mem:${mem.scope}:${mem.key}`,
          group: tr("长期记忆", "Long-Term Memory"),
          title: mem.value,
          subtitle: `${scopeLabel} · ${mem.key}`,
          badge: tr("记忆", "Memory"),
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
    providers,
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
    tr,
    locale,
    onSelectOrg,
    onOpenTeams,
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
    cloudSignedIn,
    cloudSessionExpired,
    onOpenCloudSignIn,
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
        aria-label={tr("全局命令面板", "Global command palette")}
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
            placeholder={tr("搜索伙伴、任务、扩展小工具、/流程、历史对话或记忆…", "Search Partners, tasks, Micro-Tools, /actions, chat history, or memory…")}
            aria-label={tr("全局搜索与命令", "Global search and commands")}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
          />
          <kbd className="pp-cmd-palette-esc">ESC</kbd>
        </div>

        <div ref={listRef} className="pp-cmd-palette-list" role="listbox">
          {fulltextLoading && (
            <div className="pp-cmd-palette-group" style={{ opacity: 0.72 }}>
              {tr("正在检索历史对话与长期记忆…", "Searching chat history and long-term memory…")}
            </div>
          )}
          {items.length === 0 ? (
            <div className="pp-cmd-palette-empty">
              {fulltextLoading
                ? tr("正在检索…", "Searching…")
                : tr("未找到匹配结果，换个关键词试试。", "No matching results. Try a different keyword.")}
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
          <span>{tr("↑↓ 选择", "↑↓ Navigate")}</span>
          <span>{tr("↵ 执行", "↵ Select")}</span>
          <span>{tr("Esc 关闭", "Esc Close")}</span>
        </div>
      </div>
    </div>
  );
}
