import type { ResolvedLocale } from "../shared/i18n";

export type CanonicalSettingsPageId =
  | "partner"
  | "runtimes"
  | "general"
  | "account"
  | "connections"
  | "desktop"
  | "extensions"
  | "security"
  | "data";

export type LegacySettingsPageId =
  | "appearance"
  | "services"
  | "usage"
  | "shortcuts"
  | "context"
  | "notifications"
  | "dynamic-island"
  | "desktop-pet"
  | "skills"
  | "plugins"
  | "mcp"
  | "permissions"
  | "backup"
  | "browser"
  | "sync";

export type SettingsPageId = CanonicalSettingsPageId | LegacySettingsPageId;

export interface SettingsLocation {
  page: SettingsPageId;
  target?: string;
}

export type SettingsEntry = readonly [id: string, zh: string, en: string, aliases?: string];

type CanonicalPageTuple = readonly [
  id: CanonicalSettingsPageId,
  zh: string,
  en: string,
  descZh: string,
  descEn: string,
  aliases?: string,
];

const groups = [
  ["core", "常用设置", "Essentials", false, [
    [
      "partner",
      "我的伙伴",
      "My Partner",
      "自定义伙伴的形象、称呼、性格指令与长期记忆。",
      "Customize your partner's appearance, instructions, and long-term memory.",
      "伙伴 形象 性格 记忆 人设 指令 avatar persona instructions memory",
    ],
    [
      "runtimes",
      "AI 与模型",
      "AI & Models",
      "选择默认使用的 AI 模型，管理已接入的本地或云端引擎。",
      "Choose your default AI model and manage connected local or cloud runtimes.",
      "执行引擎 引擎与能力 全局主力大脑 模型 cli acp codex claude gemini runtimes models",
    ],
    [
      "general",
      "通用与外观",
      "General & Appearance",
      "设置界面语言、浅深色主题、界面字号、开机启动、发送方式与版本更新。",
      "Configure display language, light/dark themes, font size, startup, sending, and updates.",
      "通用 常规 偏好 外观与主题 字号 字体大小 preferences appearance themes font size",
    ],
    [
      "account",
      "账号与余额",
      "Account & Balance",
      "管理 Keyline 账号、多设备远程访问、账户余额与用量统计。",
      "Manage your Keyline account, devices, balance, benefits, and usage analytics.",
      "Keyline 账号 账户 登录 我的设备 远程访问 近期记录 自动上传 同事 工位 权益与用量 login devices remote access recent activity uploads account balance",
    ],
    [
      "connections",
      "外部连接",
      "Connections",
      "接入飞书、微信等聊天工具，让伙伴直接在外部消息中协助你。",
      "Connect Feishu, WeChat, and other chat tools for your partner.",
      "连接器 外部账号 外部消息频道 频道绑定 机器人 connectors integrations",
    ],
    [
      "desktop",
      "桌面与提醒",
      "Desktop & Alerts",
      "自定义快捷键、闪派浮窗、灵动岛、桌面宠物与消息提醒。",
      "Customize hotkeys, Quick Dispatch, Dynamic Island, Desktop Pet, and alerts.",
      "快捷键 闪派 灵动岛 桌面宠物 通知与提醒 hotkeys quick dispatch dynamic island desktop pet notifications",
    ],
  ]],
  ["advanced", "高级设置", "Advanced", true, [
    [
      "extensions",
      "扩展能力",
      "Extensions",
      "管理伙伴可用的技能包、功能插件与外部 MCP 服务。",
      "Manage skills, capability plugins, and external MCP servers.",
      "技能 插件 MCP 服务 能力插件 kplugin skills plugins mcp servers",
    ],
    [
      "security",
      "权限与安全",
      "Permissions & Security",
      "检查系统权限，调整操作审批松紧、工作目录边界与安全审计。",
      "Review system permissions, approval policies, workspace boundaries, and audit logs.",
      "系统权限 安全与审计 安全沙箱与审计 permissions security audit sandbox",
    ],
    [
      "data",
      "数据与浏览器",
      "Data & Browser",
      "备份或恢复本地数据、配置多机同步，以及调整内置浏览器选项。",
      "Back up or restore local data, configure sync, and adjust built-in browser options.",
      "备份与恢复 同步 内置浏览器 backup restore sync browser",
    ],
  ]],
] as const satisfies readonly (readonly ["core" | "advanced", string, string, boolean, readonly CanonicalPageTuple[]])[];

