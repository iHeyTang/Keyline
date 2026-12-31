import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { localRuntimePath } from "./windows-path.ts";
import { join, resolve } from "node:path";
import { DEFAULT_MATTER_RELAY_MAX_HOPS } from "./matter-relay.ts";
import { ALL_RUNTIME_PRESETS } from "./runtime-catalog.ts";
import {
  DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, DEFAULT_EXECUTION_SAFETY_MODE, UNBOUND_RUNTIME_PROVIDER_ID,
  DEFAULT_SECRETARY_AGENT_ID, DEFAULT_SECRETARY_CHANNEL_ID, DECLINE_PROPOSALS_OPTION_ID, boundText,
  type ActivityFeedItem, type AgentAvatar, type AgentContextResource, type AgentContextRules,
  type AgentMcpPolicy, type AgentMcpServerConfig, type AgentMemoryMode, type AgentMofliConfig, type AgentProfile, type AgentProfileInput,
  type ApprovalActionKind, type ApprovalRequest, type ApprovalRequestInput, type ApprovalStatus,
  type BuiltinToolSyncItem,
  type Channel, type ChannelGuardrails, type ChannelInput, type ChannelKind, type ChannelMember,
  type ChannelMemberInput, type ChannelRole, type ChannelSession, type ChannelSessionStatus,
  type DecisionOption, type ExecutionSafetyMode,
  type MailboxKind, type MailboxMessage, type MailboxMessageInput,
  type MatterDocument, type MatterDocumentFormat, type MatterDocumentInput, type MatterDocumentKind,
  type MatterDocumentRevision, type MatterDocumentStatus, type MatterEdge,
  type McpServerInput, type McpServerRecord, type McpServerTransport,
  type Organization, type OrganizationInput,
  type SpaceDeviceBinding,
  type TaskProject, type TaskProjectInput,
  type QuickAction, type QuickActionAcceptsInput, type QuickActionInput, type QuickActionKind, type QuickActionRunMode, type QuickActionTransform,
  type ReviewVerdict, type RuntimeKind, type RuntimePreset, type RuntimeProviderInput, type RuntimeProviderRecord,
  type TaskReview, type ToolRegistryInput, type ToolRegistryRecord, type ToolScopeMode, type ToolSourceKind, type WorkspacePolicy,
} from "./protocol.ts";

export const RUNTIME_KINDS: RuntimeKind[] = ["acp_local", "cli_process"];
export const SAFETY_MODES: ExecutionSafetyMode[] = ["readonly", "workspace_write", "approve_high_risk", "auto_approve", "full_auto"];
export const RUNTIME_PRESETS: readonly RuntimePreset[] = ALL_RUNTIME_PRESETS;
export const WORKSPACE_POLICIES: WorkspacePolicy[] = ["shared", "isolated_dir", "git_worktree"];
export const MEMORY_MODES: AgentMemoryMode[] = ["shared_global", "private_only", "read_global_write_private"];
export const CHANNEL_KINDS: ChannelKind[] = ["direct", "team"];
export const CHANNEL_ROLES: ChannelRole[] = ["leader", "worker", "reviewer"];
export const MAILBOX_KINDS: MailboxKind[] = [
  "delegate", "question", "answer", "handoff", "review_request", "review_verdict", "status",
  "failure_report", "recovery_action", "escalation", "boss_instruction",
];
export const DECIDED_REVIEW_VERDICTS: Exclude<ReviewVerdict, "pending">[] = ["approved", "changes_requested", "escalated"];
export const RESOLVED_APPROVAL_STATUSES: Exclude<ApprovalStatus, "pending">[] = ["approved", "rejected", "expired"];
export const APPROVAL_ACTIONS: ApprovalActionKind[] = [
  "outside_cwd_write", "system_change", "destructive_command", "extension_write", "schedule_write",
  "owner_escalation", "tool_publish", "plan_approval", "budget_override",
  "external_send", "cross_channel_history", "browser_takeover", "secret_input", "capability_grant",
];
export const APPROVAL_STATUSES: ApprovalStatus[] = ["pending", "approved", "rejected", "expired"];
export const QUICK_ACTION_KINDS: QuickActionKind[] = ["agent_prompt", "extension", "transform_copy"];
export const QUICK_ACTION_TRANSFORMS: QuickActionTransform[] = [
  "strip_formatting", "json_format", "json_minify", "url_decode", "url_encode",
];
export const QUICK_ACTION_ACCEPTS: QuickActionAcceptsInput[] = ["any", "text", "image", "file", "folder", "none"];
export const CONTEXT_RESOURCES: AgentContextResource[] = ["text", "code", "image", "file", "folder", "url"];

export function normalizeQuickActionExtensions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().toLowerCase().replace(/^\*\./, ".").replace(/^\.+/, "");
    if (!clean || clean.length > 15 || !/^[a-z0-9][a-z0-9._+-]*$/.test(clean)) continue;
    const normalized = `.${clean}`;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 24) break;
  }
  return out;
}

