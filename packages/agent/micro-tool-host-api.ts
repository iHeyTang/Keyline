import type { AuditCategory, SecurityAuditEventInput } from "./audit-store.ts";
import type {
  AgentProfile,
  MatterPhase,
  MatterSummary,
  MicroToolProjectContext,
  ToolRegistryRecord,
} from "./protocol.ts";

/* ============================================================================
 * Micro-Tool Permission Metadata (Shared by Node Runtime, MCP, and React UI)
 * ============================================================================ */

export interface MicroToolPermissionMeta {
  label: string;
  elevated: boolean;
  category: "sandbox" | "keyline";
}

export const MICRO_TOOL_PERMISSION_META: Record<string, MicroToolPermissionMeta> = {
  // Base sandbox capabilities
  storage: { label: "托管本地持久化数据", elevated: false, category: "sandbox" },
  secrets: { label: "安全密钥库（隔离读取本工具密钥）", elevated: false, category: "sandbox" },
  "fs:read": { label: "只读本地文件", elevated: false, category: "sandbox" },
  "fs:write": { label: "写入本地文件", elevated: true, category: "sandbox" },
  "net:read": { label: "只读网络请求（GET/HEAD）", elevated: false, category: "sandbox" },
  "net:write": { label: "写入网络请求（POST/PUT/DELETE）", elevated: true, category: "sandbox" },
  "clipboard:read": { label: "读取系统剪贴板文本与图片", elevated: false, category: "sandbox" },
  "clipboard:write": { label: "写入剪贴板", elevated: false, category: "sandbox" },
  "system:color-sampler": { label: "唤起系统原生屏幕取色器", elevated: false, category: "sandbox" },
  "system:qr-decode": { label: "调用系统原生二维码识别引擎", elevated: false, category: "sandbox" },
  "system:files-search": { label: "检索本机常用目录的文件清单", elevated: false, category: "sandbox" },
  "system:files-open": { label: "打开或在文件管理器中定位本地文件", elevated: true, category: "sandbox" },
  "env:read": { label: "读取环境变量（脱敏）", elevated: false, category: "sandbox" },
  "process:exec": { label: "执行白名单脚本 / 本地命令", elevated: true, category: "sandbox" },

  // Keyline Host SDK capabilities
  "keyline:tasks:read": { label: "读取 Keyline 任务、收件箱与动态", elevated: false, category: "keyline" },
  "keyline:tasks:write": { label: "更新已有 Keyline 任务（补指示/重命名/改状态/项目/账本）", elevated: true, category: "keyline" },
  "keyline:projects:read": { label: "读取 Keyline 项目、Wiki、文档与产物", elevated: false, category: "keyline" },
  "keyline:projects:write": { label: "写入 Keyline 项目 Wiki 与版本化文档", elevated: true, category: "keyline" },
  "keyline:workspace:read": { label: "全局检索与读取伙伴、工具、技能与记忆", elevated: false, category: "keyline" },
  "keyline:memory:write": { label: "更新与删除 Keyline 统一记忆", elevated: true, category: "keyline" },
  "keyline:automations:read": { label: "读取 Keyline 定时任务与监听器", elevated: false, category: "keyline" },
  "keyline:automations:write": { label: "管理或触发 Keyline 定时任务与监听器", elevated: true, category: "keyline" },
  "keyline:connectors:read": { label: "读取已授权连接器（飞书 / GitHub / Apple 日历与提醒）", elevated: false, category: "keyline" },
  "keyline:connectors:write": { label: "通过已授权连接器写入外部内容（GitHub / Apple / 渠道消息）", elevated: true, category: "keyline" },
  "keyline:tools:call": { label: "调用其他 Keyline 小工具", elevated: true, category: "keyline" },
};

export const MICRO_TOOL_ALLOWED_PERMISSIONS = new Set<string>(
  Object.keys(MICRO_TOOL_PERMISSION_META),
);

export const MICRO_TOOL_ELEVATED_PERMISSIONS = new Set<string>(
  Object.entries(MICRO_TOOL_PERMISSION_META)
    .filter(([, meta]) => meta.elevated)
    .map(([key]) => key),
);

export const MICRO_TOOL_PERMISSION_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(MICRO_TOOL_PERMISSION_META).map(([key, meta]) => [key, meta.label]),
);

export function isElevatedMicroToolPermission(permission: string): boolean {
  return MICRO_TOOL_ELEVATED_PERMISSIONS.has(permission);
}

export function hasElevatedMicroToolPermissions(permissions: Iterable<string>): boolean {
  for (const perm of permissions) {
    if (MICRO_TOOL_ELEVATED_PERMISSIONS.has(perm)) return true;
  }
  return false;
}

/* ============================================================================
 * Declarative Host API Catalog
 * ============================================================================ */

export interface MicroToolHostMethodSpec {
  method: string;
  permission: string | null;
  kind: "read" | "write";
  auditCategory?: AuditCategory;
  description: string;
}