const ADVANCED_PAGE_IDS = new Set<CanonicalSettingsPageId>(["extensions", "security", "data"]);

export interface SettingsNavItem {
  id: CanonicalSettingsPageId;
  label: string;
  description: string;
}

export interface SettingsNavGroup {
  id: "core" | "advanced";
  title: string;
  collapsible: boolean;
  items: SettingsNavItem[];
}

export function resolveSettingsLocation(location: SettingsLocation): {
  page: CanonicalSettingsPageId;
  target?: string;
} {
  const { page, target } = location;
  switch (page) {
    case "appearance":
      return { page: "general", target: target ?? "appearance" };
    case "services":
      return { page: "account", target: target ?? "benefits" };
    case "usage":
      return { page: "account", target: target ?? "usage" };
    case "shortcuts":
      return { page: "desktop", target: target ?? "shortcuts" };
    case "context":
      return { page: "desktop", target: target ?? "context" };
    case "dynamic-island":
      return { page: "desktop", target: target ?? "dynamic-island" };
    case "desktop-pet":
      return { page: "desktop", target: target ?? "desktop-pet" };
    case "notifications":
      return { page: "desktop", target: target ?? "notifications" };
    case "skills":
      return { page: "extensions", target: target ?? "skills" };
    case "plugins":
      return { page: "extensions", target: target ?? "plugins" };
    case "mcp":
      return { page: "extensions", target: target ?? "mcp-servers" };
    case "permissions":
      return { page: "security", target: target ?? "permissions" };
    case "backup":
      return { page: "data", target: target ?? "backup" };
    case "sync":
      return { page: "data", target: "backup-sync" };
    case "browser":
      return { page: "data", target: target ?? "browser" };
    case "partner":
      if (target) {
        switch (target) {
          case "skills":
            return { page: "extensions", target: "skills" };
          case "tools":
            return { page: "extensions", target: "mcp-servers" };
          case "connectors":
            return { page: "connections", target: "channels" };
          case "permissions":
            return { page: "security", target: "execution" };
          case "context":
            return { page: "desktop", target: "context" };
          case "prompt":
            return { page: "partner", target: "instructions" };
          case "workspace":
            return { page: "partner", target: "memory" };
          case "general":
            return { page: "partner", target: "appearance" };
        }
      }
      return location as { page: CanonicalSettingsPageId; target?: string };
    default:
      return location as { page: CanonicalSettingsPageId; target?: string };
  }
}

export function isAdvancedSettingsPage(page: SettingsPageId): boolean {
  return ADVANCED_PAGE_IDS.has(resolveSettingsLocation({ page }).page);
}

export type GeneralSubTabId = "general" | "appearance";
export function resolveGeneralTab(target?: string): GeneralSubTabId {
  if (
    target === "appearance"
    || target === "appearance-mode"
    || target === "font-size"
    || target === "sidebar-layout"
    || target === "themes"
    || target === "custom-theme"
  ) {
    return "appearance";
  }
  return "general";
}

export type AccountSubTabId = "profile" | "benefits" | "usage";
export function resolveAccountTab(target?: string): AccountSubTabId {
  if (target === "benefits" || target === "personal-files") return "benefits";
  if (target === "usage") return "usage";
  return "profile";
}

export type DesktopSubTabId = "shortcuts" | "context" | "dynamic-island" | "desktop-pet" | "notifications";
export function resolveDesktopTab(target?: string): DesktopSubTabId {
  if (target === "context") return "context";
  if (target === "dynamic-island") return "dynamic-island";
  if (target === "desktop-pet") return "desktop-pet";
  if (
    target === "notifications"
    || target === "mobile-approval"
    || target === "alert-routing"
    || target === "system-alerts"
    || target === "island-alerts"
    || target === "pet-alerts"
  ) {
    return "notifications";
  }
  return "shortcuts";
}