export function normalizeMatchRulesList(raw: unknown, maxItemLen = 128, maxItems = 24): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (!clean || clean.length > maxItemLen) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeMofliConfig(raw: unknown): AgentMofliConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Mofli 形象配置格式无效。");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error("不支持的 Mofli 形象配置版本。");
  }
  const skinRaw = obj.skin;
  if (!skinRaw || typeof skinRaw !== "object" || Array.isArray(skinRaw)) {
    throw new Error("Mofli 形象缺少皮肤配置。");
  }
  const skin = skinRaw as Record<string, unknown>;
  if (
    skin.version !== 1
    || typeof skin.id !== "string"
    || !skin.id.trim()
    || typeof skin.name !== "string"
    || !skin.name.trim()
    || typeof skin.rig !== "string"
    || !skin.rig.trim()
    || !skin.colors
    || typeof skin.colors !== "object"
    || Array.isArray(skin.colors)
  ) {
    throw new Error("Mofli 皮肤配置无效。");
  }
  const rigConfigRaw = obj.rigConfig;
  const poseRaw = obj.pose;
  if (
    !rigConfigRaw || typeof rigConfigRaw !== "object" || Array.isArray(rigConfigRaw)
    || !poseRaw || typeof poseRaw !== "object" || Array.isArray(poseRaw)
  ) {
    throw new Error("Mofli 形象参数无效。");
  }
  for (const field of [rigConfigRaw, poseRaw]) {
    for (const val of Object.values(field as Record<string, unknown>)) {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new Error("Mofli 形象参数包含非数字字段。");
      }
    }
  }
  if (!Array.isArray(obj.attachments) || obj.attachments.length > 16) {
    throw new Error("Mofli 饰品列表无效或超过 16 个上限。");
  }
  const attachments: AgentMofliConfig["attachments"] = obj.attachments.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Mofli 饰品条目无效。");
    }
    const item = entry as Record<string, unknown>;
    if (
      item.version !== 1
      || typeof item.id !== "string"
      || !item.id.trim()
      || typeof item.type !== "string"
      || !item.type.trim()
    ) {
      throw new Error("Mofli 饰品条目缺少必需字段。");
    }
    let parameters: Record<string, number> | undefined;
    if (item.parameters !== undefined) {
      if (!item.parameters || typeof item.parameters !== "object" || Array.isArray(item.parameters)) {
        throw new Error("Mofli 饰品参数无效。");
      }
      parameters = {};
      for (const [k, v] of Object.entries(item.parameters as Record<string, unknown>)) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new Error("Mofli 饰品参数包含非数字字段。");
        }
        parameters[k] = v;
      }
    }
    let color: string | undefined;
    if (item.color !== undefined) {
      if (typeof item.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(item.color.trim())) {
        throw new Error("Mofli 饰品颜色格式无效。");
      }
      color = item.color.trim();
    }
    return {
      id: item.id.trim().slice(0, 64),
      type: item.type.trim().slice(0, 64),
      version: 1,
      ...(parameters ? { parameters } : {}),
      ...(color ? { color } : {}),
    };
  });
  let customAttachments: Array<Record<string, unknown>> | undefined;
  if (obj.customAttachments !== undefined) {
    if (!Array.isArray(obj.customAttachments) || obj.customAttachments.length > 12) {
      throw new Error("Mofli 自定义饰品定义列表无效或超过 12 个上限。");
    }
    const sanitized: Array<Record<string, unknown>> = [];
    for (const entry of obj.customAttachments) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("Mofli 自定义饰品定义无效。");
      }
      const def = entry as Record<string, unknown>;
      if (def.version !== 1 || typeof def.id !== "string" || !def.id.trim()) {
        throw new Error("Mofli 自定义饰品定义缺少必需字段。");
      }
      sanitized.push(structuredClone(def));
    }
    if (sanitized.length > 0) {
      customAttachments = sanitized;
    }
  }
  const cleaned: AgentMofliConfig = {
    version: 1,
    skin: structuredClone(skin) as AgentMofliConfig["skin"],
    rigConfig: { ...(rigConfigRaw as Record<string, number>) },
    pose: { ...(poseRaw as Record<string, number>) },
    attachments,
    ...(customAttachments ? { customAttachments } : {}),
  };
  if (JSON.stringify(cleaned).length > 64_000) {
    throw new Error("Mofli 形象配置体积过大（上限 64 KB）。");
  }
  return cleaned;
}

export function normalizeContextRules(value: unknown): AgentContextRules | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const resources = Array.isArray(raw.resources)
    ? [...new Set(raw.resources.filter((r): r is AgentContextResource =>
      typeof r === "string" && CONTEXT_RESOURCES.includes(r as AgentContextResource)))]
    : [];
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : resources.length > 0;
  const extensions = Array.isArray(raw.extensions)
    ? [...new Set(raw.extensions
      .filter((s): s is string => typeof s === "string")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0 && s.length <= 24)
      .map((s) => (s.startsWith(".") ? s : `.${s}`)))]
      .slice(0, 32)
    : undefined;
  const keywords = Array.isArray(raw.keywords)
    ? [...new Set(raw.keywords
      .filter((s): s is string => typeof s === "string")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0 && s.length <= 48))]
      .slice(0, 32)
    : undefined;
  const apps = normalizeMatchRulesList(raw.apps, 80, 24);
  const urlPatterns = normalizeMatchRulesList(raw.urlPatterns, 200, 24);
  const actionLabel = typeof raw.actionLabel === "string" && raw.actionLabel.trim()
    ? boundText(raw.actionLabel.trim(), 120)
    : undefined;
  const promptTemplate = typeof raw.promptTemplate === "string" && raw.promptTemplate.trim()
    ? boundText(raw.promptTemplate.trim(), 4_000)
    : undefined;
  if (!enabled && resources.length === 0 && !apps.length && !urlPatterns.length && !actionLabel && !promptTemplate) return undefined;
  return {
    enabled,
    resources,
    ...(extensions?.length ? { extensions } : {}),
    ...(keywords?.length ? { keywords } : {}),
    ...(apps.length ? { apps } : {}),
    ...(urlPatterns.length ? { urlPatterns } : {}),
    ...(actionLabel ? { actionLabel } : {}),
    ...(promptTemplate ? { promptTemplate } : {}),
  };
}

