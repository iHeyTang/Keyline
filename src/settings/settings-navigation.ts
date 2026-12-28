import type { ResolvedLocale } from "../shared/i18n";

export interface SettingsLocation {
  page: SettingsPageId;
  target?: string;
}

export type SettingsEntry = readonly [id: string, zh: string, en: string, aliases?: string];
const groups = [
  ["基础设置", "Basics", [
    ["partner", "我的伙伴", "My Partner", "伙伴 形象 性格 记忆 人设 指令 avatar persona instructions memory"],
    ["general", "通用", "General", "常规 偏好 preferences"],
    ["appearance", "外观与主题", "Appearance & Themes"],
    ["shortcuts", "快捷键", "Hotkeys", "快捷方式 全局热键 截屏 shortcuts"],
    ["browser", "内置浏览器", "Built-in Browser"],
  ]],
  ["账号与数据", "Account & Data", [
    ["account", "Keyline 账号", "Keyline Account", "账户 登录 我的设备 远程访问 近期记录 自动上传 同事 工位 login devices remote access recent activity uploads"],
    ["services", "权益与用量", "Benefits & Usage", "套餐与用量 Plans & Usage 云服务 Cloud services 增值服务 套餐 权益 开通 AI 额度 预付费 按量 余额 充值 个人云服务 云服务与用量 多设备访问 中转 我的共享资源 个人资源 私有发布 附件 文件 Add-on Services plans quota prepaid balance topup personal cloud access across devices my shared resources private publications file transfer"],
    ["backup", "备份与恢复", "Backup & Restore"],
  ]],
  ["引擎与扩展", "Runtimes & Extensions", [
    ["runtimes", "执行引擎", "Runtimes", "引擎与能力"],
    ["usage", "用量统计", "Usage", "token 消耗 额度 调用次数 usage analytics"],
    ["skills", "技能", "Skills", "skill.md 导入技能 伙伴技能"],
    ["plugins", "插件", "Plugins", "能力插件 kplugin"],
    ["mcp", "MCP 服务", "MCP Servers", "外部 mcp server stdio sse http 工具扩展 小工具"],
    ["connections", "外部连接", "Connections", "连接器 外部账号 外部消息频道 频道绑定 机器人 connectors integrations"],
  ]],
  ["桌面与提醒", "Desktop & Alerts", [
    ["context", "闪派", "Quick Dispatch", "右键 截屏 浮窗 默认伙伴 launcher screenshot"],
    ["notifications", "通知与提醒", "Notifications"],
    ["dynamic-island", "灵动岛", "Dynamic Island", "刘海 悬停 模块 排序 notch hover widgets"],
    ["desktop-pet", "桌面宠物", "Desktop Pet", "桌宠 形象 悬浮 avatar"],
  ]],
  ["权限与安全", "Permissions & Security", [
    ["permissions", "系统权限", "System Permissions"],
    ["security", "安全与审计", "Security & Audit", "安全沙箱与审计"],
  ]],
] as const satisfies readonly (readonly [string, string, readonly SettingsEntry[]])[];

// Older links used a top-level sync page. Keep them actionable without listing it in the rail.
export type SettingsPageId = (typeof groups)[number][2][number][0] | "sync";

export function resolveSettingsLocation(location: SettingsLocation): SettingsLocation {
  if (location.page === "sync") {
    return { page: "backup", target: "backup-sync" };
  }
  if (location.page === "partner" && location.target) {
    switch (location.target) {
      case "skills":
        return { page: "skills" };
      case "tools":
        return { page: "mcp", target: "mcp-servers" };
      case "connectors":
        return { page: "connections", target: "channels" };
      case "permissions":
        return { page: "security", target: "execution" };
      case "context":
        return { page: "context" };
      case "prompt":
        return { page: "partner", target: "instructions" };
      case "workspace":
        return { page: "partner", target: "memory" };
      case "general":
        return { page: "partner", target: "appearance" };
    }
  }
  return location;
}