export const MICRO_TOOL_HOST_API_SPECS: readonly MicroToolHostMethodSpec[] = [
  // Introspection (no extra permission required)
  {
    method: "keyline.capabilities",
    permission: null,
    kind: "read",
    description: "查询当前小工具已获授权的本体权限与可调用方法清单",
  },

  // Tasks & Inbox (read)
  {
    method: "keyline.tasks.list",
    permission: "keyline:tasks:read",
    kind: "read",
    description: "列出并按关键词/状态筛选任务（项目工具默认限定当前项目）",
  },
  {
    method: "keyline.tasks.get",
    permission: "keyline:tasks:read",
    kind: "read",
    description: "获取单个任务的完整摘要、子任务、交付物、文档、产物与账本",
  },
  {
    method: "keyline.tasks.inbox",
    permission: "keyline:tasks:read",
    kind: "read",
    description: "读取收件箱待办事项列表",
  },
  {
    method: "keyline.tasks.activity",
    permission: "keyline:tasks:read",
    kind: "read",
    description: "读取工作台近期活动动态",
  },

  // Tasks (write — updating existing tasks only; creating new tasks always goes through the native modal)
  {
    method: "keyline.tasks.instruct",
    permission: "keyline:tasks:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "向已有任务发送补充指示或跟进要求",
  },
  {
    method: "keyline.tasks.rename",
    permission: "keyline:tasks:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "重命名任务标题",
  },
  {
    method: "keyline.tasks.setDisposition",
    permission: "keyline:tasks:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "更新任务流转状态（in_progress/needs_action/waiting/closed）",
  },
  {
    method: "keyline.tasks.setProject",
    permission: "keyline:tasks:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "将任务归属或移动到指定项目",
  },
  {
    method: "keyline.tasks.patchLedger",
    permission: "keyline:tasks:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "更新任务工作账本（目标/里程碑/交付物等）",
  },
  {
    method: "keyline.tasks.markViewed",
    permission: "keyline:tasks:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "标记任务已查看",
  },

  // Projects, Wiki, Docs & Artifacts (read)
  {
    method: "keyline.projects.list",
    permission: "keyline:projects:read",
    kind: "read",
    description: "列出当前组织的全部项目",
  },
  {
    method: "keyline.projects.get",
    permission: "keyline:projects:read",
    kind: "read",
    description: "获取指定项目或当前项目的详细信息",
  },
  {
    method: "keyline.wiki.tree",
    permission: "keyline:projects:read",
    kind: "read",
    description: "读取项目 Wiki 与参考资料目录树",
  },
  {
    method: "keyline.wiki.read",
    permission: "keyline:projects:read",
    kind: "read",
    description: "读取项目 Wiki 或参考资料中的指定文件内容",
  },
  {
    method: "keyline.wiki.search",
    permission: "keyline:projects:read",
    kind: "read",
    description: "在项目 Wiki 中按关键词检索文档片段",
  },
  {
    method: "keyline.docs.list",
    permission: "keyline:projects:read",
    kind: "read",
    description: "列出任务版本化文档（计划/审阅/规范/文档）",
  },
  {
    method: "keyline.docs.get",
    permission: "keyline:projects:read",
    kind: "read",
    description: "读取单个版本化文档详情与正文",
  },
  {
    method: "keyline.docs.revisions",
    permission: "keyline:projects:read",
    kind: "read",
    description: "读取文档的修订历史列表",
  },
  {
    method: "keyline.artifacts.list",
    permission: "keyline:projects:read",
    kind: "read",
    description: "列出指定任务关联的交付产物",
  },
  {
    method: "keyline.artifacts.get",
    permission: "keyline:projects:read",
    kind: "read",
    description: "读取单个产物的元数据与预览链接",
  },
  {
    method: "keyline.artifacts.read",
    permission: "keyline:projects:read",
    kind: "read",
    description: "分页读取产物内容（UTF-8 文本或 Base64，单次上限 256 KiB）",
  },

  // Projects, Wiki & Docs (write)
  {
    method: "keyline.wiki.write",
    permission: "keyline:projects:write",
    kind: "write",
    auditCategory: "file_write",
    description: "创建或更新项目 Wiki 文档",
  },
  {
    method: "keyline.wiki.mkdir",
    permission: "keyline:projects:write",
    kind: "write",
    auditCategory: "file_write",
    description: "在项目 Wiki 下创建子文件夹",
  },
  {
    method: "keyline.docs.upsert",
    permission: "keyline:projects:write",
    kind: "write",
    auditCategory: "file_write",
    description: "创建或更新任务版本化文档",
  },
  {
    method: "keyline.docs.setStatus",
    permission: "keyline:projects:write",
    kind: "write",
    auditCategory: "review",
    description: "更新版本化文档状态（draft/proposed/approved/changes_requested/archived）",
  },

  // Workspace & Memory (read)
  {
    method: "keyline.search",
    permission: "keyline:workspace:read",
    kind: "read",
    description: "全工作台全文检索（覆盖任务、消息、Wiki、文档与记忆）",
  },
  {
    method: "keyline.agents.list",
    permission: "keyline:workspace:read",
    kind: "read",
    description: "列出当前组织内的伙伴列表（脱敏摘要）",
  },
  {
    method: "keyline.agents.get",
    permission: "keyline:workspace:read",
    kind: "read",
    description: "读取单个伙伴的脱敏信息",
  },
  {
    method: "keyline.tools.list",
    permission: "keyline:workspace:read",
    kind: "read",
    description: "列出已注册的 Keyline 工具与小工具",
  },
  {
    method: "keyline.skills.list",
    permission: "keyline:workspace:read",
    kind: "read",
    description: "列出已安装的技能目录",
  },
  {
    method: "keyline.quickActions.list",
    permission: "keyline:workspace:read",
    kind: "read",
    description: "列出已配置的快捷指令",
  },
  {
    method: "keyline.memory.list",
    permission: "keyline:workspace:read",
    kind: "read",
    description: "列出统一记忆条目（支持按 scope 过滤）",
  },
  {
    method: "keyline.memory.search",
    permission: "keyline:workspace:read",
    kind: "read",
    description: "按关键词检索统一记忆条目",
  },

  // Memory (write)
  {
    method: "keyline.memory.update",
    permission: "keyline:memory:write",
    kind: "write",
    auditCategory: "memory_governance",
    description: "新增或更新指定 scope/key 的统一记忆",
  },
  {
    method: "keyline.memory.delete",
    permission: "keyline:memory:write",
    kind: "write",
    auditCategory: "memory_governance",
    description: "删除指定 scope/key 的统一记忆",
  },

  // Automations (read)
  {
    method: "keyline.schedules.list",
    permission: "keyline:automations:read",
    kind: "read",
    description: "列出定时任务列表",
  },
  {
    method: "keyline.schedules.history",
    permission: "keyline:automations:read",
    kind: "read",
    description: "查询定时任务的历史执行记录",
  },
  {
    method: "keyline.watchers.list",
    permission: "keyline:automations:read",
    kind: "read",
    description: "列出本地文件夹监听规则",
  },
  {
    method: "keyline.githubWatchers.list",
    permission: "keyline:automations:read",
    kind: "read",
    description: "列出 GitHub 监听规则",
  },
  {
    method: "keyline.webWatchers.list",
    permission: "keyline:automations:read",
    kind: "read",
    description: "列出网页变更监控规则",
  },
  {
    method: "keyline.automations.tasks",
    permission: "keyline:automations:read",
    kind: "read",
    description: "列出由自动化规则触发产生的任务列表",
  },

  // Automations (write)
  {
    method: "keyline.schedules.create",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "创建新的定时任务",
  },
  {
    method: "keyline.schedules.update",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "更新已有定时任务配置",
  },
  {
    method: "keyline.schedules.setEnabled",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "启用或停用定时任务",
  },
  {
    method: "keyline.schedules.runNow",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "立即触发执行一次定时任务",
  },
  {
    method: "keyline.watchers.create",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "创建新的本地文件夹监听规则",
  },
  {
    method: "keyline.watchers.update",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "更新本地文件夹监听规则",
  },
  {
    method: "keyline.watchers.setEnabled",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "启用或停用文件夹监听规则",
  },
  {
    method: "keyline.watchers.scanNow",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "立即扫描一次文件夹监听规则",
  },
  {
    method: "keyline.githubWatchers.setEnabled",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "启用或停用 GitHub 监听规则",
  },
  {
    method: "keyline.githubWatchers.pollNow",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "立即轮询一次 GitHub 监听规则",
  },
  {
    method: "keyline.webWatchers.setEnabled",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "启用或停用网页监控规则",
  },
  {
    method: "keyline.webWatchers.pollNow",
    permission: "keyline:automations:write",
    kind: "write",
    auditCategory: "capability_grant",
    description: "立即检测一次网页监控规则",
  },

  // Connectors & Apple Ecosystem (read)
  {
    method: "keyline.connectors.list",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "列出已配置的外部连接器状态（不含凭证）",
  },
  {
    method: "keyline.connectors.listChats",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "列出指定伙伴已同步的外部会话/群聊列表",
  },
  {
    method: "keyline.connectors.searchHistory",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "搜索指定伙伴的外部频道历史消息",
  },
  {
    method: "keyline.feishu.status",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "查询 Keyline 已绑定的飞书工作区与个人授权状态",
  },
  {
    method: "keyline.feishu.docRead",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline 飞书授权读取云文档/知识库/多维表格/电子表格",
  },
  {
    method: "keyline.feishu.docSearch",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline 飞书授权搜索云文档",
  },
  {
    method: "keyline.feishu.wikiList",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline 飞书授权列出知识库空间与节点",
  },
  {
    method: "keyline.feishu.driveList",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline 飞书授权列出云盘目录内容",
  },
  {
    method: "keyline.feishu.bitableInspect",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "探测飞书多维表格的数据表、视图、字段结构与样本记录",
  },
  {
    method: "keyline.feishu.bitableRecords",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "读取飞书多维表格的结构化记录（用于 0-Token 增量轮询与数据处理）",
  },
  {
    method: "keyline.flows.list",
    permission: "keyline:automations:read",
    kind: "read",
    description: "列出可组合连线流规则",
  },
  {
    method: "keyline.flows.pollNow",
    permission: "keyline:automations:write",
    kind: "write",
    description: "立即轮询指定连线流数据源",
  },
  {
    method: "keyline.flows.dryRun",
    permission: "keyline:automations:read",
    kind: "read",
    description: "试跑预览连线流命中情况（不建任务不写状态）",
  },
  {
    method: "keyline.stagedActions.list",
    permission: "keyline:tasks:read",
    kind: "read",
    description: "列出待确认的暂存写操作清单",
  },
  {
    method: "keyline.stagedActions.stage",
    permission: "keyline:tasks:write",
    kind: "write",
    description: "将一个外部/本地写操作暂存到待确认动作清单等待人类拍板",
  },
  {
    method: "keyline.feishu.bitableUpdate",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "更新飞书多维表格指定记录的字段",
  },
  {
    method: "keyline.feishu.bitableCreate",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "在飞书多维表格中新增记录",
  },
  {
    method: "keyline.feishu.docComment",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "在飞书云文档或知识库页面发表全文评论",
  },
  {
    method: "keyline.github.status",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "查询 Keyline 已绑定的 GitHub 连接状态",
  },
  {
    method: "keyline.github.repoList",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline GitHub 授权列出仓库",
  },
  {
    method: "keyline.github.issueList",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline GitHub 授权列出仓库 Issue/PR",
  },
  {
    method: "keyline.github.issueRead",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline GitHub 授权读取 Issue 详情与评论",
  },
  {
    method: "keyline.github.prRead",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline GitHub 授权读取 Pull Request 详情与变更文件",
  },
  {
    method: "keyline.github.issueSearch",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "复用 Keyline GitHub 授权搜索 Issue/PR",
  },
  {
    method: "keyline.apple.status",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "查询 Apple 日历/提醒/邮件生态可用状态",
  },
  {
    method: "keyline.apple.calendarEvents",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "读取 Apple 日历近期日程",
  },
  {
    method: "keyline.apple.remindersList",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "读取 Apple 提醒事项列表",
  },
  {
    method: "keyline.apple.mailSearch",
    permission: "keyline:connectors:read",
    kind: "read",
    description: "检索 Apple 邮件主题与发件人",
  },

  // Connectors & Apple Ecosystem (write)
  {
    method: "keyline.connectors.sendToChannel",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "向已绑定的外部渠道发送消息",
  },
  {
    method: "keyline.github.issueCreate",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "复用 Keyline GitHub 授权创建新 Issue",
  },
  {
    method: "keyline.github.issueComment",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "复用 Keyline GitHub 授权在 Issue/PR 下发表评论",
  },
  {
    method: "keyline.apple.calendarCreate",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "创建 Apple 日历日程",
  },
  {
    method: "keyline.apple.remindersCreate",
    permission: "keyline:connectors:write",
    kind: "write",
    auditCategory: "external_send",
    description: "创建 Apple 提醒事项",
  },

  // Cross-Tool Orchestration
  {
    method: "keyline.tools.run",
    permission: "keyline:tools:call",
    kind: "write",
    auditCategory: "subprocess_exec",
    description: "无头调用另一个已启用的 Keyline 工具（受最大递归深度 3 保护）",
  },
];