export const BUILTIN_PAPERCLIP_META: Record<string, {
  roleTitle: string;
  reportsToAgentId?: string;
  contextRules: AgentContextRules;
}> = {
  [DEFAULT_AGENT_ID]: {
    roleTitle: "个人伙伴",
    contextRules: {
      enabled: true,
      resources: ["text", "url", "image", "file"],
      actionLabel: "总结要点或解答",
      promptTemplate: "请阅读并处理以下内容，给出清晰简洁的结果：\n\n{{input}}",
    },
  },
};

export const SAFE_ID = /^[a-z0-9][a-z0-9:._-]{0,63}$/i;
export const SAFE_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const DEFAULT_MCP_POLICY: AgentMcpPolicy = {
  team: true,
  artifacts: true,
  memoryRead: true,
  memoryWrite: true,
  extensions: true,
};

export const LEGACY_DEFAULT_TASK_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_TASK_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_TASK_TOTAL_TIMEOUT_MS = 120 * 60 * 1000;

export const DEFAULT_CHANNEL_GUARDRAILS: ChannelGuardrails = {
  maxReviewRounds: 3,
  maxHops: DEFAULT_MATTER_RELAY_MAX_HOPS,
  taskTimeoutMs: DEFAULT_TASK_TOTAL_TIMEOUT_MS,
  taskIdleTimeoutMs: DEFAULT_TASK_IDLE_TIMEOUT_MS,
  maxParallelTasks: 4,
};

export function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function assertId(value: unknown, label: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value.trim())) throw new Error(`${label}无效。`);
  return value.trim();
}

export function assertText(value: unknown, label: string, maxBytes: number, allowEmpty = false): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > maxBytes || (!allowEmpty && !value.trim())) {
    throw new Error(`${label}无效或过长。`);
  }
  return value.trim();
}