export type ExtensionsSubTabId = "skills" | "plugins" | "mcp";
export function resolveExtensionsTab(target?: string): ExtensionsSubTabId {
  if (target === "plugins" || target === "installed-plugins" || target === "builtin-panels" || target?.startsWith("plugin:")) {
    return "plugins";
  }
  if (target === "mcp" || target === "mcp-servers") return "mcp";
  return "skills";
}

export type SecuritySubTabId = "permissions" | "approvals" | "sandbox" | "audit";
export function resolveSecurityTab(target?: string): SecuritySubTabId {
  if (target === "approvals") return "approvals";
  if (target === "execution" || target === "sandbox") return "sandbox";
  if (target === "audit") return "audit";
  return "permissions";
}

export type DataSubTabId = "backup" | "browser";
export function resolveDataTab(target?: string): DataSubTabId {
  if (target === "browser" || target === "browsing" || target === "browser-import" || target === "sites" || target === "browser-data") {
    return "browser";
  }
  return "backup";
}

// Keep searchable sub-tabs and in-page destinations together. Aliases work in either language.
const targets: Partial<Record<CanonicalSettingsPageId, readonly SettingsEntry[]>> = {
  partner: [
    ["appearance", "伙伴形象", "Partner Appearance", "头像 形象 皮肤 mofli avatar"],
    ["instructions", "自定义指令", "Custom Instructions", "人设 提示词 专属提示词 性格 风格 偏好 persona prompt instructions"],
    ["memory", "长期记忆", "Long-Term Memory", "记忆库 长期记忆 全局记忆 memory"],
  ],
  runtimes: [
    ["primary-brain", "全局主力大脑", "Global Primary Brain", "默认模型 默认引擎 default model"],
    ["engines", "已接入引擎", "Connected Runtimes", "模型 备用 切换 阈值 登录 cli acp codex claude fallback model"],
    ["assistant-model", "后台辅助与自动维护", "Background Assistant & Automation", "后台辅助与自动维护（高级） Background Assistant & Automation (Advanced) 系统辅助模型 System Assistant Model 自动标题 辅助模型 概览 资料库"],
  ],
  general: [
    ["local-workspace", "本机工作区", "Local workspace", "个人空间 管理 工作空间 组织 workspace personal organization"],
    ["language", "语言与地区", "Language & Region", "中文 英文 English locale"],
    ["startup", "开机自动启动", "Launch at Login", "自启动 开机启动 自启 启动项 startup autostart"],
    ["proactive-help", "主动帮助", "Proactive help", "关闭推荐 关闭建议 主动推荐 适时建议 展开草稿 隐藏的建议 恢复建议 完成后的建议 复用提示 suggestions recommendations drafts"],
    ["running-send", "运行中默认发送方式", "Send While Running", "任务 排队 插入 回车 queue enter"],
    ["updates", "版本与更新", "Version & Updates", "检查更新 关于 升级 about"],
    ["diagnostics", "导出排错日志", "Export Diagnostic Logs", "诊断 troubleshooting"],
    ["advanced", "开发者与高级选项", "Developer & Advanced Options", "自定义更新源 快捷指令 唤起链接 keyline:// deep links"],
    ["appearance", "外观与主题", "Appearance & Themes", "外观 主题 皮肤 theme"],
    ["appearance-mode", "外观模式", "Appearance Mode", "亮色 暗色 深色 浅色 跟随系统 dark light"],
    ["font-size", "界面字号", "Interface Font Size", "字号 字体大小 调整字号 放大 缩小 缩放 阅读大小 font size text scale zoom"],
    ["sidebar-layout", "任务侧边栏布局", "Task Sidebar Layout", "单侧栏 双侧栏 侧边栏布局 小屏 合并空间 sidebar layout single dual"],
    ["themes", "内置配色主题", "Built-in Themes", "颜色 配色 colors"],
    ["custom-theme", "自定义主题", "Custom Themes", "导入主题 导出主题"],
  ],
  account: [
    ["profile", "账号与设备", "Account & Devices", "Keyline 账号 账户 登录 我的设备 远程访问 近期记录 自动上传 同事 工位 login devices remote access recent activity uploads"],
    ["benefits", "余额与权益", "Balance & Benefits", "权益与用量 Benefits & Usage 套餐与用量 Plans & Usage 云服务 Cloud services 增值服务 套餐 权益 开通 AI 额度 预付费 按量 余额 充值 个人云服务 云服务与用量 多设备访问 中转 我的共享资源 个人资源 私有发布 附件 文件 Add-on Services plans quota prepaid balance topup personal cloud access across devices my shared resources private publications file transfer"],
    ["usage", "用量统计", "Usage Analytics", "token 消耗 额度 调用次数 usage analytics"],
  ],
  connections: [
    ["accounts", "已接入账号", "Connected Accounts", "已接入连接 授权 重连 绑定 订阅 机器人 reconnect subscription"],
    ["channels", "消息频道与授权", "Channels & Access", "外部消息频道 群聊 私聊 外发策略 操作授权"],
    ["add-connection", "添加连接", "Add Connection", "添加外部连接 扫码 接入"],
  ],
  desktop: [
    ["shortcuts", "快捷键", "Hotkeys", "快捷方式 全局热键 截屏 shortcuts"],
    ["context", "闪派", "Quick Dispatch", "右键 截屏 浮窗 默认伙伴 launcher screenshot"],
    ["dynamic-island", "灵动岛", "Dynamic Island", "刘海 悬停 模块 排序 notch hover widgets"],
    ["desktop-pet", "桌面宠物", "Desktop Pet", "桌宠 悬浮 mascot pet"],
    ["notifications", "通知与提醒", "Notifications & Alerts", "通知 提醒 alerts"],
    ["mobile-approval", "手机审批通知", "Mobile Approval Notifications", "远程拍板 异机审批 审批通道 审批通知 延时 remote approval"],
    ["alert-routing", "提醒优先级", "Alert Priority", "顺序 routing"],
    ["system-alerts", "系统通知", "System Notifications", "横幅 banner"],
    ["island-alerts", "灵动岛提醒", "Dynamic Island Alerts", "灵动岛通知"],
    ["pet-alerts", "桌宠气泡提醒", "Pet Bubble Alerts", "桌宠提醒 桌面宠物提醒 桌宠通知"],
  ],
  extensions: [
    ["skills", "技能", "Skills", "skill.md 导入技能 伙伴技能"],
    ["plugins", "插件", "Plugins", "能力插件 kplugin"],
    ["installed-plugins", "已安装插件", "Installed Plugins", "安装 卸载 更新 导入 侧栏面板 panels uninstall"],
    ["builtin-panels", "内置面板", "Built-in Panels"],
    ["mcp-servers", "外部 MCP 服务", "External MCP Servers", "MCP 服务 mcp server stdio sse http 工具扩展 小工具"],
  ],
  security: [
    ["permissions", "系统权限", "System Permissions", "隐私 授权 privacy"],
    ["permission-microphone", "麦克风", "Microphone"],
    ["permission-speech_recognition", "语音识别", "Speech Recognition"],
    ["permission-screen_recording", "屏幕录制", "Screen Recording", "录屏"],
    ["permission-accessibility", "辅助功能", "Accessibility"],
    ["permission-input_monitoring", "输入监控", "Input Monitoring"],
    ["permission-notifications", "通知权限", "Notification Permission", "通知授权"],
    ["approvals", "审批与授权", "Approvals & Grants", "帮我批准 持久授权"],
    ["execution", "执行与目录边界", "Execution & Workspace Boundaries", "工作区隔离 严格只读 默认工作目录 执行后端 workspace isolation readonly"],
    ["sandbox", "隔离与沙箱", "Isolation & Sandbox", "内核沙箱 子进程 隔离 安全 沙箱"],
    ["audit", "审计日志", "Audit Log", "安全审计 安全与审计"],
  ],
  data: [
    ["backup", "备份与恢复", "Backup & Restore", "备份 恢复 backup restore"],
    ["backup-manual", "换机与手动备份", "Migration & Manual Backup", "导出备份 导入备份 恢复 还原 迁移 export import transfer"],
    ["backup-auto", "本机自动备份", "Automatic Local Backups", "时光机 快照 snapshots"],
    ["backup-sync", "双向同步（高级）", "Two-way Sync (Advanced)", "云同步 云盘 cloud sync icloud 坚果云 nutstore dropbox webdav git"],
    ["browser", "内置浏览器", "Built-in Browser", "浏览器 browser"],
    ["browsing", "浏览与界面", "Browsing & Interface", "搜索引擎 书签 search bookmarks"],
    ["browser-import", "外部浏览器迁移", "Import from External Browsers", "chrome 浏览器导入"],
    ["sites", "常用网站", "Top Sites"],
    ["browser-data", "数据与页签管理", "Data & Tab Management", "缓存 cookie 历史 清除 cache"],
  ],
};