export const MICRO_TOOL_HOST_API_BY_METHOD = new Map<string, MicroToolHostMethodSpec>(
  MICRO_TOOL_HOST_API_SPECS.map((spec) => [spec.method, spec]),
);

export function normalizeHostApiMethodName(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  return trimmed.startsWith("keyline.") ? trimmed : `keyline.${trimmed}`;
}

/* ============================================================================
 * Host Bridge Contract & Dispatcher
 * ============================================================================ */

export interface MicroToolHostApiCall {
  method: string;
  params: Record<string, unknown>;
  tool: Pick<ToolRegistryRecord, "id" | "slug" | "title" | "scopeMode" | "projectId">;
  declaredPermissions: ReadonlySet<string>;
  projectContext?: MicroToolProjectContext;
  callStack?: string[];
}

export type MicroToolHostApiBridge = (call: MicroToolHostApiCall) => Promise<unknown>;

export interface MicroToolHostApiRuntimeDeps {
  callEngine: (method: string, args: Record<string, unknown>) => Promise<unknown> | unknown;
  getActiveOrgId: () => string | undefined;
  listProjects: (includeArchived?: boolean) => Array<Record<string, unknown>>;
  findProject: (projectId: string) => {
    id: string;
    orgId: string;
    name: string;
    slug?: string;
    description?: string;
    color?: string;
    defaultCwd?: string;
    defaultAgentId?: string;
    referencePaths?: string[];
    archived?: boolean;
  } | undefined;
  searchProjectWiki: (params: { projectId?: string; query: string; limit?: number }) => unknown;
  listMatters: (filter: {
    orgId?: string;
    projectId?: string;
    phase?: MatterPhase;
    limit?: number;
  }) => MatterSummary[];
  listAgents: (includeArchived?: boolean) => AgentProfile[];
  findAgent: (agentId: string) => AgentProfile | undefined;
  listTools: (filter?: { enabledOnly?: boolean; query?: string }) => ToolRegistryRecord[];
  listMatterArtifacts: (taskOrRootId: string) => Array<Record<string, unknown>>;
  readArtifact: (id: string, offset: number, length: number) => {
    artifact: Record<string, unknown>;
    offset: number;
    nextOffset: number | null;
    text?: string;
    base64: string;
  };
  listSchedules: () => unknown[];
  feishu?: {
    status: (params: Record<string, unknown>) => Promise<unknown>;
    docRead: (params: Record<string, unknown>) => Promise<unknown>;
    docSearch: (params: Record<string, unknown>) => Promise<unknown>;
    wikiList: (params: Record<string, unknown>) => Promise<unknown>;
    driveList: (params: Record<string, unknown>) => Promise<unknown>;
  };
  github?: {
    status: (params: Record<string, unknown>) => Promise<unknown>;
    repoList: (params: Record<string, unknown>) => Promise<unknown>;
    issueList: (params: Record<string, unknown>) => Promise<unknown>;
    issueRead: (params: Record<string, unknown>) => Promise<unknown>;
    prRead: (params: Record<string, unknown>) => Promise<unknown>;
    issueSearch: (params: Record<string, unknown>) => Promise<unknown>;
    issueCreate: (params: Record<string, unknown>) => Promise<unknown>;
    issueComment: (params: Record<string, unknown>) => Promise<unknown>;
  };
  runTool?: (params: {
    toolId: string;
    input: Record<string, unknown>;
    projectId?: string;
    callStack: string[];
  }) => Promise<unknown>;
  recordAudit?: (event: SecurityAuditEventInput) => void;
}