export function assertOptionalPath(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || Buffer.byteLength(value) > 2_048 || /[\u0000-\u001F\u007F]/.test(value)) {
    throw new Error(`${label}无效。`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export const SAFE_MCP_SERVER_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function normalizeStringRecord(raw: unknown, label: string, maxEntries = 24): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label}必须是键值对象。`);
  const out: Record<string, string> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > maxEntries) throw new Error(`${label}条目过多（最多 ${maxEntries} 项）。`);
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!key || key.length > 120 || /[\u0000-\u001F\u007F]/.test(key)) continue;
    if (typeof v !== "string" || Buffer.byteLength(v) > 4_096 || /[\u0000-\u001F\u007F]/.test(v)) continue;
    out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeAgentMcpServers(raw: unknown): AgentMcpServerConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AgentMcpServerConfig[] = [];
  for (const entry of raw) {
    if (out.length >= 16) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const rawId = typeof obj.id === "string" ? obj.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") : "";
    if (!rawId || rawId === "keyline" || !SAFE_MCP_SERVER_ID.test(rawId) || seen.has(rawId)) continue;
    const transport = obj.transport === "http" ? "http" : "stdio";
    const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim().slice(0, 80) : undefined;
    const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
    if (transport === "http") {
      const url = typeof obj.url === "string" ? obj.url.trim() : "";
      if (!/^https?:\/\/\S+$/i.test(url) || url.length > 2_048) continue;
      const headers = normalizeStringRecord(obj.headers, "MCP 请求头");
      seen.add(rawId);
      out.push({
        id: rawId,
        ...(name ? { name } : {}),
        transport: "http",
        url,
        ...(headers ? { headers } : {}),
        enabled,
      });
    } else {
      const command = typeof obj.command === "string" ? obj.command.trim() : "";
      if (!command || command.length > 512 || /[\u0000-\u001F\u007F]/.test(command)) continue;
      const args = Array.isArray(obj.args)
        ? obj.args.filter((v): v is string => typeof v === "string" && v.length <= 1_024 && !/[\u0000-\u001F\u007F]/.test(v)).slice(0, 32)
        : [];
      const env = normalizeStringRecord(obj.env, "MCP 环境变量");
      seen.add(rawId);
      out.push({
        id: rawId,
        ...(name ? { name } : {}),
        transport: "stdio",
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(env ? { env } : {}),
        enabled,
      });
    }
  }
  return out;
}

export const FIRST_AGENT_DEFAULT_SKILL_IDS = [] as const;
export const FIRST_AGENT_DEFAULT_EXTENSION_IDS = ["*"] as const;

export function normalizeMcpPolicy(input?: Partial<AgentMcpPolicy>, fallbackPartnerAdmin = false): AgentMcpPolicy {
  const servers = normalizeAgentMcpServers(input?.servers);
  const serverIds = Array.isArray(input?.serverIds)
    ? [...new Set(input.serverIds.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim()))].slice(0, 32)
    : [];
  const partnerAdmin = typeof input?.partnerAdmin === "boolean" ? input.partnerAdmin : fallbackPartnerAdmin;
  return {
    team: typeof input?.team === "boolean" ? input.team : DEFAULT_MCP_POLICY.team,
    artifacts: typeof input?.artifacts === "boolean" ? input.artifacts : DEFAULT_MCP_POLICY.artifacts,
    memoryRead: typeof input?.memoryRead === "boolean" ? input.memoryRead : DEFAULT_MCP_POLICY.memoryRead,
    memoryWrite: typeof input?.memoryWrite === "boolean" ? input.memoryWrite : DEFAULT_MCP_POLICY.memoryWrite,
    extensions: typeof input?.extensions === "boolean" ? input.extensions : DEFAULT_MCP_POLICY.extensions,
    ...(partnerAdmin ? { partnerAdmin: true } : { partnerAdmin: false }),
    ...(serverIds.length > 0 ? { serverIds } : {}),
    ...(servers.length > 0 ? { servers } : {}),
  };
}

export function normalizeGuardrails(
  input?: Partial<ChannelGuardrails>,
  options?: { upgradeLegacyDefault?: boolean },
): ChannelGuardrails {
  const clamp = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === "number" && Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
  const shouldUpgradeLegacyTotal = Boolean(
    options?.upgradeLegacyDefault
    && input?.taskTimeoutMs === LEGACY_DEFAULT_TASK_TIMEOUT_MS
    && input?.taskIdleTimeoutMs === undefined,
  );
  const rawTaskTimeoutMs = shouldUpgradeLegacyTotal
    ? DEFAULT_CHANNEL_GUARDRAILS.taskTimeoutMs
    : input?.taskTimeoutMs;
  const taskTimeoutMs = clamp(rawTaskTimeoutMs, DEFAULT_CHANNEL_GUARDRAILS.taskTimeoutMs, 10_000, 240 * 60 * 1000);
  const defaultIdleMs = Math.min(DEFAULT_TASK_IDLE_TIMEOUT_MS, taskTimeoutMs);
  const taskIdleTimeoutMs = clamp(input?.taskIdleTimeoutMs, defaultIdleMs, 10_000, taskTimeoutMs);
  return {
    maxReviewRounds: clamp(input?.maxReviewRounds, DEFAULT_CHANNEL_GUARDRAILS.maxReviewRounds, 1, 10),
    maxHops: clamp(input?.maxHops, DEFAULT_CHANNEL_GUARDRAILS.maxHops, 1, 64),
    taskTimeoutMs,
    taskIdleTimeoutMs,
    maxParallelTasks: clamp(input?.maxParallelTasks, DEFAULT_CHANNEL_GUARDRAILS.maxParallelTasks, 1, 16),
  };
}

export function assertStringArray(value: unknown, label: string, maxItems = 64): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems ||
      value.some((item) => typeof item !== "string" || !item.trim() || Buffer.byteLength(item) > 128)) {
    throw new Error(`${label}无效。`);
  }
  return [...new Set(value.map((item) => item.trim()))];
}

export function normalizeJsonObject(value: unknown, label: string, maxBytes = 32_768): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}必须是对象。`);
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) throw new Error(`${label}过大。`);
  return value as Record<string, unknown>;
}

export type ProviderRow = {
  id: string; name: string; kind: RuntimeKind; preset: RuntimePreset | null; command: string | null;
  config_json: string; available: number; detected_version: string | null; last_checked_at: number | null;
  created_at: number; updated_at: number;
};

export type OrganizationRow = {
  id: string; slug: string; name: string; mission: string; icon: string; color: string;
  workspace_dir?: string | null;
  state_dir?: string | null;
  cloud_space_id?: string | null;
  cloud_server_url?: string | null;
  cloud_space_role?: string | null;
  cloud_member_count?: number | null;
  cloud_space_detached?: number | null;
  cloud_space_synced_at?: number | null;
  archived: number; member_count?: number; active_matter_count?: number;
  created_at: number; updated_at: number;
};

export type TaskProjectRow = {
  id: string;
  org_id: string;
  space_key?: string | null;
  slug?: string | null;
  name: string;
  description: string;
  instructions?: string | null;
  icon?: string | null;
  wiki_dir?: string | null;
  reference_paths_json?: string | null;
  context_urls_json?: string | null;
  skill_ids_json?: string | null;
  pinned_doc_ids_json?: string | null;
  context_scope_mode?: string | null;
  linked_project_ids_json?: string | null;
  linked_channel_ids_json?: string | null;
  runtime_provider_id?: string | null;
  runtime_override_json?: string | null;
  color: string;
  default_cwd: string | null;
  archived: number;
  sort_order: number;
  active_matter_count?: number;
  total_matter_count?: number;
  created_at: number;
  updated_at: number;
};