export function getSettingsGroups(locale: ResolvedLocale): SettingsNavGroup[] {
  return groups.map(([id, zh, en, collapsible, items]) => ({
    id,
    title: locale === "zh-CN" ? zh : en,
    collapsible,
    items: items.map(([pageId, nameZh, nameEn, descZh, descEn]) => ({
      id: pageId,
      label: locale === "zh-CN" ? nameZh : nameEn,
      description: locale === "zh-CN" ? descZh : descEn,
    })),
  }));
}

export function getSettingsPageMeta(page: SettingsPageId, locale: ResolvedLocale): SettingsNavItem {
  const canonical = resolveSettingsLocation({ page }).page;
  const items = getSettingsGroups(locale).flatMap((group) => group.items);
  return items.find((item) => item.id === canonical) ?? items[0]!;
}

export interface SearchResult {
  page: CanonicalSettingsPageId;
  target?: string;
  label: string;
  section: string;
}

export function isPureSubtabTarget(page: CanonicalSettingsPageId, target?: string): boolean {
  if (!target) return true;
  switch (page) {
    case "general":
      return target === "appearance";
    case "account":
      return target === "profile" || target === "benefits" || target === "usage";
    case "connections":
      return target === "accounts" || target === "channels";
    case "desktop":
      return target === "shortcuts" || target === "context" || target === "dynamic-island" || target === "desktop-pet" || target === "notifications";
    case "extensions":
      return target === "skills" || target === "plugins" || target === "mcp";
    case "security":
      return target === "permissions" || target === "approvals" || target === "sandbox" || target === "audit";
    case "data":
      return target === "backup" || target === "browser";
    default:
      return false;
  }
}

