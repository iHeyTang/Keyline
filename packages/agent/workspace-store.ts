import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { deriveInternalAgentSlug, resolveMentionToken } from "./agent-mention.ts";
import { BUILTIN_TOOL_SYNC_ITEMS } from "./builtin-tools.ts";
import { normalizeOrgNameMentionsToVariable } from "./org-prompt.ts";
import { normalizeQuickActionRouting, type QuickActionRoutingConfig } from "./quick-action-routing.ts";
import { ALL_RUNTIME_PRESETS } from "./runtime-catalog.ts";
import { slugifyProjectName } from "./project-wiki.ts";
import {
  DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, UNBOUND_RUNTIME_PROVIDER_ID,
  DEFAULT_SECRETARY_AGENT_ID, DEFAULT_SECRETARY_CHANNEL_ID, boundText,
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
  type TaskProject, type TaskProjectInput,
  type QuickAction, type QuickActionAcceptsInput, type QuickActionInput, type QuickActionKind, type QuickActionRunMode, type QuickActionTransform,
  type ReviewVerdict, type RuntimeKind, type RuntimePreset, type RuntimeProviderInput, type RuntimeProviderRecord,
  type TaskReview, type ToolRegistryInput, type ToolRegistryRecord, type ToolScopeMode, type ToolSourceKind, type WorkspacePolicy,
} from "./protocol.ts";

const RUNTIME_KINDS: RuntimeKind[] = ["acp_local", "cli_process"];
const SAFETY_MODES: ExecutionSafetyMode[] = ["readonly", "workspace_write", "approve_high_risk", "auto_approve", "full_auto"];
const RUNTIME_PRESETS: readonly RuntimePreset[] = ALL_RUNTIME_PRESETS;
const WORKSPACE_POLICIES: WorkspacePolicy[] = ["shared", "isolated_dir", "git_worktree"];
const MEMORY_MODES: AgentMemoryMode[] = ["shared_global", "private_only", "read_global_write_private"];
const CHANNEL_KINDS: ChannelKind[] = ["direct", "team"];
const CHANNEL_ROLES: ChannelRole[] = ["leader", "worker", "reviewer"];
const MAILBOX_KINDS: MailboxKind[] = [
  "delegate", "question", "answer", "handoff", "review_request", "review_verdict", "status",
  "failure_report", "recovery_action", "escalation", "boss_instruction",
];
const DECIDED_REVIEW_VERDICTS: Exclude<ReviewVerdict, "pending">[] = ["approved", "changes_requested", "escalated"];
const RESOLVED_APPROVAL_STATUSES: Exclude<ApprovalStatus, "pending">[] = ["approved", "rejected", "expired"];
const APPROVAL_ACTIONS: ApprovalActionKind[] = [
  "outside_cwd_write", "system_change", "destructive_command", "extension_write", "schedule_write",
  "owner_escalation", "tool_publish", "plan_approval", "budget_override",
  "external_send", "cross_channel_history", "browser_takeover", "secret_input", "capability_grant",
];
const APPROVAL_STATUSES: ApprovalStatus[] = ["pending", "approved", "rejected", "expired"];
const QUICK_ACTION_KINDS: QuickActionKind[] = ["agent_prompt", "extension", "transform_copy"];
const QUICK_ACTION_TRANSFORMS: QuickActionTransform[] = [
  "strip_formatting", "json_format", "json_minify", "url_decode", "url_encode",
];
const QUICK_ACTION_ACCEPTS: QuickActionAcceptsInput[] = ["any", "text", "image", "file", "folder", "none"];
const CONTEXT_RESOURCES: AgentContextResource[] = ["text", "code", "image", "file", "folder", "url"];

function normalizeQuickActionExtensions(raw: unknown): string[] {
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

function normalizeMatchRulesList(raw: unknown, maxItemLen = 128, maxItems = 24): string[] {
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

function normalizeMofliConfig(raw: unknown): AgentMofliConfig {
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
    return {
      id: item.id.trim().slice(0, 64),
      type: item.type.trim().slice(0, 64),
      version: 1,
      ...(parameters ? { parameters } : {}),
    };
  });
  const cleaned: AgentMofliConfig = {
    version: 1,
    skin: structuredClone(skin) as AgentMofliConfig["skin"],
    rigConfig: { ...(rigConfigRaw as Record<string, number>) },
    pose: { ...(poseRaw as Record<string, number>) },
    attachments,
  };
  if (JSON.stringify(cleaned).length > 64_000) {
    throw new Error("Mofli 形象配置体积过大（上限 64 KB）。");
  }
  return cleaned;
}

function normalizeContextRules(value: unknown): AgentContextRules | undefined {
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

const BUILTIN_PAPERCLIP_META: Record<string, {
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

const SAFE_ID = /^[a-z0-9][a-z0-9:._-]{0,63}$/i;
const SAFE_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const DEFAULT_MCP_POLICY: AgentMcpPolicy = {
  team: true,
  artifacts: true,
  memoryRead: true,
  memoryWrite: true,
  extensions: true,
};

export const DEFAULT_CHANNEL_GUARDRAILS: ChannelGuardrails = {
  maxReviewRounds: 3,
  maxHops: 12,
  taskTimeoutMs: 15 * 60 * 1000,
  maxParallelTasks: 4,
};

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function assertId(value: unknown, label: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value.trim())) throw new Error(`${label}无效。`);
  return value.trim();
}

function assertText(value: unknown, label: string, maxBytes: number, allowEmpty = false): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > maxBytes || (!allowEmpty && !value.trim())) {
    throw new Error(`${label}无效或过长。`);
  }
  return value.trim();
}

