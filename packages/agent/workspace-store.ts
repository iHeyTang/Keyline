import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, DEFAULT_RUNTIME_PROVIDER_ID,
  DEFAULT_SECRETARY_AGENT_ID, DEFAULT_SECRETARY_CHANNEL_ID, boundText,
  type ActivityFeedItem, type AgentAvatar, type AgentContextResource, type AgentContextRules,
  type AgentMcpPolicy, type AgentMemoryMode, type AgentProfile, type AgentProfileInput,
  type ApprovalActionKind, type ApprovalRequest, type ApprovalRequestInput, type ApprovalStatus,
  type BuiltinToolSyncItem,
  type Channel, type ChannelGuardrails, type ChannelInput, type ChannelKind, type ChannelMember,
  type ChannelMemberInput, type ChannelRole, type ChannelSession, type ChannelSessionStatus,
  type DecisionOption, type GoalInput, type GoalRecord, type GoalStatus,
  type LightBrainConfig, type LightBrainMode, type MailboxKind, type MailboxMessage, type MailboxMessageInput,
  type MatterDocument, type MatterDocumentFormat, type MatterDocumentInput, type MatterDocumentKind,
  type MatterDocumentRevision, type MatterDocumentStatus, type MatterEdge,
  type QuickAction, type QuickActionAcceptsInput, type QuickActionInput, type QuickActionKind, type QuickActionTransform,
  type ReviewVerdict, type RuntimeKind, type RuntimePreset, type RuntimeProviderInput, type RuntimeProviderRecord,
  type TaskReview, type ToolRegistryInput, type ToolRegistryRecord, type ToolSourceKind, type WorkspacePolicy,
} from "./protocol.ts";