export function resolvePartnerSettingsNavigation<TSection extends string>(params: {
  partnerConfigMode: { mode: "create" | "edit"; initialSection?: TSection; sectionRequestSeq?: number } | null;
  location: SettingsLocation;
  settingsNavSeq: number;
  validSections: readonly TSection[];
}): { initialSection?: TSection; sectionRequestSeq?: number } {
  const resolved = resolveSettingsLocation(params.location);
  const targetSectionFromLocation = resolved.page === "partner" && resolved.target
    && (params.validSections as readonly string[]).includes(resolved.target)
    ? (resolved.target as TSection)
    : undefined;
  if (params.partnerConfigMode?.mode === "edit") {
    return {
      initialSection: params.partnerConfigMode.initialSection ?? targetSectionFromLocation,
      sectionRequestSeq: params.partnerConfigMode.sectionRequestSeq,
    };
  }
  return {
    initialSection: targetSectionFromLocation,
    sectionRequestSeq: targetSectionFromLocation ? params.settingsNavSeq : undefined,
  };
}

export function clearPartnerConfigModeOnSettingsNavigate<T extends { mode: "create" | "edit" }>(
  current: T | null,
  nextPage: SettingsPageId,
  nextTarget?: string,
): T | null {
  const canonical = resolveSettingsLocation({ page: nextPage, target: nextTarget }).page;
  if (canonical !== "partner") return null;
  if (current?.mode === "create" && !nextTarget) return current;
  return null;
}