// Keep the searchable names and their in-page destinations together. Aliases work in either language.
const targets: Partial<Record<SettingsPageId, readonly SettingsEntry[]>> = {
  partner: [
    ["appearance", "伙伴形象", "Partner Appearance", "头像 形象 皮肤 mofli avatar"],
    ["instructions", "自定义指令", "Custom Instructions", "人设 提示词 专属提示词 性格 风格 偏好 persona prompt instructions"],
    ["memory", "长期记忆", "Long-Term Memory", "记忆库 长期记忆 全局记忆 memory"],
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
  ],
  appearance: [
    ["appearance-mode", "外观模式", "Appearance Mode", "亮色 暗色 深色 浅色 跟随系统 dark light"],
    ["themes", "内置配色主题", "Built-in Themes", "颜色 colors"],
    ["custom-theme", "自定义主题", "Custom Themes", "导入主题 导出主题"],
  ],
  browser: [
    ["browsing", "浏览与界面", "Browsing & Interface", "搜索引擎 书签 search bookmarks"],
    ["browser-import", "外部浏览器迁移", "Import from External Browsers", "chrome 浏览器导入"],
    ["sites", "常用网站", "Top Sites"],
    ["browser-data", "数据与页签管理", "Data & Tab Management", "缓存 cookie 历史 清除 cache"],
  ],
  backup: [
    ["backup-manual", "换机与手动备份", "Migration & Manual Backup", "导出备份 导入备份 恢复 还原 迁移 export import transfer"],
    ["backup-auto", "本机自动备份", "Automatic Local Backups", "时光机 快照 snapshots"],
    ["backup-sync", "双向同步（高级）", "Two-way Sync (Advanced)", "云同步 云盘 cloud sync icloud 坚果云 nutstore dropbox webdav git"],
  ],
  runtimes: [
    ["assistant-model", "系统辅助模型", "System Assistant Model", "自动标题 辅助执行引擎"],
    ["engines", "已接入引擎", "Connected Runtimes", "模型 备用 切换 阈值 登录 cli acp codex claude fallback model"],
  ],
  plugins: [
    ["installed-plugins", "已安装插件", "Installed Plugins", "安装 卸载 更新 导入 侧栏面板 panels uninstall"],
    ["builtin-panels", "内置面板", "Built-in Panels"],
  ],
  mcp: [
    ["mcp-servers", "外部 MCP 服务", "External MCP Servers", "mcp server stdio sse http 工具扩展"],
  ],
  connections: [
    ["accounts", "已接入账号", "Connected Accounts", "已接入连接 授权 重连 绑定 订阅 机器人 reconnect subscription"],
    ["channels", "消息频道与授权", "Channels & Access", "外部消息频道 群聊 私聊 外发策略 操作授权"],
    ["add-connection", "添加连接", "Add Connection", "添加外部连接 扫码 接入"],
  ],
  notifications: [
    ["mobile-approval", "手机审批通知", "Mobile Approval Notifications", "远程拍板 异机审批 审批通道 审批通知 延时 remote approval"],
    ["alert-routing", "提醒优先级", "Alert Priority", "顺序 routing"],
    ["system-alerts", "系统通知", "System Notifications", "横幅 banner"],
    ["island-alerts", "灵动岛提醒", "Dynamic Island Alerts", "灵动岛通知"],
    ["pet-alerts", "桌宠气泡提醒", "Pet Bubble Alerts", "桌宠提醒 桌面宠物提醒 桌宠通知"],
  ],
  permissions: [
    ["permission-microphone", "麦克风", "Microphone"],
    ["permission-speech_recognition", "语音识别", "Speech Recognition"],
    ["permission-screen_recording", "屏幕录制", "Screen Recording", "录屏"],
    ["permission-accessibility", "辅助功能", "Accessibility"],
    ["permission-input_monitoring", "输入监控", "Input Monitoring"],
    ["permission-notifications", "通知权限", "Notification Permission", "通知授权"],
  ],
  security: [
    ["approvals", "审批与授权", "Approvals & Grants", "帮我批准 持久授权"],
    ["execution", "执行与目录边界", "Execution & Workspace Boundaries", "工作区隔离 严格只读 默认工作目录 执行后端 workspace isolation readonly"],
    ["sandbox", "隔离与沙箱", "Isolation & Sandbox", "内核沙箱 子进程 隔离"],
    ["audit", "审计日志", "Audit Log", "安全审计"],
  ],
};

export function getSettingsGroups(locale: ResolvedLocale) {
  return groups.map(([zh, en, items]) => ({
    title: locale === "zh-CN" ? zh : en,
    items: items.map(([id, zh, en]) => ({ id, label: locale === "zh-CN" ? zh : en })),
  }));
}

export interface SearchResult extends SettingsLocation {
  label: string;
  section: string;
}

export function searchSettings(
  query: string,
  locale: ResolvedLocale,
  extra: Partial<Record<SettingsPageId, readonly SettingsEntry[]>> = {},
): SearchResult[] {
  const words = query.trim().toLowerCase().split(/\s+/);
  if (!words[0]) return [];
  const matches = (text: string) => words.every(word => text.toLowerCase().includes(word));
  const results: SearchResult[] = [];
  for (const [zh, en, items] of groups) {
    for (const [page, name, title, aliases] of items) {
      const label = locale === "zh-CN" ? name : title;
      const section = locale === "zh-CN" ? zh : en;
      if (matches([zh, en, name, title].join(" "))) {
        results.push({ page, label, section });
        continue;
      }
      const before = results.length;
      for (const [target, cn, english, extraTerms] of [...targets[page] ?? [], ...extra[page] ?? []]) {
        if (matches([name, title, cn, english, extraTerms].join(" "))) {
          results.push({ page, target, label: locale === "zh-CN" ? cn : english, section: label });
        }
      }
      if (before === results.length && aliases && matches([name, title, aliases].join(" "))) {
        results.push({ page, label, section });
      }
    }
  }
  return results;
}