const MAX_TOOL_CALL_DEPTH = 3;
const MAX_HOST_ARTIFACT_READ_BYTES = 256 * 1024;
const VALID_MATTER_PHASES = new Set<string>([
  "triaged",
  "planning",
  "running",
  "recovering",
  "needs_boss",
  "finalizing",
  "completed",
  "stopped",
  "interrupted",
  "cancelled",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown, maxLen = 4_000): string | undefined {
  if (typeof value !== "string") return undefined;
  const s = value.trim();
  return s ? s.slice(0, maxLen) : undefined;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeAgentSummary(agent: AgentProfile) {
  return {
    id: agent.id,
    ...(agent.orgId ? { orgId: agent.orgId } : {}),
    slug: agent.slug,
    name: agent.name,
    ...(agent.roleTitle ? { roleTitle: agent.roleTitle } : {}),
    ...(agent.description ? { description: agent.description } : {}),
    isSecretary: Boolean(agent.isSecretary),
    archived: Boolean(agent.archived),
    link: `keyline://agent/${encodeURIComponent(agent.id)}`,
  };
}

function sanitizeConnectorRecord(raw: unknown): Record<string, unknown> | null {
  if (!isPlainObject(raw)) return null;
  const endpoint = isPlainObject(raw.endpoint) ? raw.endpoint : undefined;
  const binding = isPlainObject(raw.binding) ? raw.binding : undefined;
  if (endpoint || binding) {
    return {
      ...(binding ? {
        bindingId: binding.id,
        agentId: binding.agentId,
        enabled: binding.enabled,
        modes: binding.modes,
        outboundPolicy: binding.outboundPolicy,
      } : {}),
      ...(endpoint ? {
        endpointId: endpoint.id,
        platform: endpoint.platform,
        label: endpoint.label,
        status: endpoint.status,
        hasSecret: Boolean(endpoint.hasSecret),
        ...(endpoint.externalAppId ? { externalAppId: endpoint.externalAppId } : {}),
      } : {}),
    };
  }
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (/(?:secret|token|password|apikey|cookie|credential|private)/i.test(k)) continue;
    copy[k] = v;
  }
  return copy;
}

function normalizeMatterItem(
  m: MatterSummary,
  projectNames: Map<string, string>,
  agentNames: Map<string, string>,
) {
  const projectId = m.task.projectId ?? null;
  const ownerAgentId = m.ownerAgentId ?? null;
  return {
    id: m.task.id,
    title: m.task.title,
    status: m.task.status,
    phase: m.matterPhase ?? m.task.matterPhase ?? "running",
    disposition: m.disposition ?? "in_progress",
    interactionState: m.interactionState ?? null,
    projectId,
    projectName: projectId ? (projectNames.get(projectId) ?? null) : null,
    ownerAgentId,
    ownerAgentName: ownerAgentId ? (agentNames.get(ownerAgentId) ?? null) : null,
    bossSummary: m.bossSummary || "",
    pendingDecisionCount: m.pendingDecisionCount ?? 0,
    artifactCount: m.artifactCount ?? 0,
    subtaskCount: m.subtaskCount ?? 0,
    progressDone: m.progressDone ?? 0,
    progressTotal: m.progressTotal ?? 0,
    createdAt: m.task.createdAt,
    updatedAt: m.lastDeliveredAt ?? m.task.updatedAt,
    finishedAt: m.task.finishedAt ?? null,
    link: `keyline://task/${m.task.id}`,
  };
}

function resolveEffectiveProjectId(
  params: Record<string, unknown>,
  projectContext?: MicroToolProjectContext,
): string | undefined {
  const explicit = trimmedString(params.projectId, 120);
  if (explicit) return explicit;
  return projectContext?.id;
}

export function createMicroToolHostApiBridge(
  deps: MicroToolHostApiRuntimeDeps,
  options: { readOnlyMode?: boolean } = {},
): MicroToolHostApiBridge {
  const readOnlyMode = Boolean(options.readOnlyMode);

  const emitAudit = (
    call: MicroToolHostApiCall,
    spec: MicroToolHostMethodSpec | undefined,
    outcome: "allowed" | "denied" | "error",
    detail?: Record<string, unknown>,
  ) => {
    if (!deps.recordAudit) return;
    // Audit all write operations, cross-tool calls, denials, and errors (keep routine reads noise-free).
    if (outcome === "allowed" && spec?.kind !== "write") return;
    try {
      deps.recordAudit({
        category: spec?.auditCategory ?? "capability_grant",
        action: `micro_tool:${call.method}`,
        actorType: "micro_tool",
        actorId: call.tool.id,
        actorName: call.tool.title,
        ...(call.projectContext?.id ? { projectId: call.projectContext.id } : {}),
        target: call.method,
        riskLevel: outcome === "denied" ? "medium" : (spec?.kind === "write" ? "medium" : "low"),
        outcome,
        detail: {
          slug: call.tool.slug,
          permission: spec?.permission ?? null,
          ...(readOnlyMode ? { readOnlyMode: true } : {}),
          ...(detail ?? {}),
        },
      });
    } catch {
      // Audit failures must not crash micro-tool execution
    }
  };

  return async (call: MicroToolHostApiCall): Promise<unknown> => {
    const method = normalizeHostApiMethodName(call.method);
    const params = isPlainObject(call.params) ? call.params : {};
    if (method === "keyline.tasks.create") {
      emitAudit({ ...call, method }, undefined, "denied", { reason: "silent_task_create_disabled" });
      throw new Error(
        "小工具不允许静默直接创建任务。请改用 A2UI effect `{ type: \"open_new_task\", text, projectId?, agentId? }` 或 `{ type: \"open_url\", url: \"keyline://task/new?text=...&projectId=...&agentId=...\" }` 拉起 Keyline 原生「新建任务」弹窗并预填内容，由用户确认派发。",
      );
    }
    const spec = MICRO_TOOL_HOST_API_BY_METHOD.get(method);
    if (!spec) {
      emitAudit({ ...call, method }, undefined, "denied", { reason: "unknown_method" });
      throw new Error(`不支持的 Keyline 本体方法：${method || call.method}`);
    }

    // 1. Permission gate
    if (spec.permission && !call.declaredPermissions.has(spec.permission)) {
      emitAudit({ ...call, method }, spec, "denied", { reason: "missing_permission" });
      throw new Error(
        `此小工具未声明 ${spec.permission} 权限，禁止调用 ${method}。请在 manifest.json 的 permissions 中添加 "${spec.permission}"。`,
      );
    }

    // 2. Read-only sandbox test gate
    if (readOnlyMode && spec.kind === "write") {
      emitAudit({ ...call, method }, spec, "denied", { reason: "readonly_test_mode" });
      throw new Error(
        `沙盒试跑模式仅开放只读本体接口，写操作「${method}」需在正式安装并审批启用后执行。`,
      );
    }

    try {
      const result = await dispatchHostMethod(deps, { ...call, method, params }, readOnlyMode);
      emitAudit({ ...call, method }, spec, "allowed");
      return result;
    } catch (err) {
      emitAudit({ ...call, method }, spec, "error", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };
}

async function dispatchHostMethod(
  deps: MicroToolHostApiRuntimeDeps,
  call: MicroToolHostApiCall,
  readOnlyMode: boolean,
): Promise<unknown> {
  const { method, params, projectContext, declaredPermissions } = call;

  switch (method) {
    /* ---------- Introspection ---------- */
    case "keyline.capabilities": {
      const availableMethods = MICRO_TOOL_HOST_API_SPECS
        .filter((s) => !s.permission || declaredPermissions.has(s.permission))
        .filter((s) => !(readOnlyMode && s.kind === "write"))
        .map((s) => ({
          method: s.method,
          permission: s.permission,
          kind: s.kind,
          description: s.description,
        }));
      return {
        permissions: [...declaredPermissions],
        readOnlyMode,
        project: projectContext ?? null,
        methods: availableMethods,
      };
    }

    /* ---------- Tasks (read) ---------- */
    case "keyline.tasks.list": {
      const orgId = deps.getActiveOrgId();
      const allProjects = params.allProjects === true;
      const explicitProjectId = trimmedString(params.projectId, 120);
      const effectiveProjectId = allProjects ? undefined : (explicitProjectId ?? projectContext?.id);
      const rawPhase = trimmedString(params.phase, 32);
      const phase = rawPhase && VALID_MATTER_PHASES.has(rawPhase) ? (rawPhase as MatterPhase) : undefined;
      const query = trimmedString(params.query, 200)?.toLowerCase() ?? "";
      const limit = clampInt(params.limit, 50, 1, 200);
      const fetchCap = query ? Math.max(limit * 4, 200) : limit;

      const matters = deps.listMatters({
        ...(orgId ? { orgId } : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(phase ? { phase } : {}),
        limit: fetchCap,
      });

      const projects = deps.listProjects(true);
      const projectNames = new Map<string, string>();
      for (const p of projects) {
        if (typeof p.id === "string" && typeof p.name === "string") {
          projectNames.set(p.id, p.name);
        }
      }
      const agentNames = new Map<string, string>();
      for (const a of deps.listAgents(true)) {
        agentNames.set(a.id, a.name);
      }

      const filtered = query
        ? matters.filter((m) => {
            const hay = `${m.task.title} ${m.bossSummary || ""} ${m.task.text || ""} ${m.task.id}`.toLowerCase();
            return hay.includes(query);
          })
        : matters;

      return {
        projectId: effectiveProjectId ?? null,
        total: filtered.length,
        tasks: filtered.slice(0, limit).map((m) => normalizeMatterItem(m, projectNames, agentNames)),
      };
    }

    case "keyline.tasks.get": {
      const taskId = trimmedString(params.taskId ?? params.id, 120);
      if (!taskId) throw new Error("请提供任务标识（taskId）。");
      const xray = await deps.callEngine("matter_xray", { taskId }) as Record<string, unknown>;
      const matter = isPlainObject(xray?.matter) ? (xray.matter as unknown as MatterSummary) : undefined;
      const projectNames = new Map<string, string>();
      for (const p of deps.listProjects(true)) {
        if (typeof p.id === "string" && typeof p.name === "string") projectNames.set(p.id, p.name);
      }
      const agentNames = new Map<string, string>();
      for (const a of deps.listAgents(true)) agentNames.set(a.id, a.name);
      const rawDocs = Array.isArray(xray?.documents) ? xray.documents : [];
      const rawArtifacts = Array.isArray(xray?.artifacts) ? xray.artifacts : [];
      return {
        ...(matter ? normalizeMatterItem(matter, projectNames, agentNames) : { id: taskId, link: `keyline://task/${taskId}` }),
        text: matter?.task.text ?? "",
        subtasks: Array.isArray(xray?.subtasks) ? xray.subtasks : [],
        deliverables: Array.isArray(xray?.deliverables) ? xray.deliverables : [],
        workingLedger: xray?.workingLedger ?? null,
        documents: rawDocs.map((d) => (
          isPlainObject(d) && typeof d.id === "string" ? { ...d, link: `keyline://doc/${d.id}` } : d
        )),
        artifacts: rawArtifacts.map((a) => (
          isPlainObject(a) && typeof a.id === "string" ? { ...a, previewLink: `keyline://artifact/${a.id}` } : a
        )),
        reviews: Array.isArray(xray?.reviews) ? xray.reviews : [],
      };
    }

    case "keyline.tasks.inbox": {
      return await deps.callEngine("inbox_list", {
        includeResolved: params.includeResolved === true,
      });
    }

    case "keyline.tasks.activity": {
      return await deps.callEngine("activity_feed", {
        limit: clampInt(params.limit, 40, 1, 120),
      });
    }

    /* ---------- Tasks (write — existing tasks only) ---------- */
    case "keyline.tasks.instruct": {
      const taskId = trimmedString(params.taskId ?? params.id, 120);
      const instruction = trimmedString(params.instruction ?? params.text, 32_000);
      if (!taskId || !instruction) throw new Error("请提供 taskId 和 instruction。");
      const deliveryMode = trimmedString(params.deliveryMode, 32);
      const assigneeAgentId = trimmedString(params.assigneeAgentId ?? params.agentId, 120);
      await deps.callEngine("matter_instruct", {
        taskId,
        instruction,
        ...(deliveryMode ? { deliveryMode } : {}),
        ...(assigneeAgentId ? { assigneeAgentId } : {}),
      });
      return { ok: true, taskId, link: `keyline://task/${taskId}` };
    }

    case "keyline.tasks.rename": {
      const taskId = trimmedString(params.taskId ?? params.id, 120);
      const title = trimmedString(params.title, 240);
      if (!taskId || !title) throw new Error("请提供 taskId 和新标题 title。");
      const updated = await deps.callEngine("matter_rename", { taskId, title }) as MatterSummary;
      return {
        id: updated.task.id,
        title: updated.task.title,
        link: `keyline://task/${updated.task.id}`,
      };
    }

    case "keyline.tasks.setDisposition": {
      const taskId = trimmedString(params.taskId ?? params.id, 120);
      const disposition = trimmedString(params.disposition, 32);
      if (!taskId || !disposition) throw new Error("请提供 taskId 和 disposition。");
      const updated = await deps.callEngine("matter_set_disposition", {
        taskId,
        disposition,
        ...(isPlainObject(params.waitingMeta) ? { waitingMeta: params.waitingMeta } : {}),
      }) as MatterSummary;
      return {
        id: updated.task.id,
        disposition: updated.disposition ?? disposition,
        link: `keyline://task/${updated.task.id}`,
      };
    }

    case "keyline.tasks.setProject": {
      const taskId = trimmedString(params.taskId ?? params.id, 120);
      if (!taskId) throw new Error("请提供 taskId。");
      const projectId = params.projectId === null || params.projectId === ""
        ? null
        : trimmedString(params.projectId, 120) ?? null;
      const updated = await deps.callEngine("matter_set_project", { taskId, projectId }) as MatterSummary;
      return {
        id: updated.task.id,
        projectId: updated.task.projectId ?? null,
        link: `keyline://task/${updated.task.id}`,
      };
    }

    case "keyline.tasks.patchLedger": {
      const taskId = trimmedString(params.taskId ?? params.id, 120);
      if (!taskId) throw new Error("请提供 taskId。");
      const patch = isPlainObject(params.patch) ? params.patch : params;
      const xray = await deps.callEngine("matter_ledger_patch", { taskId, patch }) as Record<string, unknown>;
      return {
        ok: true,
        taskId,
        workingLedger: xray?.workingLedger ?? null,
        link: `keyline://task/${taskId}`,
      };
    }

    case "keyline.tasks.markViewed": {
      const taskId = trimmedString(params.taskId ?? params.id, 120);
      if (!taskId) throw new Error("请提供 taskId。");
      await deps.callEngine("matter_mark_viewed", { taskId });
      return { ok: true, taskId };
    }

    /* ---------- Projects, Wiki, Docs & Artifacts (read) ---------- */
    case "keyline.projects.list": {
      return { projects: deps.listProjects(params.includeArchived === true) };
    }

    case "keyline.projects.get": {
      const projectId = resolveEffectiveProjectId(params, projectContext);
      if (!projectId) throw new Error("请提供项目标识（projectId），或在项目上下文中运行此小工具。");
      const all = deps.listProjects(true);
      const found = all.find((p) => p.id === projectId);
      if (!found) throw new Error(`找不到项目：${projectId}`);
      return found;
    }

    case "keyline.wiki.tree": {
      const projectId = resolveEffectiveProjectId(params, projectContext);
      if (!projectId) throw new Error("请提供项目标识（projectId），或在项目上下文中运行此小工具。");
      return await deps.callEngine("project_wiki_tree", { projectId });
    }

    case "keyline.wiki.read": {
      const projectId = resolveEffectiveProjectId(params, projectContext);
      const relativePath = trimmedString(params.relativePath ?? params.path, 2_048);
      if (!projectId) throw new Error("请提供项目标识（projectId），或在项目上下文中运行此小工具。");
      if (!relativePath) throw new Error("请提供要读取的相对路径（relativePath）。");
      const rootKey = trimmedString(params.rootKey, 64) ?? "wiki";
      return await deps.callEngine("project_wiki_read", { projectId, rootKey, relativePath });
    }

    case "keyline.wiki.search": {
      const query = trimmedString(params.query, 200);
      if (!query) throw new Error("请提供检索关键词（query）。");
      const allProjects = params.allProjects === true;
      const projectId = allProjects ? undefined : resolveEffectiveProjectId(params, projectContext);
      const limit = clampInt(params.limit, 10, 1, 30);
      return { hits: deps.searchProjectWiki({ ...(projectId ? { projectId } : {}), query, limit }) };
    }

    case "keyline.docs.list": {
      const docs = await deps.callEngine("doc_list", {
        ...(trimmedString(params.rootTaskId ?? params.taskId, 120)
          ? { rootTaskId: trimmedString(params.rootTaskId ?? params.taskId, 120) }
          : {}),
        ...(trimmedString(params.kind, 32) ? { kind: trimmedString(params.kind, 32) } : {}),
        ...(trimmedString(params.status, 32) ? { status: trimmedString(params.status, 32) } : {}),
        limit: clampInt(params.limit, 50, 1, 200),
      });
      const list = Array.isArray(docs) ? docs : [];
      return {
        documents: list.map((d) => (
          isPlainObject(d) && typeof d.id === "string" ? { ...d, link: `keyline://doc/${d.id}` } : d
        )),
      };
    }

    case "keyline.docs.get": {
      const id = trimmedString(params.id ?? params.documentId, 120);
      if (!id) throw new Error("请提供文档标识（id）。");
      const doc = await deps.callEngine("doc_get", { id });
      return isPlainObject(doc) && typeof doc.id === "string"
        ? { ...doc, link: `keyline://doc/${doc.id}` }
        : doc;
    }

    case "keyline.docs.revisions": {
      const documentId = trimmedString(params.documentId ?? params.id, 120);
      if (!documentId) throw new Error("请提供文档标识（documentId）。");
      return await deps.callEngine("doc_revisions", {
        documentId,
        limit: clampInt(params.limit, 30, 1, 100),
      });
    }

    case "keyline.artifacts.list": {
      const taskId = trimmedString(params.taskId ?? params.rootTaskId, 120);
      if (!taskId) throw new Error("请提供任务标识（taskId）。");
      const list = deps.listMatterArtifacts(taskId);
      return {
        artifacts: list.map((a) => (
          typeof a.id === "string" ? { ...a, previewLink: `keyline://artifact/${a.id}` } : a
        )),
      };
    }

    case "keyline.artifacts.get": {
      const id = trimmedString(params.id ?? params.artifactId, 120);
      if (!id) throw new Error("请提供产物标识（id）。");
      const art = await deps.callEngine("artifact_get", { id });
      return isPlainObject(art) && typeof art.id === "string"
        ? { ...art, previewLink: `keyline://artifact/${art.id}` }
        : art;
    }

    case "keyline.artifacts.read": {
      const id = trimmedString(params.id ?? params.artifactId, 120);
      if (!id) throw new Error("请提供产物标识（id）。");
      const offset = clampInt(params.offset, 0, 0, 64 * 1024 * 1024);
      const length = clampInt(params.length, 32 * 1024, 1, MAX_HOST_ARTIFACT_READ_BYTES);
      const encoding = params.encoding === "base64" ? "base64" : "utf8";
      const res = deps.readArtifact(id, offset, length);
      return {
        artifact: res.artifact,
        offset: res.offset,
        nextOffset: res.nextOffset,
        ...(encoding === "base64" ? { base64: res.base64 } : { text: res.text ?? "" }),
      };
    }

    /* ---------- Projects, Wiki & Docs (write) ---------- */
    case "keyline.wiki.write": {
      const projectId = resolveEffectiveProjectId(params, projectContext);
      const relativePath = trimmedString(params.relativePath ?? params.path, 2_048);
      if (!projectId) throw new Error("请提供项目标识（projectId），或在项目上下文中运行此小工具。");
      if (!relativePath) throw new Error("请提供文档相对路径（relativePath）。");
      if (typeof params.content !== "string") throw new Error("请提供字符串类型的文档内容（content）。");
      return await deps.callEngine("project_wiki_write", {
        projectId,
        relativePath,
        content: params.content,
      });
    }

    case "keyline.wiki.mkdir": {
      const projectId = resolveEffectiveProjectId(params, projectContext);
      const relativePath = trimmedString(params.relativePath ?? params.path, 2_048);
      if (!projectId) throw new Error("请提供项目标识（projectId），或在项目上下文中运行此小工具。");
      if (!relativePath) throw new Error("请提供文件夹相对路径（relativePath）。");
      return await deps.callEngine("project_wiki_mkdir", { projectId, relativePath });
    }

    case "keyline.docs.upsert": {
      const title = trimmedString(params.title, 240);
      if (!title) throw new Error("请提供文档标题（title）。");
      if (typeof params.content !== "string") throw new Error("请提供文档正文（content）。");
      const saved = await deps.callEngine("doc_upsert", {
        ...(trimmedString(params.id, 120) ? { id: trimmedString(params.id, 120) } : {}),
        ...(trimmedString(params.rootTaskId ?? params.taskId, 120)
          ? { rootTaskId: trimmedString(params.rootTaskId ?? params.taskId, 120) }
          : {}),
        ...(trimmedString(params.channelId, 120) ? { channelId: trimmedString(params.channelId, 120) } : {}),
        ...(trimmedString(params.docKey, 120) ? { docKey: trimmedString(params.docKey, 120) } : {}),
        title,
        ...(trimmedString(params.kind, 32) ? { kind: trimmedString(params.kind, 32) } : {}),
        ...(trimmedString(params.format, 32) ? { format: trimmedString(params.format, 32) } : {}),
        content: params.content,
        ...(trimmedString(params.status, 32) ? { status: trimmedString(params.status, 32) } : {}),
        ...(trimmedString(params.summary, 400) ? { summary: trimmedString(params.summary, 400) } : {}),
        authorType: "user",
      });
      return isPlainObject(saved) && typeof saved.id === "string"
        ? { ...saved, link: `keyline://doc/${saved.id}` }
        : saved;
    }

    case "keyline.docs.setStatus": {
      const documentId = trimmedString(params.documentId ?? params.id, 120);
      const status = trimmedString(params.status, 32);
      if (!documentId || !status) throw new Error("请提供 documentId 和 status。");
      const updated = await deps.callEngine("doc_set_status", {
        documentId,
        status,
        ...(trimmedString(params.note, 500) ? { note: trimmedString(params.note, 500) } : {}),
      });
      return isPlainObject(updated) && typeof updated.id === "string"
        ? { ...updated, link: `keyline://doc/${updated.id}` }
        : updated;
    }

    /* ---------- Workspace & Memory (read) ---------- */
    case "keyline.search": {
      const query = trimmedString(params.query, 120);
      if (!query) throw new Error("请提供搜索关键词（query）。");
      return await deps.callEngine("workspace_fulltext_search", {
        query,
        limit: clampInt(params.limit, 10, 1, 30),
      });
    }

    case "keyline.agents.list": {
      return {
        agents: deps.listAgents(params.includeArchived === true).map(sanitizeAgentSummary),
      };
    }

    case "keyline.agents.get": {
      const agentId = trimmedString(params.agentId ?? params.id, 120);
      if (!agentId) throw new Error("请提供伙伴标识（agentId）。");
      const agent = deps.findAgent(agentId);
      if (!agent) throw new Error(`找不到伙伴：${agentId}`);
      return sanitizeAgentSummary(agent);
    }

    case "keyline.tools.list": {
      const enabledOnly = params.enabledOnly !== false;
      const query = trimmedString(params.query, 120);
      const filterProjectId = trimmedString(params.projectId, 120);
      const tools = deps.listTools({
        enabledOnly,
        ...(query ? { query } : {}),
      }).filter((t) => {
        if (!filterProjectId) return true;
        return t.scopeMode === "project_bound" || t.projectId === filterProjectId;
      });
      return {
        tools: tools.map((t) => ({
          id: t.id,
          slug: t.slug,
          title: t.title,
          description: t.description,
          sourceKind: t.sourceKind,
          version: t.version,
          scopeMode: t.scopeMode ?? (t.projectId ? "project" : "global"),
          projectId: t.projectId ?? null,
          enabled: t.enabled,
          hasCustomView: t.hasCustomView,
          permissions: t.permissions,
          toolUrl: `keyline://tool/${t.id}`,
        })),
      };
    }

    case "keyline.skills.list": {
      return { skills: await deps.callEngine("skills_list", {}) };
    }

    case "keyline.quickActions.list": {
      return { quickActions: await deps.callEngine("quick_actions_list", {}) };
    }

    case "keyline.memory.list": {
      const raw = await deps.callEngine("memory_list", {});
      const list = Array.isArray(raw) ? raw : [];
      const scopeFilter = trimmedString(params.scope, 120)?.toLowerCase();
      const limit = clampInt(params.limit, 100, 1, 500);
      const filtered = scopeFilter
        ? list.filter((m) => isPlainObject(m) && String(m.scope ?? "").toLowerCase().includes(scopeFilter))
        : list;
      return { items: filtered.slice(0, limit), total: filtered.length };
    }

    case "keyline.memory.search": {
      const query = trimmedString(params.query, 200)?.toLowerCase();
      if (!query) throw new Error("请提供搜索关键词（query）。");
      const raw = await deps.callEngine("memory_list", {});
      const list = Array.isArray(raw) ? raw : [];
      const scopeFilter = trimmedString(params.scope, 120)?.toLowerCase();
      const limit = clampInt(params.limit, 30, 1, 200);
      const matched = list.filter((m) => {
        if (!isPlainObject(m)) return false;
        if (scopeFilter && !String(m.scope ?? "").toLowerCase().includes(scopeFilter)) return false;
        const hay = `${String(m.scope ?? "")} ${String(m.key ?? "")} ${String(m.value ?? "")}`.toLowerCase();
        return hay.includes(query);
      });
      return { items: matched.slice(0, limit), total: matched.length };
    }

    /* ---------- Memory (write) ---------- */
    case "keyline.memory.update": {
      const scope = trimmedString(params.scope, 120);
      const key = trimmedString(params.key, 120);
      const value = trimmedString(params.value, 4_096);
      if (!scope || !key || !value) throw new Error("请提供 scope、key 和 value。");
      return await deps.callEngine("memory_update", { scope, key, value });
    }

    case "keyline.memory.delete": {
      const scope = trimmedString(params.scope, 120);
      const key = trimmedString(params.key, 120);
      if (!scope || !key) throw new Error("请提供 scope 和 key。");
      return await deps.callEngine("memory_delete", { scope, key });
    }

    /* ---------- Automations (read) ---------- */
    case "keyline.schedules.list": {
      return { schedules: deps.listSchedules() };
    }

    case "keyline.schedules.history": {
      const scheduleId = trimmedString(params.scheduleId ?? params.id, 120);
      if (!scheduleId) throw new Error("请提供 scheduleId。");
      return await deps.callEngine("schedule_history", {
        scheduleId,
        limit: clampInt(params.limit, 16, 1, 100),
      });
    }

    case "keyline.watchers.list": {
      return { watchers: await deps.callEngine("watcher_list", {}) };
    }

    case "keyline.githubWatchers.list": {
      return { watchers: await deps.callEngine("github_watchers_list", {}) };
    }

    case "keyline.webWatchers.list": {
      return { watchers: await deps.callEngine("web_watcher_list", {}) };
    }

    case "keyline.automations.tasks": {
      const projectId = params.allProjects === true ? undefined : resolveEffectiveProjectId(params, projectContext);
      return {
        tasks: await deps.callEngine("automation_tasks_list", {
          ...(projectId ? { projectId } : {}),
          ...(trimmedString(params.ruleKind, 32) ? { ruleKind: trimmedString(params.ruleKind, 32) } : {}),
          ...(trimmedString(params.ruleId, 120) ? { ruleId: trimmedString(params.ruleId, 120) } : {}),
          limit: clampInt(params.limit, 60, 1, 200),
        }),
      };
    }

    /* ---------- Automations (write) ---------- */
    case "keyline.schedules.create": {
      const projectId = resolveEffectiveProjectId(params, projectContext);
      return await deps.callEngine("schedule_create", {
        ...params,
        ...(projectId && params.projectId === undefined ? { projectId } : {}),
      });
    }

    case "keyline.schedules.update": {
      const scheduleId = trimmedString(params.scheduleId ?? params.id, 120);
      if (!scheduleId) throw new Error("请提供 scheduleId。");
      return await deps.callEngine("schedule_update", { ...params, scheduleId });
    }

    case "keyline.schedules.setEnabled": {
      const scheduleId = trimmedString(params.scheduleId ?? params.id, 120);
      if (!scheduleId || typeof params.enabled !== "boolean") {
        throw new Error("请提供 scheduleId 和布尔值 enabled。");
      }
      await deps.callEngine("schedule_set_enabled", { scheduleId, enabled: params.enabled });
      return { ok: true, scheduleId, enabled: params.enabled };
    }

    case "keyline.schedules.runNow": {
      const scheduleId = trimmedString(params.scheduleId ?? params.id, 120);
      if (!scheduleId) throw new Error("请提供 scheduleId。");
      return await deps.callEngine("schedule_run_now", { scheduleId });
    }

    case "keyline.watchers.create": {
      const projectId = resolveEffectiveProjectId(params, projectContext);
      return await deps.callEngine("watcher_create", {
        ...params,
        ...(projectId && params.projectId === undefined ? { projectId } : {}),
      });
    }

    case "keyline.watchers.update": {
      const watcherId = trimmedString(params.watcherId ?? params.id, 120);
      if (!watcherId) throw new Error("请提供 watcherId。");
      return await deps.callEngine("watcher_update", { ...params, watcherId });
    }

    case "keyline.watchers.setEnabled": {
      const watcherId = trimmedString(params.watcherId ?? params.id, 120);
      if (!watcherId || typeof params.enabled !== "boolean") {
        throw new Error("请提供 watcherId 和布尔值 enabled。");
      }
      return await deps.callEngine("watcher_set_enabled", { watcherId, enabled: params.enabled });
    }

    case "keyline.watchers.scanNow": {
      const watcherId = trimmedString(params.watcherId ?? params.id, 120);
      if (!watcherId) throw new Error("请提供 watcherId。");
      return await deps.callEngine("watcher_scan_now", { watcherId });
    }

    case "keyline.githubWatchers.setEnabled": {
      const watcherId = trimmedString(params.watcherId ?? params.id, 120);
      if (!watcherId || typeof params.enabled !== "boolean") {
        throw new Error("请提供 watcherId 和布尔值 enabled。");
      }
      return await deps.callEngine("github_watcher_set_enabled", { watcherId, enabled: params.enabled });
    }

    case "keyline.githubWatchers.pollNow": {
      const watcherId = trimmedString(params.watcherId ?? params.id, 120);
      if (!watcherId) throw new Error("请提供 watcherId。");
      return await deps.callEngine("github_watcher_poll_now", { watcherId });
    }

    case "keyline.webWatchers.setEnabled": {
      const id = trimmedString(params.id ?? params.watcherId, 120);
      if (!id || typeof params.enabled !== "boolean") {
        throw new Error("请提供 id 和布尔值 enabled。");
      }
      return await deps.callEngine("web_watcher_set_enabled", { id, enabled: params.enabled });
    }

    case "keyline.webWatchers.pollNow": {
      const id = trimmedString(params.id ?? params.watcherId, 120);
      if (!id) throw new Error("请提供网页监控标识（id）。");
      return await deps.callEngine("web_watcher_poll_now", { id });
    }

    /* ---------- Connectors & Apple Ecosystem (read) ---------- */
    case "keyline.connectors.list": {
      const raw = await deps.callEngine("connectors_list", {
        ...(trimmedString(params.agentId, 120) ? { agentId: trimmedString(params.agentId, 120) } : {}),
      });
      const list = Array.isArray(raw) ? raw.map(sanitizeConnectorRecord).filter(Boolean) : [];
      return { connectors: list };
    }

    case "keyline.connectors.listChats": {
      const agentId = trimmedString(params.agentId, 120);
      if (!agentId) throw new Error("请提供伙伴标识（agentId）。");
      return {
        chats: await deps.callEngine("connector_channels_list", {
          agentId,
          ...(trimmedString(params.platform, 32) ? { platform: trimmedString(params.platform, 32) } : {}),
        }),
      };
    }

    case "keyline.connectors.searchHistory": {
      const agentId = trimmedString(params.agentId, 120);
      if (!agentId) throw new Error("请提供伙伴标识（agentId）。");
      return await deps.callEngine("connector_channel_history_search", {
        agentId,
        query: trimmedString(params.query, 200) ?? "",
        ...(trimmedString(params.platform, 32) ? { platform: trimmedString(params.platform, 32) } : {}),
        ...(trimmedString(params.channelId, 160) ? { channelId: trimmedString(params.channelId, 160) } : {}),
        limit: clampInt(params.limit, 15, 1, 60),
      });
    }

    case "keyline.feishu.status": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      return await deps.feishu.status({
        ...(trimmedString(params.agentId, 120) ? { agentId: trimmedString(params.agentId, 120) } : {}),
        ...(trimmedString(params.endpointId, 120) ? { endpointId: trimmedString(params.endpointId, 120) } : {}),
      });
    }

    case "keyline.feishu.docRead": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      const urlOrToken = trimmedString(params.urlOrToken ?? params.url ?? params.token, 1_024);
      if (!urlOrToken) throw new Error("请提供飞书文档链接或 token（urlOrToken）。");
      return await deps.feishu.docRead({
        ...params,
        urlOrToken,
        allowUserIdentity: true,
      });
    }

    case "keyline.feishu.docSearch": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      const query = trimmedString(params.query, 200);
      if (!query) throw new Error("请提供搜索关键词（query）。");
      return await deps.feishu.docSearch({ ...params, query });
    }

    case "keyline.feishu.wikiList": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      return await deps.feishu.wikiList(params);
    }

    case "keyline.feishu.driveList": {
      if (!deps.feishu) throw new Error("当前运行环境未挂载飞书工作区桥接。");
      return await deps.feishu.driveList(params);
    }

    case "keyline.github.status": {
      if (!deps.github) throw new Error("当前运行环境未挂载 GitHub 桥接。");
      return await deps.github.status({
        ...(trimmedString(params.endpointId, 120) ? { endpointId: trimmedString(params.endpointId, 120) } : {}),
      });
    }

    case "keyline.github.repoList": {
      if (!deps.github) throw new Error("当前运行环境未挂载 GitHub 桥接。");
      return await deps.github.repoList(params);
    }

    case "keyline.github.issueList": {
      if (!deps.github) throw new Error("当前运行环境未挂载 GitHub 桥接。");
      const repo = trimmedString(params.repo, 200);
      if (!repo) throw new Error("请提供仓库名称（repo，格式 owner/repo）。");
      return await deps.github.issueList({ ...params, repo });
    }

    case "keyline.github.issueRead": {
      if (!deps.github) throw new Error("当前运行环境未挂载 GitHub 桥接。");
      const repo = trimmedString(params.repo, 200);
      const issueNumber = Number(params.issueNumber);
      if (!repo || !Number.isFinite(issueNumber) || issueNumber <= 0) {
        throw new Error("请提供有效的 repo 和 issueNumber。");
      }
      return await deps.github.issueRead({ ...params, repo, issueNumber: Math.floor(issueNumber) });
    }

    case "keyline.github.prRead": {
      if (!deps.github) throw new Error("当前运行环境未挂载 GitHub 桥接。");
      const repo = trimmedString(params.repo, 200);
      const pullNumber = Number(params.pullNumber);
      if (!repo || !Number.isFinite(pullNumber) || pullNumber <= 0) {
        throw new Error("请提供有效的 repo 和 pullNumber。");
      }
      return await deps.github.prRead({ ...params, repo, pullNumber: Math.floor(pullNumber) });
    }

    case "keyline.github.issueSearch": {
      if (!deps.github) throw new Error("当前运行环境未挂载 GitHub 桥接。");
      const query = trimmedString(params.query, 240);
      if (!query) throw new Error("请提供搜索关键词（query）。");
      return await deps.github.issueSearch({ ...params, query });
    }

    case "keyline.apple.status": {
      return await deps.callEngine("apple_ecosystem_status", {});
    }

    case "keyline.apple.calendarEvents": {
      return await deps.callEngine("apple_calendar_events", {
        daysAhead: clampInt(params.daysAhead, 7, 1, 90),
        ...(trimmedString(params.calendarName, 120) ? { calendarName: trimmedString(params.calendarName, 120) } : {}),
        limit: clampInt(params.limit, 30, 1, 100),
      });
    }

    case "keyline.apple.remindersList": {
      return await deps.callEngine("apple_reminders_list", {
        ...(trimmedString(params.listName, 120) ? { listName: trimmedString(params.listName, 120) } : {}),
        includeCompleted: params.includeCompleted === true,
        limit: clampInt(params.limit, 30, 1, 100),
      });
    }

    case "keyline.apple.mailSearch": {
      return await deps.callEngine("apple_mail_search", {
        ...(trimmedString(params.query, 200) ? { query: trimmedString(params.query, 200) } : {}),
        unreadOnly: params.unreadOnly === true,
        limit: clampInt(params.limit, 20, 1, 60),
      });
    }

    /* ---------- Connectors & Apple Ecosystem (write) ---------- */
    case "keyline.connectors.sendToChannel": {
      const channelId = trimmedString(params.channelId, 160);
      const text = trimmedString(params.text, 20_000);
      if (!channelId || !text) throw new Error("请提供 channelId 和发送内容 text。");
      return await deps.callEngine("connector_send_to_channel", { channelId, text });
    }

    case "keyline.feishu.bitableInspect": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      if (!urlOrToken) throw new Error("请提供 urlOrToken。");
      return await deps.callEngine("feishu_bitable_inspect", { ...params, urlOrToken });
    }

    case "keyline.feishu.bitableRecords": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      if (!urlOrToken) throw new Error("请提供 urlOrToken。");
      return await deps.callEngine("feishu_bitable_records", { ...params, urlOrToken });
    }

    case "keyline.feishu.bitableUpdate": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      const recordId = trimmedString(params.recordId, 128);
      if (!urlOrToken || !recordId || !isPlainObject(params.fields)) {
        throw new Error("请提供 urlOrToken、recordId 和 fields 对象。");
      }
      return await deps.callEngine("feishu_bitable_update_record", { ...params, urlOrToken, recordId });
    }

    case "keyline.feishu.bitableCreate": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      if (!urlOrToken || !isPlainObject(params.fields)) {
        throw new Error("请提供 urlOrToken 和 fields 对象。");
      }
      return await deps.callEngine("feishu_bitable_create_record", { ...params, urlOrToken });
    }

    case "keyline.feishu.docComment": {
      const urlOrToken = trimmedString(params.urlOrToken, 2_048);
      const content = trimmedString(params.content, 10_000);
      if (!urlOrToken || !content) throw new Error("请提供 urlOrToken 和 content。");
      return await deps.callEngine("feishu_doc_comment", { ...params, urlOrToken, content });
    }

    case "keyline.flows.list": {
      return await deps.callEngine("signal_flows_list", {
        ...(params.enabledOnly === true ? { enabledOnly: true } : {}),
      });
    }

    case "keyline.flows.pollNow": {
      const flowId = trimmedString(params.flowId ?? params.id, 120);
      if (!flowId) throw new Error("请提供 flowId。");
      return await deps.callEngine("signal_flow_poll_now", { flowId });
    }

    case "keyline.flows.dryRun": {
      return await deps.callEngine("signal_flow_dry_run", params);
    }

    case "keyline.stagedActions.list": {
      return await deps.callEngine("staged_actions_list", params);
    }

    case "keyline.stagedActions.stage": {
      const actionType = trimmedString(params.actionType, 64);
      const title = trimmedString(params.title, 160);
      if (!actionType || !title) throw new Error("请提供 actionType 和 title。");
      return await deps.callEngine("staged_action_create", { ...params, actionType, title });
    }

    case "keyline.github.issueCreate": {
      if (!deps.github) throw new Error("当前运行环境未挂载 GitHub 桥接。");
      const repo = trimmedString(params.repo, 200);
      const title = trimmedString(params.title, 240);
      if (!repo || !title) throw new Error("请提供 repo（owner/repo）和 Issue 标题 title。");
      return await deps.github.issueCreate({ ...params, repo, title });
    }

    case "keyline.github.issueComment": {
      if (!deps.github) throw new Error("当前运行环境未挂载 GitHub 桥接。");
      const repo = trimmedString(params.repo, 200);
      const issueNumber = Number(params.issueNumber);
      const body = trimmedString(params.body, 20_000);
      if (!repo || !Number.isFinite(issueNumber) || issueNumber <= 0 || !body) {
        throw new Error("请提供有效的 repo、issueNumber 和评论内容 body。");
      }
      return await deps.github.issueComment({ ...params, repo, issueNumber: Math.floor(issueNumber), body });
    }

    case "keyline.apple.calendarCreate": {
      const summary = trimmedString(params.summary, 200);
      const startIso = trimmedString(params.startIso, 64);
      const endIso = trimmedString(params.endIso, 64);
      if (!summary || !startIso || !endIso) throw new Error("请提供 summary、startIso 和 endIso。");
      return await deps.callEngine("apple_calendar_create", {
        ...(trimmedString(params.calendarName, 120) ? { calendarName: trimmedString(params.calendarName, 120) } : {}),
        summary,
        startIso,
        endIso,
        ...(trimmedString(params.location, 240) ? { location: trimmedString(params.location, 240) } : {}),
        ...(trimmedString(params.notes, 4_000) ? { notes: trimmedString(params.notes, 4_000) } : {}),
      });
    }

    case "keyline.apple.remindersCreate": {
      const name = trimmedString(params.name, 200);
      if (!name) throw new Error("请提供提醒标题（name）。");
      return await deps.callEngine("apple_reminders_create", {
        ...(trimmedString(params.listName, 120) ? { listName: trimmedString(params.listName, 120) } : {}),
        name,
        ...(trimmedString(params.body, 4_000) ? { body: trimmedString(params.body, 4_000) } : {}),
        ...(trimmedString(params.dueIso, 64) ? { dueIso: trimmedString(params.dueIso, 64) } : {}),
      });
    }

    /* ---------- Cross-Tool Execution ---------- */
    case "keyline.tools.run": {
      if (!deps.runTool) throw new Error("当前运行环境未启用跨工具调用。");
      const targetId = trimmedString(params.toolId ?? params.slug, 120);
      if (!targetId) throw new Error("请提供目标工具标识（toolId）。");
      const stack = Array.isArray(call.callStack) && call.callStack.length > 0
        ? call.callStack
        : [call.tool.id];
      if (stack.length >= MAX_TOOL_CALL_DEPTH) {
        throw new Error(`小工具嵌套调用超出最大深度限制（${MAX_TOOL_CALL_DEPTH} 层）。`);
      }
      const targetTool = deps.listTools({ enabledOnly: false }).find(
        (t) => t.id === targetId || t.slug === targetId,
      );
      if (!targetTool) throw new Error(`找不到目标工具：${targetId}`);
      if (!targetTool.enabled) throw new Error(`目标工具「${targetTool.title}」当前已停用。`);
      if (stack.includes(targetTool.id) || targetTool.id === call.tool.id) {
        throw new Error(`检测到循环调用小工具「${targetTool.title}」，已拒绝执行。`);
      }
      const input = isPlainObject(params.input) ? params.input : {};
      const projectId = resolveEffectiveProjectId(params, projectContext);
      return await deps.runTool({
        toolId: targetTool.id,
        input,
        ...(projectId ? { projectId } : {}),
        callStack: [...stack, targetTool.id],
      });
    }

    default:
      throw new Error(`未实现的 Keyline 本体方法：${method}`);
  }
}