const SUBTAB_TARGET_KEYS = new Set([
  "general:appearance",
  "account:profile",
  "account:benefits",
  "account:usage",
  "desktop:shortcuts",
  "desktop:context",
  "desktop:dynamic-island",
  "desktop:desktop-pet",
  "desktop:notifications",
  "extensions:skills",
  "extensions:plugins",
  "security:permissions",
  "security:approvals",
  "security:sandbox",
  "security:audit",
  "data:backup",
  "data:browser",
]);

export function searchSettings(
  query: string,
  locale: ResolvedLocale,
  extra: Partial<Record<SettingsPageId, readonly SettingsEntry[]>> = {},
): SearchResult[] {
  const normalized = query.trim().toLowerCase();
  const words = normalized.split(/\s+/).filter(Boolean);
  if (!words[0]) return [];
  const matches = (text: string) => words.every(word => text.toLowerCase().includes(word));
  const mergedExtra: Partial<Record<CanonicalSettingsPageId, SettingsEntry[]>> = {};
  for (const [rawPage, entries] of Object.entries(extra) as [SettingsPageId, readonly SettingsEntry[] | undefined][]) {
    if (!entries?.length) continue;
    const canonicalPage = resolveSettingsLocation({ page: rawPage }).page;
    (mergedExtra[canonicalPage] ??= []).push(...entries);
  }
  const exactPages: SearchResult[] = [];
  const exactTargets: SearchResult[] = [];
  const subtabTitleTargets: SearchResult[] = [];
  const pageTitleFallbacks: SearchResult[] = [];
  const directTitleTargets: SearchResult[] = [];
  const subtabAliasTargets: SearchResult[] = [];
  const directAliasTargets: SearchResult[] = [];
  const contextualTargets: SearchResult[] = [];
  const groupOrAliasFallbackPages: SearchResult[] = [];

  for (const [, zh, en, , items] of groups) {
    for (const [page, name, title, , , aliases] of items) {
      const label = locale === "zh-CN" ? name : title;
      const section = locale === "zh-CN" ? zh : en;
      const exactPageMatch = normalized === name.toLowerCase() || normalized === title.toLowerCase();
      if (exactPageMatch) {
        exactPages.push({ page, label, section });
      }
      const ownTitleMatches = matches([name, title].join(" "));
      const groupTitleMatches = matches([zh, en, name, title].join(" "));
      let targetHitCount = 0;
      for (const [target, cn, english, extraTerms] of [...targets[page] ?? [], ...mergedExtra[page] ?? []]) {
        const titleMatched = matches([cn, english].join(" "));
        const fullTargetMatched = titleMatched || matches([cn, english, extraTerms].filter(Boolean).join(" "));
        if (fullTargetMatched) {
          const hit: SearchResult = { page, target, label: locale === "zh-CN" ? cn : english, section: label };
          const isSubtab = SUBTAB_TARGET_KEYS.has(`${page}:${target}`);
          if (normalized === cn.toLowerCase() || normalized === english.toLowerCase()) {
            exactTargets.push(hit);
          } else if (titleMatched && isSubtab) {
            subtabTitleTargets.push(hit);
          } else if (titleMatched) {
            directTitleTargets.push(hit);
          } else if (isSubtab) {
            subtabAliasTargets.push(hit);
          } else {
            directAliasTargets.push(hit);
          }
          targetHitCount += 1;
        } else if (!groupTitleMatches && matches([name, title, cn, english, extraTerms].filter(Boolean).join(" "))) {
          contextualTargets.push({ page, target, label: locale === "zh-CN" ? cn : english, section: label });
          targetHitCount += 1;
        }
      }
      if (!exactPageMatch) {
        if (ownTitleMatches) {
          pageTitleFallbacks.push({ page, label, section });
        } else if (groupTitleMatches) {
          groupOrAliasFallbackPages.push({ page, label, section });
        } else if (targetHitCount === 0 && aliases && matches([name, title, aliases].join(" "))) {
          groupOrAliasFallbackPages.push({ page, label, section });
        }
      }
    }
  }
  return [
    ...exactPages,
    ...exactTargets,
    ...subtabTitleTargets,
    ...pageTitleFallbacks,
    ...directTitleTargets,
    ...subtabAliasTargets,
    ...directAliasTargets,
    ...contextualTargets,
    ...groupOrAliasFallbackPages,
  ];
}