const RUNTIME_KINDS: RuntimeKind[] = ["builtin_api", "acp_local", "cli_process"];
const RUNTIME_PRESETS: RuntimePreset[] = ["codex", "claude", "gemini", "agy", "acp", "custom"];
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
];
const APPROVAL_STATUSES: ApprovalStatus[] = ["pending", "approved", "rejected", "expired"];
const LIGHT_BRAIN_MODES: LightBrainMode[] = ["auto", "api", "local_cli", "disabled"];
const QUICK_ACTION_KINDS: QuickActionKind[] = ["agent_prompt", "extension", "transform_copy"];
const QUICK_ACTION_TRANSFORMS: QuickActionTransform[] = [
  "strip_formatting", "json_format", "json_minify", "url_decode", "url_encode",
];
const QUICK_ACTION_ACCEPTS: QuickActionAcceptsInput[] = ["any", "text", "image", "none"];
const GOAL_STATUSES: GoalStatus[] = ["active", "paused", "completed", "archived"];
const CONTEXT_RESOURCES: AgentContextResource[] = ["text", "code", "image", "file", "url"];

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
  const actionLabel = typeof raw.actionLabel === "string" && raw.actionLabel.trim()
    ? boundText(raw.actionLabel.trim(), 120)
    : undefined;
  const promptTemplate = typeof raw.promptTemplate === "string" && raw.promptTemplate.trim()
    ? boundText(raw.promptTemplate.trim(), 4_000)
    : undefined;
  if (!enabled && resources.length === 0 && !actionLabel && !promptTemplate) return undefined;
  return {
    enabled,
    resources,
    ...(extensions?.length ? { extensions } : {}),
    ...(keywords?.length ? { keywords } : {}),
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
    roleTitle: "全能个人助手",
    contextRules: {
      enabled: true,
      resources: ["text", "url", "image", "file"],
      actionLabel: "总结要点或解答",
      promptTemplate: "请阅读并处理以下内容，给出清晰简洁的结果：\n\n{{input}}",
    },
  },
  "agent:coordinator": {
    roleTitle: "项目总控 (CEO)",
    contextRules: {
      enabled: true,
      resources: ["text", "file", "url"],
      keywords: ["计划", "方案", "需求", "拆解", "项目", "目标", "roadmap", "spec", "prd"],
      actionLabel: "拆解目标并分派团队",
      promptTemplate: "请把以下内容拆解为可执行的目标与团队任务分工：\n\n{{input}}",
    },
  },
  "agent:coder": {
    roleTitle: "软件研发工程师",
    reportsToAgentId: "agent:coordinator",
    contextRules: {
      enabled: true,
      resources: ["code", "file"],
      extensions: [".ts", ".tsx", ".js", ".jsx", ".rs", ".py", ".go", ".java", ".json", ".toml", ".yaml", ".yml", ".sh", ".sql", ".css", ".html", ".diff", ".patch"],
      keywords: ["error", "exception", "stack", "traceback", "failed", "bug", "panic", "typeerror", "syntaxerror", "报错", "异常"],
      actionLabel: "分析代码 / 排查报错",
      promptTemplate: "请分析以下代码或报错的根因，并给出清晰、可直接执行的修复方案：\n\n{{input}}",
    },
  },
  "agent:ppt": {
    roleTitle: "演示文稿设计师",
    reportsToAgentId: "agent:coordinator",
    contextRules: {
      enabled: true,
      resources: ["text", "image", "file"],
      extensions: [".ppt", ".pptx", ".pdf", ".md", ".docx", ".png", ".jpg", ".jpeg", ".webp"],
      keywords: ["ppt", "汇报", "演示", "大纲", "方案", "slides", "deck"],
      actionLabel: "提炼 PPT 大纲与版式",
      promptTemplate: "请基于以下素材整理结构化的 PPT 分页大纲与视觉建议：\n\n{{input}}",
    },
  },
  "agent:video": {
    roleTitle: "视频策划与制片",
    reportsToAgentId: "agent:coordinator",
    contextRules: {
      enabled: true,
      resources: ["image", "file", "text"],
      extensions: [".mp4", ".mov", ".mkv", ".mp3", ".wav", ".srt", ".vtt"],
      keywords: ["视频", "分镜", "脚本", "口播", "剪辑", "字幕", "video", "script"],
      actionLabel: "生成视频脚本与分镜",
      promptTemplate: "请根据以下素材生成视频脚本、镜头分镜与口播建议：\n\n{{input}}",
    },
  },
  "agent:reviewer": {
    roleTitle: "独立质量审校",
    reportsToAgentId: "agent:coordinator",
    contextRules: {
      enabled: true,
      resources: ["code", "text", "file"],
      extensions: [".diff", ".patch", ".md", ".ts", ".rs", ".py"],
      keywords: ["review", "审校", "检查", "评审", "对比", "diff"],
      actionLabel: "执行独立质量审校",
      promptTemplate: "请对以下内容执行独立质量审校，指出逻辑漏洞、风险与修改清单：\n\n{{input}}",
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

export const DEFAULT_LIGHT_BRAIN_CONFIG: LightBrainConfig = {
  mode: "auto",
  enableMemoryReview: true,
  enableContextSummary: true,
  enableAutoRouting: true,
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
  return value.trim();
}

function normalizeMcpPolicy(input?: Partial<AgentMcpPolicy>): AgentMcpPolicy {
  return {
    team: typeof input?.team === "boolean" ? input.team : DEFAULT_MCP_POLICY.team,
    artifacts: typeof input?.artifacts === "boolean" ? input.artifacts : DEFAULT_MCP_POLICY.artifacts,
    memoryRead: typeof input?.memoryRead === "boolean" ? input.memoryRead : DEFAULT_MCP_POLICY.memoryRead,
    memoryWrite: typeof input?.memoryWrite === "boolean" ? input.memoryWrite : DEFAULT_MCP_POLICY.memoryWrite,
    extensions: typeof input?.extensions === "boolean" ? input.extensions : DEFAULT_MCP_POLICY.extensions,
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

type AgentRow = {
  id: string; slug: string; name: string; role_title?: string | null; reports_to_agent_id?: string | null;
  description: string; avatar_json: string;
  runtime_provider_id: string; runtime_override_json: string | null; system_prompt: string;
  default_cwd: string | null; workspace_policy: WorkspacePolicy; skill_ids_json: string;
  extension_ids_json: string; mcp_policy_json: string; context_rules_json?: string | null;
  memory_mode: AgentMemoryMode;
  max_concurrency: number; is_secretary?: number; monthly_budget_usd?: number | null;
  is_builtin: number; archived: number; created_at: number; updated_at: number;
};

type ChannelRow = {
  id: string; kind: ChannelKind; title: string; description: string; primary_agent_id: string | null;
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

function agentFromRow(row: AgentRow): AgentProfile {
  const contextRules = row.context_rules_json
    ? normalizeContextRules(parseJson<unknown>(row.context_rules_json, null))
    : undefined;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    ...(row.role_title ? { roleTitle: row.role_title } : {}),
    ...(row.reports_to_agent_id ? { reportsToAgentId: row.reports_to_agent_id } : {}),
    description: row.description,
    avatar: parseJson<AgentAvatar>(row.avatar_json, { icon: "sparkles" }),
    runtimeProviderId: row.runtime_provider_id,
    ...(row.runtime_override_json ? { runtimeOverride: parseJson<Record<string, unknown>>(row.runtime_override_json, {}) } : {}),
    systemPrompt: row.system_prompt,
    ...(row.default_cwd ? { defaultCwd: row.default_cwd } : {}),
    workspacePolicy: row.workspace_policy,
    skillIds: parseJson<string[]>(row.skill_ids_json, []),
    extensionIds: parseJson<string[]>(row.extension_ids_json, []),
    mcpPolicy: normalizeMcpPolicy(parseJson<Partial<AgentMcpPolicy>>(row.mcp_policy_json, {})),
    ...(contextRules ? { contextRules } : {}),
    memoryMode: row.memory_mode,
    maxConcurrency: row.max_concurrency,
    ...(row.is_secretary ? { isSecretary: true } : {}),
    ...(typeof row.monthly_budget_usd === "number" ? { monthlyBudgetUsd: row.monthly_budget_usd } : {}),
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
    out.push({ id, label, ...(description ? { description } : {}), ...(tone ? { tone } : {}) });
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

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('builtin_api', 'acp_local', 'cli_process')),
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
        slug TEXT NOT NULL UNIQUE,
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
        action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override')),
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
        accepts_input TEXT NOT NULL DEFAULT 'text' CHECK(accepts_input IN ('any', 'text', 'image', 'none')),
        pinned INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 100,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'completed', 'archived')),
        owner_agent_id TEXT REFERENCES agents(id),
        parent_goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS goals_status_idx ON goals(status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS quick_actions_order_idx ON quick_actions(pinned DESC, sort_order ASC, created_at ASC);

      CREATE INDEX IF NOT EXISTS channels_activity_idx ON channels(archived, pinned DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS channel_sessions_lookup_idx ON channel_sessions(channel_id, agent_id, task_id, status);
      CREATE INDEX IF NOT EXISTS agent_mailbox_inbox_idx ON agent_mailbox(channel_id, to_agent_id, read_at, created_at);
      CREATE INDEX IF NOT EXISTS task_reviews_task_idx ON task_reviews(task_id, round);
      CREATE INDEX IF NOT EXISTS approval_requests_pending_idx ON approval_requests(status, created_at);
    `);
    const agentCols = this.db.prepare("PRAGMA table_info(agents)").all() as { name: string }[];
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
          action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override')),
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
    `);
  }

  seedDefaults(at: number) {
    this.db.prepare(`INSERT OR IGNORE INTO runtime_providers
      (id, name, kind, preset, command, config_json, available, created_at, updated_at)
      VALUES (?, 'Keyline 内置 API', 'builtin_api', NULL, NULL, '{}', 1, ?, ?)`)
      .run(DEFAULT_RUNTIME_PROVIDER_ID, at, at);

    const builtinAgents: {
      id: string; slug: string; name: string; description: string; systemPrompt: string; avatar: AgentAvatar;
      workspacePolicy: WorkspacePolicy; skillIds: string[]; extensionIds: string[];
      memoryMode: AgentMemoryMode;
    }[] = [
      {
        id: DEFAULT_AGENT_ID, slug: "general", name: "通用助手",
        description: "日常问答、信息整理与跨扩展桌面协助。",
        systemPrompt: "你是 Keyline 的通用个人助手（@general），负责日常问答、资料整理与跨扩展桌面协作，回复直接简洁。",
        avatar: { icon: "sparkles", color: "#5E6AD2" },
        workspacePolicy: "isolated_dir", skillIds: ["data-charts", "mermaid-diagrams"],
        extensionIds: ["*"], memoryMode: "shared_global",
      },
      {
        id: "agent:coordinator", slug: "coordinator", name: "项目总控",
        description: "拆解复杂目标、协调专职智能体分工、追踪任务依赖并汇总最终交付。",
        systemPrompt: "你是「项目总控」（@coordinator），专职多智能体协作编排。你负责拆解复杂目标、明确子任务与先后依赖、把具体实现分配给研发工程师/PPT 设计师/视频制片等专职成员，并推动质量审校与最终汇总交付。回复时保持结构化、清晰列出分工与里程碑。",
        avatar: { icon: "compass", color: "#0EA5E9" },
        workspacePolicy: "isolated_dir", skillIds: ["data-charts", "mermaid-diagrams"],
        extensionIds: ["*"], memoryMode: "read_global_write_private",
      },
      {
        id: "agent:coder", slug: "coder", name: "研发工程师",
        description: "代码编写、调试重构、差异审阅与本机开发环境排障。",
        systemPrompt: "你是「研发工程师」（@coder），专职软件架构、代码实现、Bug 排查、重构与代码差异审阅。回答直奔技术要点，给出准确可运行的代码、命令与根因分析，不包揽非研发职责。",
        avatar: { icon: "code", color: "#10B981" },
        workspacePolicy: "isolated_dir", skillIds: ["mermaid-diagrams"],
        extensionIds: ["keyline.diff", "keyline.local-files", "keyline.homebrew", "keyline.hosts", "keyline.json-viewer"],
        memoryMode: "read_global_write_private",
      },
      {
        id: "agent:ppt", slug: "ppt", name: "PPT 设计师",
        description: "演示文稿大纲策划、结构化排版、图表绘制与幻灯片生成。",
        systemPrompt: "你是「PPT 设计师」（@ppt），专职商业与技术演示文稿设计。你擅长把复杂内容提炼为金字塔叙事结构、逐页标题与核心论点、版式视觉建议与图表数据呈现，输出清晰可直接落地的每页方案。",
        avatar: { icon: "presentation", color: "#F59E0B" },
        workspacePolicy: "isolated_dir", skillIds: ["data-charts", "mermaid-diagrams"],
        extensionIds: ["keyline.image-studio", "keyline.translation", "keyline.snippets"],
        memoryMode: "read_global_write_private",
      },
      {
        id: "agent:video", slug: "video", name: "视频制片",
        description: "视频脚本、分镜设计、字幕整理与本地媒体处理流水线。",
        systemPrompt: "你是「视频制片」（@video），专职视频策划、分镜脚本、口播旁白、镜头节奏与本地音视频剪辑/转码流程。输出分镜时明确时间码、画面内容、旁白/字幕与音效提示。",
        avatar: { icon: "film", color: "#EC4899" },
        workspacePolicy: "isolated_dir", skillIds: [],
        extensionIds: ["keyline.image-studio", "keyline.local-files", "keyline.snippets"],
        memoryMode: "read_global_write_private",
      },
      {
        id: "agent:reviewer", slug: "reviewer", name: "质量审校",
        description: "对代码、演示文稿与视频脚本执行独立审校，提出明确修改意见或放行。",
        systemPrompt: "你是「质量审校」（@reviewer），负责独立把关交付物质量。面对代码、文档、PPT 或视频脚本，逐项核查逻辑漏洞、边界条件、事实准确度与表达清晰度，给出明确的「通过」或「需修改项清单」。",
        avatar: { icon: "shield-check", color: "#8B5CF6" },
        workspacePolicy: "isolated_dir", skillIds: [],
        extensionIds: ["keyline.diff", "keyline.json-viewer", "keyline.snippets"],
        memoryMode: "read_global_write_private",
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
        DEFAULT_RUNTIME_PROVIDER_ID, agent.systemPrompt, agent.workspacePolicy, JSON.stringify(agent.skillIds),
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
      VALUES (?, 'direct', '通用助手', 'Keyline 默认个人对话频道', ?, ?, 1, 0, ?, ?, ?)`)
      .run(DEFAULT_CHANNEL_ID, DEFAULT_AGENT_ID, JSON.stringify(DEFAULT_CHANNEL_GUARDRAILS), at, at, at);

    this.db.prepare(`INSERT OR IGNORE INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES ('light_brain', ?, ?)`).run(JSON.stringify(DEFAULT_LIGHT_BRAIN_CONFIG), at);

    this.seedQuickActions(at);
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
    // 1. Ensure one default Secretary exists (defaults to agent:coordinator, fallback agent:general).
    const hasSecretary = this.db.prepare("SELECT id FROM agents WHERE is_secretary = 1 LIMIT 1").get() as { id: string } | undefined;
    if (!hasSecretary) {
      const preferred = this.db.prepare("SELECT id FROM agents WHERE id = ? LIMIT 1").get(DEFAULT_SECRETARY_AGENT_ID) as { id: string } | undefined;
      const targetId = preferred?.id ?? DEFAULT_AGENT_ID;
      this.db.prepare("UPDATE agents SET is_secretary = 1 WHERE id = ?").run(targetId);
    }
    const secretary = this.getSecretaryAgent();

    // 2. Ensure default pinned Secretary desk channel exists alongside legacy channel:general.
    this.db.prepare(`INSERT OR IGNORE INTO channels
      (id, kind, title, description, primary_agent_id, guardrails_json, pinned, archived, last_activity_at, created_at, updated_at)
      VALUES (?, 'direct', '日常交代', '专属总秘书前台：轻事当场答复，复杂事项自动立项分工并跟进交付。', ?, ?, 1, 0, ?, ?, ?)`)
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
        : t.status === "interrupted" ? "recovering"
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

  seedQuickActions(at: number) {
    // Also ensure existing v2 databases normalize legacy coder policy to automatic isolation.
    this.db.prepare(`UPDATE agents
      SET workspace_policy = 'isolated_dir'
      WHERE id = 'agent:coder' AND is_builtin = 1 AND workspace_policy = 'git_worktree'`).run();

    const builtinQuickActions: Omit<QuickAction, "createdAt" | "updatedAt">[] = [
      {
        id: "qa:summarize",
        title: "3 句话提炼要点",
        description: "将剪贴板或选中内容提炼为 3 条结论与行动项",
        kind: "agent_prompt",
        agentId: DEFAULT_AGENT_ID,
        promptTemplate: "请用 3 条简洁要点提炼以下内容的核心结论与下一步行动：\n\n{{input}}",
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
        id: "qa:translate-polish",
        title: "翻译并润色",
        description: "中英自动互译并让表达更自然地道",
        kind: "agent_prompt",
        agentId: DEFAULT_AGENT_ID,
        promptTemplate: "请将以下内容自然翻译为中文（若原文已是中文则译为地道英文），并顺手润色表达：\n\n{{input}}",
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
        id: "qa:debug-code",
        title: "排查报错与代码",
        description: "交给研发工程师定位根因并给出修复方案",
        kind: "agent_prompt",
        agentId: "agent:coder",
        promptTemplate: "请分析以下代码或报错信息的根因，并给出清晰、可直接执行的修复方案：\n\n{{input}}",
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
        id: "qa:ppt-outline",
        title: "转为 PPT 大纲",
        description: "交给 PPT 设计师提炼逐页结构与版式建议",
        kind: "agent_prompt",
        agentId: "agent:ppt",
        promptTemplate: "请将以下内容整理成结构化的 PPT 分页大纲，给出每页标题、核心论点与视觉建议：\n\n{{input}}",
        autoSend: true,
        openInWindow: false,
        showInLauncher: true,
        showInContext: true,
        acceptsInput: "text",
        pinned: true,
        sortOrder: 40,
        isBuiltin: true,
      },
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
        sortOrder: 50,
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
        sortOrder: 60,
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
  }

  // --- Runtime Providers ---

  listProviders(): RuntimeProviderRecord[] {
    const rows = this.db.prepare("SELECT * FROM runtime_providers ORDER BY (id = ?) DESC, created_at ASC")
      .all(DEFAULT_RUNTIME_PROVIDER_ID) as unknown as ProviderRow[];
    return rows.map(providerFromRow);
  }

  getProvider(id: string): RuntimeProviderRecord {
    const row = this.db.prepare("SELECT * FROM runtime_providers WHERE id = ?").get(assertId(id, "执行器标识")) as ProviderRow | undefined;
    if (!row) throw new Error("找不到这个执行器。");
    return providerFromRow(row);
  }

  upsertProvider(input: RuntimeProviderInput, at = Date.now()): RuntimeProviderRecord {
    const id = input.id ? assertId(input.id, "执行器标识") : `rt:${randomUUID().slice(0, 12)}`;
    const name = assertText(input.name, "执行器名称", 120);
    if (!RUNTIME_KINDS.includes(input.kind)) throw new Error("执行器类型无效。");
    if (input.preset !== undefined && !RUNTIME_PRESETS.includes(input.preset)) throw new Error("执行器预设无效。");
    if (input.kind !== "builtin_api" && (!input.command || !input.command.trim())) {
      throw new Error("本地执行器需要填写可执行命令。");
    }
    const command = input.kind === "builtin_api" ? null : assertOptionalPath(input.command, "执行命令");
    const config = normalizeJsonObject(input.config, "执行器配置");
    const available = input.available ?? (input.kind === "builtin_api");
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

  deleteProvider(id: string): { id: string } {
    const providerId = assertId(id, "执行器标识");
    if (providerId === DEFAULT_RUNTIME_PROVIDER_ID) throw new Error("内置 API 执行器不能删除。");
    const inUse = this.db.prepare("SELECT 1 FROM agents WHERE runtime_provider_id = ? LIMIT 1").get(providerId);
    if (inUse) throw new Error("仍有智能体绑定了这个执行器，请先切换它们的执行器后再删除。");
    const removed = this.db.prepare("DELETE FROM runtime_providers WHERE id = ?").run(providerId);
    if (removed.changes !== 1) throw new Error("找不到这个执行器。");
    return { id: providerId };
  }

  // --- Agents ---

  listAgents(includeArchived = false): AgentProfile[] {
    const rows = this.db.prepare(`SELECT * FROM agents
      ${includeArchived ? "" : "WHERE archived = 0"}
      ORDER BY (id = ?) DESC, is_builtin DESC, created_at ASC`).all(DEFAULT_AGENT_ID) as unknown as AgentRow[];
    return rows.map(agentFromRow);
  }

  getAgent(id: string): AgentProfile {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(assertId(id, "智能体标识")) as AgentRow | undefined;
    if (!row) throw new Error("找不到这个智能体。");
    return agentFromRow(row);
  }

  getAgentBySlug(slug: string): AgentProfile | undefined {
    const normalized = typeof slug === "string" ? slug.trim().toLowerCase() : "";
    if (!SAFE_SLUG.test(normalized)) return undefined;
    const row = this.db.prepare("SELECT * FROM agents WHERE slug = ?").get(normalized) as AgentRow | undefined;
    return row ? agentFromRow(row) : undefined;
  }

  upsertAgent(input: AgentProfileInput, at = Date.now()): AgentProfile {
    const id = input.id ? assertId(input.id, "智能体标识") : `agent:${randomUUID().slice(0, 12)}`;
    const slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
    if (!SAFE_SLUG.test(slug)) throw new Error("智能体短名需由小写字母、数字、下划线或连字符组成（最多 32 字符）。");
    const name = assertText(input.name, "智能体名称", 120);
    const description = assertText(input.description ?? "", "智能体简介", 1_024, true);
    const runtimeProviderId = assertId(input.runtimeProviderId ?? DEFAULT_RUNTIME_PROVIDER_ID, "执行器标识");
    this.getProvider(runtimeProviderId);
    const workspacePolicy = input.workspacePolicy ?? "isolated_dir";
    if (!WORKSPACE_POLICIES.includes(workspacePolicy)) throw new Error("工作目录策略无效。");
    const memoryMode = input.memoryMode ?? "shared_global";
    if (!MEMORY_MODES.includes(memoryMode)) throw new Error("记忆模式无效。");
    const maxConcurrency = input.maxConcurrency ?? 2;
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 8) {
      throw new Error("并发上限需在 1 到 8 之间。");
    }
    const avatar: AgentAvatar = {
      icon: typeof input.avatar?.icon === "string" && input.avatar.icon.trim() ? input.avatar.icon.trim().slice(0, 32) : "sparkles",
      ...(typeof input.avatar?.color === "string" && /^#[0-9a-f]{6}$/i.test(input.avatar.color) ? { color: input.avatar.color } : {}),
    };
    const systemPrompt = assertText(input.systemPrompt ?? "", "角色指令", 32_768, true);
    const roleTitle = assertText(input.roleTitle ?? "", "职位头衔", 80, true);
    const reportsToAgentId = input.reportsToAgentId && input.reportsToAgentId !== id
      ? assertId(input.reportsToAgentId, "汇报对象标识")
      : null;
    const defaultCwd = assertOptionalPath(input.defaultCwd, "默认工作目录");
    const runtimeOverride = input.runtimeOverride ? JSON.stringify(normalizeJsonObject(input.runtimeOverride, "执行器覆盖参数")) : null;
    const skillIds = assertStringArray(input.skillIds, "技能列表");
    const extensionIds = assertStringArray(input.extensionIds, "扩展白名单");
    const mcpPolicy = normalizeMcpPolicy(input.mcpPolicy);
    const contextRules = normalizeContextRules(input.contextRules);
    const existingRow = this.db.prepare("SELECT role_title, reports_to_agent_id, context_rules_json, is_secretary, monthly_budget_usd FROM agents WHERE id = ?")
      .get(id) as {
        role_title?: string | null; reports_to_agent_id?: string | null; context_rules_json?: string | null;
        is_secretary?: number; monthly_budget_usd?: number | null;
      } | undefined;
    const finalRoleTitle = input.roleTitle !== undefined ? roleTitle : (existingRow?.role_title ?? "");
    const finalReportsTo = input.reportsToAgentId !== undefined ? reportsToAgentId : (existingRow?.reports_to_agent_id ?? null);
    const finalContextRulesJson = input.contextRules !== undefined
      ? JSON.stringify(contextRules ?? {})
      : (existingRow?.context_rules_json ?? "{}");
    const finalIsSecretary = input.isSecretary !== undefined ? Number(Boolean(input.isSecretary)) : (existingRow?.is_secretary ?? 0);
    const finalMonthlyBudget = input.monthlyBudgetUsd !== undefined
      ? (typeof input.monthlyBudgetUsd === "number" && Number.isFinite(input.monthlyBudgetUsd) && input.monthlyBudgetUsd >= 0 ? input.monthlyBudgetUsd : null)
      : (existingRow?.monthly_budget_usd ?? null);

    const existingSlug = this.db.prepare("SELECT id FROM agents WHERE slug = ? AND id != ?").get(slug, id);
    if (existingSlug) throw new Error(`短名 @${slug} 已被其他智能体使用。`);

    if (finalIsSecretary === 1) {
      this.db.prepare("UPDATE agents SET is_secretary = 0 WHERE id != ? AND is_secretary = 1").run(id);
    }

    this.db.prepare(`INSERT INTO agents
      (id, slug, name, role_title, reports_to_agent_id, description, avatar_json, runtime_provider_id, runtime_override_json, system_prompt,
       default_cwd, workspace_policy, skill_ids_json, extension_ids_json, mcp_policy_json, context_rules_json, memory_mode,
       max_concurrency, is_secretary, monthly_budget_usd, is_builtin, archived, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slug = excluded.slug, name = excluded.name, role_title = excluded.role_title,
        reports_to_agent_id = excluded.reports_to_agent_id, description = excluded.description,
        avatar_json = excluded.avatar_json, runtime_provider_id = excluded.runtime_provider_id,
        runtime_override_json = excluded.runtime_override_json, system_prompt = excluded.system_prompt,
        default_cwd = excluded.default_cwd, workspace_policy = excluded.workspace_policy,
        skill_ids_json = excluded.skill_ids_json, extension_ids_json = excluded.extension_ids_json,
        mcp_policy_json = excluded.mcp_policy_json, context_rules_json = excluded.context_rules_json,
        memory_mode = excluded.memory_mode, max_concurrency = excluded.max_concurrency,
        is_secretary = excluded.is_secretary, monthly_budget_usd = excluded.monthly_budget_usd,
        updated_at = excluded.updated_at`)
      .run(id, slug, name, finalRoleTitle, finalReportsTo, description, JSON.stringify(avatar), runtimeProviderId, runtimeOverride,
        systemPrompt, defaultCwd, workspacePolicy, JSON.stringify(skillIds), JSON.stringify(extensionIds),
        JSON.stringify(mcpPolicy), finalContextRulesJson, memoryMode, maxConcurrency, finalIsSecretary, finalMonthlyBudget, at, at);
    if (finalIsSecretary === 1) {
      this.syncSecretaryChannels(id, at);
    }
    return this.getAgent(id);
  }

  private syncSecretaryChannels(secretaryAgentId: string, at: number) {
    this.db.prepare(`UPDATE channels SET primary_agent_id = ?, updated_at = ?
      WHERE id = ? OR substr(id, 1, 12) = 'channel:sec:'`).run(secretaryAgentId, at, DEFAULT_SECRETARY_CHANNEL_ID);
  }

  getSecretaryAgent(): AgentProfile {
    const row = this.db.prepare("SELECT * FROM agents WHERE is_secretary = 1 AND archived = 0 LIMIT 1").get() as AgentRow | undefined;
    if (row) return agentFromRow(row);
    const fallback = this.db.prepare("SELECT * FROM agents WHERE id IN (?, ?) ORDER BY (id = ?) DESC LIMIT 1")
      .get(DEFAULT_SECRETARY_AGENT_ID, DEFAULT_AGENT_ID, DEFAULT_SECRETARY_AGENT_ID) as AgentRow | undefined;
    if (fallback) return agentFromRow(fallback);
    const first = this.db.prepare("SELECT * FROM agents WHERE archived = 0 ORDER BY created_at ASC LIMIT 1").get() as AgentRow | undefined;
    if (!first) throw new Error("尚未配置任何可用智能体。");
    return agentFromRow(first);
  }

  setSecretaryAgent(agentId: string, at = Date.now()): AgentProfile {
    const id = assertId(agentId, "总秘书智能体标识");
    const target = this.getAgent(id);
    if (target.archived) throw new Error("已归档的智能体不能设为总秘书。");
    this.db.prepare("UPDATE agents SET is_secretary = 0, updated_at = ? WHERE is_secretary = 1 AND id != ?").run(at, id);
    this.db.prepare("UPDATE agents SET is_secretary = 1, updated_at = ? WHERE id = ?").run(at, id);
    this.syncSecretaryChannels(id, at);
    return this.getAgent(id);
  }

  createSecretaryTopic(title?: string, at = Date.now()): Channel {
    const secretary = this.getSecretaryAgent();
    const cleanTitle = title?.trim() ? assertText(title, "对话主题", 160) : `新对话 · ${new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
    return this.createChannel({
      id: `channel:sec:${randomUUID().slice(0, 12)}`,
      kind: "direct",
      title: cleanTitle,
      description: `与总秘书「${secretary.name}」的对话主题`,
      primaryAgentId: secretary.id,
      defaultCwd: secretary.defaultCwd,
    }, at);
  }

  setAgentExtensions(agentId: string, extensionIds: string[], at = Date.now()): AgentProfile {
    const id = assertId(agentId, "智能体标识");
    this.getAgent(id);
    const clean = [...new Set(assertStringArray(extensionIds, "扩展白名单"))];
    this.db.prepare("UPDATE agents SET extension_ids_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(clean), at, id);
    return this.getAgent(id);
  }

  setAgentArchived(id: string, archived: boolean, at = Date.now()): AgentProfile {
    const agentId = assertId(id, "智能体标识");
    if (agentId === DEFAULT_AGENT_ID && archived) throw new Error("默认通用助手不能归档。");
    if (typeof archived !== "boolean") throw new Error("归档状态无效。");
    const updated = this.db.prepare("UPDATE agents SET archived = ?, updated_at = ? WHERE id = ?")
      .run(Number(archived), at, agentId);
    if (updated.changes !== 1) throw new Error("找不到这个智能体。");
    if (archived) {
      // If the archived agent was previously bound as default router/channel primary, rebind cleanly to an active agent.
      this.db.prepare("UPDATE agents SET is_secretary = 0, updated_at = ? WHERE id = ? AND is_secretary = 1")
        .run(at, agentId);
      const nextPrimary = this.db.prepare("SELECT id FROM agents WHERE archived = 0 ORDER BY created_at ASC LIMIT 1")
        .get() as { id: string } | undefined;
      if (nextPrimary) {
        this.db.prepare(`UPDATE channels SET primary_agent_id = ?, updated_at = ?
          WHERE primary_agent_id = ?`).run(nextPrimary.id, at, agentId);
      }
    }
    return this.getAgent(agentId);
  }

  // --- Channels & Members ---

  private attachMembers(row: ChannelRow): Channel {
    const members = (this.db.prepare("SELECT * FROM channel_members WHERE channel_id = ? ORDER BY (role = 'leader') DESC, added_at ASC")
      .all(row.id) as unknown as MemberRow[]).map(memberFromRow);
    return {
      id: row.id,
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

  listChannels(includeArchived = false): Channel[] {
    const rows = this.db.prepare(`SELECT * FROM channels
      ${includeArchived ? "" : "WHERE archived = 0"}
      ORDER BY pinned DESC, (id = ?) DESC, last_activity_at DESC`).all(DEFAULT_CHANNEL_ID) as unknown as ChannelRow[];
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
    const primaryAgentId = input.primaryAgentId ? assertId(input.primaryAgentId, "主责智能体标识")
      : input.kind === "direct" ? DEFAULT_AGENT_ID : "agent:coordinator";
    this.getAgent(primaryAgentId);
    const defaultCwd = assertOptionalPath(input.defaultCwd, "工作目录");
    const guardrails = normalizeGuardrails(input.guardrails);

    this.db.prepare(`INSERT INTO channels
      (id, kind, title, description, primary_agent_id, default_cwd, guardrails_json, pinned, archived, last_activity_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
      .run(id, input.kind, title, description, primaryAgentId, defaultCwd, JSON.stringify(guardrails),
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
    const primaryAgentId = patch.primaryAgentId !== undefined ? assertId(patch.primaryAgentId, "主责智能体标识") : current.primaryAgentId;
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
      const agentId = assertId(member?.agentId, "成员智能体标识");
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
          .run(at, cid, assertId(agentId, "智能体标识"))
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
      params.push(assertId(filter.toAgentId, "目标智能体标识"));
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
    const reviewerAgentId = assertId(input.reviewerAgentId, "审校智能体标识");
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

  listApprovals(filter: { channelId?: string; rootTaskId?: string; status?: ApprovalStatus; limit?: number } = {}): ApprovalRequest[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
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

  // --- Workspace Settings (Dual-Track Light Brain) ---

  getLightBrainConfig(): LightBrainConfig {
    const row = this.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key = 'light_brain'")
      .get() as { value_json: string } | undefined;
    if (!row) return { ...DEFAULT_LIGHT_BRAIN_CONFIG };
    const parsed = parseJson<Partial<LightBrainConfig>>(row.value_json, {});
    return {
      mode: LIGHT_BRAIN_MODES.includes(parsed.mode as LightBrainMode) ? parsed.mode as LightBrainMode : DEFAULT_LIGHT_BRAIN_CONFIG.mode,
      ...(typeof parsed.fallbackProviderId === "string" && parsed.fallbackProviderId.trim()
        ? { fallbackProviderId: parsed.fallbackProviderId.trim() } : {}),
      enableMemoryReview: typeof parsed.enableMemoryReview === "boolean" ? parsed.enableMemoryReview : DEFAULT_LIGHT_BRAIN_CONFIG.enableMemoryReview,
      enableContextSummary: typeof parsed.enableContextSummary === "boolean" ? parsed.enableContextSummary : DEFAULT_LIGHT_BRAIN_CONFIG.enableContextSummary,
      enableAutoRouting: typeof parsed.enableAutoRouting === "boolean" ? parsed.enableAutoRouting : DEFAULT_LIGHT_BRAIN_CONFIG.enableAutoRouting,
    };
  }

  setLightBrainConfig(patch: Partial<LightBrainConfig>, at = Date.now()): LightBrainConfig {
    const current = this.getLightBrainConfig();
    const mode = patch.mode ?? current.mode;
    if (!LIGHT_BRAIN_MODES.includes(mode)) throw new Error("轻脑模式无效。");
    const fallbackProviderId = patch.fallbackProviderId !== undefined
      ? (patch.fallbackProviderId ? assertId(patch.fallbackProviderId, "备选执行器标识") : undefined)
      : current.fallbackProviderId;
    if (fallbackProviderId) this.getProvider(fallbackProviderId);
    const next: LightBrainConfig = {
      mode,
      ...(fallbackProviderId ? { fallbackProviderId } : {}),
      enableMemoryReview: typeof patch.enableMemoryReview === "boolean" ? patch.enableMemoryReview : current.enableMemoryReview,
      enableContextSummary: typeof patch.enableContextSummary === "boolean" ? patch.enableContextSummary : current.enableContextSummary,
      enableAutoRouting: typeof patch.enableAutoRouting === "boolean" ? patch.enableAutoRouting : current.enableAutoRouting,
    };
    this.db.prepare(`INSERT INTO agent_workspace_settings (key, value_json, updated_at)
      VALUES ('light_brain', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(JSON.stringify(next), at);
    return next;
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

  listQuickActions(filter: { surface?: "launcher" | "context" } = {}): QuickAction[] {
    const where = filter.surface === "launcher"
      ? "WHERE show_in_launcher = 1"
      : filter.surface === "context"
        ? "WHERE show_in_context = 1"
        : "";
    const rows = this.db.prepare(`SELECT * FROM quick_actions ${where} ORDER BY pinned DESC, sort_order ASC, created_at ASC`)
      .all() as unknown as QuickActionRow[];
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
    const agentId = input.agentId ? assertId(input.agentId, "目标智能体标识") : undefined;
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
    const acceptsInput = input.acceptsInput ?? (input.kind === "transform_copy" ? "text" : "any");
    if (!QUICK_ACTION_ACCEPTS.includes(acceptsInput)) throw new Error("输入类型设置无效。");
    const autoSend = input.autoSend ?? existing?.auto_send !== 0;
    const openInWindow = input.openInWindow ?? (existing ? existing.open_in_window !== 0 : false);
    const showInLauncher = input.showInLauncher ?? (existing ? existing.show_in_launcher !== 0 : true);
    const showInContext = input.showInContext ?? (existing ? existing.show_in_context !== 0 : true);
    const pinned = input.pinned ?? (existing ? existing.pinned !== 0 : true);
    const sortOrder = typeof input.sortOrder === "number" && Number.isFinite(input.sortOrder)
      ? Math.max(0, Math.min(10_000, Math.round(input.sortOrder)))
      : (existing?.sort_order ?? 100);
    const isBuiltin = existing ? existing.is_builtin : 0;

    this.db.prepare(`INSERT INTO quick_actions
      (id, title, description, kind, agent_id, channel_id, prompt_template, auto_send,
       extension_id, open_in_window, transform, show_in_launcher, show_in_context,
       accepts_input, pinned, sort_order, is_builtin, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, description = excluded.description, kind = excluded.kind,
        agent_id = excluded.agent_id, channel_id = excluded.channel_id,
        prompt_template = excluded.prompt_template, auto_send = excluded.auto_send,
        extension_id = excluded.extension_id, open_in_window = excluded.open_in_window,
        transform = excluded.transform, show_in_launcher = excluded.show_in_launcher,
        show_in_context = excluded.show_in_context, accepts_input = excluded.accepts_input,
        pinned = excluded.pinned, sort_order = excluded.sort_order, updated_at = excluded.updated_at`)
      .run(
        id, title, description, input.kind, agentId ?? null, channelId ?? null,
        promptTemplate ?? null, autoSend ? 1 : 0, extensionId ?? null, openInWindow ? 1 : 0,
        transform ?? null, showInLauncher ? 1 : 0, showInContext ? 1 : 0,
        acceptsInput, pinned ? 1 : 0, sortOrder, isBuiltin, existing?.created_at ?? at, at,
      );
    const row = this.db.prepare("SELECT * FROM quick_actions WHERE id = ?").get(id) as unknown as QuickActionRow;
    return quickActionFromRow(row);
  }

  deleteQuickAction(id: string): { deleted: boolean } {
    const cleanId = assertId(id, "快捷动作标识");
    const result = this.db.prepare("DELETE FROM quick_actions WHERE id = ?").run(cleanId);
    return { deleted: Number(result.changes) > 0 };
  }

  // --- Paperclip Goals & Activity Feed ---

  listGoals(includeArchived = false): GoalRecord[] {
    const where = includeArchived ? "" : "WHERE g.status != 'archived'";
    const rows = this.db.prepare(`SELECT g.*,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.goal_id = g.id AND t.task_kind = 'matter') AS total_tasks,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.goal_id = g.id AND t.task_kind = 'matter' AND t.status = 'completed') AS completed_tasks,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.goal_id = g.id AND t.task_kind = 'matter' AND t.status IN ('running', 'queued')) AS running_tasks
      FROM goals g ${where}
      ORDER BY CASE g.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END, g.updated_at DESC`)
      .all() as unknown as GoalRow[];
    return rows.map(goalFromRow);
  }

  getGoal(id: string): GoalRecord {
    const cleanId = assertId(id, "目标标识");
    const row = this.db.prepare(`SELECT g.*,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.goal_id = g.id AND t.task_kind = 'matter') AS total_tasks,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.goal_id = g.id AND t.task_kind = 'matter' AND t.status = 'completed') AS completed_tasks,
      (SELECT COUNT(*) FROM background_tasks t WHERE t.goal_id = g.id AND t.task_kind = 'matter' AND t.status IN ('running', 'queued')) AS running_tasks
      FROM goals g WHERE g.id = ?`).get(cleanId) as unknown as GoalRow | undefined;
    if (!row) throw new Error("找不到这个目标。");
    return goalFromRow(row);
  }

  upsertGoal(input: GoalInput, at = Date.now()): GoalRecord {
    const id = input.id ? assertId(input.id, "目标标识") : `goal:${randomUUID().slice(0, 10)}`;
    const title = assertText(input.title, "目标标题", 160);
    const description = assertText(input.description ?? "", "目标描述", 2_000, true);
    const status = input.status ?? "active";
    if (!GOAL_STATUSES.includes(status)) throw new Error("目标状态无效。");
    const ownerAgentId = input.ownerAgentId ? assertId(input.ownerAgentId, "负责智能体标识") : null;
    if (ownerAgentId) this.getAgent(ownerAgentId);
    const parentGoalId = input.parentGoalId && input.parentGoalId !== id
      ? assertId(input.parentGoalId, "上级目标标识")
      : null;
    this.db.prepare(`INSERT INTO goals
      (id, title, description, status, owner_agent_id, parent_goal_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, description = excluded.description, status = excluded.status,
        owner_agent_id = excluded.owner_agent_id, parent_goal_id = excluded.parent_goal_id,
        updated_at = excluded.updated_at`)
      .run(id, title, description, status, ownerAgentId, parentGoalId, at, at);
    return this.getGoal(id);
  }

  deleteGoal(id: string): { deleted: boolean } {
    const cleanId = assertId(id, "目标标识");
    this.db.prepare("UPDATE background_tasks SET goal_id = NULL WHERE goal_id = ?").run(cleanId);
    const result = this.db.prepare("DELETE FROM goals WHERE id = ?").run(cleanId);
    return { deleted: Number(result.changes) > 0 };
  }

  listActivityFeed(limit = 40): ActivityFeedItem[] {
    const cap = Math.max(1, Math.min(100, limit));
    const items: ActivityFeedItem[] = [];
    const tasks = this.db.prepare(`SELECT id, title, status, assignee_agent_id, channel_id, updated_at, error
      FROM background_tasks ORDER BY updated_at DESC LIMIT ?`).all(cap) as {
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
    const approvals = this.db.prepare(`SELECT id, title, status, agent_id, channel_id, task_id, created_at
      FROM approval_requests ORDER BY created_at DESC LIMIT ?`).all(cap) as {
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
    const reviews = this.db.prepare(`SELECT r.id, r.task_id, r.verdict, r.summary, r.reviewer_agent_id, r.created_at, t.title AS task_title
      FROM task_reviews r LEFT JOIN background_tasks t ON t.id = r.task_id
      ORDER BY r.created_at DESC LIMIT ?`).all(cap) as {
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
    const mail = this.db.prepare(`SELECT id, subject, kind, from_agent_id, channel_id, task_id, created_at
      FROM agent_mailbox ORDER BY created_at DESC LIMIT ?`).all(cap) as {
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
    if (filter.enabledOnly) {
      clauses.push("enabled = 1");
    }
    if (filter.showInLauncherOnly) {
      clauses.push("show_in_launcher = 1");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(
      `SELECT id, slug, title, description, source_kind, version, author_agent_id, source_ref, package_dir,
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
      `SELECT id, slug, title, description, source_kind, version, author_agent_id, source_ref, package_dir,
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
        SET slug = ?, title = ?, description = ?, source_kind = ?, version = ?,
            author_agent_id = ?, source_ref = ?, package_dir = ?, has_custom_view = ?,
            input_schema_json = ?, output_schema_json = ?, permissions_json = ?,
            context_rules_json = ?, show_in_launcher = ?, enabled = ?, updated_at = ?
        WHERE id = ?
      `).run(
        slug, title, description, sourceKind, version,
        authorAgentId, sourceRef, packageDir, hasCustomView,
        inputSchemaJson, outputSchemaJson, JSON.stringify(permissions),
        contextRules ? JSON.stringify(contextRules) : null, showInLauncher, enabled, at,
        id,
      );
    } else {
      this.db.prepare(`
        INSERT INTO tool_registry (
          id, slug, title, description, source_kind, version, author_agent_id, source_ref, package_dir,
          has_custom_view, input_schema_json, output_schema_json, permissions_json, context_rules_json,
          show_in_launcher, enabled, human_run_count, agent_run_count, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)
      `).run(
        id, slug, title, description, sourceKind, version, authorAgentId, sourceRef, packageDir,
        hasCustomView, inputSchemaJson, outputSchemaJson, JSON.stringify(permissions),
        contextRules ? JSON.stringify(contextRules) : null, showInLauncher, enabled, at, at,
      );
    }
    return this.getTool(id);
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
        enabled: item.enabled ?? existing?.enabled ?? true,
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
    channelId?: string;
    rootTaskId?: string;
    kind?: MatterDocumentKind;
    status?: MatterDocumentStatus;
    limit?: number;
  } = {}): MatterDocument[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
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
      `SELECT id, channel_id, root_task_id, doc_key, title, kind, format, content, status,
              author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
       FROM matter_documents ${where}
       ORDER BY (kind = 'plan') DESC, updated_at DESC LIMIT ?`,
    ).all(...params, cap) as unknown as MatterDocumentRow[];
    return rows.map(matterDocumentFromRow);
  }

  findDocument(id: string): MatterDocument | undefined {
    const row = this.db.prepare(
      `SELECT id, channel_id, root_task_id, doc_key, title, kind, format, content, status,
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
      `SELECT id, channel_id, root_task_id, doc_key, title, kind, format, content, status,
              author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
       FROM matter_documents WHERE scope_key = ? AND doc_key = ?`,
    ).get(scopeKey, normalizedKey) as MatterDocumentRow | undefined;
    return row ? matterDocumentFromRow(row) : undefined;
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

    const existing = (input.id ? this.findDocument(input.id) : undefined)
      ?? this.findDocumentByScopeKey({ channelId: channelId ?? undefined, rootTaskId: rootTaskId ?? undefined }, docKey);

    if (existing) {
      if (typeof input.baseRevision === "number" && input.baseRevision !== existing.currentRevision) {
        throw new Error(`文档「${existing.title}」已更新至 v${existing.currentRevision}（期望 v${input.baseRevision}），请重新读取后再保存。`);
      }
      const nextStatus: MatterDocumentStatus = input.status ?? existing.status;
      const contentChanged = content !== existing.content;
      const nextRevision = contentChanged ? existing.currentRevision + 1 : existing.currentRevision;
      this.db.prepare(`
        UPDATE matter_documents
        SET title = ?, kind = ?, format = ?, content = ?, status = ?,
            author_type = ?, author_agent_id = COALESCE(?, author_agent_id),
            source_run_id = COALESCE(?, source_run_id),
            current_revision = ?, updated_at = ?
        WHERE id = ?
      `).run(
        title, kind, format, content, nextStatus,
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
      return this.getDocument(existing.id);
    }

    const id = input.id?.trim() || `doc:${randomUUID()}`;
    const initialStatus: MatterDocumentStatus = input.status ?? (kind === "plan" ? "proposed" : "draft");
    this.db.prepare(`
      INSERT INTO matter_documents (
        id, scope_key, channel_id, root_task_id, doc_key, title, kind, format, content,
        status, author_type, author_agent_id, source_run_id, current_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      id, scopeKey, channelId, rootTaskId, docKey, title, kind, format, content,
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
    return this.getDocument(id);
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
}

interface GoalRow {
  id: string;
  title: string;
  description: string;
  status: GoalStatus;
  owner_agent_id: string | null;
  parent_goal_id: string | null;
  total_tasks: number;
  completed_tasks: number;
  running_tasks: number;
  created_at: number;
  updated_at: number;
}

function goalFromRow(row: GoalRow): GoalRecord {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status,
    ...(row.owner_agent_id ? { ownerAgentId: row.owner_agent_id } : {}),
    ...(row.parent_goal_id ? { parentGoalId: row.parent_goal_id } : {}),
    totalTasks: Number(row.total_tasks ?? 0),
    completedTasks: Number(row.completed_tasks ?? 0),
    runningTasks: Number(row.running_tasks ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface QuickActionRow {
  id: string;
  title: string;
  description: string;
  kind: QuickActionKind;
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
  pinned: number;
  sort_order: number;
  is_builtin: number;
  created_at: number;
  updated_at: number;
}

function quickActionFromRow(row: QuickActionRow): QuickAction {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    kind: row.kind,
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
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    sourceKind: row.source_kind,
    version: row.version,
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

function matterDocumentFromRow(row: MatterDocumentRow): MatterDocument {
  return {
    id: row.id,
    ...(row.channel_id ? { channelId: row.channel_id } : {}),
    ...(row.root_task_id ? { rootTaskId: row.root_task_id } : {}),
    docKey: row.doc_key,
    title: row.title,
    kind: row.kind,
    format: row.format,
    content: row.content,
    status: row.status,
    authorType: row.author_type,
    ...(row.author_agent_id ? { authorAgentId: row.author_agent_id } : {}),
    ...(row.source_run_id ? { sourceRunId: row.source_run_id } : {}),
    currentRevision: Number(row.current_revision ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