export type SpaceDeviceBindingRow = {
  space_key: string;
  device_id: string;
  project_id: string;
  local_cwd: string;
  local_wiki_dir: string;
  local_reference_paths_json: string;
  allow_remote_exec: number;
  exec_policy_json: string;
  capabilities_json: string;
  updated_at: number;
};

export function normalizeSpaceKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/\.+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (cleaned && cleaned !== "." && cleaned !== "..") {
    return cleaned;
  }
  return "";
}

export function deriveSpaceKey(params: {
  orgId: string;
  slug?: string | null;
  name: string;
  projectId?: string;
  takenKeys: ReadonlySet<string>;
}): string {
  const fromSlug = params.slug ? normalizeSpaceKey(params.slug) : "";
  const fromName = normalizeSpaceKey(params.name);
  const preferred = fromSlug || fromName;
  if (preferred && !params.takenKeys.has(preferred)) {
    return preferred;
  }
  const base = (preferred || "space").slice(0, 48);
  const nameDigest = createHash("sha256")
    .update(`${params.orgId}\0${params.name.trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 8);
  const withNameDigest = `${base}-${nameDigest}`;
  if (!params.takenKeys.has(withNameDigest)) {
    return withNameDigest;
  }
  const idSeed = params.projectId || `${params.orgId}\0${params.name}`;
  const idDigest = createHash("sha256").update(idSeed).digest("hex").slice(0, 8);
  const withIdDigest = `${base}-${idDigest}`;
  if (!params.takenKeys.has(withIdDigest)) {
    return withIdDigest;
  }
  for (let n = 2; n < 500; n += 1) {
    const candidate = `${base}-${nameDigest}-${n}`;
    if (!params.takenKeys.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export function spaceDeviceBindingFromRow(row: SpaceDeviceBindingRow): SpaceDeviceBinding {
  const localReferencePaths = row.local_reference_paths_json
    ? parseJson<string[]>(row.local_reference_paths_json, [])
      .filter((p) => typeof p === "string" && p.trim().length > 0)
      .map((p) => localRuntimePath(p.trim()))
    : [];
  const execPolicy = row.exec_policy_json
    ? parseJson<Record<string, unknown>>(row.exec_policy_json, {})
    : {};
  const capabilities = row.capabilities_json
    ? parseJson<Record<string, unknown>>(row.capabilities_json, {})
    : {};
  return {
    spaceKey: row.space_key,
    deviceId: row.device_id,
    projectId: row.project_id,
    ...(row.local_cwd?.trim() ? { localCwd: localRuntimePath(row.local_cwd.trim()) } : {}),
    ...(row.local_wiki_dir?.trim() ? { localWikiDir: localRuntimePath(row.local_wiki_dir.trim()) } : {}),
    ...(localReferencePaths.length > 0 ? { localReferencePaths } : {}),
    allowRemoteExec: Boolean(row.allow_remote_exec),
    ...(Object.keys(execPolicy).length > 0 ? { execPolicy } : {}),
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    updatedAt: Number(row.updated_at),
  };
}

export type AgentRow = {
  id: string; org_id?: string | null; canonical_id?: string | null;
  identity_revision?: number | null; is_unbound_default?: number | null;
  slug: string; name: string;
  description: string; avatar_json: string;
  runtime_provider_id: string; runtime_override_json: string | null; system_prompt: string;
  default_cwd: string | null; workspace_policy: WorkspacePolicy; skill_ids_json: string;
  extension_ids_json: string; mcp_policy_json: string;
  memory_mode: AgentMemoryMode;
  execution_safety_mode?: ExecutionSafetyMode | null;
  max_concurrency: number;
  is_builtin: number; archived: number; created_at: number; updated_at: number;
};

export type ChannelRow = {
  id: string; org_id?: string | null; parent_task_id?: string | null; kind: ChannelKind; title: string; description: string; primary_agent_id: string | null;
  default_cwd: string | null; guardrails_json: string; pinned: number; archived: number;
  last_activity_at: number; last_reply_at?: number | null; last_viewed_at?: number | null; created_at: number; updated_at: number;
};

export type MemberRow = {
  channel_id: string; agent_id: string; role: ChannelRole; auto_participate: number; added_at: number;
};

export type SessionRow = {
  id: string; channel_id: string; agent_id: string; task_id: string | null;
  runtime_provider_id: string; external_session_id: string; cwd: string;
  status: ChannelSessionStatus;
  system_context_digest?: string | null;
  context_input_tokens?: number | null;
  context_window_tokens?: number | null;
  context_turn_count?: number | null;
  updated_at: number;
};

export type MailboxRow = {
  id: string; channel_id: string; task_id: string | null; root_task_id?: string | null;
  from_agent_id: string | null;
  to_agent_id: string | null; kind: MailboxKind; subject: string; body: string;
  artifact_ids_json: string; metadata_json?: string | null;
  read_at: number | null; hop_count: number; created_at: number;
};

export type ReviewRow = {
  id: string; task_id: string; round: number;
  reviewer_runtime_provider_id: string | null; reviewer_model: string | null; reviewer_label: string;
  review_run_id: string | null;
  verdict: ReviewVerdict; summary: string; issues_json: string; created_at: number; decided_at: number | null;
  acknowledged_action?: string | null;
};

export type ApprovalRow = {
  id: string; channel_id: string; task_id: string | null; root_task_id?: string | null;
  run_id: string | null; agent_id: string;
  action_kind: ApprovalActionKind; title: string;
  summary?: string | null; attempted_json?: string | null; options_json?: string | null;
  chosen_option_id?: string | null;
  detail_json: string; status: ApprovalStatus;
  decision_note: string | null; created_at: number; resolved_at: number | null;
};

function upgradeLegacyRuntimeProvider(
  row: ProviderRow,
  rawConfig: Record<string, unknown>,
): { kind: RuntimeProviderRecord["kind"]; config: Record<string, unknown> } {
  if (row.kind !== "cli_process" || rawConfig.manualCommand === true) {
    return { kind: row.kind, config: rawConfig };
  }
  const preset = row.preset
    ?? (row.id === "rt:qoder" || row.id.startsWith("rt:qoder:") ? "qoder"
      : row.id === "rt:crush" || row.id.startsWith("rt:crush:") ? "crush"
        : row.id === "rt:pi" || row.id.startsWith("rt:pi:") ? "pi"
          : undefined);
  if (preset === "pi") {
    const argsTemplate = Array.isArray(rawConfig.argsTemplate) ? rawConfig.argsTemplate : undefined;
    const isDefaultPiTemplate = !argsTemplate
      || argsTemplate.length === 0
      || (argsTemplate.length === 4 && argsTemplate[0] === "--mode" && argsTemplate[1] === "json" && argsTemplate[2] === "-p" && argsTemplate[3] === "{{prompt}}");
    const needsMcpUpgrade = rawConfig.mcpInjectMode === undefined || rawConfig.mcpInjectMode === "env_only";
    const needsResumeUpgrade = isDefaultPiTemplate && !Array.isArray(rawConfig.resumeArgsTemplate);
    if (!needsMcpUpgrade && !needsResumeUpgrade) {
      return { kind: row.kind, config: rawConfig };
    }
    const nextConfig: Record<string, unknown> = { ...rawConfig };
    if (needsMcpUpgrade) {
      nextConfig.mcpInjectMode = "pi_extension";
    }
    if (needsResumeUpgrade) {
      nextConfig.resumeArgsTemplate = ["--mode", "json", "--session-id", "{{sessionId}}", "-p", "{{prompt}}"];
    }
    return { kind: row.kind, config: nextConfig };
  }
  if (preset !== "qoder" && preset !== "crush") {
    return { kind: row.kind, config: rawConfig };
  }
  const argsTemplate = Array.isArray(rawConfig.argsTemplate) ? rawConfig.argsTemplate : undefined;
  const isLegacyTemplate = !argsTemplate
    || argsTemplate.length === 0
    || (preset === "qoder" && argsTemplate[0] === "-p")
    || (preset === "crush" && argsTemplate[0] === "run");
  if (!isLegacyTemplate) {
    return { kind: row.kind, config: rawConfig };
  }
  const nextConfig: Record<string, unknown> = { ...rawConfig };
  delete nextConfig.argsTemplate;
  delete nextConfig.resumeArgsTemplate;
  delete nextConfig.promptMode;
  delete nextConfig.outputMode;
  delete nextConfig.mcpInjectMode;
  nextConfig.args = preset === "qoder" ? ["--acp"] : ["acp"];
  return { kind: "acp_local", config: nextConfig };
}

export function providerFromRow(row: ProviderRow): RuntimeProviderRecord {
  const rawConfig = parseJson<Record<string, unknown>>(row.config_json, {});
  const normalized = upgradeLegacyRuntimeProvider(row, rawConfig);
  return {
    id: row.id,
    name: row.name,
    kind: normalized.kind,
    ...(row.preset ? { preset: row.preset } : {}),
    ...(row.command ? { command: localRuntimePath(row.command) } : {}),
    config: normalized.config,
    available: Boolean(row.available),
    ...(row.detected_version ? { detectedVersion: row.detected_version } : {}),
    ...(row.last_checked_at !== null ? { lastCheckedAt: row.last_checked_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function organizationFromRow(row: OrganizationRow): Organization {
  const role = row.cloud_space_role === "owner" || row.cloud_space_role === "admin" || row.cloud_space_role === "member"
    ? row.cloud_space_role
    : undefined;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    mission: row.mission,
    ...(row.icon ? { icon: row.icon } : {}),
    ...(row.color ? { color: row.color } : {}),
    ...(row.workspace_dir ? { workspaceDir: localRuntimePath(row.workspace_dir) } : {}),
    ...(row.state_dir ? { stateDir: localRuntimePath(row.state_dir) } : {}),
    ...(typeof row.member_count === "number" ? { memberCount: Number(row.member_count) } : {}),
    ...(typeof row.active_matter_count === "number" ? { activeMatterCount: Number(row.active_matter_count) } : {}),
    ...(row.cloud_space_id ? { cloudSpaceId: row.cloud_space_id } : {}),
    ...(row.cloud_server_url ? { cloudServerUrl: row.cloud_server_url } : {}),
    ...(role ? { cloudSpaceRole: role } : {}),
    ...(typeof row.cloud_member_count === "number" ? { cloudMemberCount: Number(row.cloud_member_count) } : {}),
    ...(row.cloud_space_detached ? { cloudSpaceDetached: true } : {}),
    ...(typeof row.cloud_space_synced_at === "number" ? { cloudSpaceSyncedAt: Number(row.cloud_space_synced_at) } : {}),
    archived: Boolean(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function taskProjectFromRow(row: TaskProjectRow): TaskProject {
  const referencePaths = row.reference_paths_json
    ? parseJson<string[]>(row.reference_paths_json, []).filter((p) => typeof p === "string" && p.trim().length > 0)
    : [];
  const contextUrls = row.context_urls_json
    ? normalizeMatchRulesList(parseJson<unknown>(row.context_urls_json, []), 256, 24)
    : [];
  const skillIds = row.skill_ids_json
    ? [...new Set(parseJson<string[]>(row.skill_ids_json, []).filter((id) => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))]
    : [];
  const pinnedDocIds = row.pinned_doc_ids_json
    ? parseJson<string[]>(row.pinned_doc_ids_json, []).filter((d) => typeof d === "string" && d.trim().length > 0)
    : [];
  const linkedProjectIds = row.linked_project_ids_json
    ? parseJson<string[]>(row.linked_project_ids_json, []).filter((d) => typeof d === "string" && d.trim().length > 0)
    : [];
  const linkedChannelIds = row.linked_channel_ids_json
    ? parseJson<string[]>(row.linked_channel_ids_json, []).filter((d) => typeof d === "string" && d.trim().length > 0)
    : [];
  const contextScopeMode = row.context_scope_mode === "linked" ? "linked" : "self";
  const runtimeOverride = row.runtime_override_json
    ? parseJson<Record<string, unknown>>(row.runtime_override_json, {})
    : undefined;
  return {
    id: row.id,
    orgId: row.org_id,
    ...(row.space_key?.trim() ? { spaceKey: row.space_key.trim() } : {}),
    ...(row.slug?.trim() ? { slug: row.slug.trim() } : {}),
    name: row.name,
    description: row.description,
    ...(row.instructions?.trim() ? { instructions: row.instructions } : {}),
    icon: row.icon?.trim() && row.icon.trim() !== "folder" ? row.icon.trim() : "",
    ...(row.wiki_dir?.trim() ? { wikiDir: row.wiki_dir.trim() } : {}),
    ...(referencePaths.length > 0 ? { referencePaths } : {}),
    ...(contextUrls.length > 0 ? { contextUrls } : {}),
    ...(skillIds.length > 0 ? { skillIds } : {}),
    ...(pinnedDocIds.length > 0 ? { pinnedDocIds } : {}),
    contextScopeMode,
    ...(linkedProjectIds.length > 0 ? { linkedProjectIds } : {}),
    ...(linkedChannelIds.length > 0 ? { linkedChannelIds } : {}),
    ...(row.runtime_provider_id?.trim() ? { runtimeProviderId: row.runtime_provider_id.trim() } : {}),
    ...(runtimeOverride && Object.keys(runtimeOverride).length > 0 ? { runtimeOverride } : {}),
    color: row.color || "#2563eb",
    ...(row.default_cwd ? { defaultCwd: localRuntimePath(row.default_cwd) } : {}),
    archived: Boolean(row.archived),
    sortOrder: Number(row.sort_order ?? 0),
    ...(typeof row.active_matter_count === "number" ? { activeMatterCount: Number(row.active_matter_count) } : {}),
    ...(typeof row.total_matter_count === "number" ? { totalMatterCount: Number(row.total_matter_count) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function agentFromRow(row: AgentRow): AgentProfile {
  return {
    id: row.id,
    ...(row.org_id ? { orgId: row.org_id } : {}),
    ...(row.canonical_id ? { canonicalId: row.canonical_id } : {}),
    ...(typeof row.identity_revision === "number" && row.identity_revision > 0 ? { identityRevision: row.identity_revision } : { identityRevision: 1 }),
    ...(row.is_unbound_default ? { isUnboundDefault: true } : {}),
    slug: row.slug,
    name: row.name,
    description: row.description,
    avatar: parseJson<AgentAvatar>(row.avatar_json, { icon: "sparkles" }),
    runtimeProviderId: row.runtime_provider_id,
    ...(row.runtime_override_json ? { runtimeOverride: parseJson<Record<string, unknown>>(row.runtime_override_json, {}) } : {}),
    systemPrompt: row.system_prompt,
    ...(row.default_cwd ? { defaultCwd: localRuntimePath(row.default_cwd) } : {}),
    workspacePolicy: row.workspace_policy,
    skillIds: parseJson<string[]>(row.skill_ids_json, []),
    extensionIds: parseJson<string[]>(row.extension_ids_json, []),
    mcpPolicy: normalizeMcpPolicy(parseJson<Partial<AgentMcpPolicy>>(row.mcp_policy_json, {}), true),
    memoryMode: row.memory_mode,
    executionSafetyMode: row.execution_safety_mode && SAFETY_MODES.includes(row.execution_safety_mode)
      ? row.execution_safety_mode
      : DEFAULT_EXECUTION_SAFETY_MODE,
    maxConcurrency: row.max_concurrency,
    isBuiltin: Boolean(row.is_builtin),
    archived: Boolean(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function memberFromRow(row: MemberRow): ChannelMember {
  return {
    channelId: row.channel_id,
    agentId: row.agent_id,
    role: row.role,
    autoParticipate: Boolean(row.auto_participate),
    addedAt: row.added_at,
  };
}

export function sessionFromRow(row: SessionRow): ChannelSession {
  return {
    id: row.id,
    channelId: row.channel_id,
    agentId: row.agent_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    runtimeProviderId: row.runtime_provider_id,
    externalSessionId: row.external_session_id,
    cwd: localRuntimePath(row.cwd),
    status: row.status,
    ...(row.system_context_digest ? { systemContextDigest: row.system_context_digest } : {}),
    ...(typeof row.context_input_tokens === "number" && row.context_input_tokens > 0
      ? { contextInputTokens: row.context_input_tokens } : {}),
    ...(typeof row.context_window_tokens === "number" && row.context_window_tokens > 0
      ? { contextWindowTokens: row.context_window_tokens } : {}),
    ...(typeof row.context_turn_count === "number" && row.context_turn_count > 0
      ? { contextTurnCount: row.context_turn_count } : {}),
    updatedAt: row.updated_at,
  };
}

export function mailFromRow(row: MailboxRow): MailboxMessage {
  const metadata = row.metadata_json ? parseJson<Record<string, unknown>>(row.metadata_json, {}) : {};
  return {
    id: row.id,
    channelId: row.channel_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.root_task_id ? { rootTaskId: row.root_task_id } : {}),
    ...(row.from_agent_id ? { fromAgentId: row.from_agent_id } : {}),
    ...(row.to_agent_id ? { toAgentId: row.to_agent_id } : {}),
    kind: row.kind,
    subject: row.subject,
    body: row.body,
    artifactIds: parseJson<string[]>(row.artifact_ids_json, []),
    ...(Object.keys(metadata).length ? { metadata } : {}),
    ...(row.read_at !== null ? { readAt: row.read_at } : {}),
    hopCount: row.hop_count,
    createdAt: row.created_at,
  };
}

export function reviewFromRow(row: ReviewRow): TaskReview {
  return {
    id: row.id,
    taskId: row.task_id,
    round: row.round,
    ...(row.reviewer_runtime_provider_id ? { reviewerRuntimeProviderId: row.reviewer_runtime_provider_id } : {}),
    ...(row.reviewer_model ? { reviewerModel: row.reviewer_model } : {}),
    reviewerLabel: row.reviewer_label || "跨引擎复核",
    ...(row.review_run_id ? { reviewRunId: row.review_run_id } : {}),
    verdict: row.verdict,
    summary: row.summary,
    issues: parseJson<string[]>(row.issues_json, []),
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
    ...(row.acknowledged_action === "revise" || row.acknowledged_action === "accept"
      ? { acknowledgedAction: row.acknowledged_action }
      : {}),
  };
}

export function normalizeDecisionOptions(raw: unknown): DecisionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: DecisionOption[] = [];
  for (const [index, item] of raw.slice(0, 9).entries()) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 64) : "";
    const label = typeof obj.label === "string" && obj.label.trim() ? boundText(obj.label.trim(), 120) : "";
    if (!id || !label) continue;
    if (index === 8 && id !== DECLINE_PROPOSALS_OPTION_ID) continue;
    const description = typeof obj.description === "string" && obj.description.trim()
      ? boundText(obj.description.trim(), 320) : undefined;
    const tone = obj.tone === "primary" || obj.tone === "destructive" || obj.tone === "default"
      ? obj.tone : undefined;
    const recommended = obj.recommended === true;
    const preferenceRule = typeof obj.preferenceRule === "string" && obj.preferenceRule.trim()
      ? boundText(obj.preferenceRule.trim(), 240) : undefined;
    out.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(tone ? { tone } : {}),
      ...(recommended ? { recommended: true } : {}),
      ...(preferenceRule ? { preferenceRule } : {}),
    });
  }
  return out;
}

export function approvalFromRow(row: ApprovalRow): ApprovalRequest {
  const attempted = row.attempted_json ? parseJson<string[]>(row.attempted_json, []) : [];
  const options = row.options_json ? normalizeDecisionOptions(parseJson<unknown>(row.options_json, [])) : [];
  return {
    id: row.id,
    channelId: row.channel_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.root_task_id ? { rootTaskId: row.root_task_id } : {}),
    ...(row.run_id ? { runId: row.run_id } : {}),
    agentId: row.agent_id,
    actionKind: row.action_kind,
    title: row.title,
    ...(row.summary ? { summary: row.summary } : {}),
    ...(attempted.length ? { attempted } : {}),
    ...(options.length ? { options } : {}),
    ...(row.chosen_option_id ? { chosenOptionId: row.chosen_option_id } : {}),
    detail: parseJson<Record<string, unknown>>(row.detail_json, {}),
    status: row.status,
    ...(row.decision_note ? { decisionNote: row.decision_note } : {}),
    createdAt: row.created_at,
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
  };
}