function assertOptionalPath(value: unknown, label: string): string | null {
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

const SAFE_MCP_SERVER_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function normalizeStringRecord(raw: unknown, label: string, maxEntries = 24): Record<string, string> | undefined {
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

function normalizeMcpPolicy(input?: Partial<AgentMcpPolicy>, fallbackPartnerAdmin = false): AgentMcpPolicy {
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

function normalizeGuardrails(input?: Partial<ChannelGuardrails>): ChannelGuardrails {
  const clamp = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === "number" && Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
  return {
    maxReviewRounds: clamp(input?.maxReviewRounds, DEFAULT_CHANNEL_GUARDRAILS.maxReviewRounds, 1, 10),
    maxHops: clamp(input?.maxHops, DEFAULT_CHANNEL_GUARDRAILS.maxHops, 1, 64),
    taskTimeoutMs: clamp(input?.taskTimeoutMs, DEFAULT_CHANNEL_GUARDRAILS.taskTimeoutMs, 10_000, 120 * 60 * 1000),
    maxParallelTasks: clamp(input?.maxParallelTasks, DEFAULT_CHANNEL_GUARDRAILS.maxParallelTasks, 1, 16),
  };
}

function assertStringArray(value: unknown, label: string, maxItems = 64): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems ||
      value.some((item) => typeof item !== "string" || !item.trim() || Buffer.byteLength(item) > 128)) {
    throw new Error(`${label}无效。`);
  }
  return [...new Set(value.map((item) => item.trim()))];
}

function normalizeJsonObject(value: unknown, label: string, maxBytes = 32_768): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}必须是对象。`);
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) throw new Error(`${label}过大。`);
  return value as Record<string, unknown>;
}

type ProviderRow = {
  id: string; name: string; kind: RuntimeKind; preset: RuntimePreset | null; command: string | null;
  config_json: string; available: number; detected_version: string | null; last_checked_at: number | null;
  created_at: number; updated_at: number;
};

type OrganizationRow = {
  id: string; slug: string; name: string; mission: string; icon: string; color: string;
  workspace_dir?: string | null;
  state_dir?: string | null;
  archived: number; member_count?: number; active_matter_count?: number;
  created_at: number; updated_at: number;
};

type TaskProjectRow = {
  id: string;
  org_id: string;
  slug?: string | null;
  name: string;
  description: string;
  instructions?: string | null;
  wiki_dir?: string | null;
  reference_paths_json?: string | null;
  context_urls_json?: string | null;
  pinned_doc_ids_json?: string | null;
  color: string;
  default_cwd: string | null;
  default_agent_id: string | null;
  archived: number;
  sort_order: number;
  active_matter_count?: number;
  total_matter_count?: number;
  created_at: number;
  updated_at: number;
};

type AgentRow = {
  id: string; org_id?: string | null; slug: string; name: string; role_title?: string | null; reports_to_agent_id?: string | null;
  description: string; avatar_json: string;
  runtime_provider_id: string; fallback_runtime_provider_ids_json?: string | null; runtime_override_json: string | null; system_prompt: string;
  default_cwd: string | null; workspace_policy: WorkspacePolicy; skill_ids_json: string;
  extension_ids_json: string; mcp_policy_json: string; context_rules_json?: string | null;
  memory_mode: AgentMemoryMode;
  execution_safety_mode?: ExecutionSafetyMode | null;
  max_concurrency: number; is_secretary?: number; monthly_budget_usd?: number | null;
  sort_order?: number | null;
  is_builtin: number; archived: number; created_at: number; updated_at: number;
};

type ChannelRow = {
  id: string; org_id?: string | null; kind: ChannelKind; title: string; description: string; primary_agent_id: string | null;
  default_cwd: string | null; guardrails_json: string; pinned: number; archived: number;
  last_activity_at: number; created_at: number; updated_at: number;
};

type MemberRow = {
  channel_id: string; agent_id: string; role: ChannelRole; auto_participate: number; added_at: number;
};

type SessionRow = {
  id: string; channel_id: string; agent_id: string; task_id: string | null;
  runtime_provider_id: string; external_session_id: string; cwd: string;
  status: ChannelSessionStatus; updated_at: number;
};

type MailboxRow = {
  id: string; channel_id: string; task_id: string | null; root_task_id?: string | null;
  from_agent_id: string | null;
  to_agent_id: string | null; kind: MailboxKind; subject: string; body: string;
  artifact_ids_json: string; metadata_json?: string | null;
  read_at: number | null; hop_count: number; created_at: number;
};

type ReviewRow = {
  id: string; task_id: string; round: number; reviewer_agent_id: string; review_run_id: string | null;
  verdict: ReviewVerdict; summary: string; issues_json: string; created_at: number; decided_at: number | null;
};

type ApprovalRow = {
  id: string; channel_id: string; task_id: string | null; root_task_id?: string | null;
  run_id: string | null; agent_id: string;
  action_kind: ApprovalActionKind; title: string;
  summary?: string | null; attempted_json?: string | null; options_json?: string | null;
  chosen_option_id?: string | null;
  detail_json: string; status: ApprovalStatus;
  decision_note: string | null; created_at: number; resolved_at: number | null;
};

function providerFromRow(row: ProviderRow): RuntimeProviderRecord {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    ...(row.preset ? { preset: row.preset } : {}),
    ...(row.command ? { command: row.command } : {}),
    config: parseJson<Record<string, unknown>>(row.config_json, {}),
    available: Boolean(row.available),
    ...(row.detected_version ? { detectedVersion: row.detected_version } : {}),
    ...(row.last_checked_at !== null ? { lastCheckedAt: row.last_checked_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function organizationFromRow(row: OrganizationRow): Organization {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    mission: row.mission,
    ...(row.icon ? { icon: row.icon } : {}),
    ...(row.color ? { color: row.color } : {}),
    ...(row.workspace_dir ? { workspaceDir: row.workspace_dir } : {}),
    ...(row.state_dir ? { stateDir: row.state_dir } : {}),
    ...(typeof row.member_count === "number" ? { memberCount: Number(row.member_count) } : {}),
    ...(typeof row.active_matter_count === "number" ? { activeMatterCount: Number(row.active_matter_count) } : {}),
    archived: Boolean(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function taskProjectFromRow(row: TaskProjectRow): TaskProject {
  const referencePaths = row.reference_paths_json
    ? parseJson<string[]>(row.reference_paths_json, []).filter((p) => typeof p === "string" && p.trim().length > 0)
    : [];
  const contextUrls = row.context_urls_json
    ? normalizeMatchRulesList(parseJson<unknown>(row.context_urls_json, []), 256, 24)
    : [];
  const pinnedDocIds = row.pinned_doc_ids_json
    ? parseJson<string[]>(row.pinned_doc_ids_json, []).filter((d) => typeof d === "string" && d.trim().length > 0)
    : [];
  return {
    id: row.id,
    orgId: row.org_id,
    ...(row.slug?.trim() ? { slug: row.slug.trim() } : {}),
    name: row.name,
    description: row.description,
    ...(row.instructions?.trim() ? { instructions: row.instructions } : {}),
    ...(row.wiki_dir?.trim() ? { wikiDir: row.wiki_dir.trim() } : {}),
    ...(referencePaths.length > 0 ? { referencePaths } : {}),
    ...(contextUrls.length > 0 ? { contextUrls } : {}),
    ...(pinnedDocIds.length > 0 ? { pinnedDocIds } : {}),
    color: row.color || "#2563eb",
    ...(row.default_cwd ? { defaultCwd: row.default_cwd } : {}),
    ...(row.default_agent_id ? { defaultAgentId: row.default_agent_id } : {}),
    archived: Boolean(row.archived),
    sortOrder: Number(row.sort_order ?? 0),
    ...(typeof row.active_matter_count === "number" ? { activeMatterCount: Number(row.active_matter_count) } : {}),
    ...(typeof row.total_matter_count === "number" ? { totalMatterCount: Number(row.total_matter_count) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function agentFromRow(row: AgentRow): AgentProfile {
  const contextRules = row.context_rules_json
    ? normalizeContextRules(parseJson<unknown>(row.context_rules_json, null))
    : undefined;
  return {
    id: row.id,
    ...(row.org_id ? { orgId: row.org_id } : {}),
    slug: row.slug,
    name: row.name,
    ...(row.role_title ? { roleTitle: row.role_title } : {}),
    ...(row.reports_to_agent_id ? { reportsToAgentId: row.reports_to_agent_id } : {}),
    description: row.description,
    avatar: parseJson<AgentAvatar>(row.avatar_json, { icon: "sparkles" }),
    runtimeProviderId: row.runtime_provider_id,
    ...(row.fallback_runtime_provider_ids_json
      ? (() => {
        const list = parseJson<string[]>(row.fallback_runtime_provider_ids_json, []).filter((x) => typeof x === "string" && x.trim());
        return list.length > 0 ? { fallbackRuntimeProviderIds: list } : {};
      })()
      : {}),
    ...(row.runtime_override_json ? { runtimeOverride: parseJson<Record<string, unknown>>(row.runtime_override_json, {}) } : {}),
    systemPrompt: row.system_prompt,
    ...(row.default_cwd ? { defaultCwd: row.default_cwd } : {}),
    workspacePolicy: row.workspace_policy,
    skillIds: parseJson<string[]>(row.skill_ids_json, []),
    extensionIds: parseJson<string[]>(row.extension_ids_json, []),
    mcpPolicy: normalizeMcpPolicy(parseJson<Partial<AgentMcpPolicy>>(row.mcp_policy_json, {}), Boolean(row.is_secretary)),
    ...(contextRules ? { contextRules } : {}),
    memoryMode: row.memory_mode,
    executionSafetyMode: row.execution_safety_mode && SAFETY_MODES.includes(row.execution_safety_mode)
      ? row.execution_safety_mode
      : "approve_high_risk",
    maxConcurrency: row.max_concurrency,
    ...(row.is_secretary ? { isSecretary: true } : {}),
    ...(typeof row.monthly_budget_usd === "number" ? { monthlyBudgetUsd: row.monthly_budget_usd } : {}),
    ...(typeof row.sort_order === "number" ? { sortOrder: row.sort_order } : {}),
    isBuiltin: Boolean(row.is_builtin),
    archived: Boolean(row.archived),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function memberFromRow(row: MemberRow): ChannelMember {
  return {
    channelId: row.channel_id,
    agentId: row.agent_id,
    role: row.role,
    autoParticipate: Boolean(row.auto_participate),
    addedAt: row.added_at,
  };
}

function sessionFromRow(row: SessionRow): ChannelSession {
  return {
    id: row.id,
    channelId: row.channel_id,
    agentId: row.agent_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    runtimeProviderId: row.runtime_provider_id,
    externalSessionId: row.external_session_id,
    cwd: row.cwd,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

function mailFromRow(row: MailboxRow): MailboxMessage {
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

function reviewFromRow(row: ReviewRow): TaskReview {
  return {
    id: row.id,
    taskId: row.task_id,
    round: row.round,
    reviewerAgentId: row.reviewer_agent_id,
    ...(row.review_run_id ? { reviewRunId: row.review_run_id } : {}),
    verdict: row.verdict,
    summary: row.summary,
    issues: parseJson<string[]>(row.issues_json, []),
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
  };
}

function normalizeDecisionOptions(raw: unknown): DecisionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: DecisionOption[] = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 64) : "";
    const label = typeof obj.label === "string" && obj.label.trim() ? boundText(obj.label.trim(), 120) : "";
    if (!id || !label) continue;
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

function approvalFromRow(row: ApprovalRow): ApprovalRequest {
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

export class WorkspaceStore {
  private readonly db: DatabaseSync;
  private readonly dataDir?: string;

  constructor(db: DatabaseSync, dataDir?: string) {
    this.db = db;
    this.dataDir = dataDir;
  }

  private computeOrgFolderName(slug: string, orgId: string): string {
    const safeSlug = slug.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "org";
    const suffix = orgId.replace(/^org:/, "").replace(/[^a-z0-9_-]/gi, "").slice(0, 10) || "default";
    const shortSuffix = suffix.slice(0, 8);
    return orgId === "org:default"
      ? "default"
      : (safeSlug.includes(shortSuffix) ? safeSlug : `${safeSlug}-${shortSuffix}`);
  }

  private computeLegacyOrgDir(slug: string, orgId: string): string | undefined {
    if (!this.dataDir) return undefined;
    return join(this.dataDir, "orgs", this.computeOrgFolderName(slug, orgId));
  }

  private computeOrgStateDir(slug: string, orgId: string): string | undefined {
    if (!this.dataDir) return undefined;
    return join(this.dataDir, "runtime-state", "orgs", this.computeOrgFolderName(slug, orgId));
  }

  private computeOrgWorkspaceDir(slug: string, orgId: string): string | undefined {
    if (!this.dataDir) return undefined;
    return join(this.dataDir, "workspaces", this.computeOrgFolderName(slug, orgId));
  }

  isManagedOrgWorkspaceDir(dir?: string | null): boolean {
    if (!dir || !this.dataDir) return false;
    const target = resolve(dir);
    const managedWorkspaces = resolve(this.dataDir, "workspaces");
    const legacyOrgs = resolve(this.dataDir, "orgs");
    return target.startsWith(managedWorkspaces + sep) || target.startsWith(legacyOrgs + sep);
  }

  private isLegacyMixedOrgDir(dir?: string | null): boolean {
    if (!dir || !this.dataDir) return false;
    const target = resolve(dir);
    const legacyOrgs = resolve(this.dataDir, "orgs");
    return target.startsWith(legacyOrgs + sep);
  }

  private moveEntrySafe(srcPath: string, dstPath: string) {
    if (!existsSync(srcPath) || existsSync(dstPath)) return;
    mkdirSync(resolve(dstPath, ".."), { recursive: true, mode: 0o700 });
    try {
      renameSync(srcPath, dstPath);
    } catch {
      cpSync(srcPath, dstPath, { recursive: true });
      rmSync(srcPath, { recursive: true, force: true });
    }
  }

  private moveDirEntriesSafe(srcDir: string, dstDir: string) {
    if (!existsSync(srcDir)) return;
    mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(srcDir)) {
      this.moveEntrySafe(join(srcDir, entry), join(dstDir, entry));
    }
    try {
      if (readdirSync(srcDir).length === 0) {
        rmSync(srcDir, { recursive: true, force: true });
      }
    } catch { /* non-fatal */ }
  }

  private migrateLegacyMixedOrgDir(legacyDir: string, stateDir: string, workspaceDir: string) {
    if (!existsSync(legacyDir) || resolve(legacyDir) === resolve(workspaceDir) || resolve(legacyDir) === resolve(stateDir)) {
      return;
    }
    // Software internal files -> stateDir
    this.moveDirEntriesSafe(join(legacyDir, "artifacts"), join(stateDir, "artifacts"));
    this.moveDirEntriesSafe(join(legacyDir, "workspaces"), join(stateDir, "runs"));
    try { rmSync(join(legacyDir, "org.json"), { force: true }); } catch { /* non-fatal */ }

    // Operable workspace files -> workspaceDir
    this.moveDirEntriesSafe(join(legacyDir, "docs"), join(workspaceDir, "shared", "docs"));
    this.moveDirEntriesSafe(join(legacyDir, "matters"), join(workspaceDir, "matters"));
    this.moveDirEntriesSafe(join(legacyDir, "agents"), join(workspaceDir, "agents"));
    this.moveDirEntriesSafe(join(legacyDir, "shared"), join(workspaceDir, "shared"));

    // Preserve any user-created top-level files from legacy org folder inside workspaceDir/shared
    try {
      for (const entry of readdirSync(legacyDir)) {
        this.moveEntrySafe(join(legacyDir, entry), join(workspaceDir, "shared", entry));
      }
      if (readdirSync(legacyDir).length === 0) {
        rmSync(legacyDir, { recursive: true, force: true });
      }
    } catch { /* non-fatal */ }
  }

  /**
   * Ensures Keyline's internal software state directory for an organization
   * (`<dataDir>/runtime-state/orgs/<folder>`). Never used as an agent cwd.
   */
  ensureOrgStateDir(
    org: Pick<Organization, "id" | "slug" | "name" | "workspaceDir" | "stateDir">,
  ): string | undefined {
    const dir = org.stateDir || this.computeOrgStateDir(org.slug, org.id);
    if (!dir) return undefined;
    mkdirSync(join(dir, "artifacts"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "agents"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "runs"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "worktrees"), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(
        join(dir, "org.json"),
        JSON.stringify({
          id: org.id,
          slug: org.slug,
          name: org.name,
          ...(org.workspaceDir ? { workspaceDir: org.workspaceDir } : {}),
          updatedAt: Date.now(),
        }, null, 2),
        { encoding: "utf8", mode: 0o600 },
      );
    } catch { /* non-fatal metadata write */ }
    return dir;
  }

  /**
   * Ensures the clean, agent-operable organization workspace directory
   * (`<dataDir>/workspaces/<folder>` by default, or a user-bound external folder).
   * Contains strictly human/agent-facing folders (`shared/`, `agents/`, `matters/`)
   * with zero internal software metadata or secrets.
   */
  ensureOrgWorkspaceDir(
    org: Pick<Organization, "id" | "slug" | "name" | "workspaceDir" | "stateDir">,
  ): string | undefined {
    const rawDir = org.workspaceDir && !this.isLegacyMixedOrgDir(org.workspaceDir)
      ? org.workspaceDir
      : this.computeOrgWorkspaceDir(org.slug, org.id);
    if (!rawDir) return undefined;
    mkdirSync(join(rawDir, "shared", "docs"), { recursive: true, mode: 0o700 });
    mkdirSync(join(rawDir, "agents"), { recursive: true, mode: 0o700 });
    mkdirSync(join(rawDir, "matters"), { recursive: true, mode: 0o700 });
    return rawDir;
  }

  /**
   * Ensures both the agent's persistent operable workstation inside the org workspace
   * (`<workspaceDir>/agents/<slug>`) and its private software state folder inside
   * Keyline's internal runtime state (`<stateDir>/agents/<safeId>`).
   */
  ensureAgentDirectories(
    org: Pick<Organization, "id" | "slug" | "name" | "workspaceDir" | "stateDir">,
    agent: Pick<AgentProfile, "id" | "slug" | "name" | "roleTitle">,
  ): { stateDir?: string; workspaceDir?: string } {
    const orgStateDir = this.ensureOrgStateDir(org);
    const orgWorkspaceDir = this.ensureOrgWorkspaceDir(org);
    const safeAgentId = agent.id.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "agent";
    const safeAgentSlug = agent.slug.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || safeAgentId;

    let agentStateDir: string | undefined;
    if (orgStateDir) {
      agentStateDir = join(orgStateDir, "agents", safeAgentId);
      mkdirSync(agentStateDir, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(
          join(agentStateDir, "profile.json"),
          JSON.stringify({
            id: agent.id,
            slug: agent.slug,
            name: agent.name,
            ...(agent.roleTitle ? { roleTitle: agent.roleTitle } : {}),
            updatedAt: Date.now(),
          }, null, 2),
          { encoding: "utf8", mode: 0o600 },
        );
      } catch { /* non-fatal metadata write */ }
    }

    let agentWorkspaceDir: string | undefined;
    if (orgWorkspaceDir) {
      agentWorkspaceDir = join(orgWorkspaceDir, "agents", safeAgentSlug);
      mkdirSync(agentWorkspaceDir, { recursive: true, mode: 0o700 });
    }

    return { stateDir: agentStateDir, workspaceDir: agentWorkspaceDir };
  }

  legacyOrgArtifactPath(org: Pick<Organization, "id" | "slug">, artifactId: string): string | undefined {
    const legacyDir = this.computeLegacyOrgDir(org.slug, org.id);
    return legacyDir ? join(legacyDir, "artifacts", artifactId) : undefined;
  }

  backfillOrgWorkspaceDirs(at = Date.now()) {
    if (!this.dataDir) return;
    const rows = this.db.prepare("SELECT * FROM organizations WHERE archived = 0").all() as unknown as OrganizationRow[];
    const update = this.db.prepare("UPDATE organizations SET workspace_dir = ?, state_dir = ?, updated_at = ? WHERE id = ?");
    for (const row of rows) {
      const org = organizationFromRow(row);
      const legacyDir = this.isLegacyMixedOrgDir(row.workspace_dir)
        ? row.workspace_dir!
        : this.computeLegacyOrgDir(org.slug, org.id);
      const workspaceDir = this.ensureOrgWorkspaceDir(org);
      const stateDir = this.ensureOrgStateDir({ ...org, workspaceDir });
      if (legacyDir && stateDir && workspaceDir && existsSync(legacyDir)) {
        this.migrateLegacyMixedOrgDir(legacyDir, stateDir, workspaceDir);
      }
      if ((workspaceDir && row.workspace_dir !== workspaceDir) || (stateDir && row.state_dir !== stateDir)) {
        update.run(workspaceDir ?? row.workspace_dir ?? null, stateDir ?? row.state_dir ?? null, at, row.id);
      }
      const agents = this.listAgents(false, org.id);
      for (const agent of agents) {
        this.ensureAgentDirectories({ ...org, workspaceDir, stateDir }, agent);
      }
    }
  }

  initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS organizations (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        mission TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'sparkles',
        color TEXT NOT NULL DEFAULT '#18181b',
        workspace_dir TEXT,
        state_dir TEXT,
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS runtime_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('acp_local', 'cli_process')),
        preset TEXT,
        command TEXT,
        config_json TEXT NOT NULL,
        available INTEGER NOT NULL DEFAULT 0 CHECK(available IN (0, 1)),
        detected_version TEXT,
        last_checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        avatar_json TEXT NOT NULL,
        runtime_provider_id TEXT NOT NULL DEFAULT '',
        runtime_override_json TEXT,
        system_prompt TEXT NOT NULL DEFAULT '',
        default_cwd TEXT,
        workspace_policy TEXT NOT NULL DEFAULT 'isolated_dir'
          CHECK(workspace_policy IN ('shared', 'isolated_dir', 'git_worktree')),
        skill_ids_json TEXT NOT NULL DEFAULT '[]',
        extension_ids_json TEXT NOT NULL DEFAULT '[]',
        mcp_policy_json TEXT NOT NULL,
        memory_mode TEXT NOT NULL DEFAULT 'shared_global'
          CHECK(memory_mode IN ('shared_global', 'private_only', 'read_global_write_private')),
        execution_safety_mode TEXT NOT NULL DEFAULT 'approve_high_risk'
          CHECK(execution_safety_mode IN ('readonly', 'workspace_write', 'approve_high_risk', 'auto_approve', 'full_auto')),
        max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 8),
        sort_order INTEGER,
        is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('direct', 'team')),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        primary_agent_id TEXT REFERENCES agents(id),
        default_cwd TEXT,
        guardrails_json TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        last_activity_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS channel_members (
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        role TEXT NOT NULL CHECK(role IN ('leader', 'worker', 'reviewer')),
        auto_participate INTEGER NOT NULL DEFAULT 1 CHECK(auto_participate IN (0, 1)),
        added_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, agent_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS channel_sessions (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        task_id TEXT REFERENCES background_tasks(id),
        runtime_provider_id TEXT NOT NULL REFERENCES runtime_providers(id),
        external_session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'reset', 'expired')),
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_mailbox (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES background_tasks(id),
        root_task_id TEXT REFERENCES background_tasks(id),
        from_agent_id TEXT REFERENCES agents(id),
        to_agent_id TEXT REFERENCES agents(id),
        kind TEXT NOT NULL CHECK(kind IN ('delegate', 'question', 'answer', 'handoff', 'review_request', 'review_verdict', 'status', 'failure_report', 'recovery_action', 'escalation', 'boss_instruction')),
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        read_at INTEGER,
        hop_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
        depends_on_task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, depends_on_task_id),
        CHECK (task_id != depends_on_task_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS task_reviews (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL CHECK(round >= 1),
        reviewer_agent_id TEXT NOT NULL REFERENCES agents(id),
        review_run_id TEXT REFERENCES runs(id),
        verdict TEXT NOT NULL CHECK(verdict IN ('pending', 'approved', 'changes_requested', 'escalated')),
        summary TEXT NOT NULL DEFAULT '',
        issues_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      ) STRICT;

      CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES channels(id),
        task_id TEXT REFERENCES background_tasks(id),
        root_task_id TEXT REFERENCES background_tasks(id),
        run_id TEXT REFERENCES runs(id),
        agent_id TEXT NOT NULL REFERENCES agents(id),
        action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override', 'external_send', 'cross_channel_history', 'browser_takeover', 'secret_input', 'capability_grant')),
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        attempted_json TEXT NOT NULL DEFAULT '[]',
        options_json TEXT NOT NULL DEFAULT '[]',
        chosen_option_id TEXT,
        detail_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
        decision_note TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      ) STRICT;

      CREATE TABLE IF NOT EXISTS agent_workspace_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS quick_actions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK(kind IN ('agent_prompt', 'extension', 'transform_copy')),
        agent_id TEXT,
        channel_id TEXT,
        prompt_template TEXT,
        auto_send INTEGER NOT NULL DEFAULT 1,
        extension_id TEXT,
        open_in_window INTEGER NOT NULL DEFAULT 0,
        transform TEXT,
        show_in_launcher INTEGER NOT NULL DEFAULT 1,
        show_in_context INTEGER NOT NULL DEFAULT 1,
        accepts_input TEXT NOT NULL DEFAULT 'text' CHECK(accepts_input IN ('any', 'text', 'image', 'file', 'folder', 'none')),
        accept_extensions_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 100,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS quick_actions_order_idx ON quick_actions(pinned DESC, sort_order ASC, created_at ASC);

      CREATE INDEX IF NOT EXISTS channels_activity_idx ON channels(archived, pinned DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS channel_sessions_lookup_idx ON channel_sessions(channel_id, agent_id, task_id, status);
      CREATE INDEX IF NOT EXISTS agent_mailbox_inbox_idx ON agent_mailbox(channel_id, to_agent_id, read_at, created_at);
      CREATE INDEX IF NOT EXISTS task_reviews_task_idx ON task_reviews(task_id, round);
      CREATE INDEX IF NOT EXISTS approval_requests_pending_idx ON approval_requests(status, created_at);
    `);
    const agentCols = this.db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];
    const quickActionCols = this.db.prepare("PRAGMA table_info(quick_actions)").all() as { name: string }[];
    if (!quickActionCols.some(({ name }) => name === "slash_slug")) {
      this.db.exec("ALTER TABLE quick_actions ADD COLUMN slash_slug TEXT");
    }
    if (!quickActionCols.some(({ name }) => name === "default_mode")) {
      this.db.exec("ALTER TABLE quick_actions ADD COLUMN default_mode TEXT NOT NULL DEFAULT 'chat'");
    }
    if (!quickActionCols.some(({ name }) => name === "accept_extensions_json")) {
      this.db.exec("ALTER TABLE quick_actions ADD COLUMN accept_extensions_json TEXT NOT NULL DEFAULT '[]'");
    }
    const quickActionsDdl = String((this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'quick_actions'").get() as { sql?: string } | undefined)?.sql ?? "");
    if (quickActionsDdl && (!quickActionsDdl.includes("'file'") || !quickActionsDdl.includes("'folder'"))) {
      this.db.exec(`
        CREATE TABLE quick_actions_v3 (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL CHECK(kind IN ('agent_prompt', 'extension', 'transform_copy')),
          slash_slug TEXT,
          default_mode TEXT NOT NULL DEFAULT 'chat',
          agent_id TEXT,
          channel_id TEXT,
          prompt_template TEXT,
          auto_send INTEGER NOT NULL DEFAULT 1,
          extension_id TEXT,
          open_in_window INTEGER NOT NULL DEFAULT 0,
          transform TEXT,
          show_in_launcher INTEGER NOT NULL DEFAULT 1,
          show_in_context INTEGER NOT NULL DEFAULT 1,
          accepts_input TEXT NOT NULL DEFAULT 'text' CHECK(accepts_input IN ('any', 'text', 'image', 'file', 'folder', 'none')),
          accept_extensions_json TEXT NOT NULL DEFAULT '[]',
          pinned INTEGER NOT NULL DEFAULT 1,
          sort_order INTEGER NOT NULL DEFAULT 100,
          is_builtin INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        INSERT INTO quick_actions_v3
          (id, title, description, kind, slash_slug, default_mode, agent_id, channel_id, prompt_template, auto_send,
           extension_id, open_in_window, transform, show_in_launcher, show_in_context,
           accepts_input, accept_extensions_json, pinned, sort_order, is_builtin, created_at, updated_at)
        SELECT id, title, description, kind, slash_slug, default_mode, agent_id, channel_id, prompt_template, auto_send,
           extension_id, open_in_window, transform, show_in_launcher, show_in_context,
           accepts_input, accept_extensions_json, pinned, sort_order, is_builtin, created_at, updated_at
        FROM quick_actions;
        DROP TABLE quick_actions;
        ALTER TABLE quick_actions_v3 RENAME TO quick_actions;
        CREATE INDEX IF NOT EXISTS quick_actions_order_idx ON quick_actions(pinned DESC, sort_order ASC, created_at ASC);
      `);
    }
    if (!agentCols.some(({ name }) => name === "role_title")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN role_title TEXT NOT NULL DEFAULT ''");
    }
    if (!agentCols.some(({ name }) => name === "reports_to_agent_id")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN reports_to_agent_id TEXT");
    }
    if (!agentCols.some(({ name }) => name === "context_rules_json")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN context_rules_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!agentCols.some(({ name }) => name === "is_secretary")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN is_secretary INTEGER NOT NULL DEFAULT 0 CHECK(is_secretary IN (0, 1))");
    }
    if (!agentCols.some(({ name }) => name === "monthly_budget_usd")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN monthly_budget_usd REAL");
    }

    // Upgrade legacy agent_mailbox table to v5 CHECK constraint & root_task_id/metadata_json columns.
    const mailboxDdl = String((this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_mailbox'").get() as { sql?: string } | undefined)?.sql ?? "");
    if (mailboxDdl && (!mailboxDdl.includes("failure_report") || !mailboxDdl.includes("root_task_id"))) {
      this.db.exec(`
        CREATE TABLE agent_mailbox_v5 (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          task_id TEXT REFERENCES background_tasks(id),
          root_task_id TEXT REFERENCES background_tasks(id),
          from_agent_id TEXT REFERENCES agents(id),
          to_agent_id TEXT REFERENCES agents(id),
          kind TEXT NOT NULL CHECK(kind IN ('delegate', 'question', 'answer', 'handoff', 'review_request', 'review_verdict', 'status', 'failure_report', 'recovery_action', 'escalation', 'boss_instruction')),
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          artifact_ids_json TEXT NOT NULL DEFAULT '[]',
          metadata_json TEXT NOT NULL DEFAULT '{}',
          read_at INTEGER,
          hop_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        ) STRICT;
        INSERT INTO agent_mailbox_v5
          (id, channel_id, task_id, root_task_id, from_agent_id, to_agent_id, kind, subject, body, artifact_ids_json, metadata_json, read_at, hop_count, created_at)
        SELECT id, channel_id, task_id, NULL, from_agent_id, to_agent_id, kind, subject, body, artifact_ids_json, '{}', read_at, hop_count, created_at
        FROM agent_mailbox;
        DROP TABLE agent_mailbox;
        ALTER TABLE agent_mailbox_v5 RENAME TO agent_mailbox;
      `);
    }

    // Upgrade legacy approval_requests table to v5 structured Decision Cards.
    const approvalDdl = String((this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approval_requests'").get() as { sql?: string } | undefined)?.sql ?? "");
    if (approvalDdl && (!approvalDdl.includes("owner_escalation") || !approvalDdl.includes("options_json"))) {
      this.db.exec(`
        CREATE TABLE approval_requests_v5 (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL REFERENCES channels(id),
          task_id TEXT REFERENCES background_tasks(id),
          root_task_id TEXT REFERENCES background_tasks(id),
          run_id TEXT REFERENCES runs(id),
          agent_id TEXT NOT NULL REFERENCES agents(id),
          action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override', 'external_send', 'cross_channel_history', 'browser_takeover', 'secret_input', 'capability_grant')),
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          attempted_json TEXT NOT NULL DEFAULT '[]',
          options_json TEXT NOT NULL DEFAULT '[]',
          chosen_option_id TEXT,
          detail_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
          decision_note TEXT,
          created_at INTEGER NOT NULL,
          resolved_at INTEGER
        ) STRICT;
        INSERT INTO approval_requests_v5
          (id, channel_id, task_id, root_task_id, run_id, agent_id, action_kind, title, summary, attempted_json, options_json, chosen_option_id, detail_json, status, decision_note, created_at, resolved_at)
        SELECT id, channel_id, task_id, NULL, run_id, agent_id, action_kind, title, '', '[]', '[]', NULL, detail_json, status, decision_note, created_at, resolved_at
        FROM approval_requests;
        DROP TABLE approval_requests;
        ALTER TABLE approval_requests_v5 RENAME TO approval_requests;
      `);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tool_registry (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        source_kind TEXT NOT NULL CHECK(source_kind IN ('builtin', 'agent_authored', 'community_package', 'community_mcp')),
        version TEXT NOT NULL DEFAULT '1.0.0',
        author_agent_id TEXT REFERENCES agents(id),
        source_ref TEXT,
        package_dir TEXT,
        has_custom_view INTEGER NOT NULL DEFAULT 0 CHECK(has_custom_view IN (0, 1)),
        input_schema_json TEXT NOT NULL DEFAULT '{}',
        output_schema_json TEXT NOT NULL DEFAULT '{}',
        permissions_json TEXT NOT NULL DEFAULT '[]',
        context_rules_json TEXT,
        show_in_launcher INTEGER NOT NULL DEFAULT 1 CHECK(show_in_launcher IN (0, 1)),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        human_run_count INTEGER NOT NULL DEFAULT 0,
        agent_run_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS tool_drafts (
        id TEXT PRIMARY KEY,
        target_tool_id TEXT,
        root_task_id TEXT REFERENCES background_tasks(id),
        author_agent_id TEXT NOT NULL REFERENCES agents(id),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        staging_dir TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        test_report_json TEXT,
        status TEXT NOT NULL CHECK(status IN ('drafting', 'tested', 'awaiting_approval', 'published', 'rejected')),
        approval_id TEXT REFERENCES approval_requests(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        transport TEXT NOT NULL CHECK(transport IN ('stdio', 'sse', 'streamable_http')),
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        url TEXT,
        env_json TEXT NOT NULL DEFAULT '{}',
        headers_json TEXT NOT NULL DEFAULT '{}',
        env_keys_json TEXT NOT NULL DEFAULT '[]',
        require_approval_on_write INTEGER NOT NULL DEFAULT 1 CHECK(require_approval_on_write IN (0, 1)),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        status TEXT NOT NULL DEFAULT 'disconnected',
        last_synced_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES runs(id),
        root_task_id TEXT REFERENCES background_tasks(id),
        agent_id TEXT REFERENCES agents(id),
        tool_id TEXT,
        provider_id TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS matter_documents (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        channel_id TEXT REFERENCES channels(id),
        root_task_id TEXT REFERENCES background_tasks(id),
        doc_key TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'doc' CHECK(kind IN ('plan', 'review', 'spec', 'doc')),
        format TEXT NOT NULL DEFAULT 'markdown' CHECK(format IN ('markdown', 'text', 'json')),
        content TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'proposed', 'approved', 'changes_requested', 'archived')),
        author_type TEXT NOT NULL DEFAULT 'agent' CHECK(author_type IN ('user', 'agent', 'system')),
        author_agent_id TEXT REFERENCES agents(id),
        source_run_id TEXT REFERENCES runs(id),
        current_revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(scope_key, doc_key)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS matter_document_revisions (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES matter_documents(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        content TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        author_type TEXT NOT NULL DEFAULT 'agent' CHECK(author_type IN ('user', 'agent', 'system')),
        author_agent_id TEXT REFERENCES agents(id),
        created_at INTEGER NOT NULL,
        UNIQUE(document_id, revision)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS inbox_dismissals (
        item_id TEXT PRIMARY KEY,
        dismissed_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS task_projects (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#2563eb',
        default_cwd TEXT,
        default_agent_id TEXT,
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS task_projects_org_idx ON task_projects(org_id, archived, sort_order ASC, created_at ASC);

      CREATE INDEX IF NOT EXISTS agent_mailbox_inbox_idx ON agent_mailbox(channel_id, to_agent_id, read_at, created_at);
      CREATE INDEX IF NOT EXISTS agent_mailbox_root_idx ON agent_mailbox(root_task_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS approval_requests_pending_idx ON approval_requests(status, created_at);
      CREATE INDEX IF NOT EXISTS approval_requests_root_idx ON approval_requests(root_task_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS tool_registry_source_idx ON tool_registry(source_kind, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS tool_drafts_status_idx ON tool_drafts(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS usage_ledger_root_idx ON usage_ledger(root_task_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS matter_docs_channel_idx ON matter_documents(channel_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS matter_docs_root_idx ON matter_documents(root_task_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS matter_docs_status_idx ON matter_documents(kind, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS matter_doc_revs_idx ON matter_document_revisions(document_id, revision DESC);
      CREATE INDEX IF NOT EXISTS organizations_order_idx ON organizations(archived, updated_at DESC);
    `);

    const orgCols = this.db.prepare("PRAGMA table_info(organizations)").all() as { name: string }[];
    if (!orgCols.some(({ name }) => name === "workspace_dir")) {
      this.db.exec("ALTER TABLE organizations ADD COLUMN workspace_dir TEXT");
    }
    if (!orgCols.some(({ name }) => name === "state_dir")) {
      this.db.exec("ALTER TABLE organizations ADD COLUMN state_dir TEXT");
    }

    const mcpCols = this.db.prepare("PRAGMA table_info(mcp_servers)").all() as { name: string }[];
    if (!mcpCols.some(({ name }) => name === "env_json")) {
      this.db.exec("ALTER TABLE mcp_servers ADD COLUMN env_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!mcpCols.some(({ name }) => name === "headers_json")) {
      this.db.exec("ALTER TABLE mcp_servers ADD COLUMN headers_json TEXT NOT NULL DEFAULT '{}'");
    }

    const ensureOrgCol = (table: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some(({ name }) => name === "org_id")) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN org_id TEXT`);
      }
    };
    ensureOrgCol("agents");
    ensureOrgCol("channels");
    ensureOrgCol("matter_documents");
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goals'").get()) {
      this.db.exec("UPDATE goals SET parent_goal_id = NULL; DROP TABLE IF EXISTS goals;");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS agents_org_idx ON agents(org_id, archived, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS agents_org_slug_uniq ON agents(COALESCE(org_id, ''), slug);
      CREATE INDEX IF NOT EXISTS channels_org_idx ON channels(org_id, archived, pinned DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS matter_docs_org_idx ON matter_documents(org_id, updated_at DESC);
      UPDATE matter_documents
      SET status = 'draft'
      WHERE kind != 'plan' AND status IN ('proposed', 'approved', 'changes_requested');
    `);
    const agentSafetyCols = this.db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];
    if (!agentSafetyCols.some(({ name }) => name === "fallback_runtime_provider_ids_json")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN fallback_runtime_provider_ids_json TEXT NOT NULL DEFAULT '[]'");
    }
    const projectCols = this.db.prepare("PRAGMA table_info(task_projects)").all() as { name: string }[];
    if (!projectCols.some(({ name }) => name === "slug")) {
      this.db.exec("ALTER TABLE task_projects ADD COLUMN slug TEXT NOT NULL DEFAULT ''");
    }
    if (!projectCols.some(({ name }) => name === "instructions")) {
      this.db.exec("ALTER TABLE task_projects ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
    }
    if (!projectCols.some(({ name }) => name === "wiki_dir")) {
      this.db.exec("ALTER TABLE task_projects ADD COLUMN wiki_dir TEXT");
    }
    if (!projectCols.some(({ name }) => name === "reference_paths_json")) {
      this.db.exec("ALTER TABLE task_projects ADD COLUMN reference_paths_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!projectCols.some(({ name }) => name === "context_urls_json")) {
      this.db.exec("ALTER TABLE task_projects ADD COLUMN context_urls_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!projectCols.some(({ name }) => name === "pinned_doc_ids_json")) {
      this.db.exec("ALTER TABLE task_projects ADD COLUMN pinned_doc_ids_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!agentSafetyCols.some(({ name }) => name === "execution_safety_mode")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN execution_safety_mode TEXT NOT NULL DEFAULT 'approve_high_risk'");
    }
    if (!agentSafetyCols.some(({ name }) => name === "sort_order")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN sort_order INTEGER");
    }
    const toolCols = this.db.prepare("PRAGMA table_info(tool_registry)").all() as { name: string }[];
    if (!toolCols.some(({ name }) => name === "project_id")) {
      this.db.exec("ALTER TABLE tool_registry ADD COLUMN project_id TEXT");
    }
    if (!toolCols.some(({ name }) => name === "scope_mode")) {
      this.db.exec("ALTER TABLE tool_registry ADD COLUMN scope_mode TEXT NOT NULL DEFAULT 'global'");
    }
    this.db.exec(`
      UPDATE tool_registry SET scope_mode = 'project' WHERE project_id IS NOT NULL AND scope_mode = 'global';
      UPDATE tool_registry SET scope_mode = 'global', project_id = NULL WHERE source_kind = 'builtin' AND (scope_mode != 'global' OR project_id IS NOT NULL);
    `);
    const qaScopedCols = this.db.prepare("PRAGMA table_info(quick_actions)").all() as { name: string }[];
    if (!qaScopedCols.some(({ name }) => name === "project_id")) {
      this.db.exec("ALTER TABLE quick_actions ADD COLUMN project_id TEXT");
    }
    if (!qaScopedCols.some(({ name }) => name === "match_apps_json")) {
      this.db.exec("ALTER TABLE quick_actions ADD COLUMN match_apps_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!qaScopedCols.some(({ name }) => name === "match_url_patterns_json")) {
      this.db.exec("ALTER TABLE quick_actions ADD COLUMN match_url_patterns_json TEXT NOT NULL DEFAULT '[]'");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS tool_registry_project_idx ON tool_registry(project_id, enabled, updated_at DESC);
      CREATE INDEX IF NOT EXISTS quick_actions_project_idx ON quick_actions(project_id, pinned DESC, sort_order ASC, created_at ASC);
    `);
  }

  /**
   * Executes a table-rebuild migration with `PRAGMA foreign_keys = OFF` outside any
   * transaction and restores the previous pragma value afterwards.
   */
  private withForeignKeysDisabled(fn: () => void) {
    const row = this.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
    const wasEnabled = Number(row?.foreign_keys ?? 0) !== 0;
    if (wasEnabled) this.db.exec("PRAGMA foreign_keys = OFF;");
    try {
      fn();
    } finally {
      if (wasEnabled) this.db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  /**
   * Rebuilds legacy `runtime_providers` and `agents` tables to drop `builtin_api`
   * and allow unbound `runtime_provider_id = ''` on agents without FK breakage.
   * Must be called outside an active transaction.
   */
  ensureExternalOnlyRuntimeSchema() {
    this.withForeignKeysDisabled(() => {
      const provDdl = String((this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runtime_providers'").get() as { sql?: string } | undefined)?.sql ?? "");
      if (provDdl && provDdl.includes("builtin_api")) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_sessions'").get()) {
            this.db.exec(`
              DELETE FROM channel_sessions
              WHERE runtime_provider_id = 'builtin-api'
                 OR runtime_provider_id IN (SELECT id FROM runtime_providers WHERE kind = 'builtin_api')
            `);
          }
          this.db.exec(`
            DROP TABLE IF EXISTS runtime_providers_v12;
            CREATE TABLE runtime_providers_v12 (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              kind TEXT NOT NULL CHECK(kind IN ('acp_local', 'cli_process')),
              preset TEXT,
              command TEXT,
              config_json TEXT NOT NULL,
              available INTEGER NOT NULL DEFAULT 0 CHECK(available IN (0, 1)),
              detected_version TEXT,
              last_checked_at INTEGER,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            ) STRICT;
            INSERT INTO runtime_providers_v12 (
              id, name, kind, preset, command, config_json, available, detected_version, last_checked_at, created_at, updated_at
            )
            SELECT
              id, name, kind, preset, command, config_json, available, detected_version, last_checked_at, created_at, updated_at
            FROM runtime_providers
            WHERE kind IN ('acp_local', 'cli_process') AND id != 'builtin-api';
            DROP TABLE runtime_providers;
            ALTER TABLE runtime_providers_v12 RENAME TO runtime_providers;
          `);
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }

      const hasProvidersTable = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runtime_providers'").get(),
      );
      const agentsDdl = String((this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get() as { sql?: string } | undefined)?.sql ?? "");
      const needsAgentsRebuild = Boolean(
        agentsDdl && (
          /REFERENCES\s+runtime_providers\s*\(\s*id\s*\)/i.test(agentsDdl)
          || (agentsDdl.includes("execution_safety_mode") && !agentsDdl.includes("'auto_approve'"))
        ),
      );
      if (needsAgentsRebuild) {
        const cols = (this.db.prepare("PRAGMA table_info(agents)").all() as { name: string }[]).map((c) => c.name);
        const has = (name: string) => cols.includes(name);
        const providerExpr = hasProvidersTable
          ? `CASE
              WHEN runtime_provider_id = 'builtin-api'
                OR (runtime_provider_id != '' AND runtime_provider_id NOT IN (SELECT id FROM runtime_providers))
              THEN ''
              ELSE runtime_provider_id
            END`
          : `CASE WHEN runtime_provider_id = 'builtin-api' THEN '' ELSE runtime_provider_id END`;
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.db.exec(`
            DROP TABLE IF EXISTS agents_v12;
            CREATE TABLE agents_v12 (
              id TEXT PRIMARY KEY,
              slug TEXT NOT NULL,
              name TEXT NOT NULL,
              description TEXT NOT NULL,
              avatar_json TEXT NOT NULL,
              runtime_provider_id TEXT NOT NULL DEFAULT '',
              runtime_override_json TEXT,
              system_prompt TEXT NOT NULL DEFAULT '',
              default_cwd TEXT,
              workspace_policy TEXT NOT NULL DEFAULT 'isolated_dir'
                CHECK(workspace_policy IN ('shared', 'isolated_dir', 'git_worktree')),
              skill_ids_json TEXT NOT NULL DEFAULT '[]',
              extension_ids_json TEXT NOT NULL DEFAULT '[]',
              mcp_policy_json TEXT NOT NULL,
              memory_mode TEXT NOT NULL DEFAULT 'shared_global'
                CHECK(memory_mode IN ('shared_global', 'private_only', 'read_global_write_private')),
              execution_safety_mode TEXT NOT NULL DEFAULT 'approve_high_risk'
                CHECK(execution_safety_mode IN ('readonly', 'workspace_write', 'approve_high_risk', 'auto_approve', 'full_auto')),
              max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 8),
              is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
              archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              role_title TEXT NOT NULL DEFAULT '',
              reports_to_agent_id TEXT,
              context_rules_json TEXT NOT NULL DEFAULT '{}',
              is_secretary INTEGER NOT NULL DEFAULT 0 CHECK(is_secretary IN (0, 1)),
              monthly_budget_usd REAL,
              sort_order INTEGER,
              org_id TEXT
            ) STRICT;
            INSERT INTO agents_v12 (
              id, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json,
              system_prompt, default_cwd, workspace_policy, skill_ids_json, extension_ids_json,
              mcp_policy_json, memory_mode, execution_safety_mode, max_concurrency, is_builtin, archived, created_at, updated_at,
              role_title, reports_to_agent_id, context_rules_json, is_secretary, monthly_budget_usd, sort_order, org_id
            )
            SELECT
              id, slug, name, description, avatar_json,
              ${providerExpr},
              runtime_override_json,
              system_prompt, default_cwd, workspace_policy, skill_ids_json, extension_ids_json,
              mcp_policy_json, memory_mode,
              ${has("execution_safety_mode") ? "COALESCE(execution_safety_mode, 'approve_high_risk')" : "'approve_high_risk'"},
              max_concurrency, is_builtin, archived, created_at, updated_at,
              ${has("role_title") ? "COALESCE(role_title, '')" : "''"},
              ${has("reports_to_agent_id") ? "reports_to_agent_id" : "NULL"},
              ${has("context_rules_json") ? "COALESCE(context_rules_json, '{}')" : "'{}'"},
              ${has("is_secretary") ? "COALESCE(is_secretary, 0)" : "0"},
              ${has("monthly_budget_usd") ? "monthly_budget_usd" : "NULL"},
              ${has("sort_order") ? "sort_order" : "NULL"},
              ${has("org_id") ? "org_id" : "NULL"}
            FROM agents;
            DROP TABLE agents;
            ALTER TABLE agents_v12 RENAME TO agents;
            CREATE INDEX IF NOT EXISTS agents_org_idx ON agents(org_id, archived, created_at);
            CREATE UNIQUE INDEX IF NOT EXISTS agents_org_slug_uniq ON agents(COALESCE(org_id, ''), slug);
          `);
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      } else if (agentsDdl) {
        this.db.exec("UPDATE agents SET runtime_provider_id = '' WHERE runtime_provider_id = 'builtin-api'");
      }
    });
  }

  /**
   * Rebuilds legacy `approval_requests` tables whose CHECK constraint predates
   * `'external_send'`, `'cross_channel_history'`, `'browser_takeover'`, `'secret_input'`, and `'capability_grant'`. Must run outside an active transaction.
   */
  ensureApprovalActionKindsSchema() {
    this.withForeignKeysDisabled(() => {
      const ddl = String((this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approval_requests'").get() as { sql?: string } | undefined)?.sql ?? "");
      if (!ddl || ddl.includes("capability_grant")) return;
      const cols = (this.db.prepare("PRAGMA table_info(approval_requests)").all() as { name: string }[]).map((c) => c.name);
      const has = (name: string) => cols.includes(name);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(`
          DROP TABLE IF EXISTS approval_requests_v10;
          CREATE TABLE approval_requests_v10 (
            id TEXT PRIMARY KEY,
            channel_id TEXT NOT NULL REFERENCES channels(id),
            task_id TEXT REFERENCES background_tasks(id),
            root_task_id TEXT REFERENCES background_tasks(id),
            run_id TEXT REFERENCES runs(id),
            agent_id TEXT NOT NULL REFERENCES agents(id),
            action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override', 'external_send', 'cross_channel_history', 'browser_takeover', 'secret_input', 'capability_grant')),
            title TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            attempted_json TEXT NOT NULL DEFAULT '[]',
            options_json TEXT NOT NULL DEFAULT '[]',
            chosen_option_id TEXT,
            detail_json TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
            decision_note TEXT,
            created_at INTEGER NOT NULL,
            resolved_at INTEGER
          ) STRICT;
          INSERT INTO approval_requests_v10 (
            id, channel_id, task_id, root_task_id, run_id, agent_id, action_kind, title,
            summary, attempted_json, options_json, chosen_option_id, detail_json, status,
            decision_note, created_at, resolved_at
          )
          SELECT
            id, channel_id, task_id, ${has("root_task_id") ? "root_task_id" : "NULL"}, run_id, agent_id, action_kind, title,
            ${has("summary") ? "COALESCE(summary, '')" : "''"}, ${has("attempted_json") ? "COALESCE(attempted_json, '[]')" : "'[]'"},
            ${has("options_json") ? "COALESCE(options_json, '[]')" : "'[]'"}, ${has("chosen_option_id") ? "chosen_option_id" : "NULL"},
            detail_json, status, decision_note, created_at, resolved_at
          FROM approval_requests;
          DROP TABLE approval_requests;
          ALTER TABLE approval_requests_v10 RENAME TO approval_requests;
          CREATE INDEX IF NOT EXISTS approval_requests_pending_idx ON approval_requests(status, created_at);
          CREATE INDEX IF NOT EXISTS approval_requests_root_idx ON approval_requests(root_task_id, status, created_at DESC);
        `);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  /**
   * Rebuilds legacy `agents` tables that still have a global `slug TEXT NOT NULL UNIQUE`
   * constraint so each organization can independently use clean slugs like `@lead` or `@coder`.
   * Must be called outside an active transaction.
   */
  ensurePerOrgAgentSlugSchema() {
    this.withForeignKeysDisabled(() => {
      const ddl = String((this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get() as { sql?: string } | undefined)?.sql ?? "");
      if (!ddl || !/\bslug\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i.test(ddl)) return;
      const cols = (this.db.prepare("PRAGMA table_info(agents)").all() as { name: string }[]).map((c) => c.name);
      const has = (name: string) => cols.includes(name);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(`
          DROP TABLE IF EXISTS agents_v7;
          CREATE TABLE agents_v7 (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            avatar_json TEXT NOT NULL,
            runtime_provider_id TEXT NOT NULL REFERENCES runtime_providers(id),
            runtime_override_json TEXT,
            system_prompt TEXT NOT NULL DEFAULT '',
            default_cwd TEXT,
            workspace_policy TEXT NOT NULL DEFAULT 'isolated_dir'
              CHECK(workspace_policy IN ('shared', 'isolated_dir', 'git_worktree')),
            skill_ids_json TEXT NOT NULL DEFAULT '[]',
            extension_ids_json TEXT NOT NULL DEFAULT '[]',
            mcp_policy_json TEXT NOT NULL,
            memory_mode TEXT NOT NULL DEFAULT 'shared_global'
              CHECK(memory_mode IN ('shared_global', 'private_only', 'read_global_write_private')),
            max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 8),
            is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
            archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            role_title TEXT NOT NULL DEFAULT '',
            reports_to_agent_id TEXT,
            context_rules_json TEXT NOT NULL DEFAULT '{}',
            is_secretary INTEGER NOT NULL DEFAULT 0 CHECK(is_secretary IN (0, 1)),
            monthly_budget_usd REAL,
            org_id TEXT
          ) STRICT;
          INSERT INTO agents_v7 (
            id, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json,
            system_prompt, default_cwd, workspace_policy, skill_ids_json, extension_ids_json,
            mcp_policy_json, memory_mode, max_concurrency, is_builtin, archived, created_at, updated_at,
            role_title, reports_to_agent_id, context_rules_json, is_secretary, monthly_budget_usd, org_id
          )
          SELECT
            id, slug, name, description, avatar_json, runtime_provider_id, runtime_override_json,
            system_prompt, default_cwd, workspace_policy, skill_ids_json, extension_ids_json,
            mcp_policy_json, memory_mode, max_concurrency, is_builtin, archived, created_at, updated_at,
            ${has("role_title") ? "COALESCE(role_title, '')" : "''"},
            ${has("reports_to_agent_id") ? "reports_to_agent_id" : "NULL"},
            ${has("context_rules_json") ? "COALESCE(context_rules_json, '{}')" : "'{}'"},
            ${has("is_secretary") ? "COALESCE(is_secretary, 0)" : "0"},
            ${has("monthly_budget_usd") ? "monthly_budget_usd" : "NULL"},
            ${has("org_id") ? "org_id" : "NULL"}
          FROM agents;
          DROP TABLE agents;
          ALTER TABLE agents_v7 RENAME TO agents;
          CREATE INDEX IF NOT EXISTS agents_org_idx ON agents(org_id, archived, created_at);
          CREATE UNIQUE INDEX IF NOT EXISTS agents_org_slug_uniq ON agents(COALESCE(org_id, ''), slug);
        `);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  migrateLegacyDataToDefaultOrgIfNeeded(at = Date.now()) {
    const existingOrgCount = Number(
      (this.db.prepare("SELECT COUNT(*) AS n FROM organizations").get() as { n: number } | undefined)?.n ?? 0,
    );
    if (existingOrgCount > 0) return;

    const runCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number } | undefined)?.n ?? 0);
    const taskCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM background_tasks").get() as { n: number } | undefined)?.n ?? 0);
    const customAgentCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM agents WHERE is_builtin = 0").get() as { n: number } | undefined)?.n ?? 0);

    if (runCount === 0 && taskCount === 0 && customAgentCount === 0) {
      return;
    }

    const defaultOrgId = "org:default";
    this.db.prepare(`INSERT OR IGNORE INTO organizations
      (id, slug, name, mission, icon, color, archived, created_at, updated_at)
      VALUES (?, 'default', '默认工作区', '', 'sparkles', '#18181b', 0, ?, ?)`)
      .run(defaultOrgId, at, at);
    this.db.prepare("UPDATE agents SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.db.prepare("UPDATE channels SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.db.prepare("UPDATE background_tasks SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.db.prepare("UPDATE task_schedules SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.db.prepare("UPDATE matter_documents SET org_id = ? WHERE org_id IS NULL").run(defaultOrgId);
    this.setActiveOrganizationId(defaultOrgId, at);
  }

  seedDefaults(at: number) {
    const builtinAgents: {
      id: string; slug: string; name: string; description: string; systemPrompt: string; avatar: AgentAvatar;
      workspacePolicy: WorkspacePolicy; skillIds: string[]; extensionIds: string[];
      memoryMode: AgentMemoryMode;
    }[] = [
      {
        id: DEFAULT_AGENT_ID, slug: "general", name: "通用助手",
        description: "你的初始伙伴，可随时自定义名称、人格与专长。",
        systemPrompt: "你是用户的个人 AI 伙伴（@general）。沟通直接自然，擅长思考梳理、方案执行与多伙伴团队协作。",
        avatar: { icon: "sparkles", color: "#5E6AD2" },
        workspacePolicy: "isolated_dir", skillIds: [],
        extensionIds: ["*"], memoryMode: "shared_global",
      },
    ];

    const insertAgent = this.db.prepare(`INSERT OR IGNORE INTO agents
      (id, slug, name, description, avatar_json, runtime_provider_id, system_prompt,
       workspace_policy, skill_ids_json, extension_ids_json, mcp_policy_json, memory_mode,
       max_concurrency, is_builtin, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, 1, 0, ?, ?)`);
    const backfillPrompt = this.db.prepare(`UPDATE agents
      SET system_prompt = ?
      WHERE id = ? AND is_builtin = 1 AND trim(system_prompt) = ''`);
    for (const agent of builtinAgents) {
      insertAgent.run(
        agent.id, agent.slug, agent.name, agent.description, JSON.stringify(agent.avatar),
        UNBOUND_RUNTIME_PROVIDER_ID, agent.systemPrompt, agent.workspacePolicy, JSON.stringify(agent.skillIds),
        JSON.stringify(agent.extensionIds), JSON.stringify(DEFAULT_MCP_POLICY),
        agent.memoryMode, at, at,
      );
      backfillPrompt.run(agent.systemPrompt, agent.id);
    }
    this.db.prepare(`UPDATE agents
      SET workspace_policy = 'isolated_dir'
      WHERE id = 'agent:coder' AND is_builtin = 1 AND workspace_policy = 'git_worktree'`).run();

    this.db.prepare(`INSERT OR IGNORE INTO channels
      (id, kind, title, description, primary_agent_id, guardrails_json, pinned, archived, last_activity_at, created_at, updated_at)
      VALUES (?, 'direct', '通用助手', '默认个人对话频道', ?, ?, 1, 0, ?, ?, ?)`)
      .run(DEFAULT_CHANNEL_ID, DEFAULT_AGENT_ID, JSON.stringify(DEFAULT_CHANNEL_GUARDRAILS), at, at, at);

    this.seedQuickActions(at);
    this.syncBuiltinTools(BUILTIN_TOOL_SYNC_ITEMS, at);
    this.backfillPaperclipFields();
  }

  backfillPaperclipFields() {
    const updateMeta = this.db.prepare(`UPDATE agents
      SET role_title = CASE WHEN trim(COALESCE(role_title, '')) = '' THEN ? ELSE role_title END,
          reports_to_agent_id = CASE WHEN reports_to_agent_id IS NULL THEN ? ELSE reports_to_agent_id END,
          context_rules_json = CASE WHEN COALESCE(context_rules_json, '{}') IN ('', '{}') THEN ? ELSE context_rules_json END
      WHERE id = ? AND is_builtin = 1`);
    for (const [agentId, meta] of Object.entries(BUILTIN_PAPERCLIP_META)) {
      updateMeta.run(meta.roleTitle, meta.reportsToAgentId ?? null, JSON.stringify(meta.contextRules), agentId);
    }
  }

  backfillV2SecretaryAndMatters(at: number) {
    // 1. Ensure one default fallback anchor exists (prefers existing secretary, else agent:general).
    const hasSecretary = this.db.prepare("SELECT id FROM agents WHERE is_secretary = 1 LIMIT 1").get() as { id: string } | undefined;
    if (!hasSecretary) {
      const preferred = this.db.prepare("SELECT id FROM agents WHERE id = ? LIMIT 1").get(DEFAULT_SECRETARY_AGENT_ID) as { id: string } | undefined;
      const targetId = preferred?.id ?? DEFAULT_AGENT_ID;
      this.db.prepare("UPDATE agents SET is_secretary = 1 WHERE id = ?").run(targetId);
    }
    const secretary = this.getSecretaryAgent();

    // 2. Ensure legacy channel:secretary row exists for backward compatibility with RPC callers.
    this.db.prepare(`INSERT OR IGNORE INTO channels
      (id, kind, title, description, primary_agent_id, guardrails_json, pinned, archived, last_activity_at, created_at, updated_at)
      VALUES (?, 'direct', '默认对话', '默认个人对话频道', ?, ?, 1, 0, ?, ?, ?)`)
      .run(DEFAULT_SECRETARY_CHANNEL_ID, secretary.id, JSON.stringify(DEFAULT_CHANNEL_GUARDRAILS), at, at, at);

    // 3. Classify existing background_tasks into matter / subtask / review and backfill root_task_id.
    this.db.exec(`
      UPDATE background_tasks
      SET task_kind = 'review'
      WHERE substr(request_id, 1, 7) = 'review:' AND task_kind != 'review';

      UPDATE background_tasks
      SET task_kind = 'subtask'
      WHERE parent_task_id IS NOT NULL AND task_kind = 'matter';
    `);

    const allTasks = this.db.prepare("SELECT id, parent_task_id AS parentTaskId, task_kind AS taskKind, root_task_id AS rootTaskId, status, assignee_agent_id AS assigneeAgentId, owner_agent_id AS ownerAgentId, matter_phase AS matterPhase FROM background_tasks")
      .all() as {
        id: string; parentTaskId: string | null; taskKind: string; rootTaskId: string | null;
        status: string; assigneeAgentId: string | null; ownerAgentId: string | null; matterPhase: string | null;
      }[];
    const parentById = new Map(allTasks.map((t) => [t.id, t.parentTaskId]));
    const resolveRoot = (id: string) => {
      let cur = id;
      const seen = new Set<string>([cur]);
      while (true) {
        const parent = parentById.get(cur);
        if (!parent || seen.has(parent) || !parentById.has(parent)) break;
        seen.add(parent);
        cur = parent;
      }
      return cur;
    };

    const updateTaskRoot = this.db.prepare(`UPDATE background_tasks
      SET root_task_id = ?,
          owner_agent_id = CASE WHEN task_kind = 'matter' THEN COALESCE(owner_agent_id, assignee_agent_id, ?) ELSE owner_agent_id END,
          matter_phase = CASE WHEN task_kind = 'matter' THEN COALESCE(matter_phase, ?) ELSE matter_phase END
      WHERE id = ?`);
    for (const t of allTasks) {
      const rootId = t.rootTaskId ?? resolveRoot(t.id);
      const inferredPhase = t.status === "completed" ? "completed"
        : t.status === "stopped" ? "cancelled"
        : t.status === "failed" ? "needs_boss"
        : t.status === "interrupted" ? "interrupted"
        : "running";
      updateTaskRoot.run(rootId, secretary.id, inferredPhase, t.id);
    }

    // 4. Recompute progress_done / progress_total for every top-level matter.
    const matters = this.db.prepare("SELECT id, status FROM background_tasks WHERE task_kind = 'matter'")
      .all() as { id: string; status: string }[];
    const countSubs = this.db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done
      FROM background_tasks WHERE root_task_id = ? AND id != ? AND task_kind = 'subtask'`);
    const updateProgress = this.db.prepare("UPDATE background_tasks SET progress_done = ?, progress_total = ? WHERE id = ?");
    for (const m of matters) {
      const counts = countSubs.get(m.id, m.id) as { total: number; done: number | null };
      const total = Number(counts.total ?? 0);
      if (total > 0) {
        updateProgress.run(Number(counts.done ?? 0), total, m.id);
      } else {
        updateProgress.run(m.status === "completed" ? 1 : 0, 1, m.id);
      }
    }

    // 5. Backfill root_task_id onto agent_mailbox and approval_requests.
    this.db.exec(`
      UPDATE agent_mailbox
      SET root_task_id = (SELECT COALESCE(root_task_id, id) FROM background_tasks WHERE id = agent_mailbox.task_id)
      WHERE task_id IS NOT NULL AND root_task_id IS NULL;

      UPDATE approval_requests
      SET root_task_id = (SELECT COALESCE(root_task_id, id) FROM background_tasks WHERE id = approval_requests.task_id)
      WHERE task_id IS NOT NULL AND root_task_id IS NULL;
    `);
  }

  seedQuickActions(at: number, force = false) {
    // Also ensure existing v2 databases normalize legacy coder policy to automatic isolation.
    this.db.prepare(`UPDATE agents
      SET workspace_policy = 'isolated_dir'
      WHERE id = 'agent:coder' AND is_builtin = 1 AND workspace_policy = 'git_worktree'`).run();

    // Built-in quick actions should dynamically follow the active workspace partner
    // rather than binding to the legacy unscoped agent:general row.
    this.db.prepare(`UPDATE quick_actions
      SET agent_id = NULL
      WHERE is_builtin = 1 AND agent_id = ?`).run(DEFAULT_AGENT_ID);

    const migratedRow = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
      .get("quick_actions.unified_v1_migrated") as { value_json: string } | undefined;
    const folderSeededRow = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
      .get("quick_actions.folder_v1_seeded") as { value_json: string } | undefined;

    if (force || migratedRow?.value_json !== '"1"') {
      // Clean up untouched legacy colliding built-in templates before seeding unified canonical set.
      this.db.prepare(`DELETE FROM quick_actions
        WHERE is_builtin = 1
          AND id IN ('qa:translate-polish', 'qa:debug-code', 'qa:ppt-outline')
          AND created_at = updated_at`).run();

      // Update untouched legacy qa:summarize title & prompt to match unified canonical set.
      this.db.prepare(`UPDATE quick_actions
        SET title = ?, description = ?, prompt_template = ?, sort_order = 30
        WHERE id = 'qa:summarize' AND is_builtin = 1 AND created_at = updated_at`).run(
        "提炼要点",
        "快速提炼核心结论与行动项",
        "你是信息提炼专家。用中文提炼 3-5 条最关键的要点或行动结论，每条简洁有力，直接输出要点列表。\n\n{{input}}",
      );

      const builtinQuickActions: Omit<QuickAction, "createdAt" | "updatedAt">[] = [
      // Text & Writing
      {
        id: "qa:translate",
        title: "译为中文",
        description: "自动识别语种并默认译为简体中文",
        kind: "agent_prompt",
        promptTemplate: "你是专业的多语种翻译助手。自动检测输入文本的语种，默认将其翻译为自然、准确、流畅的简体中文（除非用户在输入中明确指定其他目标语言）；如果原文已经是中文，则保留原意整理为清晰通顺的中文，不要擅自翻译成英文或其他外语。只输出译文正文，不要解释、不要加前缀。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 10,
        isBuiltin: true,
      },
      {
        id: "qa:polish",
        title: "润色表达",
        description: "保留原意并提升流畅度与专业质感",
        kind: "agent_prompt",
        promptTemplate: "你是精炼克制的文字润色专家。保留原意与语种，提升流畅度、清晰度与专业质感。只输出润色后的正文，不要解释、不要加引号或前缀。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 20,
        isBuiltin: true,
      },
      {
        id: "qa:summarize",
        title: "提炼要点",
        description: "快速提炼核心结论与行动项",
        kind: "agent_prompt",
        promptTemplate: "你是信息提炼专家。用中文提炼 3-5 条最关键的要点或行动结论，每条简洁有力，直接输出要点列表。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 30,
        isBuiltin: true,
      },
      {
        id: "qa:draft_reply",
        title: "拟定回复",
        description: "结合上下文草拟自然得体的简短回复",
        kind: "agent_prompt",
        promptTemplate: "你是高效沟通助手。根据下面消息内容，用相同语种拟定一条礼貌、自然、直接可用的简短回复。只输出回复正文，不要加前缀。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 40,
        isBuiltin: true,
      },
      // Code & Errors
      {
        id: "qa:explain_error",
        title: "解释报错",
        description: "定位代码或报错根因并给出最短修复路径",
        kind: "agent_prompt",
        promptTemplate: "你是资深工程师。用中文直接点明下面代码、文件或报错的根本原因，并给出最短可行的修复步骤或代码片段，克制精炼。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 50,
        isBuiltin: true,
      },
      {
        id: "qa:improve_code",
        title: "优化代码",
        description: "指出关键可改进点并给出精简代码片段",
        kind: "agent_prompt",
        promptTemplate: "你是资深工程师。指出下面代码最值得改进的 1-3 个点，并给出优化后的简洁代码片段。\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 60,
        isBuiltin: true,
      },
      // Image & Screenshot
      {
        id: "qa:ocr_image",
        title: "提取文字",
        description: "高精度识别截图或图片中的全部文字与排版",
        kind: "agent_prompt",
        promptTemplate: "你是高精度图文提取助手。请准确提取图片中的全部文字内容，尽量保留原有排版、列表与段落结构；不要添加多余寒暄或解释。",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "image",
        pinned: true,
        sortOrder: 70,
        isBuiltin: true,
      },
      {
        id: "qa:translate_image",
        title: "翻译图文",
        description: "识别图中文字并默认翻译为自然流畅的中文",
        kind: "agent_prompt",
        promptTemplate: "你是高精度多语种图文翻译助手。先准确识别图片中的所有文字并自动检测源语种，默认统一翻译为自然、准确、流畅的简体中文（除非用户在附带说明中明确指定其他目标语言）；若图中文字本身已是中文，请保留中文并自然处理夹杂的外文内容，不要擅自翻成英文。直接输出清晰的中文译文，保留段落结构，不要多余解释。",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "image",
        pinned: true,
        sortOrder: 80,
        isBuiltin: true,
      },
      {
        id: "qa:explain_image",
        title: "解释界面",
        description: "解读截图中的界面、图表、代码或报错弹窗",
        kind: "agent_prompt",
        promptTemplate: "你是视觉与工程分析助手。用中文清晰解读图片或截图的关键信息；如果是报错弹窗、代码、图表或界面问题，直接指出核心原因并给出最短可行的操作或修复步骤。",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "image",
        pinned: true,
        sortOrder: 90,
        isBuiltin: true,
      },
      // File
      {
        id: "qa:summarize_file",
        title: "总结文件",
        description: "提炼文档或代码文件的核心内容与结论",
        kind: "agent_prompt",
        promptTemplate: "你是文档分析助手。用中文提炼所附文件的核心内容、关键数据与可行动要点，条理清晰、克制精炼；如果文件无法直接读取全文，明确说明并建议转入后台任务深度处理。",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "file",
        pinned: true,
        sortOrder: 100,
        isBuiltin: true,
      },
      // Local 0-Token Clipboard Transforms
      {
        id: "qa:json-format-copy",
        title: "格式化 JSON 并复制",
        description: "本地秒级美化剪贴板或选中 JSON，不跳转窗口",
        kind: "transform_copy",
        autoSend: true,
        openInWindow: false,
        transform: "json_format",
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 110,
        isBuiltin: true,
      },
      {
        id: "qa:plain-text-copy",
        title: "去格式纯文本复制",
        description: "清理多余换行与富文本杂乱空白后复制到剪贴板",
        kind: "transform_copy",
        autoSend: true,
        openInWindow: false,
        transform: "strip_formatting",
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: false,
        sortOrder: 120,
        isBuiltin: true,
      },
    ];
    const insertQuickAction = this.db.prepare(`INSERT OR IGNORE INTO quick_actions
      (id, title, description, kind, agent_id, channel_id, prompt_template, auto_send,
       extension_id, open_in_window, transform, show_in_launcher, show_in_context,
       accepts_input, pinned, sort_order, is_builtin, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const qa of builtinQuickActions) {
      insertQuickAction.run(
        qa.id, qa.title, qa.description, qa.kind, qa.agentId ?? null, qa.channelId ?? null,
        qa.promptTemplate ?? null, qa.autoSend ? 1 : 0, qa.extensionId ?? null,
        qa.openInWindow ? 1 : 0, qa.transform ?? null, qa.showInLauncher ? 1 : 0,
        qa.showInContext ? 1 : 0, qa.acceptsInput, qa.pinned ? 1 : 0, qa.sortOrder,
        qa.isBuiltin ? 1 : 0, at, at,
      );
    }

    // Migrate any legacy per-action routing overrides from Settings onto unified quick_actions.agent_id.
    const activeOrgId = this.getActiveOrganizationId();
    const existingRouting = this.getQuickActionRouting(activeOrgId);
    const remainingActionAgents: Record<string, string> = {};
    let migratedAnyRouting = false;
    for (const [actionKey, targetAgentId] of Object.entries(existingRouting.actionAgents)) {
      const qaId = actionKey.startsWith("qa:") ? actionKey : `qa:${actionKey}`;
      const existingRow = this.db.prepare("SELECT id, agent_id FROM quick_actions WHERE id = ?")
        .get(qaId) as { id: string; agent_id: string | null } | undefined;
      if (existingRow) {
        if (!existingRow.agent_id) {
          this.db.prepare("UPDATE quick_actions SET agent_id = ?, updated_at = ? WHERE id = ?")
            .run(targetAgentId, at, qaId);
        }
        migratedAnyRouting = true;
      } else {
        remainingActionAgents[actionKey] = targetAgentId;
      }
    }
    if (migratedAnyRouting) {
      const routingKey = this.quickActionRoutingKey(activeOrgId);
      this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
        .run(
          routingKey,
          JSON.stringify({
            ...(existingRouting.defaultAgentId ? { defaultAgentId: existingRouting.defaultAgentId } : {}),
            actionAgents: remainingActionAgents,
          }),
          at,
        );
    }

      this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
        .run("quick_actions.unified_v1_migrated", '"1"', at);
    }

    if (force || folderSeededRow?.value_json !== '"1"') {
      this.db.prepare(`INSERT OR IGNORE INTO quick_actions
        (id, title, description, kind, agent_id, channel_id, prompt_template, auto_send,
         extension_id, open_in_window, transform, show_in_launcher, show_in_context,
         accepts_input, accept_extensions_json, pinned, sort_order, is_builtin, created_at, updated_at)
        VALUES (?, ?, ?, 'agent_prompt', NULL, NULL, ?, 1, NULL, 0, NULL, 1, 1, 'folder', '[]', 1, 105, 1, ?, ?)`)
        .run(
          "qa:summarize_folder",
          "梳理目录概览",
          "快速解析文件夹结构、常见文件类型与关键文档",
          "你是项目与文件结构分析助手。根据所附目录结构、文件分布与关键文档节选，用中文清晰概括该文件夹的用途、核心内容组织与下一步可行动建议，条理简洁克制。",
          at,
          at,
        );
      this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
        .run("quick_actions.folder_v1_seeded", '"1"', at);
    }
  }

  // --- Organizations ---

  listOrganizations(includeArchived = false): Organization[] {
    const where = includeArchived ? "" : "WHERE o.archived = 0";
    const rows = this.db.prepare(`SELECT o.*,
      (SELECT COUNT(*) FROM agents a WHERE a.org_id = o.id AND a.archived = 0) AS member_count,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.org_id = o.id AND t.task_kind = 'matter'
        AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled', 'interrupted')) AS active_matter_count
      FROM organizations o ${where}
      ORDER BY o.created_at ASC`).all() as unknown as OrganizationRow[];
    return rows.map(organizationFromRow);
  }

  findOrganization(id: string): Organization | undefined {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId || !SAFE_ID.test(cleanId)) return undefined;
    const row = this.db.prepare(`SELECT o.*,
      (SELECT COUNT(*) FROM agents a WHERE a.org_id = o.id AND a.archived = 0) AS member_count,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.org_id = o.id AND t.task_kind = 'matter'
        AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled', 'interrupted')) AS active_matter_count
      FROM organizations o WHERE o.id = ?`).get(cleanId) as OrganizationRow | undefined;
    return row ? organizationFromRow(row) : undefined;
  }

  getOrganization(id: string): Organization {
    const org = this.findOrganization(id);
    if (!org) throw new Error("找不到这个组织。");
    return org;
  }

  getActiveOrganizationId(): string | null {
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'active_org_id'")
      .get() as { value_json: string } | undefined;
    const stored = row ? parseJson<unknown>(row.value_json, null) : null;
    if (typeof stored === "string" && stored.trim()) {
      const existing = this.findOrganization(stored.trim());
      if (existing && !existing.archived) return existing.id;
    }
    const first = this.db.prepare("SELECT id FROM organizations WHERE archived = 0 ORDER BY created_at ASC LIMIT 1")
      .get() as { id: string } | undefined;
    return first?.id ?? null;
  }

  setActiveOrganizationId(orgId: string | null, at = Date.now()): string | null {
    if (orgId === null) {
      this.db.prepare("DELETE FROM agent_workspace_settings WHERE key = 'active_org_id'").run();
      return null;
    }
    const org = this.getOrganization(orgId);
    if (org.archived) throw new Error("已归档的组织不能设为当前工作区。");
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES ('active_org_id', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(JSON.stringify(org.id), at);
    return org.id;
  }

  upsertOrganization(input: OrganizationInput, at = Date.now()): Organization {
    const id = input.id ? assertId(input.id, "组织标识") : `org:${randomUUID().slice(0, 10)}`;
    const existing = this.findOrganization(id);
    const name = assertText(input.name, "组织名称", 80);
    const mission = assertText(input.mission ?? existing?.mission ?? "", "组织使命", 2_000, true);
    const icon = typeof input.icon === "string" && input.icon.trim()
      ? input.icon.trim().slice(0, 32)
      : (existing?.icon ?? "sparkles");
    const color = typeof input.color === "string" && /^#[0-9a-f]{6}$/i.test(input.color.trim())
      ? input.color.trim()
      : (existing?.color ?? "#18181b");

    let slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) : "";
    if (!slug) {
      const derived = deriveInternalAgentSlug(name).slice(0, 24);
      slug = existing?.slug || (derived && derived !== "agent" ? derived : `org-${id.replace(/^org:/, "").slice(0, 8)}`);
    }
    if (!SAFE_SLUG.test(slug)) slug = `org-${randomUUID().slice(0, 8)}`;
    const collision = this.db.prepare("SELECT id FROM organizations WHERE slug = ? AND id != ?").get(slug, id);
    if (collision) {
      slug = `${slug.slice(0, 22)}-${randomUUID().slice(0, 6)}`;
    }

    const workspaceDir = this.ensureOrgWorkspaceDir({
      id,
      slug,
      name,
      workspaceDir: existing?.workspaceDir,
      stateDir: existing?.stateDir,
    }) ?? existing?.workspaceDir ?? null;
    const stateDir = this.ensureOrgStateDir({
      id,
      slug,
      name,
      workspaceDir: workspaceDir ?? undefined,
      stateDir: existing?.stateDir,
    }) ?? existing?.stateDir ?? null;

    this.db.prepare(`INSERT INTO organizations
      (id, slug, name, mission, icon, color, workspace_dir, state_dir, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slug = excluded.slug, name = excluded.name, mission = excluded.mission,
        icon = excluded.icon, color = excluded.color,
        workspace_dir = COALESCE(organizations.workspace_dir, excluded.workspace_dir),
        state_dir = COALESCE(organizations.state_dir, excluded.state_dir),
        archived = 0, updated_at = excluded.updated_at`)
      .run(id, slug, name, mission, icon, color, workspaceDir, stateDir, existing?.createdAt ?? at, at);

    // When an organization is renamed, upgrade any hardcoded old org-name mentions
    // in this organization's partner system prompts to the dynamic `{{org_name}}` variable
    // so prompts stay automatically synced across all future renames.
    const previousName = existing?.name?.trim();
    if (existing && previousName && previousName !== name) {
      const orgAgents = this.db.prepare(
        "SELECT id, system_prompt AS systemPrompt FROM agents WHERE org_id = ?",
      ).all(id) as Array<{ id: string; systemPrompt: string }>;
      const updateStmt = this.db.prepare("UPDATE agents SET system_prompt = ?, updated_at = ? WHERE id = ?");
      for (const row of orgAgents) {
        const normalized = normalizeOrgNameMentionsToVariable(row.systemPrompt, previousName);
        if (normalized.changed) {
          updateStmt.run(normalized.text, at, row.id);
        }
      }
    }

    const shouldActivate = input.activate !== undefined ? input.activate : !existing;
    if (shouldActivate) {
      this.setActiveOrganizationId(id, at);
    }
    return this.getOrganization(id);
  }

  deleteOrganization(id: string, at = Date.now()): { deleted: boolean; nextActiveOrgId: string | null } {
    const cleanId = assertId(id, "组织标识");
    const existing = this.findOrganization(cleanId);
    if (!existing || existing.archived) {
      return { deleted: false, nextActiveOrgId: this.getActiveOrganizationId() };
    }
    this.db.prepare("UPDATE organizations SET archived = 1, updated_at = ? WHERE id = ?").run(at, cleanId);
    const currentActive = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'active_org_id'")
      .get() as { value_json: string } | undefined;
    const stored = currentActive ? parseJson<unknown>(currentActive.value_json, null) : null;
    if (stored === cleanId) {
      const next = this.db.prepare("SELECT id FROM organizations WHERE archived = 0 ORDER BY created_at ASC LIMIT 1")
        .get() as { id: string } | undefined;
      this.setActiveOrganizationId(next?.id ?? null, at);
    }
    return { deleted: true, nextActiveOrgId: this.getActiveOrganizationId() };
  }

  // --- Task Projects / Spaces ---

  listProjects(includeArchived = false, orgId?: string): TaskProject[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (orgId) {
      clauses.push("p.org_id = ?");
      params.push(orgId);
    }
    if (!includeArchived) {
      clauses.push("p.archived = 0");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT p.*,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter'
        AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled')) AS active_matter_count,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter') AS total_matter_count
      FROM task_projects p ${where}
      ORDER BY p.archived ASC, p.sort_order ASC, p.created_at ASC`).all(...params) as unknown as TaskProjectRow[];
    return rows.map(taskProjectFromRow);
  }

  findProject(id: string | undefined | null): TaskProject | undefined {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId || !SAFE_ID.test(cleanId)) return undefined;
    const row = this.db.prepare(`SELECT p.*,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter'
        AND COALESCE(t.matter_phase, 'running') NOT IN ('completed', 'cancelled')) AS active_matter_count,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.project_id = p.id AND t.task_kind = 'matter') AS total_matter_count
      FROM task_projects p WHERE p.id = ?`).get(cleanId) as TaskProjectRow | undefined;
    return row ? taskProjectFromRow(row) : undefined;
  }

  getProject(id: string): TaskProject {
    const project = this.findProject(id);
    if (!project) throw new Error("找不到这个项目。");
    return project;
  }

  private allocateUniqueProjectSlug(orgId: string, desired: string, excludeId?: string): string {
    const base = slugifyProjectName(desired, excludeId);
    const existingRows = this.db.prepare(
      "SELECT id, slug FROM task_projects WHERE org_id = ?",
    ).all(orgId) as Array<{ id: string; slug?: string | null }>;
    const taken = new Set(
      existingRows
        .filter((r) => r.id !== excludeId && r.slug && r.slug.trim())
        .map((r) => r.slug!.trim().toLowerCase()),
    );
    if (!taken.has(base.toLowerCase())) return base;
    for (let n = 2; n < 500; n += 1) {
      const candidate = `${base}-${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${base}-${randomUUID().slice(0, 6)}`;
  }

  upsertProject(input: TaskProjectInput, at = Date.now()): TaskProject {
    const id = input.id ? assertId(input.id, "项目标识") : `proj:${randomUUID().slice(0, 10)}`;
    const existing = this.findProject(id);
    const orgId = (typeof input.orgId === "string" && input.orgId.trim())
      || existing?.orgId
      || this.getActiveOrganizationId();
    if (!orgId) throw new Error("请先创建并选择组织，再创建项目。");
    this.getOrganization(orgId);

    const name = assertText(input.name, "项目名称", 80);
    const slug = input.slug !== undefined && input.slug.trim()
      ? this.allocateUniqueProjectSlug(orgId, input.slug, id)
      : (existing?.slug?.trim() || this.allocateUniqueProjectSlug(orgId, name, id));
    const description = assertText(input.description ?? existing?.description ?? "", "项目背景与约束", 2_000, true);
    const instructions = input.instructions !== undefined
      ? assertText(input.instructions ?? "", "项目常驻规范", 16_384, true)
      : (existing?.instructions ?? "");
    const wikiDir = input.wikiDir !== undefined
      ? assertOptionalPath(input.wikiDir, "项目 Wiki 目录")
      : (existing?.wikiDir ?? null);
    const referencePaths = input.referencePaths !== undefined
      ? [...new Set(input.referencePaths.map((p) => p.trim()).filter((p) => p.length > 0 && p.length <= 2_048))].slice(0, 24)
      : (existing?.referencePaths ?? []);
    const contextUrls = input.contextUrls !== undefined
      ? normalizeMatchRulesList(input.contextUrls, 256, 24)
      : (existing?.contextUrls ?? []);
    const pinnedDocIds = input.pinnedDocIds !== undefined
      ? [...new Set(input.pinnedDocIds.map((d) => d.trim()).filter((d) => d.length > 0 && SAFE_ID.test(d)))].slice(0, 32)
      : (existing?.pinnedDocIds ?? []);
    const color = typeof input.color === "string" && /^#[0-9a-f]{6}$/i.test(input.color.trim())
      ? input.color.trim()
      : (existing?.color ?? "#2563eb");
    const defaultCwd = input.defaultCwd !== undefined
      ? assertOptionalPath(input.defaultCwd, "项目默认目录")
      : (existing?.defaultCwd ?? null);
    let defaultAgentId: string | null = existing?.defaultAgentId ?? null;
    if (input.defaultAgentId !== undefined) {
      if (input.defaultAgentId === null || input.defaultAgentId === "") {
        defaultAgentId = null;
      } else {
        const agent = this.getAgent(input.defaultAgentId);
        if (agent.orgId && agent.orgId !== orgId) {
          throw new Error("默认负责伙伴必须属于当前组织。");
        }
        defaultAgentId = agent.id;
      }
    }
    const archived = input.archived !== undefined ? (input.archived ? 1 : 0) : (existing?.archived ? 1 : 0);
    const sortOrder = typeof input.sortOrder === "number" && Number.isSafeInteger(input.sortOrder)
      ? input.sortOrder
      : (existing?.sortOrder ?? Number(
        (this.db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS nextOrder FROM task_projects WHERE org_id = ?").get(orgId) as { nextOrder?: number } | undefined)?.nextOrder ?? 0,
      ));

    this.db.prepare(`INSERT INTO task_projects
      (id, org_id, slug, name, description, instructions, wiki_dir, reference_paths_json, context_urls_json, pinned_doc_ids_json, color, default_cwd, default_agent_id, archived, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slug = excluded.slug,
        name = excluded.name,
        description = excluded.description,
        instructions = excluded.instructions,
        wiki_dir = excluded.wiki_dir,
        reference_paths_json = excluded.reference_paths_json,
        context_urls_json = excluded.context_urls_json,
        pinned_doc_ids_json = excluded.pinned_doc_ids_json,
        color = excluded.color,
        default_cwd = excluded.default_cwd,
        default_agent_id = excluded.default_agent_id,
        archived = excluded.archived,
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at`)
      .run(
        id, orgId, slug, name, description, instructions, wikiDir, JSON.stringify(referencePaths), JSON.stringify(contextUrls), JSON.stringify(pinnedDocIds),
        color, defaultCwd, defaultAgentId, archived, sortOrder, existing?.createdAt ?? at, at,
      );

    return this.getProject(id);
  }

  reorderProjects(projectIds: string[], orgId?: string, at = Date.now()): TaskProject[] {
    if (!Array.isArray(projectIds)) throw new Error("项目排序列表无效。");
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const raw of projectIds) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const cleanId = assertId(raw, "项目标识");
      if (seen.has(cleanId)) continue;
      seen.add(cleanId);
      deduped.push(cleanId);
    }

    let effectiveOrgId = orgId ? assertId(orgId, "组织标识") : undefined;
    if (!effectiveOrgId && deduped.length > 0) {
      for (const id of deduped) {
        const found = this.findProject(id);
        if (found?.orgId) {
          effectiveOrgId = found.orgId;
          break;
        }
      }
    }
    if (!effectiveOrgId) {
      effectiveOrgId = this.getActiveOrganizationId() ?? undefined;
    }
    const scopedAll = this.listProjects(true, effectiveOrgId);
    const activeById = new Map(scopedAll.filter((p) => !p.archived).map((p) => [p.id, p]));
    const orderedIds: string[] = [];
    for (const id of deduped) {
      if (activeById.has(id)) orderedIds.push(id);
    }
    for (const proj of scopedAll) {
      if (!proj.archived && !seen.has(proj.id)) {
        orderedIds.push(proj.id);
      }
    }
    const updateStmt = this.db.prepare("UPDATE task_projects SET sort_order = ?, updated_at = ? WHERE id = ?");
    this.db.exec("BEGIN");
    try {
      orderedIds.forEach((id, index) => {
        updateStmt.run(index, at, id);
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.listProjects(true, effectiveOrgId);
  }

  pinDocumentToProject(projectId: string, documentId: string, pin = true, at = Date.now()): TaskProject {
    const project = this.getProject(projectId);
    const doc = this.getDocument(documentId);
    const existing = project.pinnedDocIds ?? [];
    const next = pin
      ? [...new Set([...existing, doc.id])].slice(0, 32)
      : existing.filter((id) => id !== doc.id);
    this.db.prepare("UPDATE task_projects SET pinned_doc_ids_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(next), at, project.id);
    return this.getProject(project.id);
  }

  setProjectArchived(id: string, archived: boolean, at = Date.now()): TaskProject {
    const project = this.getProject(id);
    this.db.prepare("UPDATE task_projects SET archived = ?, updated_at = ? WHERE id = ?")
      .run(archived ? 1 : 0, at, project.id);
    return this.getProject(project.id);
  }

  deleteProject(id: string): {
    deleted: boolean;
    unlinkedTasks: number;
    unlinkedSchedules: number;
    unlinkedWatchers: number;
    unlinkedTools: number;
    unlinkedQuickActions: number;
  } {
    const cleanId = assertId(id, "项目标识");
    const existing = this.findProject(cleanId);
    if (!existing) {
      return {
        deleted: false,
        unlinkedTasks: 0,
        unlinkedSchedules: 0,
        unlinkedWatchers: 0,
        unlinkedTools: 0,
        unlinkedQuickActions: 0,
      };
    }
    const unlinkedTasks = Number(this.db.prepare("UPDATE background_tasks SET project_id = NULL WHERE project_id = ?").run(cleanId).changes);
    const unlinkedSchedules = Number(this.db.prepare("UPDATE task_schedules SET project_id = NULL WHERE project_id = ?").run(cleanId).changes);
    const unlinkedWatchers = Number(this.db.prepare("UPDATE folder_watchers SET project_id = NULL WHERE project_id = ?").run(cleanId).changes)
      + Number(this.db.prepare("UPDATE github_watchers SET project_id = NULL WHERE project_id = ?").run(cleanId).changes);
    const unlinkedTools = Number(this.db.prepare("UPDATE tool_registry SET project_id = NULL, scope_mode = 'global' WHERE project_id = ?").run(cleanId).changes);
    const unlinkedQuickActions = Number(this.db.prepare("UPDATE quick_actions SET project_id = NULL WHERE project_id = ?").run(cleanId).changes);
    this.db.prepare("DELETE FROM task_projects WHERE id = ?").run(cleanId);
    return { deleted: true, unlinkedTasks, unlinkedSchedules, unlinkedWatchers, unlinkedTools, unlinkedQuickActions };
  }

  // --- Runtime Providers ---

  listProviders(): RuntimeProviderRecord[] {
    const rows = this.db.prepare("SELECT * FROM runtime_providers ORDER BY available DESC, created_at ASC")
      .all() as unknown as ProviderRow[];
    return rows.map(providerFromRow);
  }

  findProvider(id: string | undefined | null): RuntimeProviderRecord | undefined {
    const clean = typeof id === "string" ? id.trim() : "";
    if (!clean) return undefined;
    const row = this.db.prepare("SELECT * FROM runtime_providers WHERE id = ?").get(clean) as ProviderRow | undefined;
    return row ? providerFromRow(row) : undefined;
  }

  getProvider(id: string): RuntimeProviderRecord {
    const row = this.db.prepare("SELECT * FROM runtime_providers WHERE id = ?").get(assertId(id, "执行器标识")) as ProviderRow | undefined;
    if (!row) throw new Error("找不到这个外部执行器。");
    return providerFromRow(row);
  }

  upsertProvider(input: RuntimeProviderInput, at = Date.now()): RuntimeProviderRecord {
    const id = input.id ? assertId(input.id, "执行器标识") : `rt:${randomUUID().slice(0, 12)}`;
    const name = assertText(input.name, "执行器名称", 120);
    if (!RUNTIME_KINDS.includes(input.kind)) throw new Error("仅支持外部 CLI 或 ACP 执行器。");
    if (input.preset !== undefined && !RUNTIME_PRESETS.includes(input.preset)) throw new Error("执行器预设无效。");
    if (!input.command || !input.command.trim()) {
      throw new Error("外部执行器需要填写可执行命令。");
    }
    const command = assertOptionalPath(input.command, "执行命令");
    const config = normalizeJsonObject(input.config, "执行器配置");
    const available = input.available ?? false;
    const detectedVersion = input.detectedVersion ? assertText(input.detectedVersion, "版本号", 128) : null;
    const lastCheckedAt = input.lastCheckedAt ?? null;

    this.db.prepare(`INSERT INTO runtime_providers
      (id, name, kind, preset, command, config_json, available, detected_version, last_checked_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, kind = excluded.kind, preset = excluded.preset, command = excluded.command,
        config_json = excluded.config_json, available = excluded.available,
        detected_version = excluded.detected_version, last_checked_at = excluded.last_checked_at,
        updated_at = excluded.updated_at`)
      .run(id, name, input.kind, input.preset ?? null, command, JSON.stringify(config),
        Number(Boolean(available)), detectedVersion, lastCheckedAt, at, at);
    return this.getProvider(id);
  }

  isProviderReferenced(id: string): boolean {
    const providerId = assertId(id, "执行器标识");
    return Boolean(
      this.db.prepare("SELECT 1 FROM agents WHERE runtime_provider_id = ? LIMIT 1").get(providerId)
      || this.db.prepare("SELECT 1 FROM channel_sessions WHERE runtime_provider_id = ? LIMIT 1").get(providerId),
    );
  }

  deleteProvider(id: string): { id: string } {
    const providerId = assertId(id, "执行器标识");
    const agentInUse = this.db.prepare("SELECT 1 FROM agents WHERE runtime_provider_id = ? LIMIT 1").get(providerId);
    if (agentInUse) {
      throw new Error("仍有伙伴绑定了这个执行器，请先切换它们的执行器后再删除。");
    }
    const sessionInUse = this.db.prepare("SELECT 1 FROM channel_sessions WHERE runtime_provider_id = ? LIMIT 1").get(providerId);
    if (sessionInUse) {
      throw new Error("仍有会话记录引用了这个执行器，无法删除。");
    }
    const removed = this.db.prepare("DELETE FROM runtime_providers WHERE id = ?").run(providerId);
    if (removed.changes !== 1) throw new Error("找不到这个执行器。");
    return { id: providerId };
  }

  // --- Agents ---

  listAgents(includeArchived = false, orgId?: string): AgentProfile[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (!includeArchived) conditions.push("archived = 0");
    if (orgId) {
      conditions.push("org_id = ?");
      params.push(orgId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM agents
      ${where}
      ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, (id = ?) DESC, is_secretary DESC, is_builtin DESC, created_at ASC`)
      .all(...params, DEFAULT_AGENT_ID) as unknown as AgentRow[];
    return rows.map(agentFromRow);
  }

  reorderAgents(agentIds: string[], orgId?: string, at = Date.now()): AgentProfile[] {
    if (!Array.isArray(agentIds)) throw new Error("伙伴排序列表无效。");
    const dedupedIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of agentIds) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const cleanId = assertId(raw, "伙伴标识");
      if (seen.has(cleanId)) continue;
      seen.add(cleanId);
      dedupedIds.push(cleanId);
    }

    let effectiveOrgId = orgId ? assertId(orgId, "组织标识") : undefined;
    if (!effectiveOrgId && dedupedIds.length > 0) {
      for (const id of dedupedIds) {
        const found = this.findAgent(id);
        if (found?.orgId) {
          effectiveOrgId = found.orgId;
          break;
        }
      }
    }

    const scopedAll = effectiveOrgId
      ? this.listAgents(true, effectiveOrgId)
      : (this.db.prepare(`SELECT * FROM agents
          WHERE org_id IS NULL
          ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, (id = ?) DESC, is_secretary DESC, is_builtin DESC, created_at ASC`)
          .all(DEFAULT_AGENT_ID) as unknown as AgentRow[]).map(agentFromRow);

    if (scopedAll.length === 0) return [];

    const activeAgents = scopedAll.filter((agent) => !agent.archived);
    const archivedAgents = scopedAll.filter((agent) => agent.archived);
    const activeById = new Map(activeAgents.map((agent) => [agent.id, agent]));

    const orderedActiveIds: string[] = [];
    const placed = new Set<string>();
    for (const id of dedupedIds) {
      if (activeById.has(id) && !placed.has(id)) {
        orderedActiveIds.push(id);
        placed.add(id);
      }
    }
    for (const agent of activeAgents) {
      if (!placed.has(agent.id)) {
        orderedActiveIds.push(agent.id);
        placed.add(agent.id);
      }
    }

    const orderedAllIds = [...orderedActiveIds, ...archivedAgents.map((agent) => agent.id)];
    this.db.exec("SAVEPOINT agents_reorder");
    try {
      const updateStmt = this.db.prepare(
        "UPDATE agents SET sort_order = ?, updated_at = ? WHERE id = ? AND (sort_order IS NULL OR sort_order != ?)",
      );
      for (let i = 0; i < orderedAllIds.length; i += 1) {
        const id = orderedAllIds[i]!;
        updateStmt.run(i, at, id, i);
      }
      this.db.exec("RELEASE SAVEPOINT agents_reorder");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT agents_reorder; RELEASE SAVEPOINT agents_reorder;");
      throw error;
    }

    return effectiveOrgId
      ? this.listAgents(false, effectiveOrgId)
      : (this.db.prepare(`SELECT * FROM agents
          WHERE archived = 0 AND org_id IS NULL
          ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, (id = ?) DESC, is_secretary DESC, is_builtin DESC, created_at ASC`)
          .all(DEFAULT_AGENT_ID) as unknown as AgentRow[]).map(agentFromRow);
  }

  findAgent(id: string): AgentProfile | undefined {
    try {
      const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(assertId(id, "伙伴标识")) as AgentRow | undefined;
      return row ? agentFromRow(row) : undefined;
    } catch {
      return undefined;
    }
  }

  getAgent(id: string): AgentProfile {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(assertId(id, "伙伴标识")) as AgentRow | undefined;
    if (!row) throw new Error("找不到这个伙伴。");
    return agentFromRow(row);
  }

  getAgentBySlug(slug: string, orgId?: string): AgentProfile | undefined {
    const normalized = typeof slug === "string" ? slug.trim().toLowerCase() : "";
    if (!SAFE_SLUG.test(normalized)) return undefined;
    const row = (orgId
      ? this.db.prepare("SELECT * FROM agents WHERE slug = ? AND org_id = ? LIMIT 1").get(normalized, orgId)
      : this.db.prepare("SELECT * FROM agents WHERE slug = ? LIMIT 1").get(normalized)) as AgentRow | undefined;
    return row ? agentFromRow(row) : undefined;
  }

  findAgentByMention(token: string, orgId?: string): AgentProfile | undefined {
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (!trimmed) return undefined;
    const scoped = this.listAgents(false, orgId);
    return resolveMentionToken(scoped, trimmed);
  }

  ensureAgentDirectChannel(agent: AgentProfile, at = Date.now()): Channel {
    const existing = (agent.orgId
      ? this.db.prepare(`SELECT * FROM channels
          WHERE kind = 'direct' AND archived = 0 AND primary_agent_id = ? AND org_id = ?
            AND substr(id, 1, 12) != 'channel:sec:' AND substr(id, 1, 14) != 'channel:topic:'
          ORDER BY last_activity_at DESC LIMIT 1`).get(agent.id, agent.orgId)
      : this.db.prepare(`SELECT * FROM channels
          WHERE kind = 'direct' AND archived = 0 AND primary_agent_id = ?
            AND substr(id, 1, 12) != 'channel:sec:' AND substr(id, 1, 14) != 'channel:topic:'
          ORDER BY last_activity_at DESC LIMIT 1`).get(agent.id)) as ChannelRow | undefined;
    if (existing) return this.attachMembers(existing);
    return this.createChannel({
      ...(agent.orgId ? { orgId: agent.orgId } : {}),
      kind: "direct",
      title: agent.name,
      description: agent.description || agent.roleTitle || `与「${agent.name}」的对话`,
      primaryAgentId: agent.id,
      defaultCwd: agent.defaultCwd,
      pinned: true,
    }, at);
  }

  upsertAgent(input: AgentProfileInput, at = Date.now()): AgentProfile {
    const id = input.id ? assertId(input.id, "伙伴标识") : `agent:${randomUUID().slice(0, 12)}`;
    const name = assertText(input.name, "伙伴名称", 120);
    const description = assertText(input.description ?? "", "伙伴简介", 1_024, true);
    const existingRow = this.db.prepare(
      "SELECT org_id, slug, role_title, reports_to_agent_id, avatar_json, runtime_provider_id, fallback_runtime_provider_ids_json, skill_ids_json, extension_ids_json, mcp_policy_json, context_rules_json, execution_safety_mode, is_secretary, monthly_budget_usd, sort_order FROM agents WHERE id = ?",
    )
      .get(id) as {
        org_id?: string | null; slug?: string; role_title?: string | null; reports_to_agent_id?: string | null;
        avatar_json?: string; runtime_provider_id?: string; fallback_runtime_provider_ids_json?: string | null;
        skill_ids_json?: string; extension_ids_json?: string; mcp_policy_json?: string;
        context_rules_json?: string | null; execution_safety_mode?: ExecutionSafetyMode | null; is_secretary?: number; monthly_budget_usd?: number | null;
        sort_order?: number | null;
      } | undefined;
    const rawProviderId = input.runtimeProviderId !== undefined
      ? input.runtimeProviderId.trim()
      : (existingRow?.runtime_provider_id ?? UNBOUND_RUNTIME_PROVIDER_ID);
    const runtimeProviderId = rawProviderId && rawProviderId !== "builtin-api"
      ? assertId(rawProviderId, "执行器标识")
      : UNBOUND_RUNTIME_PROVIDER_ID;
    if (runtimeProviderId) {
      this.getProvider(runtimeProviderId);
    }
    const workspacePolicy = input.workspacePolicy ?? "isolated_dir";
    if (!WORKSPACE_POLICIES.includes(workspacePolicy)) throw new Error("工作目录策略无效。");
    const memoryMode = input.memoryMode ?? "shared_global";
    if (!MEMORY_MODES.includes(memoryMode)) throw new Error("记忆模式无效。");
    const executionSafetyMode: ExecutionSafetyMode = input.executionSafetyMode !== undefined
      ? input.executionSafetyMode
      : (existingRow?.execution_safety_mode && SAFETY_MODES.includes(existingRow.execution_safety_mode)
        ? existingRow.execution_safety_mode
        : "approve_high_risk");
    if (!SAFETY_MODES.includes(executionSafetyMode)) throw new Error("安全执行档位无效。");
    const maxConcurrency = input.maxConcurrency ?? 2;
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 8) {
      throw new Error("并发上限需在 1 到 8 之间。");
    }
    const systemPrompt = assertText(input.systemPrompt ?? "", "角色指令", 32_768, true);
    const roleTitle = assertText(input.roleTitle ?? "", "职位头衔", 80, true);
    const reportsToAgentId = input.reportsToAgentId && input.reportsToAgentId !== id
      ? assertId(input.reportsToAgentId, "汇报对象标识")
      : null;
    const defaultCwd = assertOptionalPath(input.defaultCwd, "默认工作目录");
    const runtimeOverride = input.runtimeOverride ? JSON.stringify(normalizeJsonObject(input.runtimeOverride, "执行器覆盖参数")) : null;
    const fallbackRuntimeProviderIds = input.fallbackRuntimeProviderIds !== undefined
      ? [...new Set(assertStringArray(input.fallbackRuntimeProviderIds, "备选执行引擎列表"))].filter((pid) => pid !== runtimeProviderId)
      : existingRow?.fallback_runtime_provider_ids_json
        ? parseJson<string[]>(existingRow.fallback_runtime_provider_ids_json, []).filter((pid) => pid !== runtimeProviderId)
        : [];
    const existingAvatar = existingRow?.avatar_json
      ? parseJson<AgentAvatar>(existingRow.avatar_json, { icon: "sparkles" })
      : undefined;
    const nextAvatarMofli = input.avatar?.mofli === null
      ? undefined
      : input.avatar?.mofli !== undefined
        ? normalizeMofliConfig(input.avatar.mofli)
        : existingAvatar?.mofli ?? undefined;
    const avatarColor = typeof input.avatar?.color === "string" && /^#[0-9a-f]{6}$/i.test(input.avatar.color)
      ? input.avatar.color
      : input.avatar === undefined
        ? existingAvatar?.color
        : existingAvatar?.color;
    const avatar: AgentAvatar = {
      icon: typeof input.avatar?.icon === "string" && input.avatar.icon.trim()
        ? input.avatar.icon.trim().slice(0, 32)
        : (existingAvatar?.icon || "sparkles"),
      ...(avatarColor ? { color: avatarColor } : {}),
      ...(nextAvatarMofli ? { mofli: nextAvatarMofli } : {}),
    };
    const contextRules = normalizeContextRules(input.contextRules);
    const finalOrgId = input.orgId !== undefined
      ? (input.orgId ? assertId(input.orgId, "组织标识") : null)
      : (existingRow?.org_id ?? null);
    if (finalOrgId) this.getOrganization(finalOrgId);

    // If creating the first active agent in an organization, automatically designate it as the org's default anchor
    // and apply the First-Agent Default Capability Preset (unless caller explicitly overrides specific fields).
    let finalIsSecretary = input.isSecretary !== undefined ? Number(Boolean(input.isSecretary)) : (existingRow?.is_secretary ?? 0);
    if (!existingRow && finalOrgId && input.isSecretary === undefined) {
      const hasOrgSecretary = this.db.prepare(
        "SELECT 1 FROM agents WHERE org_id = ? AND archived = 0 AND is_secretary = 1 LIMIT 1",
      ).get(finalOrgId);
      if (!hasOrgSecretary) finalIsSecretary = 1;
    }
    const isNewFirstAgent = !existingRow && finalIsSecretary === 1;

    const skillIds = input.skillIds !== undefined
      ? [...new Set(assertStringArray(input.skillIds, "技能列表"))]
      : existingRow
        ? parseJson<string[]>(existingRow.skill_ids_json ?? "[]", [])
        : (isNewFirstAgent ? [...FIRST_AGENT_DEFAULT_SKILL_IDS] : []);
    const extensionIds = input.extensionIds !== undefined
      ? [...new Set(assertStringArray(input.extensionIds, "扩展白名单"))]
      : existingRow
        ? parseJson<string[]>(existingRow.extension_ids_json ?? "[]", [])
        : (isNewFirstAgent ? [...FIRST_AGENT_DEFAULT_EXTENSION_IDS] : []);
    const existingMcpPolicy = existingRow?.mcp_policy_json
      ? normalizeMcpPolicy(parseJson<Partial<AgentMcpPolicy>>(existingRow.mcp_policy_json, {}), Boolean(existingRow.is_secretary))
      : undefined;
    const mcpPolicy = input.mcpPolicy !== undefined
      ? normalizeMcpPolicy(
        {
          ...(existingMcpPolicy ?? {}),
          ...input.mcpPolicy,
        },
        finalIsSecretary === 1,
      )
      : (existingMcpPolicy ?? normalizeMcpPolicy(undefined, finalIsSecretary === 1));

    const requestedSlug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
    let slug = requestedSlug;
    if (requestedSlug) {
      if (!SAFE_SLUG.test(requestedSlug)) {
        throw new Error("伙伴内部标识需由小写字母、数字、下划线或连字符组成（最多 32 字符）。");
      }
      const existingSlug = this.db.prepare(
        "SELECT id FROM agents WHERE slug = ? AND COALESCE(org_id, '') = COALESCE(?, '') AND id != ?",
      ).get(requestedSlug, finalOrgId, id);
      if (existingSlug) throw new Error(`内部标识 @${requestedSlug} 已被其他伙伴使用。`);
    } else if (existingRow?.slug && SAFE_SLUG.test(existingRow.slug)) {
      slug = existingRow.slug;
    } else {
      const takenRows = this.db.prepare(
        "SELECT slug FROM agents WHERE COALESCE(org_id, '') = COALESCE(?, '') AND id != ?",
      ).all(finalOrgId, id) as { slug: string }[];
      const taken = new Set(takenRows.map((r) => r.slug.toLowerCase()));
      slug = deriveInternalAgentSlug(name, taken);
    }

    const finalRoleTitle = input.roleTitle !== undefined ? roleTitle : (existingRow?.role_title ?? "");
    const finalReportsTo = input.reportsToAgentId !== undefined ? reportsToAgentId : (existingRow?.reports_to_agent_id ?? null);
    const finalContextRulesJson = input.contextRules !== undefined
      ? JSON.stringify(contextRules ?? {})
      : (existingRow?.context_rules_json ?? "{}");

    const finalMonthlyBudget = input.monthlyBudgetUsd !== undefined
      ? (typeof input.monthlyBudgetUsd === "number" && Number.isFinite(input.monthlyBudgetUsd) && input.monthlyBudgetUsd >= 0 ? input.monthlyBudgetUsd : null)
      : (existingRow?.monthly_budget_usd ?? null);

    let finalSortOrder: number | null;
    if (input.sortOrder !== undefined) {
      finalSortOrder = typeof input.sortOrder === "number" && Number.isSafeInteger(input.sortOrder)
        ? Math.max(0, Math.min(100_000, input.sortOrder))
        : null;
    } else if (existingRow) {
      finalSortOrder = typeof existingRow.sort_order === "number" ? existingRow.sort_order : null;
    } else {
      const maxRow = finalOrgId
        ? this.db.prepare("SELECT MAX(sort_order) AS maxOrder FROM agents WHERE org_id = ?").get(finalOrgId) as { maxOrder: number | null } | undefined
        : this.db.prepare("SELECT MAX(sort_order) AS maxOrder FROM agents WHERE org_id IS NULL").get() as { maxOrder: number | null } | undefined;
      finalSortOrder = typeof maxRow?.maxOrder === "number" ? maxRow.maxOrder + 1 : null;
    }

    if (finalIsSecretary === 1) {
      this.db.prepare(
        "UPDATE agents SET is_secretary = 0 WHERE id != ? AND is_secretary = 1 AND COALESCE(org_id, '') = COALESCE(?, '')",
      ).run(id, finalOrgId);
    }

    this.db.prepare(`INSERT INTO agents
      (id, org_id, slug, name, role_title, reports_to_agent_id, description, avatar_json, runtime_provider_id, fallback_runtime_provider_ids_json, runtime_override_json, system_prompt,
       default_cwd, workspace_policy, skill_ids_json, extension_ids_json, mcp_policy_json, context_rules_json, memory_mode, execution_safety_mode,
       max_concurrency, is_secretary, monthly_budget_usd, sort_order, is_builtin, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        org_id = COALESCE(excluded.org_id, agents.org_id),
        slug = excluded.slug, name = excluded.name, role_title = excluded.role_title,
        reports_to_agent_id = excluded.reports_to_agent_id, description = excluded.description,
        avatar_json = excluded.avatar_json, runtime_provider_id = excluded.runtime_provider_id,
        fallback_runtime_provider_ids_json = excluded.fallback_runtime_provider_ids_json,
        runtime_override_json = excluded.runtime_override_json, system_prompt = excluded.system_prompt,
        default_cwd = excluded.default_cwd, workspace_policy = excluded.workspace_policy,
        skill_ids_json = excluded.skill_ids_json, extension_ids_json = excluded.extension_ids_json,
        mcp_policy_json = excluded.mcp_policy_json, context_rules_json = excluded.context_rules_json,
        memory_mode = excluded.memory_mode, execution_safety_mode = excluded.execution_safety_mode,
        max_concurrency = excluded.max_concurrency,
        is_secretary = excluded.is_secretary, monthly_budget_usd = excluded.monthly_budget_usd,
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at`)
      .run(id, finalOrgId, slug, name, finalRoleTitle, finalReportsTo, description, JSON.stringify(avatar), runtimeProviderId, JSON.stringify(fallbackRuntimeProviderIds), runtimeOverride,
        systemPrompt, defaultCwd, workspacePolicy, JSON.stringify(skillIds), JSON.stringify(extensionIds),
        JSON.stringify(mcpPolicy), finalContextRulesJson, memoryMode, executionSafetyMode, maxConcurrency, finalIsSecretary, finalMonthlyBudget, finalSortOrder, at, at);
    const saved = this.getAgent(id);
    if (saved.orgId) {
      const org = this.findOrganization(saved.orgId);
      if (org) this.ensureAgentDirectories(org, saved);
    }
    if (finalIsSecretary === 1) {
      this.syncSecretaryChannels(id, at, saved.orgId);
    }
    if (saved.orgId && !existingRow) {
      this.ensureAgentDirectChannel(saved, at);
    }
    // Auto-bind the first created agent in an organization as the default quick-action handler.
    if (!existingRow) {
      const currentRouting = this.getQuickActionRouting(saved.orgId);
      const existingDefault = currentRouting.defaultAgentId
        ? this.findAgentOptional(currentRouting.defaultAgentId)
        : undefined;
      if (!existingDefault || existingDefault.archived || (saved.orgId && existingDefault.orgId !== saved.orgId)) {
        this.setQuickActionRouting({ defaultAgentId: saved.id }, saved.orgId, at);
      }
    }
    return saved;
  }

  private syncSecretaryChannels(secretaryAgentId: string, at: number, orgId?: string) {
    if (orgId) {
      this.db.prepare(`UPDATE channels SET primary_agent_id = ?, updated_at = ?
        WHERE org_id = ? AND (id = ? OR substr(id, 1, 12) = 'channel:sec:')`).run(secretaryAgentId, at, orgId, DEFAULT_SECRETARY_CHANNEL_ID);
    } else {
      this.db.prepare(`UPDATE channels SET primary_agent_id = ?, updated_at = ?
        WHERE id = ? OR substr(id, 1, 12) = 'channel:sec:'`).run(secretaryAgentId, at, DEFAULT_SECRETARY_CHANNEL_ID);
    }
  }

  findSecretaryAgent(orgId?: string): AgentProfile | undefined {
    if (orgId) {
      const row = this.db.prepare("SELECT * FROM agents WHERE org_id = ? AND is_secretary = 1 AND archived = 0 LIMIT 1")
        .get(orgId) as AgentRow | undefined;
      if (row) return agentFromRow(row);
      const first = this.db.prepare("SELECT * FROM agents WHERE org_id = ? AND archived = 0 ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, created_at ASC LIMIT 1")
        .get(orgId) as AgentRow | undefined;
      return first ? agentFromRow(first) : undefined;
    }
    const row = this.db.prepare("SELECT * FROM agents WHERE is_secretary = 1 AND archived = 0 LIMIT 1").get() as AgentRow | undefined;
    if (row) return agentFromRow(row);
    const fallback = this.db.prepare("SELECT * FROM agents WHERE id IN (?, ?) ORDER BY (id = ?) DESC LIMIT 1")
      .get(DEFAULT_SECRETARY_AGENT_ID, DEFAULT_AGENT_ID, DEFAULT_SECRETARY_AGENT_ID) as AgentRow | undefined;
    if (fallback) return agentFromRow(fallback);
    const first = this.db.prepare("SELECT * FROM agents WHERE archived = 0 ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, created_at ASC LIMIT 1").get() as AgentRow | undefined;
    return first ? agentFromRow(first) : undefined;
  }

  getSecretaryAgent(orgId?: string): AgentProfile {
    const found = this.findSecretaryAgent(orgId);
    if (!found) throw new Error("尚未配置任何可用伙伴。");
    return found;
  }

  setSecretaryAgent(agentId: string, at = Date.now()): AgentProfile {
    const id = assertId(agentId, "总秘书伙伴标识");
    const target = this.getAgent(id);
    if (target.archived) throw new Error("已归档的伙伴不能设为总秘书。");
    this.db.prepare(
      "UPDATE agents SET is_secretary = 0, updated_at = ? WHERE is_secretary = 1 AND id != ? AND COALESCE(org_id, '') = COALESCE(?, '')",
    ).run(at, id, target.orgId ?? null);
    this.db.prepare("UPDATE agents SET is_secretary = 1, updated_at = ? WHERE id = ?").run(at, id);
    this.syncSecretaryChannels(id, at, target.orgId);
    return this.getAgent(id);
  }

  createSecretaryTopic(title?: string, at = Date.now(), orgId?: string): Channel {
    const secretary = this.getSecretaryAgent(orgId);
    const cleanTitle = title?.trim() ? assertText(title, "对话主题", 160) : `新对话 · ${new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
    return this.createChannel({
      ...(orgId ?? secretary.orgId ? { orgId: orgId ?? secretary.orgId } : {}),
      id: `channel:sec:${randomUUID().slice(0, 12)}`,
      kind: "direct",
      title: cleanTitle,
      description: `与「${secretary.name}」的对话主题`,
      primaryAgentId: secretary.id,
      defaultCwd: secretary.defaultCwd,
    }, at);
  }

  setAgentExtensions(agentId: string, extensionIds: string[], at = Date.now()): AgentProfile {
    const id = assertId(agentId, "伙伴标识");
    this.getAgent(id);
    const clean = [...new Set(assertStringArray(extensionIds, "扩展白名单"))];
    this.db.prepare("UPDATE agents SET extension_ids_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(clean), at, id);
    return this.getAgent(id);
  }

  setAgentArchived(id: string, archived: boolean, at = Date.now()): AgentProfile {
    const agentId = assertId(id, "伙伴标识");
    const current = this.getAgent(agentId);
    if (agentId === DEFAULT_AGENT_ID && !current.orgId && archived) throw new Error("默认通用助手不能归档。");
    if (typeof archived !== "boolean") throw new Error("归档状态无效。");
    const updated = this.db.prepare("UPDATE agents SET archived = ?, updated_at = ? WHERE id = ?")
      .run(Number(archived), at, agentId);
    if (updated.changes !== 1) throw new Error("找不到这个伙伴。");
    if (archived) {
      // If the archived agent was previously bound as default router/channel primary, rebind cleanly within the same org.
      this.db.prepare("UPDATE agents SET is_secretary = 0, updated_at = ? WHERE id = ? AND is_secretary = 1")
        .run(at, agentId);
      const nextPrimary = (current.orgId
        ? this.db.prepare("SELECT id FROM agents WHERE org_id = ? AND archived = 0 ORDER BY created_at ASC LIMIT 1").get(current.orgId)
        : this.db.prepare("SELECT id FROM agents WHERE org_id IS NULL AND archived = 0 ORDER BY created_at ASC LIMIT 1").get()) as { id: string } | undefined;
      if (nextPrimary) {
        if (current.isSecretary) {
          this.db.prepare("UPDATE agents SET is_secretary = 1, updated_at = ? WHERE id = ?").run(at, nextPrimary.id);
        }
        this.db.prepare(`UPDATE channels SET primary_agent_id = ?, updated_at = ?
          WHERE primary_agent_id = ? AND COALESCE(org_id, '') = COALESCE(?, '')`).run(nextPrimary.id, at, agentId, current.orgId ?? null);
      } else if (current.orgId) {
        // Archive canonical direct channels of this archived agent if no other agents remain in the org.
        this.db.prepare(`UPDATE channels SET archived = 1, updated_at = ?
          WHERE primary_agent_id = ? AND org_id = ?`).run(at, agentId, current.orgId);
      }
      // Rebind or clean up quick-action routing references to the archived agent.
      const routing = this.readStoredQuickActionRouting(current.orgId ?? null);
      let routingChanged = false;
      const nextActions: Record<string, string | null> = {};
      for (const [actionId, targetId] of Object.entries(routing.actionAgents)) {
        if (targetId === agentId) {
          nextActions[actionId] = null;
          routingChanged = true;
        }
      }
      const nextDefault = routing.defaultAgentId === agentId ? (nextPrimary?.id ?? null) : undefined;
      if (nextDefault !== undefined) routingChanged = true;
      if (routingChanged) {
        this.setQuickActionRouting({
          ...(nextDefault !== undefined ? { defaultAgentId: nextDefault } : {}),
          actionAgents: nextActions,
        }, current.orgId ?? null, at);
      }
    }
    return this.getAgent(agentId);
  }

  private quickActionRoutingKey(orgId?: string | null): string {
    const clean = orgId?.trim();
    return clean ? `quick_action_routing:${clean}` : "quick_action_routing:default";
  }

  private readStoredQuickActionRouting(scope: string | null): QuickActionRoutingConfig {
    const key = this.quickActionRoutingKey(scope);
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    return row ? normalizeQuickActionRouting(parseJson<unknown>(row.value_json, {})) : { actionAgents: {} };
  }

  getQuickActionRouting(orgId?: string | null): QuickActionRoutingConfig {
    const scope = orgId === undefined ? this.getActiveOrganizationId() : orgId;
    const stored = this.readStoredQuickActionRouting(scope);

    const activeAgents = this.listAgents(false, scope ?? undefined);
    const activeIds = new Set(activeAgents.map((a) => a.id));
    const defaultAgentId = stored.defaultAgentId && activeIds.has(stored.defaultAgentId)
      ? stored.defaultAgentId
      : undefined;
    const actionAgents: Record<string, string> = {};
    for (const [actionId, agentId] of Object.entries(stored.actionAgents)) {
      if (activeIds.has(agentId)) actionAgents[actionId] = agentId;
    }
    return {
      ...(defaultAgentId ? { defaultAgentId } : {}),
      actionAgents,
    };
  }

  setQuickActionRouting(
    input: {
      defaultAgentId?: string | null;
      actionAgents?: Record<string, string | null>;
      resetActionOverrides?: boolean;
    },
    orgId?: string | null,
    at = Date.now(),
  ): QuickActionRoutingConfig {
    const scope = orgId === undefined ? this.getActiveOrganizationId() : orgId;
    const activeAgents = this.listAgents(false, scope ?? undefined);
    const activeIds = new Set(activeAgents.map((a) => a.id));
    const current = this.getQuickActionRouting(scope);

    let nextDefault = current.defaultAgentId;
    if (input.defaultAgentId === null || input.defaultAgentId === "") {
      nextDefault = undefined;
    } else if (typeof input.defaultAgentId === "string" && input.defaultAgentId.trim()) {
      const candidate = assertId(input.defaultAgentId, "默认承接伙伴标识");
      if (!activeIds.has(candidate)) {
        throw new Error("所选默认承接伙伴不存在或不属于当前组织。");
      }
      nextDefault = candidate;
    }

    const nextActions: Record<string, string> = input.resetActionOverrides ? {} : { ...current.actionAgents };
    if (input.actionAgents && typeof input.actionAgents === "object") {
      for (const [rawAction, rawAgent] of Object.entries(input.actionAgents)) {
        const actionId = rawAction.trim();
        if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(actionId)) continue;
        if (rawAgent === null || rawAgent === "") {
          delete nextActions[actionId];
        } else if (typeof rawAgent === "string" && rawAgent.trim()) {
          const candidate = assertId(rawAgent, "操作承接伙伴标识");
          if (!activeIds.has(candidate)) {
            throw new Error(`快捷操作「${actionId}」指定的伙伴不存在或不属于当前组织。`);
          }
          nextActions[actionId] = candidate;
        }
      }
    }

    const saved: QuickActionRoutingConfig = {
      ...(nextDefault ? { defaultAgentId: nextDefault } : {}),
      actionAgents: nextActions,
    };
    const key = this.quickActionRoutingKey(scope);
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(saved), at);
    return saved;
  }

  private findAgentOptional(id: string): AgentProfile | undefined {
    try {
      return this.getAgent(id);
    } catch {
      return undefined;
    }
  }

  findQuickActionByActionId(actionId?: string): QuickAction | undefined {
    const clean = actionId?.trim();
    if (!clean) return undefined;
    const candidates = clean.startsWith("qa:") ? [clean] : [clean, `qa:${clean}`];
    for (const candidate of candidates) {
      const row = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?")
        .get(candidate) as unknown as QuickActionRow | undefined;
      if (row) return quickActionFromRow(row);
    }
    return undefined;
  }

  resolveQuickActionAgent(
    actionId?: string,
    opts?: { explicitAgentId?: string; orgId?: string | null },
  ): AgentProfile | undefined {
    const scope = opts?.orgId === undefined ? this.getActiveOrganizationId() : opts.orgId;
    const activeAgents = this.listAgents(false, scope ?? undefined);
    if (activeAgents.length === 0) return undefined;
    const byId = new Map(activeAgents.map((a) => [a.id, a]));

    const explicit = opts?.explicitAgentId?.trim();
    if (explicit) {
      const found = byId.get(explicit) ?? this.findAgentOptional(explicit);
      if (found && !found.archived) return found;
    }

    const cleanAction = actionId?.trim();
    if (cleanAction) {
      const qa = this.findQuickActionByActionId(cleanAction);
      if (qa?.agentId) {
        const qaAgent = byId.get(qa.agentId);
        if (qaAgent) return qaAgent;
      }
    }

    const routing = this.getQuickActionRouting(scope);
    const bareAction = cleanAction?.replace(/^qa:/, "");
    const routedId = cleanAction
      ? (routing.actionAgents[cleanAction] ?? (bareAction ? routing.actionAgents[bareAction] : undefined))
      : undefined;
    if (routedId) {
      const routed = byId.get(routedId);
      if (routed) return routed;
    }
    if (routing.defaultAgentId) {
      const def = byId.get(routing.defaultAgentId);
      if (def) return def;
    }
    const secretary = this.findSecretaryAgent(scope ?? undefined);
    if (secretary && !secretary.archived) return secretary;
    return activeAgents[0];
  }

  // --- Channels & Members ---

  private attachMembers(row: ChannelRow): Channel {
    const members = (this.db.prepare("SELECT * FROM channel_members WHERE channel_id = ? ORDER BY (role = 'leader') DESC, added_at ASC")
      .all(row.id) as unknown as MemberRow[]).map(memberFromRow);
    return {
      id: row.id,
      ...(row.org_id ? { orgId: row.org_id } : {}),
      kind: row.kind,
      title: row.title,
      description: row.description,
      ...(row.primary_agent_id ? { primaryAgentId: row.primary_agent_id } : {}),
      ...(row.default_cwd ? { defaultCwd: row.default_cwd } : {}),
      guardrails: normalizeGuardrails(parseJson<Partial<ChannelGuardrails>>(row.guardrails_json, {})),
      pinned: Boolean(row.pinned),
      archived: Boolean(row.archived),
      ...(members.length ? { members } : {}),
      lastActivityAt: row.last_activity_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listChannels(includeArchived = false, orgId?: string): Channel[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (!includeArchived) conditions.push("archived = 0");
    if (orgId) {
      conditions.push("org_id = ?");
      params.push(orgId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM channels
      ${where}
      ORDER BY pinned DESC, (id = ?) DESC, last_activity_at DESC`)
      .all(...params, DEFAULT_CHANNEL_ID) as unknown as ChannelRow[];
    return rows.map((row) => this.attachMembers(row));
  }

  getChannel(id: string): Channel {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(assertId(id, "频道标识")) as ChannelRow | undefined;
    if (!row) throw new Error("找不到这个频道。");
    return this.attachMembers(row);
  }

  createChannel(input: ChannelInput, at = Date.now()): Channel {
    const id = input.id ? assertId(input.id, "频道标识") : `channel:${randomUUID()}`;
    if (!CHANNEL_KINDS.includes(input.kind)) throw new Error("频道类型无效。");
    const title = assertText(input.title, "频道名称", 160);
    const description = assertText(input.description ?? "", "频道说明", 1_024, true);
    const explicitOrgId = input.orgId ? assertId(input.orgId, "组织标识") : undefined;
    const primaryAgentId = input.primaryAgentId ? assertId(input.primaryAgentId, "主责伙伴标识")
      : (explicitOrgId ? this.getSecretaryAgent(explicitOrgId).id
        : input.kind === "direct" ? DEFAULT_AGENT_ID : this.getSecretaryAgent().id);
    const primaryAgent = this.getAgent(primaryAgentId);
    const finalOrgId = explicitOrgId ?? primaryAgent.orgId ?? null;
    if (finalOrgId) this.getOrganization(finalOrgId);
    const defaultCwd = assertOptionalPath(input.defaultCwd, "工作目录");
    const guardrails = normalizeGuardrails(input.guardrails);

    this.db.prepare(`INSERT INTO channels
      (id, org_id, kind, title, description, primary_agent_id, default_cwd, guardrails_json, pinned, archived, last_activity_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
      .run(id, finalOrgId, input.kind, title, description, primaryAgentId, defaultCwd, JSON.stringify(guardrails),
        Number(Boolean(input.pinned)), at, at, at);

    if (input.kind === "team") {
      const members = input.members?.length ? input.members : [{ agentId: primaryAgentId, role: "leader" as const }];
      this.setChannelMembers(id, members, at);
    }
    return this.getChannel(id);
  }

  updateChannel(
    id: string,
    patch: Partial<Pick<ChannelInput, "title" | "description" | "primaryAgentId" | "defaultCwd" | "guardrails" | "pinned">> & { archived?: boolean },
    at = Date.now(),
  ): Channel {
    const current = this.getChannel(id);
    if (current.id === DEFAULT_CHANNEL_ID && patch.archived === true) throw new Error("默认频道不能归档。");
    const title = patch.title !== undefined ? assertText(patch.title, "频道名称", 160) : current.title;
    const description = patch.description !== undefined ? assertText(patch.description, "频道说明", 1_024, true) : current.description;
    const primaryAgentId = patch.primaryAgentId !== undefined ? assertId(patch.primaryAgentId, "主责伙伴标识") : current.primaryAgentId;
    if (primaryAgentId) this.getAgent(primaryAgentId);
    const defaultCwd = patch.defaultCwd !== undefined ? assertOptionalPath(patch.defaultCwd, "工作目录") : (current.defaultCwd ?? null);
    const guardrails = patch.guardrails !== undefined ? normalizeGuardrails({ ...current.guardrails, ...patch.guardrails }) : current.guardrails;
    const pinned = patch.pinned !== undefined ? Boolean(patch.pinned) : current.pinned;
    const archived = patch.archived !== undefined ? Boolean(patch.archived) : current.archived;

    this.db.prepare(`UPDATE channels SET
      title = ?, description = ?, primary_agent_id = ?, default_cwd = ?, guardrails_json = ?,
      pinned = ?, archived = ?, updated_at = ? WHERE id = ?`)
      .run(title, description, primaryAgentId ?? null, defaultCwd, JSON.stringify(guardrails),
        Number(pinned), Number(archived), at, current.id);
    return this.getChannel(current.id);
  }

  setChannelMembers(channelId: string, members: ChannelMemberInput[], at = Date.now()): ChannelMember[] {
    const channel = this.getChannel(channelId);
    if (channel.kind !== "team") throw new Error("只有协作群聊才能设置成员列表。");
    if (!Array.isArray(members) || members.length === 0 || members.length > 24) {
      throw new Error("协作群聊需要 1 到 24 名成员。");
    }
    const deduped = new Map<string, ChannelMemberInput>();
    for (const member of members) {
      const agentId = assertId(member?.agentId, "成员伙伴标识");
      this.getAgent(agentId);
      if (!CHANNEL_ROLES.includes(member.role)) throw new Error("成员职责无效。");
      deduped.set(agentId, { agentId, role: member.role, autoParticipate: member.autoParticipate ?? true });
    }
    const leaders = [...deduped.values()].filter(({ role }) => role === "leader");
    if (leaders.length !== 1) throw new Error("协作群聊必须有且仅有 1 位 leader。");

    this.db.prepare("DELETE FROM channel_members WHERE channel_id = ?").run(channel.id);
    const insert = this.db.prepare(`INSERT INTO channel_members (channel_id, agent_id, role, auto_participate, added_at)
      VALUES (?, ?, ?, ?, ?)`);
    for (const member of deduped.values()) {
      insert.run(channel.id, member.agentId, member.role, Number(member.autoParticipate ?? true), at);
    }
    this.db.prepare("UPDATE channels SET primary_agent_id = ?, updated_at = ? WHERE id = ?")
      .run(leaders[0]!.agentId, at, channel.id);
    return this.getChannel(channel.id).members ?? [];
  }

  touchChannel(channelId: string, at = Date.now()) {
    this.db.prepare("UPDATE channels SET last_activity_at = MAX(last_activity_at, ?), updated_at = MAX(updated_at, ?) WHERE id = ?")
      .run(at, at, channelId);
  }

  // --- Channel Sessions (External CLI Resume Binding) ---

  getActiveSession(channelId: string, agentId: string, taskId?: string): ChannelSession | undefined {
    const row = this.db.prepare(`SELECT * FROM channel_sessions
      WHERE channel_id = ? AND agent_id = ? AND task_id IS ? AND status = 'active'
      ORDER BY updated_at DESC LIMIT 1`).get(channelId, agentId, taskId ?? null) as SessionRow | undefined;
    return row ? sessionFromRow(row) : undefined;
  }

  listSessions(channelId: string): ChannelSession[] {
    const rows = this.db.prepare("SELECT * FROM channel_sessions WHERE channel_id = ? ORDER BY updated_at DESC")
      .all(assertId(channelId, "频道标识")) as unknown as SessionRow[];
    return rows.map(sessionFromRow);
  }

  upsertSession(input: {
    channelId: string; agentId: string; taskId?: string;
    runtimeProviderId: string; externalSessionId: string; cwd: string;
  }, at = Date.now()): ChannelSession {
    this.getChannel(input.channelId);
    this.getAgent(input.agentId);
    this.getProvider(input.runtimeProviderId);
    const externalSessionId = assertText(input.externalSessionId, "外部会话标识", 512);
    const cwd = assertText(input.cwd, "工作目录", 2_048);

    const existing = this.getActiveSession(input.channelId, input.agentId, input.taskId);
    if (existing) {
      this.db.prepare(`UPDATE channel_sessions
        SET runtime_provider_id = ?, external_session_id = ?, cwd = ?, updated_at = ?
        WHERE id = ?`).run(input.runtimeProviderId, externalSessionId, cwd, at, existing.id);
      return this.getActiveSession(input.channelId, input.agentId, input.taskId)!;
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO channel_sessions
      (id, channel_id, agent_id, task_id, runtime_provider_id, external_session_id, cwd, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`)
      .run(id, input.channelId, input.agentId, input.taskId ?? null, input.runtimeProviderId, externalSessionId, cwd, at);
    return this.getActiveSession(input.channelId, input.agentId, input.taskId)!;
  }

  resetChannelSessions(channelId: string, agentId?: string, at = Date.now()): { resetCount: number } {
    const cid = assertId(channelId, "频道标识");
    const result = agentId
      ? this.db.prepare("UPDATE channel_sessions SET status = 'reset', updated_at = ? WHERE channel_id = ? AND agent_id = ? AND status = 'active'")
          .run(at, cid, assertId(agentId, "伙伴标识"))
      : this.db.prepare("UPDATE channel_sessions SET status = 'reset', updated_at = ? WHERE channel_id = ? AND status = 'active'")
          .run(at, cid);
    return { resetCount: Number(result.changes) };
  }

  // --- Agent Mailbox ---

  private resolveRootTaskId(taskId?: string | null, explicitRootTaskId?: string | null): string | null {
    if (explicitRootTaskId) return explicitRootTaskId;
    if (!taskId) return null;
    const row = this.db.prepare("SELECT COALESCE(root_task_id, id) AS rootId FROM background_tasks WHERE id = ?")
      .get(taskId) as { rootId: string } | undefined;
    return row?.rootId ?? taskId;
  }

  sendMail(input: MailboxMessageInput, at = Date.now()): MailboxMessage {
    const channel = this.getChannel(input.channelId);
    if (!MAILBOX_KINDS.includes(input.kind)) throw new Error("协作消息类型无效。");
    if (input.fromAgentId) this.getAgent(input.fromAgentId);
    if (input.toAgentId) this.getAgent(input.toAgentId);
    const hopCount = input.hopCount ?? 0;
    if (!Number.isSafeInteger(hopCount) || hopCount < 0) throw new Error("消息跳数无效。");
    if (hopCount > channel.guardrails.maxHops) {
      throw new Error(`协作传递次数已达上限（${channel.guardrails.maxHops}），已自动拦截以防死循环。`);
    }
    const subject = assertText(input.subject, "消息主题", 320);
    const body = assertText(input.body, "消息内容", 32_768);
    const artifactIds = assertStringArray(input.artifactIds, "产物列表", 32);
    const metadata = normalizeJsonObject(input.metadata, "消息元数据");
    const rootTaskId = this.resolveRootTaskId(input.taskId, input.rootTaskId);
    const id = randomUUID();
    this.db.prepare(`INSERT INTO agent_mailbox
      (id, channel_id, task_id, root_task_id, from_agent_id, to_agent_id, kind, subject, body, artifact_ids_json, metadata_json, hop_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, channel.id, input.taskId ?? null, rootTaskId, input.fromAgentId ?? null, input.toAgentId ?? null,
        input.kind, subject, body, JSON.stringify(artifactIds), JSON.stringify(metadata), hopCount, at);
    this.touchChannel(channel.id, at);
    const row = this.db.prepare("SELECT * FROM agent_mailbox WHERE id = ?").get(id) as MailboxRow;
    return mailFromRow(row);
  }

  listMail(filter: { channelId?: string; toAgentId?: string; taskId?: string; rootTaskId?: string; unreadOnly?: boolean; limit?: number }): MailboxMessage[] {
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.channelId) {
      conditions.push("channel_id = ?");
      params.push(assertId(filter.channelId, "频道标识"));
    }
    if (filter.toAgentId) {
      conditions.push("(to_agent_id = ? OR to_agent_id IS NULL)");
      params.push(assertId(filter.toAgentId, "目标伙伴标识"));
    }
    if (filter.taskId) {
      conditions.push("task_id = ?");
      params.push(assertId(filter.taskId, "任务标识"));
    }
    if (filter.rootTaskId) {
      conditions.push("(root_task_id = ? OR task_id = ?)");
      const rid = assertId(filter.rootTaskId, "顶层任务标识");
      params.push(rid, rid);
    }
    if (filter.unreadOnly) conditions.push("read_at IS NULL");
    if (!conditions.length) throw new Error("请提供频道或任务筛选条件。");
    params.push(limit);
    const rows = this.db.prepare(`SELECT * FROM agent_mailbox WHERE ${conditions.join(" AND ")}
      ORDER BY created_at ASC LIMIT ?`).all(...params) as unknown as MailboxRow[];
    return rows.map(mailFromRow);
  }

  markMailRead(ids: string[], at = Date.now()): { updated: number } {
    const valid = assertStringArray(ids, "消息标识列表", 100);
    if (!valid.length) return { updated: 0 };
    const result = this.db.prepare(`UPDATE agent_mailbox SET read_at = COALESCE(read_at, ?)
      WHERE id IN (SELECT value FROM json_each(?))`).run(at, JSON.stringify(valid));
    return { updated: Number(result.changes) };
  }

  // --- Task DAG Dependencies (with cycle detection) ---

  addDependency(taskId: string, dependsOnTaskId: string): { taskId: string; dependsOnTaskId: string } {
    const child = assertId(taskId, "任务标识");
    const parent = assertId(dependsOnTaskId, "前置任务标识");
    if (child === parent) throw new Error("任务不能依赖自身。");
    const exists = this.db.prepare("SELECT COUNT(*) AS n FROM background_tasks WHERE id IN (?, ?)").get(child, parent);
    if (Number(exists?.n ?? 0) !== 2) throw new Error("任务或前置任务不存在。");

    // Reject cycles: walk upward from `parent` to ensure `child` is not an ancestor.
    const visited = new Set<string>([parent]);
    const queue = [parent];
    const query = this.db.prepare("SELECT depends_on_task_id AS id FROM task_dependencies WHERE task_id = ?");
    while (queue.length) {
      const current = queue.shift()!;
      for (const row of query.all(current) as { id: string }[]) {
        if (row.id === child) throw new Error("任务依赖存在循环，无法添加。");
        if (!visited.has(row.id)) {
          visited.add(row.id);
          queue.push(row.id);
        }
      }
    }
    this.db.prepare("INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)").run(child, parent);
    return { taskId: child, dependsOnTaskId: parent };
  }

  removeDependency(taskId: string, dependsOnTaskId: string) {
    this.db.prepare("DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?")
      .run(assertId(taskId, "任务标识"), assertId(dependsOnTaskId, "前置任务标识"));
  }

  listDependencies(taskId: string): string[] {
    return (this.db.prepare("SELECT depends_on_task_id AS id FROM task_dependencies WHERE task_id = ? ORDER BY rowid")
      .all(assertId(taskId, "任务标识")) as { id: string }[]).map(({ id }) => id);
  }

  listDependenciesForTasks(taskIds: string[]): MatterEdge[] {
    if (!taskIds.length) return [];
    const rows = this.db.prepare(`SELECT depends_on_task_id AS fromTaskId, task_id AS toTaskId
      FROM task_dependencies
      WHERE task_id IN (SELECT value FROM json_each(?))
      ORDER BY rowid ASC`)
      .all(JSON.stringify(taskIds)) as { fromTaskId: string; toTaskId: string }[];
    return rows.map(({ fromTaskId, toTaskId }) => ({ fromTaskId, toTaskId }));
  }

  areDependenciesMet(taskId: string): boolean {
    const unmet = this.db.prepare(`SELECT 1 FROM task_dependencies d
      JOIN background_tasks t ON t.id = d.depends_on_task_id
      WHERE d.task_id = ? AND t.status != 'completed' LIMIT 1`).get(assertId(taskId, "任务标识"));
    return !unmet;
  }

  // --- Task Reviews ---

  createReview(input: { taskId: string; reviewerAgentId: string; reviewRunId?: string }, at = Date.now()): TaskReview {
    const taskId = assertId(input.taskId, "任务标识");
    const reviewerAgentId = assertId(input.reviewerAgentId, "审校伙伴标识");
    this.getAgent(reviewerAgentId);
    const task = this.db.prepare("SELECT review_round AS reviewRound, max_review_rounds AS maxReviewRounds FROM background_tasks WHERE id = ?")
      .get(taskId) as { reviewRound: number; maxReviewRounds: number } | undefined;
    if (!task) throw new Error("找不到这项任务。");
    const round = Number(task.reviewRound ?? 0) + 1;
    const id = randomUUID();
    this.db.prepare(`INSERT INTO task_reviews (id, task_id, round, reviewer_agent_id, review_run_id, verdict, summary, issues_json, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', '', '[]', ?)`)
      .run(id, taskId, round, reviewerAgentId, input.reviewRunId ?? null, at);
    this.db.prepare("UPDATE background_tasks SET review_round = ?, updated_at = ? WHERE id = ?").run(round, at, taskId);
    const row = this.db.prepare("SELECT * FROM task_reviews WHERE id = ?").get(id) as ReviewRow;
    return reviewFromRow(row);
  }

  decideReview(
    reviewId: string,
    verdict: Exclude<ReviewVerdict, "pending">,
    summary: string,
    issues: string[] = [],
    at = Date.now(),
  ): TaskReview {
    if (!DECIDED_REVIEW_VERDICTS.includes(verdict)) throw new Error("审校裁决无效。");
    const existing = this.db.prepare("SELECT * FROM task_reviews WHERE id = ?").get(assertId(reviewId, "审校标识")) as ReviewRow | undefined;
    if (!existing) throw new Error("找不到这条审校记录。");
    const task = this.db.prepare("SELECT max_review_rounds AS maxReviewRounds FROM background_tasks WHERE id = ?")
      .get(existing.task_id) as { maxReviewRounds: number } | undefined;
    const effectiveVerdict: ReviewVerdict = verdict === "changes_requested" && task && existing.round >= task.maxReviewRounds
      ? "escalated" : verdict;
    const cleanSummary = boundText(assertText(summary, "审校总结", 8_192, true), 8_192);
    const cleanIssues = assertStringArray(issues, "修改意见列表", 32);
    this.db.prepare("UPDATE task_reviews SET verdict = ?, summary = ?, issues_json = ?, decided_at = ? WHERE id = ?")
      .run(effectiveVerdict, cleanSummary, JSON.stringify(cleanIssues), at, existing.id);
    const row = this.db.prepare("SELECT * FROM task_reviews WHERE id = ?").get(existing.id) as ReviewRow;
    return reviewFromRow(row);
  }

  listReviews(taskId: string): TaskReview[] {
    const rows = this.db.prepare("SELECT * FROM task_reviews WHERE task_id = ? ORDER BY round ASC")
      .all(assertId(taskId, "任务标识")) as unknown as ReviewRow[];
    return rows.map(reviewFromRow);
  }

  listReviewsForTasks(taskIds: string[]): TaskReview[] {
    if (!taskIds.length) return [];
    const rows = this.db.prepare(`SELECT * FROM task_reviews
      WHERE task_id IN (SELECT value FROM json_each(?))
      ORDER BY created_at ASC, round ASC`)
      .all(JSON.stringify(taskIds)) as unknown as ReviewRow[];
    return rows.map(reviewFromRow);
  }

  // --- Approval Queue & Structured Decision Cards ---

  createApproval(input: ApprovalRequestInput, at = Date.now()): ApprovalRequest {
    this.getChannel(input.channelId);
    this.getAgent(input.agentId);
    if (!APPROVAL_ACTIONS.includes(input.actionKind)) throw new Error("审批动作类型无效。");
    const runId = input.runId ? assertId(input.runId, "运行标识") : null;
    const title = assertText(input.title, "审批标题", 320);
    const summary = input.summary ? boundText(assertText(input.summary, "决策摘要", 4_096, true), 4_096) : "";
    const attempted = Array.isArray(input.attempted)
      ? input.attempted.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => boundText(x.trim(), 480)).slice(0, 12)
      : [];
    const options = normalizeDecisionOptions(input.options);
    const detail = normalizeJsonObject(input.detail, "审批详情");
    const rootTaskId = this.resolveRootTaskId(input.taskId, input.rootTaskId);
    const id = randomUUID();
    this.db.prepare(`INSERT INTO approval_requests
      (id, channel_id, task_id, root_task_id, run_id, agent_id, action_kind, title, summary, attempted_json, options_json, detail_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .run(id, input.channelId, input.taskId ?? null, rootTaskId, runId, input.agentId, input.actionKind,
        title, summary, JSON.stringify(attempted), JSON.stringify(options), JSON.stringify(detail), at);
    const row = this.db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(id) as ApprovalRow;
    return approvalFromRow(row);
  }

  getApproval(id: string): ApprovalRequest | null {
    const approvalId = id.trim();
    if (!approvalId) return null;
    const row = this.db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(approvalId) as ApprovalRow | undefined;
    return row ? approvalFromRow(row) : null;
  }

  resolveApproval(
    id: string,
    status: Exclude<ApprovalStatus, "pending">,
    note?: string,
    at = Date.now(),
    chosenOptionId?: string,
  ): ApprovalRequest {
    if (!RESOLVED_APPROVAL_STATUSES.includes(status)) throw new Error("审批状态无效。");
    const approvalId = assertId(id, "审批标识");
    const cleanNote = note ? assertText(note, "审批备注", 1_024) : null;
    const cleanChoice = chosenOptionId && chosenOptionId.trim() ? chosenOptionId.trim().slice(0, 64) : null;
    const updated = this.db.prepare(`UPDATE approval_requests
      SET status = ?, decision_note = ?, chosen_option_id = COALESCE(?, chosen_option_id), resolved_at = ?
      WHERE id = ? AND status = 'pending'`)
      .run(status, cleanNote, cleanChoice, at, approvalId);
    if (updated.changes !== 1) throw new Error("这条审批不存在或已处理。");
    const row = this.db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(approvalId) as ApprovalRow;
    return approvalFromRow(row);
  }

  listApprovals(filter: { orgId?: string; channelId?: string; rootTaskId?: string; status?: ApprovalStatus; limit?: number } = {}): ApprovalRequest[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.orgId) {
      conditions.push("(channel_id IN (SELECT id FROM channels WHERE org_id = ?) OR agent_id IN (SELECT id FROM agents WHERE org_id = ?))");
      params.push(filter.orgId, filter.orgId);
    }
    if (filter.channelId) {
      conditions.push("channel_id = ?");
      params.push(assertId(filter.channelId, "频道标识"));
    }
    if (filter.rootTaskId) {
      conditions.push("(root_task_id = ? OR task_id = ?)");
      const rid = assertId(filter.rootTaskId, "顶层任务标识");
      params.push(rid, rid);
    }
    if (filter.status) {
      if (!APPROVAL_STATUSES.includes(filter.status)) throw new Error("审批状态无效。");
      conditions.push("status = ?");
      params.push(filter.status);
    }
    params.push(Math.max(1, Math.min(100, filter.limit ?? 50)));
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM approval_requests ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as ApprovalRow[];
    return rows.map(approvalFromRow);
  }

  // --- Launcher Pinned Tools & Quick Actions ---

  getLauncherPins(): string[] {
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'launcher_pins'")
      .get() as { value_json: string } | undefined;
    if (!row) return [];
    const parsed = parseJson<unknown>(row.value_json, []);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0).slice(0, 12);
  }

  setLauncherPins(ids: string[], at = Date.now()): string[] {
    const clean = [...new Set(ids
      .filter((id): id is string => typeof id === "string")
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && id.length <= 128))].slice(0, 12);
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES ('launcher_pins', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(JSON.stringify(clean), at);
    return clean;
  }

  listQuickActions(filter: { surface?: "launcher" | "context"; projectId?: string | null } = {}): QuickAction[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.surface === "launcher") {
      clauses.push("show_in_launcher = 1");
    } else if (filter.surface === "context") {
      clauses.push("show_in_context = 1");
    }
    if (filter.projectId === null) {
      clauses.push("project_id IS NULL");
    } else if (typeof filter.projectId === "string" && filter.projectId.trim()) {
      clauses.push("project_id = ?");
      params.push(filter.projectId.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM quick_actions ${where} ORDER BY pinned DESC, sort_order ASC, created_at ASC`)
      .all(...params) as unknown as QuickActionRow[];
    return rows.map(quickActionFromRow);
  }

  upsertQuickAction(input: QuickActionInput, at = Date.now()): QuickAction {
    const id = input.id ? assertId(input.id, "快捷动作标识") : `qa:${randomUUID().slice(0, 8)}`;
    const existing = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?")
      .get(id) as unknown as QuickActionRow | undefined;
    const title = boundText(typeof input.title === "string" ? input.title.trim() : "", 240);
    if (!title) throw new Error("快捷动作名称不能为空。");
    const description = boundText(typeof input.description === "string" ? input.description.trim() : "", 720);
    if (!QUICK_ACTION_KINDS.includes(input.kind)) throw new Error("快捷动作类型无效。");
    const agentId = input.agentId ? assertId(input.agentId, "目标伙伴标识") : undefined;
    const channelId = input.channelId ? assertId(input.channelId, "目标频道标识") : undefined;
    const promptTemplate = input.promptTemplate !== undefined
      ? boundText(input.promptTemplate.trim(), 16_000) || undefined
      : undefined;
    const extensionId = typeof input.extensionId === "string" && input.extensionId.trim()
      ? boundText(input.extensionId.trim(), 128)
      : undefined;
    const transform = input.transform !== undefined
      ? (QUICK_ACTION_TRANSFORMS.includes(input.transform) ? input.transform : (() => { throw new Error("转换类型无效。"); })())
      : undefined;
    if (input.kind === "agent_prompt" && !promptTemplate) {
      throw new Error("AI 快捷动作需要填写提示词模板。");
    }
    if (input.kind === "extension" && !extensionId) {
      throw new Error("扩展快捷动作需要指定目标小工具。");
    }
    if (input.kind === "transform_copy" && !transform) {
      throw new Error("本地转换动作需要指定转换方式。");
    }
    const acceptsInput = input.acceptsInput
      ?? (existing?.accepts_input as QuickActionAcceptsInput | undefined)
      ?? (input.kind === "transform_copy" ? "text" : "any");
    if (!QUICK_ACTION_ACCEPTS.includes(acceptsInput)) throw new Error("输入类型设置无效。");
    const acceptExtensions = acceptsInput === "file"
      ? (input.acceptExtensions !== undefined
        ? normalizeQuickActionExtensions(input.acceptExtensions)
        : normalizeQuickActionExtensions(parseJson<unknown>(existing?.accept_extensions_json ?? "[]", [])))
      : [];
    const matchApps = input.matchApps !== undefined
      ? normalizeMatchRulesList(input.matchApps, 80, 24)
      : normalizeMatchRulesList(parseJson<unknown>(existing?.match_apps_json ?? "[]", []), 80, 24);
    const matchUrlPatterns = input.matchUrlPatterns !== undefined
      ? normalizeMatchRulesList(input.matchUrlPatterns, 200, 24)
      : normalizeMatchRulesList(parseJson<unknown>(existing?.match_url_patterns_json ?? "[]", []), 200, 24);
    const autoSend = input.autoSend ?? existing?.auto_send !== 0;
    const openInWindow = input.openInWindow ?? (existing ? existing.open_in_window !== 0 : false);
    const showInLauncher = input.showInLauncher ?? (existing ? existing.show_in_launcher !== 0 : true);
    const showInContext = input.showInContext ?? (existing ? existing.show_in_context !== 0 : true);
    const pinned = input.pinned ?? (existing ? existing.pinned !== 0 : true);
    const sortOrder = typeof input.sortOrder === "number" && Number.isFinite(input.sortOrder)
      ? Math.max(0, Math.min(10_000, Math.round(input.sortOrder)))
      : (existing?.sort_order ?? 100);
    const isBuiltin = existing ? existing.is_builtin : 0;
    let projectId: string | null = existing?.project_id ?? null;
    if (isBuiltin !== 0) {
      projectId = null;
    } else if (input.projectId !== undefined) {
      if (input.projectId === null || (typeof input.projectId === "string" && !input.projectId.trim())) {
        projectId = null;
      } else {
        const cleanPid = assertId(input.projectId, "所属项目标识");
        if (!this.findProject(cleanPid)) {
          throw new Error(`找不到所属项目：${cleanPid}`);
        }
        projectId = cleanPid;
      }
    }
    const rawSlug = typeof input.slashSlug === "string"
      ? input.slashSlug.trim().replace(/^\/+/, "").toLowerCase().replace(/[^\w\u4e00-\u9fff-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 48)
      : (existing?.slash_slug ?? "");
    const slashSlug = rawSlug || null;
    const defaultMode: QuickActionRunMode = input.defaultMode === "task"
      ? "task"
      : (input.defaultMode === "chat" ? "chat" : (existing?.default_mode === "task" ? "task" : "chat"));

    this.db.prepare(`INSERT INTO quick_actions
      (id, project_id, title, description, kind, slash_slug, default_mode, agent_id, channel_id, prompt_template, auto_send,
       extension_id, open_in_window, transform, show_in_launcher, show_in_context,
       accepts_input, accept_extensions_json, match_apps_json, match_url_patterns_json, pinned, sort_order, is_builtin, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        title = excluded.title, description = excluded.description, kind = excluded.kind,
        slash_slug = excluded.slash_slug, default_mode = excluded.default_mode,
        agent_id = excluded.agent_id, channel_id = excluded.channel_id,
        prompt_template = excluded.prompt_template, auto_send = excluded.auto_send,
        extension_id = excluded.extension_id, open_in_window = excluded.open_in_window,
        transform = excluded.transform, show_in_launcher = excluded.show_in_launcher,
        show_in_context = excluded.show_in_context, accepts_input = excluded.accepts_input,
        accept_extensions_json = excluded.accept_extensions_json,
        match_apps_json = excluded.match_apps_json,
        match_url_patterns_json = excluded.match_url_patterns_json,
        pinned = excluded.pinned, sort_order = excluded.sort_order, updated_at = excluded.updated_at`)
      .run(
        id, projectId, title, description, input.kind, slashSlug, defaultMode, agentId ?? null, channelId ?? null,
        promptTemplate ?? null, autoSend ? 1 : 0, extensionId ?? null, openInWindow ? 1 : 0,
        transform ?? null, showInLauncher ? 1 : 0, showInContext ? 1 : 0,
        acceptsInput, JSON.stringify(acceptExtensions), JSON.stringify(matchApps), JSON.stringify(matchUrlPatterns),
        pinned ? 1 : 0, sortOrder, isBuiltin, existing?.created_at ?? at, at,
      );
    const row = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?").get(id) as unknown as QuickActionRow;
    return quickActionFromRow(row);
  }

  setQuickActionProject(id: string, projectId: string | null, at = Date.now()): QuickAction {
    const cleanId = assertId(id, "快捷动作标识");
    const existing = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?")
      .get(cleanId) as unknown as QuickActionRow | undefined;
    if (!existing) throw new Error(`找不到快捷指令：${cleanId}`);
    if (existing.is_builtin !== 0 && projectId) {
      throw new Error("内置快捷指令始终为全局通用，不支持移入项目。");
    }
    let nextProjectId: string | null = null;
    if (projectId !== null && projectId.trim()) {
      const cleanPid = assertId(projectId, "所属项目标识");
      if (!this.findProject(cleanPid)) {
        throw new Error(`找不到所属项目：${cleanPid}`);
      }
      nextProjectId = cleanPid;
    }
    this.db.prepare("UPDATE quick_actions SET project_id = ?, updated_at = ? WHERE id = ?")
      .run(nextProjectId, at, cleanId);
    const row = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?").get(cleanId) as unknown as QuickActionRow;
    return quickActionFromRow(row);
  }

  deleteQuickAction(id: string): { deleted: boolean } {
    const cleanId = assertId(id, "快捷动作标识");
    const result = this.db.prepare("DELETE FROM quick_actions WHERE id = ?").run(cleanId);
    return { deleted: Number(result.changes) > 0 };
  }

  // --- Activity Feed ---

  listActivityFeed(limit = 40, orgId?: string): ActivityFeedItem[] {
    const cap = Math.max(1, Math.min(100, limit));
    const items: ActivityFeedItem[] = [];
    const tasks = (orgId
      ? this.db.prepare(`SELECT id, title, status, assignee_agent_id, channel_id, updated_at, error
          FROM background_tasks WHERE org_id = ? ORDER BY updated_at DESC LIMIT ?`).all(orgId, cap)
      : this.db.prepare(`SELECT id, title, status, assignee_agent_id, channel_id, updated_at, error
          FROM background_tasks ORDER BY updated_at DESC LIMIT ?`).all(cap)) as {
      id: string; title: string; status: string; assignee_agent_id: string | null;
      channel_id: string | null; updated_at: number; error: string | null;
    }[];
    for (const t of tasks) {
      items.push({
        id: `task:${t.id}`,
        kind: "task",
        title: t.title,
        ...(t.error ? { detail: t.error } : {}),
        status: t.status,
        ...(t.assignee_agent_id ? { agentId: t.assignee_agent_id } : {}),
        ...(t.channel_id ? { channelId: t.channel_id } : {}),
        taskId: t.id,
        createdAt: t.updated_at,
      });
    }
    const approvals = (orgId
      ? this.db.prepare(`SELECT id, title, status, agent_id, channel_id, task_id, created_at
          FROM approval_requests
          WHERE channel_id IN (SELECT id FROM channels WHERE org_id = ?) OR agent_id IN (SELECT id FROM agents WHERE org_id = ?)
          ORDER BY created_at DESC LIMIT ?`).all(orgId, orgId, cap)
      : this.db.prepare(`SELECT id, title, status, agent_id, channel_id, task_id, created_at
          FROM approval_requests ORDER BY created_at DESC LIMIT ?`).all(cap)) as {
      id: string; title: string; status: string; agent_id: string; channel_id: string; task_id: string | null; created_at: number;
    }[];
    for (const ap of approvals) {
      items.push({
        id: `approval:${ap.id}`,
        kind: "approval",
        title: ap.title,
        status: ap.status,
        agentId: ap.agent_id,
        channelId: ap.channel_id,
        ...(ap.task_id ? { taskId: ap.task_id } : {}),
        createdAt: ap.created_at,
      });
    }
    const reviews = (orgId
      ? this.db.prepare(`SELECT r.id, r.task_id, r.verdict, r.summary, r.reviewer_agent_id, r.created_at, t.title AS task_title
          FROM task_reviews r LEFT JOIN background_tasks t ON t.id = r.task_id
          WHERE t.org_id = ?
          ORDER BY r.created_at DESC LIMIT ?`).all(orgId, cap)
      : this.db.prepare(`SELECT r.id, r.task_id, r.verdict, r.summary, r.reviewer_agent_id, r.created_at, t.title AS task_title
          FROM task_reviews r LEFT JOIN background_tasks t ON t.id = r.task_id
          ORDER BY r.created_at DESC LIMIT ?`).all(cap)) as {
      id: string; task_id: string; verdict: string; summary: string; reviewer_agent_id: string; created_at: number; task_title: string | null;
    }[];
    for (const rv of reviews) {
      items.push({
        id: `review:${rv.id}`,
        kind: "review",
        title: rv.task_title ? `审校「${rv.task_title}」` : "任务审校",
        ...(rv.summary ? { detail: rv.summary } : {}),
        status: rv.verdict,
        agentId: rv.reviewer_agent_id,
        taskId: rv.task_id,
        createdAt: rv.created_at,
      });
    }
    const mail = (orgId
      ? this.db.prepare(`SELECT m.id, m.subject, m.kind, m.from_agent_id, m.channel_id, m.task_id, m.created_at
          FROM agent_mailbox m JOIN channels c ON c.id = m.channel_id
          WHERE c.org_id = ?
          ORDER BY m.created_at DESC LIMIT ?`).all(orgId, cap)
      : this.db.prepare(`SELECT id, subject, kind, from_agent_id, channel_id, task_id, created_at
          FROM agent_mailbox ORDER BY created_at DESC LIMIT ?`).all(cap)) as {
      id: string; subject: string; kind: string; from_agent_id: string | null; channel_id: string; task_id: string | null; created_at: number;
    }[];
    for (const m of mail) {
      items.push({
        id: `mail:${m.id}`,
        kind: "mail",
        title: m.subject,
        status: m.kind,
        ...(m.from_agent_id ? { agentId: m.from_agent_id } : {}),
        channelId: m.channel_id,
        ...(m.task_id ? { taskId: m.task_id } : {}),
        createdAt: m.created_at,
      });
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return items.slice(0, cap);
  }

  /* --------------------------------------------------------------------------
     Dual-Use Tool Registry (`tool_registry`) — Human + Agent Shared Tools
     -------------------------------------------------------------------------- */

  listTools(filter: {
    sourceKind?: ToolSourceKind;
    projectId?: string | null;
    enabledOnly?: boolean;
    showInLauncherOnly?: boolean;
    query?: string;
  } = {}): ToolRegistryRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.sourceKind) {
      clauses.push("source_kind = ?");
      params.push(filter.sourceKind);
    }
    if (filter.projectId === null) {
      clauses.push("project_id IS NULL");
    } else if (typeof filter.projectId === "string" && filter.projectId.trim()) {
      clauses.push("project_id = ?");
      params.push(filter.projectId.trim());
    }
    if (filter.enabledOnly) {
      clauses.push("enabled = 1");
    }
    if (filter.showInLauncherOnly) {
      clauses.push("show_in_launcher = 1");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(
      `SELECT id, slug, title, description, source_kind, version, scope_mode, project_id, author_agent_id, source_ref, package_dir,
              has_custom_view, input_schema_json, output_schema_json, permissions_json, context_rules_json,
              show_in_launcher, enabled, human_run_count, agent_run_count, last_error, created_at, updated_at
       FROM tool_registry ${where}
       ORDER BY (source_kind = 'builtin') DESC, (human_run_count + agent_run_count) DESC, title COLLATE NOCASE ASC`,
    ).all(...params) as unknown as ToolRegistryRow[];
    const items = rows.map(toolRegistryFromRow);
    const q = filter.query?.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      `${item.title} ${item.slug} ${item.description} ${item.id}`.toLowerCase().includes(q),
    );
  }

  findTool(idOrSlug: string): ToolRegistryRecord | undefined {
    const key = idOrSlug.trim();
    if (!key) return undefined;
    const row = this.db.prepare(
      `SELECT id, slug, title, description, source_kind, version, scope_mode, project_id, author_agent_id, source_ref, package_dir,
              has_custom_view, input_schema_json, output_schema_json, permissions_json, context_rules_json,
              show_in_launcher, enabled, human_run_count, agent_run_count, last_error, created_at, updated_at
       FROM tool_registry WHERE id = ? OR slug = ? LIMIT 1`,
    ).get(key, key.toLowerCase()) as ToolRegistryRow | undefined;
    return row ? toolRegistryFromRow(row) : undefined;
  }

  getTool(idOrSlug: string): ToolRegistryRecord {
    const found = this.findTool(idOrSlug);
    if (!found) throw new Error(`找不到小工具：${idOrSlug}`);
    return found;
  }

  upsertTool(input: ToolRegistryInput, at = Date.now()): ToolRegistryRecord {
    const slug = String(input.slug ?? "").trim().toLowerCase();
    if (!slug || slug.length > 100 || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(slug)) {
      throw new Error("工具短名（slug）仅支持小写字母、数字、点、下划线和连字符。");
    }
    const title = String(input.title ?? "").trim();
    if (!title || title.length > 120) {
      throw new Error("工具标题不能为空且不能超过 120 字符。");
    }
    const sourceKind = input.sourceKind;
    if (!["builtin", "agent_authored", "community_package", "community_mcp"].includes(sourceKind)) {
      throw new Error("工具来源类型无效。");
    }
    const existing = (input.id ? this.findTool(input.id) : undefined) ?? this.findTool(slug);
    const id = existing?.id ?? (input.id?.trim() || (sourceKind === "builtin" ? slug : `tool:${slug}`));
    const description = boundText(String(input.description ?? existing?.description ?? "").trim(), 500);
    const version = boundText(String(input.version ?? existing?.version ?? "1.0.0").trim() || "1.0.0", 32);
    let projectId: string | null = existing?.projectId ?? null;
    let scopeMode: ToolScopeMode = existing?.scopeMode ?? (existing?.projectId ? "project" : "global");
    if (sourceKind === "builtin") {
      projectId = null;
      scopeMode = "global";
    } else {
      if (input.projectId !== undefined) {
        if (input.projectId === null || (typeof input.projectId === "string" && !input.projectId.trim())) {
          projectId = null;
          if (!input.scopeMode && scopeMode === "project") {
            scopeMode = "global";
          }
        } else {
          const cleanPid = assertId(input.projectId, "所属项目标识");
          if (!this.findProject(cleanPid)) {
            throw new Error(`找不到所属项目：${cleanPid}`);
          }
          projectId = cleanPid;
          if (!input.scopeMode) {
            scopeMode = "project";
          }
        }
      }
      if (input.scopeMode !== undefined) {
        if (!["global", "project", "project_bound"].includes(input.scopeMode)) {
          throw new Error(`不支持的工具归属模式：${String(input.scopeMode)}`);
        }
        scopeMode = input.scopeMode;
        if (scopeMode === "global" || scopeMode === "project_bound") {
          projectId = null;
        } else if (scopeMode === "project" && !projectId) {
          throw new Error("单项目专属工具必须指定所属项目。");
        }
      }
    }
    const authorAgentId = input.authorAgentId ?? existing?.authorAgentId ?? null;
    const sourceRef = input.sourceRef ?? existing?.sourceRef ?? null;
    const packageDir = input.packageDir ?? existing?.packageDir ?? null;
    const hasCustomView = (input.hasCustomView ?? existing?.hasCustomView ?? false) ? 1 : 0;
    const inputSchemaJson = JSON.stringify(input.inputSchema ?? existing?.inputSchema ?? {});
    const outputSchemaJson = JSON.stringify(input.outputSchema ?? existing?.outputSchema ?? {});
    const permissions = Array.isArray(input.permissions)
      ? [...new Set(input.permissions.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim()))]
      : (existing?.permissions ?? []);
    const contextRules = input.contextRules !== undefined
      ? normalizeContextRules(input.contextRules)
      : existing?.contextRules;
    const showInLauncher = (input.showInLauncher ?? existing?.showInLauncher ?? true) ? 1 : 0;
    const enabled = (input.enabled ?? existing?.enabled ?? true) ? 1 : 0;

    if (existing) {
      this.db.prepare(`
        UPDATE tool_registry
        SET slug = ?, title = ?, description = ?, source_kind = ?, version = ?, scope_mode = ?, project_id = ?,
            author_agent_id = ?, source_ref = ?, package_dir = ?, has_custom_view = ?,
            input_schema_json = ?, output_schema_json = ?, permissions_json = ?,
            context_rules_json = ?, show_in_launcher = ?, enabled = ?, updated_at = ?
        WHERE id = ?
      `).run(
        slug, title, description, sourceKind, version, scopeMode, projectId,
        authorAgentId, sourceRef, packageDir, hasCustomView,
        inputSchemaJson, outputSchemaJson, JSON.stringify(permissions),
        contextRules ? JSON.stringify(contextRules) : null, showInLauncher, enabled, at,
        id,
      );
    } else {
      this.db.prepare(`
        INSERT INTO tool_registry (
          id, slug, title, description, source_kind, version, scope_mode, project_id, author_agent_id, source_ref, package_dir,
          has_custom_view, input_schema_json, output_schema_json, permissions_json, context_rules_json,
          show_in_launcher, enabled, human_run_count, agent_run_count, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)
      `).run(
        id, slug, title, description, sourceKind, version, scopeMode, projectId, authorAgentId, sourceRef, packageDir,
        hasCustomView, inputSchemaJson, outputSchemaJson, JSON.stringify(permissions),
        contextRules ? JSON.stringify(contextRules) : null, showInLauncher, enabled, at, at,
      );
    }
    return this.getTool(id);
  }

  setToolProject(id: string, projectId: string | null, at = Date.now()): ToolRegistryRecord {
    return this.setToolScope(id, projectId && projectId.trim() ? "project" : "global", projectId, at);
  }

  setToolScope(
    id: string,
    scopeMode: ToolScopeMode,
    projectId?: string | null,
    at = Date.now(),
  ): ToolRegistryRecord {
    const existing = this.getTool(id);
    if (!["global", "project", "project_bound"].includes(scopeMode)) {
      throw new Error(`不支持的工具归属模式：${String(scopeMode)}`);
    }
    if (existing.sourceKind === "builtin" && scopeMode !== "global") {
      throw new Error("内置微工具始终为日常通用，不支持改为项目工具。");
    }
    let nextProjectId: string | null = null;
    if (scopeMode === "project") {
      const candidate = projectId !== undefined ? projectId : existing.projectId ?? null;
      if (!candidate || !candidate.trim()) {
        throw new Error("单项目专属工具必须指定所属项目。");
      }
      const cleanPid = assertId(candidate, "所属项目标识");
      if (!this.findProject(cleanPid)) {
        throw new Error(`找不到所属项目：${cleanPid}`);
      }
      nextProjectId = cleanPid;
    }
    this.db.prepare("UPDATE tool_registry SET scope_mode = ?, project_id = ?, updated_at = ? WHERE id = ?")
      .run(scopeMode, nextProjectId, at, existing.id);
    return this.getTool(existing.id);
  }

  setToolEnabled(id: string, enabled: boolean, at = Date.now()): ToolRegistryRecord {
    const existing = this.getTool(id);
    this.db.prepare("UPDATE tool_registry SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, at, existing.id);
    return this.getTool(existing.id);
  }

  setToolLauncherVisibility(id: string, showInLauncher: boolean, at = Date.now()): ToolRegistryRecord {
    const existing = this.getTool(id);
    this.db.prepare("UPDATE tool_registry SET show_in_launcher = ?, updated_at = ? WHERE id = ?")
      .run(showInLauncher ? 1 : 0, at, existing.id);
    return this.getTool(existing.id);
  }

  recordToolRun(
    idOrSlug: string,
    actor: "human" | "agent",
    error?: string | null,
    at = Date.now(),
  ): ToolRegistryRecord | undefined {
    const existing = this.findTool(idOrSlug);
    if (!existing) return undefined;
    const col = actor === "human" ? "human_run_count" : "agent_run_count";
    const boundedError = error ? boundText(String(error), 400) : null;
    this.db.prepare(`UPDATE tool_registry SET ${col} = ${col} + 1, last_error = ?, updated_at = ? WHERE id = ?`)
      .run(boundedError, at, existing.id);
    return this.getTool(existing.id);
  }

  deleteTool(id: string): { deleted: boolean } {
    const existing = this.findTool(id);
    if (!existing) return { deleted: false };
    if (existing.sourceKind === "builtin") {
      throw new Error("内置扩展不能在工具注册表中删除，请使用启停开关。");
    }
    this.db.prepare("DELETE FROM tool_registry WHERE id = ?").run(existing.id);
    return { deleted: true };
  }

  syncBuiltinTools(items: BuiltinToolSyncItem[], at = Date.now()): ToolRegistryRecord[] {
    const seen = new Set<string>();
    for (const item of items) {
      const id = String(item.id ?? "").trim();
      const title = String(item.title ?? "").trim();
      if (!id || !title) continue;
      seen.add(id);
      const existing = this.findTool(id);
      this.upsertTool({
        id,
        slug: id.toLowerCase(),
        title,
        description: item.description ?? existing?.description ?? "",
        sourceKind: "builtin",
        version: existing?.version ?? "1.0.0",
        hasCustomView: item.hasCustomView ?? existing?.hasCustomView ?? true,
        inputSchema: item.inputSchema ?? existing?.inputSchema ?? {},
        permissions: item.permissions ?? existing?.permissions ?? [],
        showInLauncher: existing?.showInLauncher ?? true,
        enabled: existing ? existing.enabled : (item.enabled ?? true),
      }, at);
    }
    if (seen.size > 0) {
      const currentBuiltins = this.listTools({ sourceKind: "builtin" });
      for (const tool of currentBuiltins) {
        if (!seen.has(tool.id)) {
          this.db.prepare("DELETE FROM tool_registry WHERE id = ? AND source_kind = 'builtin'").run(tool.id);
        }
      }
    }
    return this.listTools();
  }

  /* --------------------------------------------------------------------------
     Versioned Matter & Channel Documents (`matter_documents` & revisions)
     -------------------------------------------------------------------------- */

  listDocuments(filter: {
    orgId?: string;
    channelId?: string;
    rootTaskId?: string;
    kind?: MatterDocumentKind;
    status?: MatterDocumentStatus;
    limit?: number;
  } = {}): MatterDocument[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.orgId) {
      clauses.push("org_id = ?");
      params.push(filter.orgId);
    }
    if (filter.channelId && filter.rootTaskId) {
      clauses.push("(channel_id = ? OR root_task_id = ?)");
      params.push(filter.channelId, filter.rootTaskId);
    } else if (filter.channelId) {
      clauses.push("channel_id = ?");
      params.push(filter.channelId);
    } else if (filter.rootTaskId) {
      clauses.push("root_task_id = ?");
      params.push(filter.rootTaskId);
    }
    if (filter.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(filter.limit ?? 80, 200));
    const rows = this.db.prepare(
      `SELECT id, org_id, channel_id, root_task_id, doc_key, title, kind, format, content, status,
              author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
       FROM matter_documents ${where}
       ORDER BY (kind = 'plan') DESC, updated_at DESC LIMIT ?`,
    ).all(...params, cap) as unknown as MatterDocumentRow[];
    return rows.map(matterDocumentFromRow);
  }

  findDocument(id: string): MatterDocument | undefined {
    const row = this.db.prepare(
      `SELECT id, org_id, channel_id, root_task_id, doc_key, title, kind, format, content, status,
              author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
       FROM matter_documents WHERE id = ?`,
    ).get(id.trim()) as MatterDocumentRow | undefined;
    return row ? matterDocumentFromRow(row) : undefined;
  }

  getDocument(id: string): MatterDocument {
    const found = this.findDocument(id);
    if (!found) throw new Error(`找不到文档：${id}`);
    return found;
  }

  findDocumentByScopeKey(
    scope: { channelId?: string; rootTaskId?: string },
    docKey: string,
  ): MatterDocument | undefined {
    const scopeKey = scope.rootTaskId?.trim()
      ? `matter:${scope.rootTaskId.trim()}`
      : `channel:${scope.channelId?.trim() || DEFAULT_SECRETARY_CHANNEL_ID}`;
    const normalizedKey = docKey.trim().toLowerCase();
    const row = this.db.prepare(
      `SELECT id, org_id, channel_id, root_task_id, doc_key, title, kind, format, content, status,
              author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
       FROM matter_documents WHERE scope_key = ? AND doc_key = ?`,
    ).get(scopeKey, normalizedKey) as MatterDocumentRow | undefined;
    return row ? matterDocumentFromRow(row) : undefined;
  }

  private mirrorDocumentToOrgDir(doc: MatterDocument) {
    if (!doc.orgId) return;
    const org = this.findOrganization(doc.orgId);
    if (!org) return;
    const orgWorkspaceDir = this.ensureOrgWorkspaceDir(org);
    if (!orgWorkspaceDir) return;
    const ext = doc.format === "json" ? ".json" : doc.format === "text" ? ".txt" : ".md";
    const baseKey = doc.docKey.replace(/[^a-z0-9._-]/gi, "-").slice(0, 64) || "document";
    const hasExt = /\.[a-z0-9]{1,8}$/i.test(baseKey);
    const idShort = doc.id.replace(/^doc:/, "").slice(0, 8);
    const filename = hasExt ? `${idShort}-${baseKey}` : `${idShort}-${baseKey}${ext}`;
    try {
      writeFileSync(join(orgWorkspaceDir, "shared", "docs", filename), doc.content, { encoding: "utf8", mode: 0o600 });
    } catch { /* non-fatal mirror write */ }
  }

  upsertDocument(input: MatterDocumentInput, at = Date.now()): MatterDocument {
    const docKey = String(input.docKey ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 80);
    if (!docKey) throw new Error("文档标识（docKey）不能为空。");
    const title = boundText(String(input.title ?? docKey).trim() || docKey, 160);
    const kind: MatterDocumentKind = (["plan", "review", "spec", "doc"] as const).includes(input.kind as MatterDocumentKind)
      ? input.kind as MatterDocumentKind
      : (docKey === "plan" || docKey.startsWith("plan.") ? "plan"
        : docKey.includes("review") ? "review"
          : docKey.includes("spec") ? "spec" : "doc");
    const format: MatterDocumentFormat = (["markdown", "text", "json"] as const).includes(input.format as MatterDocumentFormat)
      ? input.format as MatterDocumentFormat : "markdown";
    const content = boundText(String(input.content ?? ""), 256 * 1024);
    const authorType: "user" | "agent" | "system" = input.authorType === "user" || input.authorType === "system"
      ? input.authorType : "agent";
    const authorAgentId = input.authorAgentId?.trim() || null;
    const channelId = input.channelId?.trim() || null;
    const rootTaskId = input.rootTaskId?.trim() || null;
    const sourceRunId = input.sourceRunId?.trim() || null;
    const scopeKey = rootTaskId
      ? `matter:${rootTaskId}`
      : `channel:${channelId || DEFAULT_SECRETARY_CHANNEL_ID}`;
    let resolvedOrgId: string | null = input.orgId ? assertId(input.orgId, "组织标识") : null;
    if (!resolvedOrgId && channelId) {
      const ch = this.db.prepare("SELECT org_id FROM channels WHERE id = ?").get(channelId) as { org_id: string | null } | undefined;
      if (ch?.org_id) resolvedOrgId = ch.org_id;
    }
    if (!resolvedOrgId && rootTaskId) {
      const t = this.db.prepare("SELECT org_id FROM background_tasks WHERE id = ?").get(rootTaskId) as { org_id: string | null } | undefined;
      if (t?.org_id) resolvedOrgId = t.org_id;
    }
    if (!resolvedOrgId && authorAgentId) {
      const a = this.db.prepare("SELECT org_id FROM agents WHERE id = ?").get(authorAgentId) as { org_id: string | null } | undefined;
      if (a?.org_id) resolvedOrgId = a.org_id;
    }

    const existing = (input.id ? this.findDocument(input.id) : undefined)
      ?? this.findDocumentByScopeKey({ channelId: channelId ?? undefined, rootTaskId: rootTaskId ?? undefined }, docKey);

    if (existing) {
      if (typeof input.baseRevision === "number" && input.baseRevision !== existing.currentRevision) {
        throw new Error(`文档「${existing.title}」已更新至 v${existing.currentRevision}（期望 v${input.baseRevision}），请重新读取后再保存。`);
      }
      const nextStatus: MatterDocumentStatus = normalizeDocumentStatusForKind(kind, input.status ?? existing.status);
      const contentChanged = content !== existing.content;
      const nextRevision = contentChanged ? existing.currentRevision + 1 : existing.currentRevision;
      this.db.prepare(`
        UPDATE matter_documents
        SET org_id = COALESCE(?, org_id),
            title = ?, kind = ?, format = ?, content = ?, status = ?,
            author_type = ?, author_agent_id = COALESCE(?, author_agent_id),
            source_run_id = COALESCE(?, source_run_id),
            current_revision = ?, updated_at = ?
        WHERE id = ?
      `).run(
        resolvedOrgId, title, kind, format, content, nextStatus,
        authorType, authorAgentId, sourceRunId,
        nextRevision, at, existing.id,
      );
      if (contentChanged) {
        this.db.prepare(`
          INSERT INTO matter_document_revisions
            (id, document_id, revision, content, summary, author_type, author_agent_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          `docrev:${randomUUID()}`,
          existing.id,
          nextRevision,
          content,
          boundText(String(input.summary ?? `更新至 v${nextRevision}`).trim(), 240),
          authorType,
          authorAgentId,
          at,
        );
      }
      const updated = this.getDocument(existing.id);
      this.mirrorDocumentToOrgDir(updated);
      return updated;
    }

    const id = input.id?.trim() || `doc:${randomUUID()}`;
    const initialStatus: MatterDocumentStatus = normalizeDocumentStatusForKind(
      kind,
      input.status ?? (kind === "plan" ? "proposed" : "draft"),
    );
    this.db.prepare(`
      INSERT INTO matter_documents (
        id, org_id, scope_key, channel_id, root_task_id, doc_key, title, kind, format, content,
        status, author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      id, resolvedOrgId, scopeKey, channelId, rootTaskId, docKey, title, kind, format, content,
      initialStatus, authorType, authorAgentId, sourceRunId, at, at,
    );
    this.db.prepare(`
      INSERT INTO matter_document_revisions
        (id, document_id, revision, content, summary, author_type, author_agent_id, created_at)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?)
    `).run(
      `docrev:${randomUUID()}`,
      id,
      content,
      boundText(String(input.summary ?? "初始版本").trim(), 240),
      authorType,
      authorAgentId,
      at,
    );
    const created = this.getDocument(id);
    this.mirrorDocumentToOrgDir(created);
    return created;
  }

  listDocumentRevisions(documentId: string, limit = 30): MatterDocumentRevision[] {
    const cap = Math.max(1, Math.min(limit, 100));
    const rows = this.db.prepare(
      `SELECT id, document_id, revision, content, summary, author_type, author_agent_id, created_at
       FROM matter_document_revisions
       WHERE document_id = ?
       ORDER BY revision DESC LIMIT ?`,
    ).all(documentId.trim(), cap) as unknown as MatterDocumentRevisionRow[];
    return rows.map((row) => ({
      id: row.id,
      documentId: row.document_id,
      revision: Number(row.revision),
      content: row.content,
      summary: row.summary,
      authorType: row.author_type,
      ...(row.author_agent_id ? { authorAgentId: row.author_agent_id } : {}),
      createdAt: row.created_at,
    }));
  }

  setDocumentStatus(
    documentId: string,
    status: MatterDocumentStatus,
    at = Date.now(),
  ): MatterDocument {
    if (!["draft", "proposed", "approved", "changes_requested", "archived"].includes(status)) {
      throw new Error("文档状态无效。");
    }
    const existing = this.getDocument(documentId);
    if (existing.kind !== "plan" && status !== "draft" && status !== "archived") {
      throw new Error("仅执行计划（Plan）支持审批状态流转。");
    }
    this.db.prepare("UPDATE matter_documents SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, at, existing.id);
    return this.getDocument(existing.id);
  }

  deleteDocument(documentId: string): { deleted: boolean } {
    const existing = this.findDocument(documentId);
    if (!existing) return { deleted: false };
    this.db.prepare("DELETE FROM matter_documents WHERE id = ?").run(existing.id);
    return { deleted: true };
  }

  dismissInboxItem(itemId: string, at = Date.now()): { dismissed: boolean } {
    const clean = itemId.trim();
    if (!clean || clean.length > 160) throw new Error("收件箱条目标识无效。");
    this.db.prepare("INSERT OR REPLACE INTO inbox_dismissals (item_id, dismissed_at) VALUES (?, ?)")
      .run(clean, at);
    return { dismissed: true };
  }

  listDismissedInboxIds(): Set<string> {
    const rows = this.db.prepare("SELECT item_id FROM inbox_dismissals").all() as unknown as { item_id: string }[];
    return new Set(rows.map((r) => r.item_id));
  }

  /* --------------------------------------------------------------------------
     Shared External MCP Server Catalog (`mcp_servers`)
     -------------------------------------------------------------------------- */

  listMcpServers(enabledOnly = false): McpServerRecord[] {
    const sql = enabledOnly
      ? "SELECT * FROM mcp_servers WHERE enabled = 1 ORDER BY name ASC, id ASC"
      : "SELECT * FROM mcp_servers ORDER BY name ASC, id ASC";
    const rows = this.db.prepare(sql).all() as unknown as McpServerRow[];
    return rows.map(mcpServerFromRow);
  }

  findMcpServer(id: string): McpServerRecord | undefined {
    const row = this.db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as McpServerRow | undefined;
    return row ? mcpServerFromRow(row) : undefined;
  }

  getMcpServer(id: string): McpServerRecord {
    const found = this.findMcpServer(id);
    if (!found) throw new Error("未找到指定的外部 MCP 服务。");
    return found;
  }

  upsertMcpServer(input: McpServerInput, at = Date.now()): McpServerRecord {
    const name = assertText(input.name, "MCP 服务名称", 80);
    const rawId = typeof input.id === "string" && input.id.trim()
      ? input.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
      : name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    const id = (rawId && rawId !== "keyline" && SAFE_MCP_SERVER_ID.test(rawId))
      ? rawId
      : `mcp-${randomUUID().slice(0, 8)}`;
    const transport: McpServerTransport = input.transport === "streamable_http" || input.transport === "sse"
      ? input.transport
      : "stdio";
    let command: string | null = null;
    let args: string[] = [];
    let url: string | null = null;
    if (transport === "stdio") {
      command = assertText(input.command, "MCP 启动命令", 512);
      args = Array.isArray(input.args)
        ? input.args.filter((v): v is string => typeof v === "string" && v.length <= 1_024 && !/[\u0000-\u001F\u007F]/.test(v)).slice(0, 32)
        : [];
    } else {
      const cleanUrl = assertText(input.url, "MCP 服务地址", 2_048);
      if (!/^https?:\/\/\S+$/i.test(cleanUrl)) throw new Error("MCP 服务地址必须以 http:// 或 https:// 开头。");
      url = cleanUrl;
    }
    const env = normalizeStringRecord(input.env, "MCP 环境变量") ?? {};
    const headers = normalizeStringRecord(input.headers, "MCP 请求头") ?? {};
    const envKeys = Object.keys(env);
    const enabled = typeof input.enabled === "boolean" ? Number(input.enabled) : 1;
    const requireApproval = typeof input.requireApprovalOnWrite === "boolean" ? Number(input.requireApprovalOnWrite) : 1;

    this.db.prepare(`INSERT INTO mcp_servers
      (id, name, transport, command, args_json, url, env_json, headers_json, env_keys_json, require_approval_on_write, enabled, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'configured', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        transport = excluded.transport,
        command = excluded.command,
        args_json = excluded.args_json,
        url = excluded.url,
        env_json = excluded.env_json,
        headers_json = excluded.headers_json,
        env_keys_json = excluded.env_keys_json,
        require_approval_on_write = excluded.require_approval_on_write,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at`)
      .run(
        id, name, transport, command, JSON.stringify(args), url,
        JSON.stringify(env), JSON.stringify(headers), JSON.stringify(envKeys),
        requireApproval, enabled, at, at,
      );
    return this.getMcpServer(id);
  }

  deleteMcpServer(id: string): { deleted: boolean } {
    const existing = this.findMcpServer(id);
    if (!existing) return { deleted: false };
    this.db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(existing.id);
    // Clean up references from agents' mcp_policy_json.serverIds
    const agents = this.listAgents(true);
    for (const agent of agents) {
      if (agent.mcpPolicy.serverIds?.includes(existing.id)) {
        const nextPolicy: AgentMcpPolicy = {
          ...agent.mcpPolicy,
          serverIds: agent.mcpPolicy.serverIds.filter((sid) => sid !== existing.id),
        };
        this.db.prepare("UPDATE agents SET mcp_policy_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(normalizeMcpPolicy(nextPolicy, Boolean(agent.isSecretary))), Date.now(), agent.id);
      }
    }
    return { deleted: true };
  }

  /**
   * Resolve all active external MCP servers bound to an agent by joining its shared
   * `mcpPolicy.serverIds` against `mcp_servers` (plus any inline `mcpPolicy.servers`).
   */
  resolveAgentMcpServers(agent: Pick<AgentProfile, "mcpPolicy">): AgentMcpServerConfig[] {
    const seen = new Set<string>();
    const out: AgentMcpServerConfig[] = [];
    for (const serverId of agent.mcpPolicy?.serverIds ?? []) {
      const rec = this.findMcpServer(serverId);
      if (!rec || !rec.enabled || seen.has(rec.id)) continue;
      seen.add(rec.id);
      if (rec.transport === "stdio" && rec.command) {
        out.push({
          id: rec.id,
          name: rec.name,
          transport: "stdio",
          command: rec.command,
          ...(rec.args.length > 0 ? { args: rec.args } : {}),
          ...(rec.env && Object.keys(rec.env).length > 0 ? { env: rec.env } : {}),
          enabled: true,
        });
      } else if ((rec.transport === "streamable_http" || rec.transport === "sse") && rec.url) {
        out.push({
          id: rec.id,
          name: rec.name,
          transport: "http",
          url: rec.url,
          ...(rec.headers && Object.keys(rec.headers).length > 0 ? { headers: rec.headers } : {}),
          enabled: true,
        });
      }
    }
    for (const inline of agent.mcpPolicy?.servers ?? []) {
      if (inline.enabled === false || !inline.id || seen.has(inline.id)) continue;
      seen.add(inline.id);
      out.push(inline);
    }
    return out;
  }

  /* --------------------------------------------------------------------------
     Usage Ledger & Monthly Budget Governance
     -------------------------------------------------------------------------- */

  recordUsageLedger(input: {
    runId?: string;
    rootTaskId?: string;
    agentId?: string;
    toolId?: string;
    providerId?: string;
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostUsd?: number;
    durationMs?: number;
  }, at = Date.now()): void {
    const id = randomUUID();
    const inputTokens = Math.max(0, Math.round(Number(input.inputTokens ?? 0) || 0));
    const outputTokens = Math.max(0, Math.round(Number(input.outputTokens ?? 0) || 0));
    const estimatedCostUsd = Math.max(0, Number(input.estimatedCostUsd ?? 0) || 0);
    const durationMs = Math.max(0, Math.round(Number(input.durationMs ?? 0) || 0));
    this.db.prepare(`INSERT INTO usage_ledger
      (id, run_id, root_task_id, agent_id, tool_id, provider_id, input_tokens, output_tokens, estimated_cost_usd, duration_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        input.runId ?? null,
        input.rootTaskId ?? null,
        input.agentId ?? null,
        input.toolId ?? null,
        input.providerId ?? null,
        inputTokens,
        outputTokens,
        estimatedCostUsd,
        durationMs,
        at,
      );
  }

  getMonthlyAgentSpend(agentId: string, now = Date.now()): {
    agentId: string;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    runCount: number;
  } {
    const d = new Date(now);
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const row = this.db.prepare(`SELECT
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS estimatedCostUsd,
      COUNT(*) AS runCount
      FROM usage_ledger WHERE agent_id = ? AND created_at >= ?`)
      .get(agentId, monthStart) as {
        inputTokens: number; outputTokens: number; estimatedCostUsd: number; runCount: number;
      } | undefined;
    return {
      agentId,
      inputTokens: Number(row?.inputTokens ?? 0),
      outputTokens: Number(row?.outputTokens ?? 0),
      estimatedCostUsd: Number(row?.estimatedCostUsd ?? 0),
      runCount: Number(row?.runCount ?? 0),
    };
  }

  listMonthlySpendByAgent(now = Date.now()): Record<string, {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    runCount: number;
  }> {
    const d = new Date(now);
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const rows = this.db.prepare(`SELECT agent_id AS agentId,
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS estimatedCostUsd,
      COUNT(*) AS runCount
      FROM usage_ledger WHERE agent_id IS NOT NULL AND created_at >= ?
      GROUP BY agent_id`).all(monthStart) as {
      agentId: string; inputTokens: number; outputTokens: number; estimatedCostUsd: number; runCount: number;
    }[];
    const out: Record<string, { inputTokens: number; outputTokens: number; estimatedCostUsd: number; runCount: number }> = {};
    for (const row of rows) {
      out[row.agentId] = {
        inputTokens: Number(row.inputTokens ?? 0),
        outputTokens: Number(row.outputTokens ?? 0),
        estimatedCostUsd: Number(row.estimatedCostUsd ?? 0),
        runCount: Number(row.runCount ?? 0),
      };
    }
    return out;
  }

  listUsageSummaryByProvider(now = Date.now()): Record<string, {
    providerId: string;
    todayRuns: number;
    todayInputTokens: number;
    todayOutputTokens: number;
    todayEstimatedCostUsd: number;
    monthRuns: number;
    monthInputTokens: number;
    monthOutputTokens: number;
    monthEstimatedCostUsd: number;
    lastUsedAt?: number;
  }> {
    const d = new Date(now);
    const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const rows = this.db.prepare(`SELECT
      provider_id AS providerId,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS todayRuns,
      COALESCE(SUM(CASE WHEN created_at >= ? THEN input_tokens ELSE 0 END), 0) AS todayInputTokens,
      COALESCE(SUM(CASE WHEN created_at >= ? THEN output_tokens ELSE 0 END), 0) AS todayOutputTokens,
      COALESCE(SUM(CASE WHEN created_at >= ? THEN estimated_cost_usd ELSE 0 END), 0) AS todayEstimatedCostUsd,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS monthRuns,
      COALESCE(SUM(CASE WHEN created_at >= ? THEN input_tokens ELSE 0 END), 0) AS monthInputTokens,
      COALESCE(SUM(CASE WHEN created_at >= ? THEN output_tokens ELSE 0 END), 0) AS monthOutputTokens,
      COALESCE(SUM(CASE WHEN created_at >= ? THEN estimated_cost_usd ELSE 0 END), 0) AS monthEstimatedCostUsd,
      MAX(created_at) AS lastUsedAt
      FROM usage_ledger
      WHERE provider_id IS NOT NULL AND TRIM(provider_id) != ''
      GROUP BY provider_id`).all(
      todayStart,
      todayStart,
      todayStart,
      todayStart,
      monthStart,
      monthStart,
      monthStart,
      monthStart,
    ) as {
      providerId: string;
      todayRuns: number;
      todayInputTokens: number;
      todayOutputTokens: number;
      todayEstimatedCostUsd: number;
      monthRuns: number;
      monthInputTokens: number;
      monthOutputTokens: number;
      monthEstimatedCostUsd: number;
      lastUsedAt: number | null;
    }[];
    const out: Record<string, {
      providerId: string;
      todayRuns: number;
      todayInputTokens: number;
      todayOutputTokens: number;
      todayEstimatedCostUsd: number;
      monthRuns: number;
      monthInputTokens: number;
      monthOutputTokens: number;
      monthEstimatedCostUsd: number;
      lastUsedAt?: number;
    }> = {};
    for (const row of rows) {
      out[row.providerId] = {
        providerId: row.providerId,
        todayRuns: Number(row.todayRuns ?? 0),
        todayInputTokens: Number(row.todayInputTokens ?? 0),
        todayOutputTokens: Number(row.todayOutputTokens ?? 0),
        todayEstimatedCostUsd: Number(row.todayEstimatedCostUsd ?? 0),
        monthRuns: Number(row.monthRuns ?? 0),
        monthInputTokens: Number(row.monthInputTokens ?? 0),
        monthOutputTokens: Number(row.monthOutputTokens ?? 0),
        monthEstimatedCostUsd: Number(row.monthEstimatedCostUsd ?? 0),
        ...(typeof row.lastUsedAt === "number" && row.lastUsedAt > 0 ? { lastUsedAt: row.lastUsedAt } : {}),
      };
    }
    return out;
  }

  getUsageAnalytics(days = 30, now = Date.now()): {
    days: number;
    since: number;
    totals: {
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
      totalDurationMs: number;
      zeroTokenToolRuns: number;
    };
    byDay: {
      date: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    }[];
    byProvider: {
      providerId: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
      totalDurationMs: number;
    }[];
    byAgent: {
      agentId: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
      totalDurationMs: number;
    }[];
    byProject: {
      projectId: string;
      runs: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    }[];
  } {
    const clampedDays = Math.max(1, Math.min(365, Math.round(days) || 30));
    const since = now - clampedDays * 24 * 60 * 60 * 1000;

    const totalRow = this.db.prepare(`SELECT
      COUNT(*) AS runs,
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS estimatedCostUsd,
      COALESCE(SUM(duration_ms), 0) AS totalDurationMs
      FROM usage_ledger WHERE created_at >= ?`).get(since) as {
      runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number; totalDurationMs: number;
    } | undefined;

    let zeroTokenToolRuns = 0;
    try {
      const toolRow = this.db.prepare(`SELECT COALESCE(SUM(run_count), 0) AS cnt FROM tool_registry`)
        .get() as { cnt: number } | undefined;
      zeroTokenToolRuns = Number(toolRow?.cnt ?? 0);
    } catch {
      zeroTokenToolRuns = 0;
    }

    const dayRows = this.db.prepare(`SELECT
      strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime') AS date,
      COUNT(*) AS runs,
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS estimatedCostUsd
      FROM usage_ledger
      WHERE created_at >= ?
      GROUP BY date
      ORDER BY date ASC`).all(since) as {
      date: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number;
    }[];

    const providerRows = this.db.prepare(`SELECT
      provider_id AS providerId,
      COUNT(*) AS runs,
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS estimatedCostUsd,
      COALESCE(SUM(duration_ms), 0) AS totalDurationMs
      FROM usage_ledger
      WHERE created_at >= ? AND provider_id IS NOT NULL AND TRIM(provider_id) != ''
      GROUP BY provider_id
      ORDER BY estimatedCostUsd DESC, (inputTokens + outputTokens) DESC, runs DESC`).all(since) as {
      providerId: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number; totalDurationMs: number;
    }[];

    const agentRows = this.db.prepare(`SELECT
      agent_id AS agentId,
      COUNT(*) AS runs,
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS estimatedCostUsd,
      COALESCE(SUM(duration_ms), 0) AS totalDurationMs
      FROM usage_ledger
      WHERE created_at >= ? AND agent_id IS NOT NULL AND TRIM(agent_id) != ''
      GROUP BY agent_id
      ORDER BY estimatedCostUsd DESC, (inputTokens + outputTokens) DESC, runs DESC`).all(since) as {
      agentId: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number; totalDurationMs: number;
    }[];

    let projectRows: {
      projectId: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number;
    }[] = [];
    try {
      projectRows = this.db.prepare(`SELECT
        COALESCE(bt.project_id, '__unassigned__') AS projectId,
        COUNT(*) AS runs,
        COALESCE(SUM(u.input_tokens), 0) AS inputTokens,
        COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
        COALESCE(SUM(u.estimated_cost_usd), 0) AS estimatedCostUsd
        FROM usage_ledger u
        LEFT JOIN background_tasks bt ON bt.id = u.root_task_id
        WHERE u.created_at >= ?
        GROUP BY projectId
        ORDER BY estimatedCostUsd DESC, (inputTokens + outputTokens) DESC, runs DESC`).all(since) as typeof projectRows;
    } catch {
      projectRows = [];
    }

    return {
      days: clampedDays,
      since,
      totals: {
        runs: Number(totalRow?.runs ?? 0),
        inputTokens: Number(totalRow?.inputTokens ?? 0),
        outputTokens: Number(totalRow?.outputTokens ?? 0),
        estimatedCostUsd: Number(totalRow?.estimatedCostUsd ?? 0),
        totalDurationMs: Number(totalRow?.totalDurationMs ?? 0),
        zeroTokenToolRuns,
      },
      byDay: dayRows.map((r) => ({
        date: String(r.date),
        runs: Number(r.runs ?? 0),
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
        estimatedCostUsd: Number(r.estimatedCostUsd ?? 0),
      })),
      byProvider: providerRows.map((r) => ({
        providerId: String(r.providerId),
        runs: Number(r.runs ?? 0),
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
        estimatedCostUsd: Number(r.estimatedCostUsd ?? 0),
        totalDurationMs: Number(r.totalDurationMs ?? 0),
      })),
      byAgent: agentRows.map((r) => ({
        agentId: String(r.agentId),
        runs: Number(r.runs ?? 0),
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
        estimatedCostUsd: Number(r.estimatedCostUsd ?? 0),
        totalDurationMs: Number(r.totalDurationMs ?? 0),
      })),
      byProject: projectRows.map((r) => ({
        projectId: String(r.projectId),
        runs: Number(r.runs ?? 0),
        inputTokens: Number(r.inputTokens ?? 0),
        outputTokens: Number(r.outputTokens ?? 0),
        estimatedCostUsd: Number(r.estimatedCostUsd ?? 0),
      })),
    };
  }

  getWorkspaceSettingJson<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    if (!row?.value_json) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setWorkspaceSettingJson(key: string, value: unknown, at = Date.now()): void {
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(value), at);
  }
}

interface McpServerRow {
  id: string;
  name: string;
  transport: McpServerTransport;
  command: string | null;
  args_json: string;
  url: string | null;
  env_json?: string;
  headers_json?: string;
  env_keys_json: string;
  require_approval_on_write: number;
  enabled: number;
  status: string;
  last_synced_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

function mcpServerFromRow(row: McpServerRow): McpServerRecord {
  const env = normalizeStringRecord(parseJson<unknown>(row.env_json ?? "{}", {}), "MCP 环境变量");
  const headers = normalizeStringRecord(parseJson<unknown>(row.headers_json ?? "{}", {}), "MCP 请求头");
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    ...(row.command ? { command: row.command } : {}),
    args: safeJsonStringArray(row.args_json),
    ...(row.url ? { url: row.url } : {}),
    ...(env ? { env } : {}),
    ...(headers ? { headers } : {}),
    envKeys: safeJsonStringArray(row.env_keys_json),
    requireApprovalOnWrite: row.require_approval_on_write !== 0,
    enabled: row.enabled !== 0,
    status: row.status,
    ...(row.last_synced_at !== null ? { lastSyncedAt: row.last_synced_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface QuickActionRow {
  id: string;
  project_id?: string | null;
  title: string;
  description: string;
  kind: QuickActionKind;
  slash_slug?: string | null;
  default_mode?: QuickActionRunMode | null;
  agent_id: string | null;
  channel_id: string | null;
  prompt_template: string | null;
  auto_send: number;
  extension_id: string | null;
  open_in_window: number;
  transform: QuickActionTransform | null;
  show_in_launcher: number;
  show_in_context: number;
  accepts_input: QuickActionAcceptsInput;
  accept_extensions_json?: string | null;
  match_apps_json?: string | null;
  match_url_patterns_json?: string | null;
  pinned: number;
  sort_order: number;
  is_builtin: number;
  created_at: number;
  updated_at: number;
}

function quickActionFromRow(row: QuickActionRow): QuickAction {
  const acceptExtensions = normalizeQuickActionExtensions(parseJson<unknown>(row.accept_extensions_json ?? "[]", []));
  const matchApps = normalizeMatchRulesList(parseJson<unknown>(row.match_apps_json ?? "[]", []), 80, 24);
  const matchUrlPatterns = normalizeMatchRulesList(parseJson<unknown>(row.match_url_patterns_json ?? "[]", []), 200, 24);
  return {
    id: row.id,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    title: row.title,
    description: row.description,
    kind: row.kind,
    ...(row.slash_slug ? { slashSlug: row.slash_slug } : {}),
    defaultMode: row.default_mode === "task" ? "task" : "chat",
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.channel_id ? { channelId: row.channel_id } : {}),
    ...(row.prompt_template ? { promptTemplate: row.prompt_template } : {}),
    autoSend: row.auto_send !== 0,
    ...(row.extension_id ? { extensionId: row.extension_id } : {}),
    openInWindow: row.open_in_window !== 0,
    ...(row.transform ? { transform: row.transform } : {}),
    showInLauncher: row.show_in_launcher !== 0,
    showInContext: row.show_in_context !== 0,
    acceptsInput: row.accepts_input,
    ...(acceptExtensions.length > 0 ? { acceptExtensions } : {}),
    ...(matchApps.length > 0 ? { matchApps } : {}),
    ...(matchUrlPatterns.length > 0 ? { matchUrlPatterns } : {}),
    pinned: row.pinned !== 0,
    sortOrder: row.sort_order,
    isBuiltin: row.is_builtin !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ToolRegistryRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  source_kind: ToolSourceKind;
  version: string;
  scope_mode?: string | null;
  project_id?: string | null;
  author_agent_id: string | null;
  source_ref: string | null;
  package_dir: string | null;
  has_custom_view: number;
  input_schema_json: string;
  output_schema_json: string;
  permissions_json: string;
  context_rules_json: string | null;
  show_in_launcher: number;
  enabled: number;
  human_run_count: number;
  agent_run_count: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

function safeJsonRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function safeJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toolRegistryFromRow(row: ToolRegistryRow): ToolRegistryRecord {
  let contextRules: AgentContextRules | undefined;
  if (row.context_rules_json) {
    try {
      contextRules = normalizeContextRules(JSON.parse(row.context_rules_json));
    } catch { /* ignore */ }
  }
  const scopeMode: ToolScopeMode = row.source_kind === "builtin"
    ? "global"
    : row.scope_mode === "project_bound"
      ? "project_bound"
      : row.project_id
        ? "project"
        : "global";
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    sourceKind: row.source_kind,
    version: row.version,
    scopeMode,
    ...(scopeMode === "project" && row.project_id ? { projectId: row.project_id } : {}),
    ...(row.author_agent_id ? { authorAgentId: row.author_agent_id } : {}),
    ...(row.source_ref ? { sourceRef: row.source_ref } : {}),
    ...(row.package_dir ? { packageDir: row.package_dir } : {}),
    hasCustomView: row.has_custom_view !== 0,
    inputSchema: safeJsonRecord(row.input_schema_json),
    outputSchema: safeJsonRecord(row.output_schema_json),
    permissions: safeJsonStringArray(row.permissions_json),
    ...(contextRules ? { contextRules } : {}),
    showInLauncher: row.show_in_launcher !== 0,
    enabled: row.enabled !== 0,
    humanRunCount: Number(row.human_run_count ?? 0),
    agentRunCount: Number(row.agent_run_count ?? 0),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface MatterDocumentRow {
  id: string;
  org_id?: string | null;
  channel_id: string | null;
  root_task_id: string | null;
  doc_key: string;
  title: string;
  kind: MatterDocumentKind;
  format: MatterDocumentFormat;
  content: string;
  status: MatterDocumentStatus;
  author_type: "user" | "agent" | "system";
  author_agent_id: string | null;
  source_run_id: string | null;
  current_revision: number;
  created_at: number;
  updated_at: number;
}

interface MatterDocumentRevisionRow {
  id: string;
  document_id: string;
  revision: number;
  content: string;
  summary: string;
  author_type: "user" | "agent" | "system";
  author_agent_id: string | null;
  created_at: number;
}

function normalizeDocumentStatusForKind(
  kind: MatterDocumentKind,
  status: MatterDocumentStatus,
): MatterDocumentStatus {
  if (kind === "plan") return status;
  return status === "archived" ? "archived" : "draft";
}

function matterDocumentFromRow(row: MatterDocumentRow): MatterDocument {
  return {
    id: row.id,
    ...(row.org_id ? { orgId: row.org_id } : {}),
    ...(row.channel_id ? { channelId: row.channel_id } : {}),
    ...(row.root_task_id ? { rootTaskId: row.root_task_id } : {}),
    docKey: row.doc_key,
    title: row.title,
    kind: row.kind,
    format: row.format,
    content: row.content,
    status: normalizeDocumentStatusForKind(row.kind, row.status),
    authorType: row.author_type,
    ...(row.author_agent_id ? { authorAgentId: row.author_agent_id } : {}),
    ...(row.source_run_id ? { sourceRunId: row.source_run_id } : {}),
    currentRevision: Number(row.current_revision ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
