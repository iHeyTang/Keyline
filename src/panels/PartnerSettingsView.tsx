import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, CapsuleSelect, Modal, Switch, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentContextResource,
  AgentMcpPolicy,
  AgentMemoryMode,
  AgentMofliConfig,
  AgentProfile,
  ExecutionSafetyMode,
  McpServerRecord,
  McpServerTransport,
  Organization,
  RuntimeProviderRecord,
  ToolRegistryRecord,
  WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import type { ExecutionBackendDescriptor } from "../../packages/agent/plugins/types.ts";
import {
  hasHardcodedOrgName,
  normalizeOrgNameMentionsToVariable,
} from "../../packages/agent/org-prompt.ts";
import { RESOURCE_LABELS } from "../shared/agent-context-routing";
import {
  PARTNER_CAPABILITY_TIERS,
  applyPartnerCapabilityTier,
  detectPartnerCapabilityTier,
} from "../shared/partner-presets";
import { SettingsInfoTip } from "../settings/controls";
import { DeskHeader } from "./DeskHeader";
import { MofliAvatarEditor } from "./MofliAvatarEditor";
import {
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
  mofliConfigKey,
  randomizePartnerMofli,
  resolvePartnerMofliConfig,
  type PartnerPaletteUsage,
} from "./mofli-partner";
import { PartnerAvatar } from "./PartnerAvatar";
import { PartnerConnectorsSection } from "./PartnerConnectorsSection";
import type { PartnerArchitectDraft } from "../../packages/agent/partner-architect.ts";
import {
  groupRuntimeProvidersByEngine,
  isBindOnlyOAuthSlot,
  isExternalRuntimeProvider,
  isOAuthLikeSlot,
  providerDisplayLabel,
  providerSupportsMcp,
  readAgentModelOverride,
  readAgentPinProviderSlot,
  readProviderSlotLabel,
  revealInFileManagerLabel,
  runtimeCapabilityBadges,
  sortRuntimeProvidersByReadiness,
  withAgentModelOverride,
  withAgentPinProviderSlot,
} from "./runtime-provider-picker";
import { RuntimeEngineModelField } from "./RuntimeModelSelect";
import { type SkillPackageInfo } from "../shared/SkillPackageModal";
import { SkillsManagerPanel } from "../shared/SkillsManagerPanel";
import { tr, trFor, useI18n, type ResolvedLocale } from "../shared/i18n";

type CatalogSkillSummary = SkillPackageInfo;

interface AgentWorkspaceInfo {
  agentId: string;
  workspaceDir: string;
  personalWorkspaceDir?: string;
}

const FIRST_AGENT_DEFAULT_SKILLS: string[] = [];

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorMessageText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return tr("操作失败，请检查配置后重试。", "Operation failed. Please check the configuration and try again.");
}

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function formatKeyValueLines(record: Record<string, string> | undefined, separator: "=" | ":"): string {
  if (!record) return "";
  const glue = separator === ":" ? ": " : "=";
  return Object.entries(record).map(([k, v]) => `${k}${glue}${v}`).join("\n");
}

function parseCliArgsText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.includes("\n")) {
    return trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function pathBaseName(fullPath: string): string {
  const normalized = fullPath.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

function formatHomePath(fullPath: string): string {
  const trimmed = fullPath.trim();
  if (!trimmed) return "";
  return trimmed
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^\/home\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
}

function compactDisplayPath(fullPath: string): string {
  const homePath = formatHomePath(fullPath);
  if (homePath.length <= 54) return homePath;
  const sep = homePath.includes("\\") && !homePath.includes("/") ? "\\" : "/";
  const parts = homePath.split(sep).filter((part, index) => index === 0 || part.length > 0);
  if (parts.length <= 4) return homePath;
  const head = parts[0] === "" ? `${sep}${parts[1] ?? ""}` : `${parts[0]}${sep}${parts[1] ?? ""}`;
  const tail = parts.slice(-2).join(sep);
  return `${head}${sep}…${sep}${tail}`;
}

function getWorkspacePolicyLabel(policy: WorkspacePolicy): string {
  switch (policy) {
    case "isolated_dir":
    case "git_worktree":
      return tr("安全隔离（自动）", "Isolated (Auto)");
    case "shared":
      return tr("直接修改原目录", "Edit Original Directory Directly");
  }
}

function getMemoryModeLabel(mode: AgentMemoryMode): string {
  switch (mode) {
    case "read_global_write_private":
      return tr("读全局偏好 · 写私有记忆", "Read Global Prefs · Write Private Memory");
    case "private_only":
      return tr("仅私有记忆", "Private Memory Only");
    case "shared_global":
      return tr("共享全局记忆", "Shared Global Memory");
  }
}

import {
  EXECUTION_SAFETY_MODE_META,
  EXECUTION_SAFETY_MODE_ORDER,
  resolveSafetyModeEngineHint,
} from "../shared/execution-safety-modes";

const ALL_RESOURCES: AgentContextResource[] = ["text", "code", "image", "file", "folder", "url"];

interface PartnerPreset {
  id: string;
  label: string;
  name: string;
  roleTitle: string;
  description: string;
  systemPrompt: string;
  resources: AgentContextResource[];
}

function getPartnerPresets(locale: ResolvedLocale): PartnerPreset[] {
  const t = (zh: string, en: string) => trFor(locale, zh, en);
  return [
    {
      id: "blank",
      label: t("空白自定义", "Blank Custom"),
      name: "",
      roleTitle: "",
      description: "",
      systemPrompt: "",
      resources: ["text", "file"],
    },
    {
      id: "chief",
      label: t("幕僚长", "Chief of Staff"),
      name: t("幕僚长", "Chief of Staff"),
      roleTitle: "Chief of Staff",
      description: t(
        "统筹目标、拆解复杂事项、起草行动方案，并在合适时机召集其他伙伴协同推进。",
        "Coordinates goals, breaks down complex matters, drafts action plans, and brings in other partners to collaborate at the right time.",
      ),
      systemPrompt: t(
        "你是本空间的幕僚长（Chief of Staff）。沟通克制凝练、先给判断与方案再展开细节；轻量问题直接答复，复杂目标主动拆解里程碑并调度其他伙伴协作，只在真正需要确认时呈报选项。",
        "You are the Chief of Staff for this space. Communicate concisely and lead with your judgment and plan before details; answer lightweight questions directly, proactively break complex goals into milestones and coordinate other partners, and present options only when confirmation is genuinely needed.",
      ),
      resources: ["text", "file", "url"],
    },
    {
      id: "dev",
      label: t("研发伙伴", "Engineering Partner"),
      name: t("研发伙伴", "Engineering Partner"),
      roleTitle: "Software Engineer",
      description: t(
        "负责代码实现、报错排查、架构评审与自动化测试验证。",
        "Handles code implementation, debugging, architecture reviews, and automated test verification.",
      ),
      systemPrompt: t(
        "你是资深研发伙伴。动手前先核对现有代码与约束，改动保持最小且可验证，完成后说明改动要点与测试结果。",
        "You are a senior engineering partner. Review existing code and constraints before making changes, keep edits minimal and verifiable, and summarize key changes and test results when done.",
      ),
      resources: ["code", "text", "file"],
    },
    {
      id: "writer",
      label: t("写作伙伴", "Writing Partner"),
      name: t("写作伙伴", "Writing Partner"),
      roleTitle: "Editorial & Strategy",
      description: t(
        "负责方案起草、调研提炼、汇报大纲与文字润色。",
        "Handles proposal drafting, research synthesis, report outlines, and copy polishing.",
      ),
      systemPrompt: t(
        "你是克制高效的写作与策略伙伴。结构清晰、结论先行、避免空话套话，按受众和场景调整语气与篇幅。",
        "You are a focused, efficient writing and strategy partner. Keep structure clear, lead with conclusions, avoid fluff, and tailor tone and length to the audience and context.",
      ),
      resources: ["text", "url", "file"],
    },
  ];
}

function runtimeShortLabel(provider?: RuntimeProviderRecord): string {
  if (!provider || !isExternalRuntimeProvider(provider)) return tr("未绑定引擎", "No Runtime");
  const base = provider.name.replace(/\s*CLI$/i, "").trim();
  const ver = provider.detectedVersion?.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
  return ver ? `${base} ${ver}` : base;
}

interface PartnerDraft {
  name: string;
  roleTitle: string;
  description: string;
  avatarMofli: AgentMofliConfig | null | undefined;
  providerId: string;
  pinProviderSlot: boolean;
  fallbackRuntimeProviderIds: string[];
  cliModel: string;
  systemPrompt: string;
  workspacePolicy: WorkspacePolicy;
  executionSafetyMode: ExecutionSafetyMode;
  monthlyBudgetUsd: string;
  memoryMode: AgentMemoryMode;
  defaultCwd: string;
  skillIds: string[];
  extensionIds: string[];
  mcpTeam: boolean;
  mcpExtensions: boolean;
  mcpPartnerAdmin: boolean;
  mcpServerIds: string[];
  ruleEnabled: boolean;
  ruleResources: AgentContextResource[];
  ruleExtensions: string;
  ruleKeywords: string;
  ruleActionLabel: string;
  rulePromptTemplate: string;
}

function sameMofliConfig(
  a: AgentMofliConfig | null | undefined,
  b: AgentMofliConfig | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a ?? null) === (b ?? null);
  return mofliConfigKey(a) === mofliConfigKey(b);
}

function draftFromAgent(agent: AgentProfile, fallbackProviderId: string): PartnerDraft {
  return {
    name: agent.name,
    roleTitle: agent.roleTitle ?? "",
    description: agent.description ?? "",
    avatarMofli: agent.avatar?.mofli ?? undefined,
    providerId: agent.runtimeProviderId || fallbackProviderId,
    pinProviderSlot: readAgentPinProviderSlot(agent),
    fallbackRuntimeProviderIds: [...(agent.fallbackRuntimeProviderIds ?? [])],
    cliModel: readAgentModelOverride(agent),
    systemPrompt: agent.systemPrompt ?? "",
    workspacePolicy: agent.workspacePolicy ?? "isolated_dir",
    executionSafetyMode: agent.executionSafetyMode ?? "workspace_write",
    monthlyBudgetUsd: typeof agent.monthlyBudgetUsd === "number" ? String(agent.monthlyBudgetUsd) : "",
    memoryMode: agent.memoryMode ?? "read_global_write_private",
    defaultCwd: agent.defaultCwd ?? "",
    skillIds: [...(agent.skillIds ?? [])],
    extensionIds: [...(agent.extensionIds ?? ["*"])],
    mcpTeam: agent.mcpPolicy?.team !== false,
    mcpExtensions: agent.mcpPolicy?.extensions !== false,
    mcpPartnerAdmin: Boolean(agent.mcpPolicy?.partnerAdmin ?? agent.isSecretary),
    mcpServerIds: [...(agent.mcpPolicy?.serverIds ?? [])],
    ruleEnabled: agent.contextRules?.enabled !== false,
    ruleResources: [...(agent.contextRules?.resources ?? ["text"])],
    ruleExtensions: (agent.contextRules?.extensions ?? []).join(", "),
    ruleKeywords: (agent.contextRules?.keywords ?? []).join(", "),
    ruleActionLabel: agent.contextRules?.actionLabel ?? "",
    rulePromptTemplate: agent.contextRules?.promptTemplate ?? "",
  };
}

function emptyDraft(fallbackProviderId: string, isFirstAgent = false): PartnerDraft {
  return {
    name: "",
    roleTitle: "",
    description: "",
    avatarMofli: undefined,
    providerId: fallbackProviderId,
    pinProviderSlot: false,
    fallbackRuntimeProviderIds: [],
    cliModel: "",
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    executionSafetyMode: "workspace_write",
    monthlyBudgetUsd: "",
    memoryMode: "read_global_write_private",
    defaultCwd: "",
    skillIds: isFirstAgent ? [...FIRST_AGENT_DEFAULT_SKILLS] : [],
    extensionIds: ["*"],
    mcpTeam: true,
    mcpExtensions: true,
    mcpPartnerAdmin: isFirstAgent,
    mcpServerIds: [],
    ruleEnabled: true,
    ruleResources: ["text", "file"],
    ruleExtensions: "",
    ruleKeywords: "",
    ruleActionLabel: "",
    rulePromptTemplate: "",
  };
}

function sameDraft(a: PartnerDraft, b: PartnerDraft): boolean {
  return (
    a.name === b.name
    && a.roleTitle === b.roleTitle
    && a.description === b.description
    && sameMofliConfig(a.avatarMofli, b.avatarMofli)
    && a.providerId === b.providerId
    && a.cliModel === b.cliModel
    && a.systemPrompt === b.systemPrompt
    && a.workspacePolicy === b.workspacePolicy
    && a.executionSafetyMode === b.executionSafetyMode
    && a.monthlyBudgetUsd === b.monthlyBudgetUsd
    && a.memoryMode === b.memoryMode
    && a.defaultCwd === b.defaultCwd
    && a.mcpTeam === b.mcpTeam
    && a.mcpExtensions === b.mcpExtensions
    && a.mcpPartnerAdmin === b.mcpPartnerAdmin
    && sameStringList(a.skillIds, b.skillIds)
    && sameStringList(a.extensionIds, b.extensionIds)
    && sameStringList(a.mcpServerIds, b.mcpServerIds)
    && a.ruleEnabled === b.ruleEnabled
    && a.ruleExtensions === b.ruleExtensions
    && a.ruleKeywords === b.ruleKeywords
    && a.ruleActionLabel === b.ruleActionLabel
    && a.rulePromptTemplate === b.rulePromptTemplate
    && a.ruleResources.length === b.ruleResources.length
    && a.ruleResources.every((r, idx) => r === b.ruleResources[idx])
  );
}

type PartnerSettingSectionId =
  | "general"
  | "appearance"
  | "prompt"
  | "skills"
  | "tools"
  | "connectors"
  | "permissions"
  | "workspace"
  | "context";

interface PartnerSettingNavItem {
  id: PartnerSettingSectionId;
  label: string;
  subtitle: string;
}

function getSettingNavGroups(locale: ResolvedLocale): ReadonlyArray<{
  id: "common" | "advanced";
  group: string;
  collapsible?: boolean;
  items: readonly PartnerSettingNavItem[];
}> {
  const t = (zh: string, en: string) => trFor(locale, zh, en);
  return [
    {
      id: "common",
      group: t("常用配置", "Common"),
      collapsible: false,
      items: [
        {
          id: "general",
          label: t("基本与引擎", "General & Runtime"),
          subtitle: t(
            "设置伙伴名称、角色定位、能力与安全档位以及所用的执行引擎与模型",
            "Configure partner name, role, capability & safety tier, and execution runtime & model",
          ),
        },
        {
          id: "connectors",
          label: t("外部平台连接", "External Connections"),
          subtitle: t(
            "将该伙伴接入外部办公与社区平台，各渠道独立成对话并共享长期记忆",
            "Connect this partner to external messaging and community platforms with per-channel conversations and shared long-term memory",
          ),
        },
        {
          id: "skills",
          label: t("技能", "Skills"),
          subtitle: t(
            "从共享技能库按需启用 Skills，运行时自动同步到工作区 .agents/skills/",
            "Enable Skills on demand from the shared catalog; automatically synced to .agents/skills/ at runtime",
          ),
        },
        {
          id: "appearance",
          label: t("伙伴形象", "Partner Appearance"),
          subtitle: t(
            "用 Mofli 定制伙伴的轮廓、材质、饰品与互动表现，并支持 Studio 配置导入导出",
            "Customize your partner's shape, material, accessories, and reactions with Mofli, with Studio config import/export",
          ),
        },
      ],
    },
    {
      id: "advanced",
      group: t("高级能力", "Advanced"),
      collapsible: true,
      items: [
        {
          id: "workspace",
          label: t("工作区与记忆", "Workspace & Memory"),
          subtitle: t(
            "控制本地文件隔离边界、记忆读写策略与默认工作目录",
            "Control local file isolation boundaries, memory read/write policy, and default working directory",
          ),
        },
        {
          id: "prompt",
          label: t("专属提示词", "System Prompt"),
          subtitle: t(
            "定义伙伴的思考方式、沟通风格、专业视角与输出边界",
            "Define how this partner thinks, communicates, approaches problems, and formats output",
          ),
        },
        {
          id: "permissions",
          label: t("协作与权限", "Collaboration & Permissions"),
          subtitle: t(
            "控制该伙伴参与团队协作、拆解任务与管理其他伙伴的能力边界",
            "Control how this partner collaborates with teammates, delegates tasks, and manages other partners",
          ),
        },
        {
          id: "tools",
          label: t("小工具与 MCP", "Micro-Tools & MCP"),
          subtitle: t(
            "配置 Keyline 0-Token 小工具授权，以及为伙伴挂载共享的外部 MCP 服务",
            "Configure Keyline 0-Token Micro-Tool permissions and mount shared external MCP servers for this partner",
          ),
        },
        {
          id: "context",
          label: t("快捷呼出", "Quick Invoke"),
          subtitle: t(
            "配置在系统任意位置右键选中文本、代码或文件时快捷唤起此伙伴",
            "Configure invoking this partner from anywhere on your system when selecting text, code, or files",
          ),
        },
      ],
    },
  ];
}

const ADVANCED_SECTION_IDS = new Set<PartnerSettingSectionId>([
  "workspace",
  "prompt",
  "permissions",
  "tools",
  "context",
]);

function renderSettingSectionIcon(id: PartnerSettingSectionId) {
  switch (id) {
    case "general":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="8" cy="5.2" r="2.7" />
          <path d="M2.8 13.4c.7-2.4 2.7-3.8 5.2-3.8s4.5 1.4 5.2 3.8" />
        </svg>
      );
    case "appearance":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.4c3.4 0 5.6 2.1 5.6 5.6S11.4 13.6 8 13.6 2.4 11.5 2.4 8 4.6 2.4 8 2.4Z" />
          <circle cx="6.2" cy="7.4" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="9.8" cy="7.4" r="0.8" fill="currentColor" stroke="none" />
          <path d="M6.2 10c.5.6 1.1.9 1.8.9s1.3-.3 1.8-.9" />
        </svg>
      );
    case "prompt":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 4h10M3 8h7M3 12h9" />
        </svg>
      );
    case "skills":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6 8 2.2Z" />
          <path d="M12.5 11.2v2.4M11.3 12.4h2.4" />
        </svg>
      );
    case "tools":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1.1" />
          <rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1.1" />
          <rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1.1" />
          <rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1.1" />
        </svg>
      );
    case "connectors":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.4 9.6 9.6 6.4" />
          <path d="M7.2 4.4 8.6 3a2.6 2.6 0 0 1 3.7 3.7l-1.4 1.4" />
          <path d="M8.8 11.6 7.4 13a2.6 2.6 0 0 1-3.7-3.7l1.4-1.4" />
        </svg>
      );
    case "permissions":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.2 13 4.1v3.7c0 3.1-2.1 5.3-5 6.1-2.9-.8-5-3-5-6.1V4.1L8 2.2Z" />
          <path d="m5.9 8.1 1.4 1.4 2.9-2.9" />
        </svg>
      );
    case "workspace":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2.2 4.5a1.5 1.5 0 0 1 1.5-1.5h2.6l1.3 1.4h4.7a1.5 1.5 0 0 1 1.5 1.5v5.6a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5V4.5Z" />
        </svg>
      );
    case "context":
      return (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8.7 2.2 4.2 8.7h3.6l-.5 5.1 4.5-6.5H8.2l.5-5.1Z" />
        </svg>
      );
  }
}

export interface PartnerSavePayload {
  existing?: AgentProfile;
  draft: {
    name: string;
    roleTitle: string;
    description: string;
    avatarMofli?: AgentMofliConfig | null;
    runtimeProviderId: string;
    fallbackRuntimeProviderIds?: string[];
    runtimeOverride?: Record<string, unknown>;
    defaultCwd?: string;
    workspacePolicy: WorkspacePolicy;
    executionSafetyMode?: ExecutionSafetyMode;
    monthlyBudgetUsd?: number | null;
    memoryMode: AgentMemoryMode;
    systemPrompt: string;
    skillIds: string[];
    extensionIds: string[];
    mcpPolicy: Partial<AgentMcpPolicy>;
    contextRules: {
      enabled: boolean;
      resources: AgentContextResource[];
      extensions?: string[];
      keywords?: string[];
      actionLabel?: string;
      promptTemplate?: string;
    };
  };
}

export interface PartnerSettingsViewProps {
  organization?: Organization | null;
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  matterCountByAgent: Record<string, number>;
  probingCli: boolean;
  embedded?: boolean;
  targetAgentId?: string;
  startInCreateMode?: boolean;
  initialArchitectDraft?: PartnerArchitectDraft | null;
  initialProviderId?: string;
  onCreateModeEntered?: () => void;
  onClose?: () => void;
  onSavedAgent?: (saved: AgentProfile, wasCreating: boolean) => void;
  onSaveAgent: (payload: PartnerSavePayload) => Promise<AgentProfile | undefined>;
  onArchiveAgent: (agentId: string) => Promise<void>;
  onDiscoverCli: () => Promise<void>;
  onOpenAgentChat: (agentId: string) => void;
  onOpenChannel?: (channelId: string) => void;
  onOpenNewTask: (agentId: string) => void;
  onViewPartnerTasks: (agentId: string) => void;
  onOpenRemoteApprovalSettings?: () => void;
  onOpenGlobalConnections?: () => void;
  onShareAgent?: (agent: AgentProfile) => void;
}

export function PartnerSettingsView({
  organization,
  agents,
  providers,
  activeRunCounts,
  matterCountByAgent,
  probingCli,
  embedded = false,
  targetAgentId,
  startInCreateMode,
  initialArchitectDraft,
  initialProviderId,
  onCreateModeEntered,
  onClose,
  onSavedAgent,
  onSaveAgent,
  onArchiveAgent,
  onDiscoverCli,
  onOpenAgentChat,
  onOpenChannel,
  onOpenNewTask,
  onViewPartnerTasks,
  onOpenRemoteApprovalSettings,
  onOpenGlobalConnections,
  onShareAgent,
}: PartnerSettingsViewProps) {
  const { tr, locale, isEn } = useI18n();
  const externalProviders = useMemo(
    () => sortRuntimeProvidersByReadiness(providers.filter(isExternalRuntimeProvider)),
    [providers],
  );
  const providersById = useMemo(
    () => new Map(externalProviders.map((p) => [p.id, p])),
    [externalProviders],
  );

  const defaultProviderId = useMemo(
    () => externalProviders.find((p) => p.available)?.id
      ?? externalProviders[0]?.id
      ?? "",
    [externalProviders],
  );

  const initialAgent = useMemo(
    () => (targetAgentId ? agents.find((a) => a.id === targetAgentId) : undefined) ?? agents[0],
    // Only evaluated on mount via initializer below; keep clean memo reference
    [agents, targetAgentId],
  );
  const [selectedId, setSelectedId] = useState<string>(() => initialAgent?.id ?? "");
  const [creating, setCreating] = useState<boolean>(() => Boolean(startInCreateMode) || agents.length === 0);
  const [activeSection, setActiveSection] = useState<PartnerSettingSectionId>("general");
  const [activePresetId, setActivePresetId] = useState<string>("blank");
  const [connectorCount, setConnectorCount] = useState<number>(0);
  const [draft, setDraft] = useState<PartnerDraft>(() => (
    !startInCreateMode && initialAgent
      ? draftFromAgent(initialAgent, defaultProviderId)
      : emptyDraft(defaultProviderId, agents.length === 0)
  ));
  const [advancedRulesOpen, setAdvancedRulesOpen] = useState(false);
  const [advancedNavOpen, setAdvancedNavOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [executionBackends, setExecutionBackends] = useState<ExecutionBackendDescriptor[]>([]);
  const [partnerBackendId, setPartnerBackendId] = useState<string>("local");

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void invoke<ExecutionBackendDescriptor[]>("agent_workspace_rpc", {
        method: "execution_backends_list",
        args: {},
      })
        .then((list) => {
          if (!cancelled && Array.isArray(list)) setExecutionBackends(list);
        })
        .catch(() => {});
    }, 60);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [locale]);

  useEffect(() => {
    if (!selectedId || creating) {
      setPartnerBackendId("local");
      return;
    }
    let cancelled = false;
    void invoke<{ backendId: string }>("agent_workspace_rpc", {
      method: "execution_backend_binding_get",
      args: { agentId: selectedId },
    })
      .then((res) => {
        if (!cancelled) setPartnerBackendId(res?.backendId || "local");
      })
      .catch(() => {
        if (!cancelled) setPartnerBackendId("local");
      });
    return () => { cancelled = true; };
  }, [selectedId, creating]);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const stageScrollRef = useRef<HTMLDivElement>(null);

  // Shared catalogs (Skills, Keyline Tools, External MCP Servers) & Workspace info
  const [catalogSkills, setCatalogSkills] = useState<CatalogSkillSummary[]>([]);
  const [catalogTools, setCatalogTools] = useState<ToolRegistryRecord[]>([]);
  const [catalogMcpServers, setCatalogMcpServers] = useState<McpServerRecord[]>([]);
  const [workspaceInfo, setWorkspaceInfo] = useState<AgentWorkspaceInfo | null>(null);
  const [cwdMode, setCwdMode] = useState<"isolated" | "custom">(() => (
    !startInCreateMode && initialAgent?.defaultCwd?.trim() ? "custom" : "isolated"
  ));
  const [pickingCwd, setPickingCwd] = useState(false);
  const [revealingCwd, setRevealingCwd] = useState(false);
  const [copiedCwd, setCopiedCwd] = useState(false);
  const [cwdError, setCwdError] = useState<string | null>(null);
  const lastCustomCwdRef = useRef<string>(
    !startInCreateMode && initialAgent?.defaultCwd?.trim() ? initialAgent.defaultCwd.trim() : "",
  );
  const cwdInputRef = useRef<HTMLInputElement>(null);
  const copiedCwdTimerRef = useRef<number | null>(null);

  // Add / Edit Shared External MCP Server Modal
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [mcpTesting, setMcpTesting] = useState(false);
  const [mcpTestResult, setMcpTestResult] = useState<{
    ok: boolean;
    latencyMs: number;
    tools: { name: string; description?: string }[];
    message: string;
  } | null>(null);
  const [monthlySpendByAgent, setMonthlySpendByAgent] = useState<Record<string, {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    runCount: number;
  }>>({});
  const [editingMcpId, setEditingMcpId] = useState<string | null>(null);
  const [mcpIdInput, setMcpIdInput] = useState("");
  const [mcpNameInput, setMcpNameInput] = useState("");
  const [mcpTransportInput, setMcpTransportInput] = useState<McpServerTransport>("stdio");
  const [mcpCommandInput, setMcpCommandInput] = useState("");
  const [mcpArgsInput, setMcpArgsInput] = useState("");
  const [mcpUrlInput, setMcpUrlInput] = useState("");
  const [mcpEnvInput, setMcpEnvInput] = useState("");
  const [mcpHeadersInput, setMcpHeadersInput] = useState("");
  const [mcpSaving, setMcpSaving] = useState(false);
  const [mcpModalError, setMcpModalError] = useState<string | null>(null);

  // Inline Partner Sandbox Quick-Test (isolated readonly test without writing chat or memory)
  const [sandboxPrompt, setSandboxPrompt] = useState("");
  const [sandboxRunning, setSandboxRunning] = useState(false);
  const [sandboxResult, setSandboxResult] = useState<{
    output: string;
    durationMs: number;
    providerLabel: string;
    model: string;
  } | null>(null);
  const [sandboxError, setSandboxError] = useState<string | null>(null);

  const handleRunPartnerSandboxTest = async () => {
    const clean = sandboxPrompt.trim();
    if (!clean || sandboxRunning) return;
    setSandboxRunning(true);
    setSandboxError(null);
    setSandboxResult(null);
    try {
      const res = await workspaceRpc<{
        output: string;
        durationMs: number;
        providerLabel: string;
        model: string;
      }>("partner_sandbox_test", {
        ...(selectedAgent?.id ? { agentId: selectedAgent.id } : {}),
        name: draft.name.trim() || selectedAgent?.name || tr("沙盒伙伴", "Sandbox Partner"),
        roleTitle: draft.roleTitle.trim(),
        systemPrompt: draft.systemPrompt,
        runtimeProviderId: draft.providerId,
        ...(draft.cliModel.trim() ? { runtimeModel: draft.cliModel.trim() } : {}),
        prompt: clean,
      });
      setSandboxResult(res);
    } catch (err) {
      setSandboxError(typeof err === "string" ? err : err instanceof Error ? err.message : tr("沙盒试跑失败。", "Sandbox test failed."));
    } finally {
      setSandboxRunning(false);
    }
  };

  const selectedAgent = useMemo(
    () => (creating ? undefined : agents.find((a) => a.id === selectedId) ?? agents[0]),
    [agents, creating, selectedId],
  );

  const refreshCatalogs = useCallback(async () => {
    try {
      const [skills, tools, mcpServers] = await Promise.all([
        workspaceRpc<CatalogSkillSummary[]>("skills_list").catch(() => []),
        workspaceRpc<ToolRegistryRecord[]>("tools_list", { enabledOnly: true }).catch(() => []),
        workspaceRpc<McpServerRecord[]>("mcp_servers_list").catch(() => []),
      ]);
      setCatalogSkills(Array.isArray(skills) ? skills : []);
      setCatalogTools(Array.isArray(tools) ? tools : []);
      setCatalogMcpServers(Array.isArray(mcpServers) ? mcpServers : []);
    } catch {
      /* non-fatal catalog load */
    }
  }, []);

  useEffect(() => {
    void refreshCatalogs();
  }, [refreshCatalogs]);

  useEffect(() => {
    if (creating || !selectedAgent) {
      setWorkspaceInfo(null);
      setConnectorCount(0);
      return;
    }
    let cancelled = false;
    void workspaceRpc<AgentWorkspaceInfo>("agent_workspace_info", { id: selectedAgent.id })
      .then((info) => {
        if (!cancelled) setWorkspaceInfo(info);
      })
      .catch(() => {
        if (!cancelled) setWorkspaceInfo(null);
      });
    void workspaceRpc<unknown[]>("connectors_list", { agentId: selectedAgent.id })
      .then((list) => {
        if (!cancelled) setConnectorCount(Array.isArray(list) ? list.length : 0);
      })
      .catch(() => {
        if (!cancelled) setConnectorCount(0);
      });
    void workspaceRpc<{ byAgent?: Record<string, { inputTokens: number; outputTokens: number; estimatedCostUsd: number; runCount: number }> }>("usage_summary")
      .then((res) => {
        if (!cancelled && res?.byAgent) setMonthlySpendByAgent(res.byAgent);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [creating, selectedAgent?.id, selectedAgent?.updatedAt]);

  // Keep selectedId synchronized when agents list loads or changes
  useEffect(() => {
    if (creating) return;
    if (agents.length === 0) {
      setCreating(true);
      setActivePresetId("blank");
      setDraft(emptyDraft(defaultProviderId, true));
      setAdvancedRulesOpen(false);
      return;
    }
    if (!selectedId || !agents.some((a) => a.id === selectedId)) {
      const first = agents[0]!;
      setSelectedId(first.id);
      setDraft(draftFromAgent(first, defaultProviderId));
      setAdvancedRulesOpen(false);
    }
  }, [agents, creating, defaultProviderId, selectedId]);

  // Enter Create Mode when triggered externally (e.g. from QuickCreatePartnerModal detailed config link)
  useEffect(() => {
    if (!startInCreateMode) return;
    setCreating(true);
    const base = emptyDraft(initialProviderId || defaultProviderId, agents.length === 0);
    if (initialArchitectDraft) {
      setActivePresetId("architect");
      setDraft({
        ...base,
        name: initialArchitectDraft.name,
        roleTitle: initialArchitectDraft.roleTitle,
        description: initialArchitectDraft.description,
        systemPrompt: initialArchitectDraft.systemPrompt,
        avatarMofli: initialArchitectDraft.avatarMofli,
        skillIds: initialArchitectDraft.skillIds.length > 0 ? initialArchitectDraft.skillIds : base.skillIds,
        defaultCwd: initialArchitectDraft.defaultCwd,
        workspacePolicy: initialArchitectDraft.workspacePolicy,
        ruleResources: initialArchitectDraft.ruleResources.length > 0 ? initialArchitectDraft.ruleResources : base.ruleResources,
        ruleKeywords: initialArchitectDraft.ruleKeywords.join(", "),
        ruleActionLabel: initialArchitectDraft.ruleActionLabel,
      });
      const customCwd = initialArchitectDraft.defaultCwd.trim();
      setCwdMode(customCwd ? "custom" : "isolated");
      lastCustomCwdRef.current = customCwd;
    } else {
      setActivePresetId("blank");
      setDraft(base);
      setCwdMode("isolated");
      lastCustomCwdRef.current = "";
    }
    setCwdError(null);
    setAdvancedRulesOpen(false);
    setMoreMenuOpen(false);
    setConfirmRemove(false);
    setSavedToast(false);
    onCreateModeEntered?.();
  }, [startInCreateMode, initialArchitectDraft, initialProviderId, defaultProviderId, agents.length, onCreateModeEntered]);

  // Sync draft when switching selected partner or after backend save updates the agent
  const selectedAgentKey = selectedAgent
    ? `${selectedAgent.id}:${selectedAgent.updatedAt}`
    : "";
  useEffect(() => {
    if (creating || !selectedAgent) return;
    const synced = draftFromAgent(selectedAgent, defaultProviderId);
    setDraft(synced);
    setCwdMode(synced.defaultCwd.trim() ? "custom" : "isolated");
    lastCustomCwdRef.current = synced.defaultCwd.trim();
    setCwdError(null);
    setAdvancedRulesOpen(false);
    setMoreMenuOpen(false);
    setConfirmRemove(false);
  }, [creating, selectedAgentKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    if (copiedCwdTimerRef.current !== null) {
      window.clearTimeout(copiedCwdTimerRef.current);
    }
  }, []);

  // Close more menu on outside click / Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && moreMenuRef.current?.contains(target)) return;
      setMoreMenuOpen(false);
      setConfirmRemove(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreMenuOpen(false);
        setConfirmRemove(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  const baselineDraft = useMemo(
    () => (selectedAgent ? draftFromAgent(selectedAgent, defaultProviderId) : emptyDraft(defaultProviderId, agents.length === 0)),
    [selectedAgent, defaultProviderId, agents.length],
  );
  const isDirty = creating ? draft.name.trim().length > 0 : !sameDraft(draft, baselineDraft);

  const sectionDirty = useMemo<Record<PartnerSettingSectionId, boolean>>(() => {
    if (creating) {
      return {
        general: false,
        appearance: draft.avatarMofli != null,
        prompt: draft.systemPrompt.trim().length > 0,
        skills: draft.skillIds.length > 0,
        tools: draft.mcpServerIds.length > 0 || !draft.mcpExtensions,
        connectors: false,
        permissions: (
          draft.executionSafetyMode !== "workspace_write"
          || draft.monthlyBudgetUsd.trim().length > 0
          || draft.mcpPartnerAdmin
          || !draft.mcpTeam
        ),
        workspace: (
          draft.defaultCwd.trim().length > 0
          || draft.workspacePolicy !== "isolated_dir"
          || draft.memoryMode !== "read_global_write_private"
        ),
        context: Boolean(
          draft.ruleExtensions.trim()
          || draft.ruleKeywords.trim()
          || draft.ruleActionLabel.trim()
          || draft.rulePromptTemplate.trim(),
        ),
      };
    }
    return {
      general: (
        draft.name !== baselineDraft.name
        || draft.roleTitle !== baselineDraft.roleTitle
        || draft.description !== baselineDraft.description
        || draft.providerId !== baselineDraft.providerId
        || draft.pinProviderSlot !== baselineDraft.pinProviderSlot
        || !sameStringList(draft.fallbackRuntimeProviderIds, baselineDraft.fallbackRuntimeProviderIds)
        || draft.cliModel !== baselineDraft.cliModel
      ),
      appearance: !sameMofliConfig(draft.avatarMofli, baselineDraft.avatarMofli),
      prompt: draft.systemPrompt !== baselineDraft.systemPrompt,
      skills: !sameStringList(draft.skillIds, baselineDraft.skillIds),
      tools: (
        draft.mcpExtensions !== baselineDraft.mcpExtensions
        || !sameStringList(draft.extensionIds, baselineDraft.extensionIds)
        || !sameStringList(draft.mcpServerIds, baselineDraft.mcpServerIds)
      ),
      connectors: false,
      permissions: (
        draft.executionSafetyMode !== baselineDraft.executionSafetyMode
        || draft.monthlyBudgetUsd !== baselineDraft.monthlyBudgetUsd
        || draft.mcpTeam !== baselineDraft.mcpTeam
        || draft.mcpPartnerAdmin !== baselineDraft.mcpPartnerAdmin
      ),
      workspace: (
        draft.workspacePolicy !== baselineDraft.workspacePolicy
        || draft.memoryMode !== baselineDraft.memoryMode
        || draft.defaultCwd !== baselineDraft.defaultCwd
      ),
      context: (
        draft.ruleEnabled !== baselineDraft.ruleEnabled
        || draft.ruleExtensions !== baselineDraft.ruleExtensions
        || draft.ruleKeywords !== baselineDraft.ruleKeywords
        || draft.ruleActionLabel !== baselineDraft.ruleActionLabel
        || draft.rulePromptTemplate !== baselineDraft.rulePromptTemplate
        || draft.ruleResources.length !== baselineDraft.ruleResources.length
        || draft.ruleResources.some((r, idx) => r !== baselineDraft.ruleResources[idx])
      ),
    };
  }, [baselineDraft, creating, draft]);

  const handleSelectSection = useCallback((next: PartnerSettingSectionId) => {
    setActiveSection(next);
    stageScrollRef.current?.scrollTo({ top: 0 });
  }, []);

  const selectedProvider = providersById.get(draft.providerId);
  const hasValidProvider = Boolean(selectedProvider);
  const activeCapabilityTier = useMemo(
    () => detectPartnerCapabilityTier(draft),
    [
      draft.executionSafetyMode,
      draft.workspacePolicy,
      draft.memoryMode,
      draft.mcpTeam,
      draft.mcpPartnerAdmin,
    ],
  );

  useEffect(() => {
    if (creating && !draft.providerId && defaultProviderId) {
      setDraft((prev) => (prev.providerId ? prev : { ...prev, providerId: defaultProviderId }));
    }
  }, [creating, defaultProviderId, draft.providerId]);

  const handleStartCreate = useCallback(() => {
    setCreating(true);
    setActivePresetId("blank");
    setDraft(emptyDraft(defaultProviderId, agents.length === 0));
    setCwdMode("isolated");
    lastCustomCwdRef.current = "";
    setCwdError(null);
    setAdvancedRulesOpen(false);
    setMoreMenuOpen(false);
    setConfirmRemove(false);
    setSavedToast(false);
  }, [defaultProviderId, agents.length]);

  const handleSelectAgent = useCallback((agent: AgentProfile) => {
    setCreating(false);
    setSelectedId(agent.id);
    const nextDraft = draftFromAgent(agent, defaultProviderId);
    setDraft(nextDraft);
    setCwdMode(nextDraft.defaultCwd.trim() ? "custom" : "isolated");
    lastCustomCwdRef.current = nextDraft.defaultCwd.trim();
    setCwdError(null);
    setAdvancedRulesOpen(false);
    setMoreMenuOpen(false);
    setConfirmRemove(false);
    setSavedToast(false);
  }, [defaultProviderId]);

  const existingTeamPalette = useMemo<PartnerPaletteUsage[]>(() => (
    agents
      .filter((a) => creating || a.id !== selectedAgent?.id)
      .map((a) => extractMofliPaletteUsage(resolvePartnerMofliConfig(a), a.name))
      .filter((entry): entry is PartnerPaletteUsage => Boolean(entry))
  ), [agents, creating, selectedAgent?.id]);

  const handleApplyPreset = useCallback((preset: PartnerPreset) => {
    setActivePresetId(preset.id);
    const designedPresetMofli = preset.id === "blank"
      ? undefined
      : designDistinctPartnerAppearance({
          name: preset.name,
          roleTitle: preset.roleTitle,
          description: preset.description,
          isSecretary: preset.id === "chief",
          existingPalette: existingTeamPalette,
        }).mofli;
    setDraft((prev) => ({
      ...prev,
      name: preset.name,
      roleTitle: preset.roleTitle,
      description: preset.description,
      avatarMofli: designedPresetMofli,
      systemPrompt: preset.systemPrompt,
      ruleResources: [...preset.resources],
    }));
  }, [existingTeamPalette]);

  const handleReset = useCallback(() => {
    setCwdError(null);
    if (creating) {
      if (embedded && onClose) {
        onClose();
        return;
      }
      if (agents[0]) {
        handleSelectAgent(agents[0]);
      } else {
        setDraft(emptyDraft(defaultProviderId, true));
        setCwdMode("isolated");
        lastCustomCwdRef.current = "";
      }
      return;
    }
    if (selectedAgent) {
      const restored = draftFromAgent(selectedAgent, defaultProviderId);
      setDraft(restored);
      setCwdMode(restored.defaultCwd.trim() ? "custom" : "isolated");
      lastCustomCwdRef.current = restored.defaultCwd.trim();
    }
  }, [agents, creating, defaultProviderId, embedded, handleSelectAgent, onClose, selectedAgent]);

  const handleSwitchCwdMode = useCallback((nextMode: "isolated" | "custom") => {
    setCwdError(null);
    setCwdMode(nextMode);
    if (nextMode === "isolated") {
      if (draft.defaultCwd.trim()) {
        lastCustomCwdRef.current = draft.defaultCwd.trim();
      }
      setDraft((prev) => (prev.defaultCwd ? { ...prev, defaultCwd: "" } : prev));
      return;
    }
    const remembered = lastCustomCwdRef.current;
    if (!draft.defaultCwd.trim() && remembered) {
      setDraft((prev) => ({ ...prev, defaultCwd: remembered }));
    }
    window.requestAnimationFrame(() => cwdInputRef.current?.focus());
  }, [draft.defaultCwd]);

  const handlePickDefaultCwd = useCallback(async () => {
    if (pickingCwd) return;
    setPickingCwd(true);
    setCwdError(null);
    try {
      const picked = await invoke<string | null>("agent_pick_directory", {
        title: tr("选择默认工作目录", "Select Default Working Directory"),
      });
      if (picked && picked.trim()) {
        const next = picked.trim();
        lastCustomCwdRef.current = next;
        setCwdMode("custom");
        setDraft((prev) => ({ ...prev, defaultCwd: next }));
      }
    } catch (err) {
      setCwdError(errorMessageText(err));
    } finally {
      setPickingCwd(false);
    }
  }, [pickingCwd, tr]);

  const handleRevealCwd = useCallback(async (rootKey: "agent" | "agent_personal") => {
    if (creating || !selectedAgent || revealingCwd) return;
    setRevealingCwd(true);
    setCwdError(null);
    try {
      await invoke("agent_workspace_reveal", {
        scope: "agent",
        agentId: selectedAgent.id,
        taskId: null,
        orgId: null,
        rootKey,
        relativePath: null,
      });
    } catch (err) {
      setCwdError(errorMessageText(err));
    } finally {
      setRevealingCwd(false);
    }
  }, [creating, revealingCwd, selectedAgent]);

  const handleCopyCwd = useCallback(async (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) return;
    setCwdError(null);
    try {
      await navigator.clipboard.writeText(trimmed);
      setCopiedCwd(true);
      if (copiedCwdTimerRef.current !== null) {
        window.clearTimeout(copiedCwdTimerRef.current);
      }
      copiedCwdTimerRef.current = window.setTimeout(() => {
        setCopiedCwd(false);
        copiedCwdTimerRef.current = null;
      }, 1600);
    } catch {
      setCwdError(tr("无法写入系统剪贴板。", "Unable to write to the system clipboard."));
    }
  }, [tr]);

  const handleSubmit = useCallback(async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmedName = draft.name.trim();
    if (!trimmedName || !hasValidProvider || saving) return;
    if (!creating && !isDirty) return;

    const wasCreating = creating;
    const existing = creating ? undefined : selectedAgent;
    const nextRuntimeOverride = withAgentPinProviderSlot(
      withAgentModelOverride(existing?.runtimeOverride, draft.cliModel),
      draft.pinProviderSlot,
    );
    const extensionsList = draft.ruleExtensions.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const keywordsList = draft.ruleKeywords.split(/[,，]+/).map((s) => s.trim()).filter(Boolean);

    const persistedAvatarMofli = wasCreating && draft.avatarMofli == null
      ? designDistinctPartnerAppearance({
          name: trimmedName,
          roleTitle: draft.roleTitle.trim(),
          description: draft.description.trim(),
          isSecretary: agents.length === 0,
          existingPalette: existingTeamPalette,
        }).mofli
      : draft.avatarMofli;

    setSaving(true);
    try {
      const saved = await onSaveAgent({
        existing,
        draft: {
          name: trimmedName,
          roleTitle: draft.roleTitle.trim(),
          description: draft.description.trim(),
          ...(persistedAvatarMofli !== undefined ? { avatarMofli: persistedAvatarMofli } : {}),
          runtimeProviderId: draft.providerId,
          fallbackRuntimeProviderIds: draft.fallbackRuntimeProviderIds.filter((id) => id !== draft.providerId),
          ...(nextRuntimeOverride ? { runtimeOverride: nextRuntimeOverride } : {}),
          defaultCwd: draft.defaultCwd.trim() || undefined,
          workspacePolicy: draft.workspacePolicy,
          executionSafetyMode: draft.executionSafetyMode,
          monthlyBudgetUsd: draft.monthlyBudgetUsd.trim() !== "" && Number.isFinite(Number(draft.monthlyBudgetUsd))
            ? Math.max(0, Number(draft.monthlyBudgetUsd))
            : null,
          memoryMode: draft.memoryMode,
          systemPrompt: draft.systemPrompt.trim(),
          skillIds: draft.skillIds,
          extensionIds: draft.extensionIds,
          mcpPolicy: {
            team: draft.mcpTeam,
            extensions: draft.mcpExtensions,
            partnerAdmin: draft.mcpPartnerAdmin,
            serverIds: draft.mcpServerIds,
          },
          contextRules: {
            enabled: draft.ruleEnabled,
            resources: draft.ruleResources,
            ...(extensionsList.length ? { extensions: extensionsList } : {}),
            ...(keywordsList.length ? { keywords: keywordsList } : {}),
            ...(draft.ruleActionLabel.trim() ? { actionLabel: draft.ruleActionLabel.trim() } : {}),
            ...(draft.rulePromptTemplate.trim() ? { promptTemplate: draft.rulePromptTemplate.trim() } : {}),
          },
        },
      });
      if (saved) {
        if (executionBackends.length > 1) {
          await invoke("agent_workspace_rpc", {
            method: "execution_backend_binding_set",
            args: {
              scope: "partner",
              targetId: saved.id,
              backendId: partnerBackendId || "local",
            },
          }).catch(() => {});
        }
        const nextDraft = draftFromAgent(saved, defaultProviderId);
        setCreating(false);
        setSelectedId(saved.id);
        setDraft(nextDraft);
        setCwdMode(nextDraft.defaultCwd.trim() ? "custom" : "isolated");
        lastCustomCwdRef.current = nextDraft.defaultCwd.trim();
        setCwdError(null);
        setSavedToast(true);
        window.setTimeout(() => setSavedToast(false), 1800);
        onSavedAgent?.(saved, wasCreating);
      }
    } finally {
      setSaving(false);
    }
  }, [agents.length, creating, defaultProviderId, draft, existingTeamPalette, hasValidProvider, isDirty, onSaveAgent, onSavedAgent, saving, selectedAgent]);

  // Support Cmd+S / Ctrl+S inside partner settings
  useEffect(() => {
    const mac = navigator.platform.toLowerCase().includes("mac");
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = mac ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "s") return;
      if (!draft.name.trim() || !hasValidProvider || (!creating && !isDirty)) return;
      event.preventDefault();
      void handleSubmit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [creating, draft.name, handleSubmit, hasValidProvider, isDirty]);

  const handleConfirmRemove = async () => {
    if (!selectedAgent || removing) return;
    setRemoving(true);
    try {
      const remaining = agents.filter((a) => a.id !== selectedAgent.id);
      await onArchiveAgent(selectedAgent.id);
      setMoreMenuOpen(false);
      setConfirmRemove(false);
      if (embedded && onClose) {
        onClose();
        return;
      }
      if (remaining[0]) {
        setSelectedId(remaining[0].id);
      } else {
        setCreating(true);
        setDraft(emptyDraft(defaultProviderId, true));
      }
    } finally {
      setRemoving(false);
    }
  };

  const selectedBusy = selectedAgent ? (activeRunCounts.byAgent[selectedAgent.id] ?? 0) > 0 : false;
  const selectedMatterCount = selectedAgent ? (matterCountByAgent[selectedAgent.id] ?? 0) : 0;
  const selectedProviderLive = selectedAgent ? providersById.get(selectedAgent.runtimeProviderId) : selectedProvider;
  const selectedStatus: "busy" | "ready" | "offline" = selectedBusy
    ? "busy"
    : selectedProviderLive?.available
      ? "ready"
      : "offline";

  const advancedRulesConfiguredCount = [
    draft.ruleExtensions.trim(),
    draft.ruleKeywords.trim(),
    draft.ruleActionLabel.trim(),
    draft.rulePromptTemplate.trim(),
  ].filter(Boolean).length;

  const enabledSkills = useMemo(
    () => catalogSkills.filter((skill) => skill.enabled && skill.source !== "builtin"),
    [catalogSkills],
  );
  const enabledSkillIdSet = useMemo(
    () => new Set(enabledSkills.map((s) => s.id)),
    [enabledSkills],
  );
  const selectedSkillCount = useMemo(
    () => (enabledSkills.length > 0
      ? draft.skillIds.filter((id) => enabledSkillIdSet.has(id)).length
      : draft.skillIds.length),
    [draft.skillIds, enabledSkillIdSet, enabledSkills.length],
  );
  const allowAllTools = draft.extensionIds.includes("*");

  const toggleResource = (res: AgentContextResource) => {
    setDraft((prev) => ({
      ...prev,
      ruleResources: prev.ruleResources.includes(res)
        ? prev.ruleResources.filter((x) => x !== res)
        : [...prev.ruleResources, res],
    }));
  };

  const toggleSkill = (skillId: string) => {
    setDraft((prev) => ({
      ...prev,
      skillIds: prev.skillIds.includes(skillId)
        ? prev.skillIds.filter((id) => id !== skillId)
        : [...prev.skillIds, skillId],
    }));
  };

  const toggleToolId = (toolId: string) => {
    setDraft((prev) => {
      const current = prev.extensionIds.filter((id) => id !== "*");
      return {
        ...prev,
        extensionIds: current.includes(toolId)
          ? current.filter((id) => id !== toolId)
          : [...current, toolId],
      };
    });
  };

  const toggleMcpServer = (serverId: string) => {
    setDraft((prev) => ({
      ...prev,
      mcpServerIds: prev.mcpServerIds.includes(serverId)
        ? prev.mcpServerIds.filter((id) => id !== serverId)
        : [...prev.mcpServerIds, serverId],
    }));
  };

  const openAddMcpModal = () => {
    setEditingMcpId(null);
    setMcpIdInput("");
    setMcpNameInput("");
    setMcpTransportInput("stdio");
    setMcpCommandInput("");
    setMcpArgsInput("");
    setMcpUrlInput("");
    setMcpEnvInput("");
    setMcpHeadersInput("");
    setMcpModalError(null);
    setMcpTestResult(null);
    setMcpModalOpen(true);
  };

  const openEditMcpModal = (srv: McpServerRecord) => {
    setEditingMcpId(srv.id);
    setMcpIdInput(srv.id);
    setMcpNameInput(srv.name);
    setMcpTransportInput(srv.transport);
    setMcpCommandInput(srv.command ?? "");
    setMcpArgsInput(srv.args.join(" "));
    setMcpUrlInput(srv.url ?? "");
    setMcpEnvInput(formatKeyValueLines(srv.env, "="));
    setMcpHeadersInput(formatKeyValueLines(srv.headers, ":"));
    setMcpModalError(null);
    setMcpTestResult(null);
    setMcpModalOpen(true);
  };

  const handleTestMcpServer = async () => {
    if (mcpTesting) return;
    setMcpTesting(true);
    setMcpTestResult(null);
    setMcpModalError(null);
    try {
      const res = await workspaceRpc<{
        ok: boolean;
        latencyMs: number;
        tools: { name: string; description?: string }[];
        message: string;
      }>("mcp_server_test", {
        transport: mcpTransportInput,
        ...(mcpTransportInput === "stdio"
          ? {
              command: mcpCommandInput.trim(),
              args: parseCliArgsText(mcpArgsInput),
              env: parseKeyValueLines(mcpEnvInput, "="),
            }
          : {
              url: mcpUrlInput.trim(),
              headers: parseKeyValueLines(mcpHeadersInput, ":"),
            }),
      });
      setMcpTestResult(res);
    } catch (failure) {
      setMcpTestResult({
        ok: false,
        latencyMs: 0,
        tools: [],
        message: typeof failure === "string" ? failure : tr("测试连接失败。", "Connection test failed."),
      });
    } finally {
      setMcpTesting(false);
    }
  };

  const handleSaveMcpServer = async () => {
    const name = mcpNameInput.trim();
    if (!name) {
      setMcpModalError(tr("请填写外部 MCP 服务名称。", "Please enter a name for the external MCP server."));
      return;
    }
    if (mcpTransportInput === "stdio" && !mcpCommandInput.trim()) {
      setMcpModalError(tr("stdio 协议需要填写启动命令（如 npx、uvx、node 等）。", "The stdio transport requires a launch command (e.g., npx, uvx, node)."));
      return;
    }
    if (mcpTransportInput !== "stdio" && !mcpUrlInput.trim()) {
      setMcpModalError(tr("HTTP / SSE 协议需要填写服务地址（http:// 或 https://）。", "HTTP / SSE transport requires a server URL (http:// or https://)."));
      return;
    }
    setMcpSaving(true);
    setMcpModalError(null);
    try {
      const saved = await workspaceRpc<McpServerRecord>("mcp_server_upsert", {
        ...(editingMcpId ? { id: editingMcpId } : (mcpIdInput.trim() ? { id: mcpIdInput.trim() } : {})),
        name,
        transport: mcpTransportInput,
        ...(mcpTransportInput === "stdio"
          ? {
            command: mcpCommandInput.trim(),
            args: parseCliArgsText(mcpArgsInput),
            env: parseKeyValueLines(mcpEnvInput, "="),
          }
          : {
            url: mcpUrlInput.trim(),
            headers: parseKeyValueLines(mcpHeadersInput, ":"),
          }),
        enabled: true,
      });
      await refreshCatalogs();
      if (!editingMcpId) {
        setDraft((prev) => (
          prev.mcpServerIds.includes(saved.id) ? prev : { ...prev, mcpServerIds: [...prev.mcpServerIds, saved.id] }
        ));
      }
      setMcpModalOpen(false);
    } catch (err) {
      setMcpModalError(errorMessageText(err));
    } finally {
      setMcpSaving(false);
    }
  };

  const handleDeleteMcpServer = async (serverId: string) => {
    try {
      await workspaceRpc("mcp_server_delete", { id: serverId });
      await refreshCatalogs();
      setDraft((prev) => ({
        ...prev,
        mcpServerIds: prev.mcpServerIds.filter((id) => id !== serverId),
      }));
    } catch {
      /* ignore */
    }
  };

  const settingNavGroups = useMemo(() => getSettingNavGroups(locale), [locale]);
  const partnerPresets = useMemo(() => getPartnerPresets(locale), [locale]);
  const settingSectionMeta = useMemo<Record<PartnerSettingSectionId, PartnerSettingNavItem>>(
    () => Object.fromEntries(
      settingNavGroups.flatMap((g) => g.items.map((item) => [item.id, item])),
    ) as Record<PartnerSettingSectionId, PartnerSettingNavItem>,
    [settingNavGroups],
  );
  const activeSectionMeta = settingSectionMeta[activeSection];
  const navBadges: Partial<Record<PartnerSettingSectionId, string>> = {
    ...(selectedSkillCount > 0 ? { skills: String(selectedSkillCount) } : {}),
    ...(draft.mcpServerIds.length > 0 ? { tools: String(draft.mcpServerIds.length) } : {}),
    ...(connectorCount > 0 ? { connectors: String(connectorCount) } : {}),
    ...(draft.mcpPartnerAdmin ? { permissions: tr("管理", "Admin") } : {}),
    ...(draft.ruleEnabled ? { context: tr("已开", "On") } : {}),
  };

  const previewPartnerIdentity = useMemo(() => ({
    id: creating ? undefined : selectedAgent?.id,
    name: draft.name.trim() || selectedAgent?.name || tr("新伙伴", "New Partner"),
    roleTitle: draft.roleTitle.trim() || selectedAgent?.roleTitle,
    description: draft.description.trim() || selectedAgent?.description,
    isSecretary: creating ? agents.length === 0 : selectedAgent?.isSecretary,
    avatar: creating ? undefined : selectedAgent?.avatar,
  }), [agents.length, creating, draft.description, draft.name, draft.roleTitle, selectedAgent, tr]);

  const resolvedDraftMofli = useMemo(() => {
    if (draft.avatarMofli) {
      return resolvePartnerMofliConfig(previewPartnerIdentity, draft.avatarMofli);
    }
    if (creating) {
      return designDistinctPartnerAppearance({
        name: previewPartnerIdentity.name,
        roleTitle: previewPartnerIdentity.roleTitle,
        description: previewPartnerIdentity.description,
        isSecretary: previewPartnerIdentity.isSecretary,
        existingPalette: existingTeamPalette,
      }).mofli as unknown as ReturnType<typeof resolvePartnerMofliConfig>;
    }
    const effectiveIdentity = draft.avatarMofli === null
      ? { ...previewPartnerIdentity, avatar: undefined }
      : previewPartnerIdentity;
    return resolvePartnerMofliConfig(effectiveIdentity);
  }, [creating, draft.avatarMofli, existingTeamPalette, previewPartnerIdentity]);
  const draftAppearanceSummary = useMemo(
    () => describePartnerAppearance(resolvedDraftMofli),
    [resolvedDraftMofli, locale],
  );

  const settingsNavRail = (
    <aside className="pp-chat-sessions-pane pp-partner-nav-pane" aria-label={tr("伙伴设置分组", "Partner settings sections")}>
      <div className="pp-partner-nav-identity">
        <PartnerAvatar
          agent={previewPartnerIdentity}
          mofliConfig={resolvedDraftMofli}
          size="sm"
          dotState={!creating && selectedAgent ? selectedStatus : undefined}
        />
        <div className="pp-partner-nav-id-copy">
          <span className="pp-partner-nav-id-name">
            {creating ? (draft.name.trim() || tr("新建伙伴", "New Partner")) : (draft.name.trim() || selectedAgent?.name || tr("伙伴", "Partner"))}
          </span>
          <span className="pp-partner-nav-id-sub">
            {creating
              ? (selectedProvider ? runtimeShortLabel(selectedProvider) : tr("选择执行引擎", "Select a runtime"))
              : `${selectedAgent?.roleTitle ? `${selectedAgent.roleTitle} · ` : ""}${runtimeShortLabel(selectedProviderLive)}`}
          </span>
        </div>
        {!creating && selectedAgent && (
          <div className="pp-header-more" ref={moreMenuRef}>
            <Tooltip content={tr("更多操作", "More actions")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-topbar-icon-btn pp-partner-nav-more-btn"
                data-active={moreMenuOpen || undefined}
                aria-label={tr("更多伙伴操作", "More partner actions")}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => {
                  setMoreMenuOpen((open) => !open);
                  setConfirmRemove(false);
                }}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle cx="8" cy="4.25" r="1.05" />
                  <circle cx="8" cy="8" r="1.05" />
                  <circle cx="8" cy="11.75" r="1.05" />
                </svg>
              </button>
            )} />
            {moreMenuOpen && (
              <div className="pp-header-menu pp-partner-more-menu pp-partner-nav-menu" role="menu" aria-label={tr("伙伴操作", "Partner actions")}>
                {confirmRemove ? (
                  <div className="pp-partner-remove-confirm">
                    <span className="pp-header-menu-title">{tr("确认移除「{name}」？", "Remove \"{name}\"?", { name: selectedAgent.name })}</span>
                    <span className="pp-header-menu-sub">{tr("历史对话与记忆仍会安全保留。", "Past conversations and memory will remain safely preserved.")}</span>
                    <div className="pp-partner-remove-btns">
                      <Button variant="text" size="small" disabled={removing} onClick={() => setConfirmRemove(false)}>
                        {tr("取消", "Cancel")}
                      </Button>
                      <Button variant="glass" size="small" data-destructive="" disabled={removing}
                        onClick={() => { void handleConfirmRemove(); }}>
                        {removing ? tr("移除中…", "Removing…") : tr("确认移除", "Remove")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="pp-header-menu-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onOpenNewTask(selectedAgent.id);
                      }}
                    >
                      <span className="pp-header-menu-copy">
                        <span className="pp-header-menu-title">{tr("派发新任务", "Dispatch New Task")}</span>
                        <span className="pp-header-menu-sub">{tr("将后台事项直接指派给此伙伴", "Assign a background matter directly to this partner")}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pp-header-menu-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onViewPartnerTasks(selectedAgent.id);
                      }}
                    >
                      <span className="pp-header-menu-copy">
                        <span className="pp-header-menu-title">{tr("查看参与的任务", "View Assigned Tasks")}</span>
                        <span className="pp-header-menu-sub">{tr("在「任务」页按此伙伴筛选", "Filter the Tasks view by this partner")}</span>
                      </span>
                      {selectedMatterCount > 0 && (
                        <span className="pp-header-menu-badge">{selectedMatterCount}</span>
                      )}
                    </button>
                    <div className="pp-header-menu-sep" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className="pp-header-menu-item pp-header-menu-item-danger"
                      onClick={() => setConfirmRemove(true)}
                    >
                      <span className="pp-header-menu-copy">
                        <span className="pp-header-menu-title">{tr("移除伙伴", "Remove Partner")}</span>
                        <span className="pp-header-menu-sub">{tr("从当前空间归档，不再参与协作", "Archive from this space so they no longer participate")}</span>
                      </span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <nav className="pp-chat-rail-scroll pp-partner-nav-scroll" aria-label={tr("设置分组导航", "Settings section navigation")}>
        {settingNavGroups.map((group) => {
          const hasActiveChild = group.items.some((item) => item.id === activeSection);
          const hasDirtyChild = group.items.some((item) => sectionDirty[item.id]);
          const isCollapsible = Boolean(group.collapsible);
          const expanded = !isCollapsible || advancedNavOpen || hasActiveChild || hasDirtyChild;
          const badgeCount = isCollapsible
            ? group.items.filter((item) => Boolean(navBadges[item.id])).length
            : 0;
          return (
            <div key={group.id} className="pp-conv-group">
              {isCollapsible ? (
                <button
                  type="button"
                  className="pp-rail-group-head pp-partner-nav-collapse-btn"
                  aria-expanded={expanded}
                  onClick={() => setAdvancedNavOpen((open) => !open)}
                >
                  <span>{group.group}</span>
                  <span className="pp-partner-nav-collapse-meta">
                    {!expanded && badgeCount > 0 && (
                      <span className="pp-partner-nav-badge">{badgeCount}</span>
                    )}
                    <span className="pp-partner-nav-chev" data-open={expanded || undefined} aria-hidden="true">›</span>
                  </span>
                </button>
              ) : (
                <div className="pp-rail-group-head">
                  <span>{group.group}</span>
                </div>
              )}
              {expanded && group.items.map((item) => {
                const isActive = activeSection === item.id;
                const badge = navBadges[item.id];
                const dirty = sectionDirty[item.id];
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="pp-partner-nav-item"
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => {
                      if (ADVANCED_SECTION_IDS.has(item.id)) setAdvancedNavOpen(true);
                      handleSelectSection(item.id);
                    }}
                  >
                    <span className="pp-partner-nav-icon">{renderSettingSectionIcon(item.id)}</span>
                    <span className="pp-partner-nav-label">{item.label}</span>
                    <span className="pp-partner-nav-trail">
                      {dirty && <span className="pp-partner-nav-dirty" title={tr("有未保存更改", "Unsaved changes")} aria-hidden="true" />}
                      {badge && <span className="pp-partner-nav-badge">{badge}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>
    </aside>
  );

  const stageNode = (
        <section
          className="pp-partner-stage"
          aria-label={creating
            ? tr("新建伙伴", "New Partner")
            : tr("{name}设定", "{name} Settings", { name: selectedAgent?.name ?? tr("伙伴", "Partner") })}
        >
          <div className="pp-partner-scroll" ref={stageScrollRef}>
            <form className="pp-partner-sheet" onSubmit={(e) => { void handleSubmit(e); }}>
              {/* Active Section Header */}
              <div className="pp-partner-section-banner">
                <div className="pp-partner-section-banner-copy">
                  <h2 className="pp-partner-hero-name">{activeSectionMeta.label}</h2>
                  <p className="pp-partner-hero-sub">{activeSectionMeta.subtitle}</p>
                </div>
                {!creating && selectedAgent && onShareAgent && activeSection === "general" && (
                  <Button
                    type="button"
                    size="small"
                    variant="glass"
                    onClick={() => onShareAgent(selectedAgent)}
                  >
                    {tr("一键分享伙伴", "Share Partner")}
                  </Button>
                )}
                {creating && activeSection === "general" && (
                  <div className="pp-partner-presets" role="group" aria-label={tr("快捷模板", "Quick templates")}>
                    {partnerPresets.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className="pp-partner-preset-chip"
                        data-active={activePresetId === preset.id || undefined}
                        onClick={() => handleApplyPreset(preset)}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Section 1 & 2: 基本与引擎 */}
              {activeSection === "general" && (
                <>
                  <div className="pp-set-section">
                    <div className="pp-set-section-head">
                      <h3>{tr("伙伴形象", "Partner Appearance")}</h3>
                    </div>
                    <div className="pp-set-card pp-mofli-quick-row">
                      <div className="pp-mofli-quick-lead">
                        <PartnerAvatar
                          agent={previewPartnerIdentity}
                          mofliConfig={resolvedDraftMofli}
                          size="lg"
                          interactive
                        />
                        <div className="pp-mofli-quick-copy">
                          <strong>{draft.name.trim() || selectedAgent?.name || tr("新伙伴", "New Partner")}</strong>
                          <span>
                            {draftAppearanceSummary
                              ? tr(
                                  "{summary} · 佩戴 {count} 件饰品{designed}",
                                  "{summary} · {count} {accessories}{designed}",
                                  {
                                    summary: draftAppearanceSummary.summary,
                                    count: resolvedDraftMofli.attachments.length,
                                    accessories: resolvedDraftMofli.attachments.length === 1 ? "accessory" : "accessories",
                                    designed: draft.avatarMofli ? tr("（已设计）", " (Customized)") : "",
                                  },
                                )
                              : tr("按角色自动匹配 Mofli 形象，对话运行时自动联动动作", "Auto-matched Mofli appearance based on role, animated during chats and runs")}
                          </span>
                        </div>
                      </div>
                      <div className="pp-mofli-quick-actions">
                        <Button
                          type="button"
                          variant="text"
                          size="small"
                          onClick={() => setDraft((prev) => ({
                            ...prev,
                            avatarMofli: randomizePartnerMofli(resolvedDraftMofli) as AgentMofliConfig,
                          }))}
                        >
                          {tr("随机换一个", "Randomize")}
                        </Button>
                        <Button
                          type="button"
                          variant="glass"
                          size="small"
                          onClick={() => handleSelectSection("appearance")}
                        >
                          {tr("自定义形象 →", "Customize →")}
                        </Button>
                      </div>
                    </div>
                  </div>

                  <div className="pp-set-section">
                    <div className="pp-set-section-head">
                      <h3>{tr("基本资料", "Profile")}</h3>
                    </div>
                    <div className="pp-set-card">
                      <div className="pp-set-row">
                        <label className="pp-set-label" htmlFor="partner-name">{tr("名称", "Name")}</label>
                        <input
                          id="partner-name"
                          type="text"
                          className="pp-set-input"
                          required
                          autoFocus={creating}
                          value={draft.name}
                          placeholder={tr("自由起名，如：幕僚长、代码伙伴…", "Any name, e.g., Chief of Staff, Code Partner…")}
                          onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                        />
                      </div>
                      <div className="pp-set-row">
                        <label className="pp-set-label" htmlFor="partner-role">{tr("角色定位", "Role")}</label>
                        <input
                          id="partner-role"
                          type="text"
                          className="pp-set-input"
                          value={draft.roleTitle}
                          placeholder={tr("可选，如 Chief of Staff", "Optional, e.g., Chief of Staff")}
                          onChange={(e) => setDraft((prev) => ({ ...prev, roleTitle: e.target.value }))}
                        />
                      </div>
                      <div className="pp-set-row pp-set-row-stack">
                        <div className="pp-set-row-stack-head">
                          <label className="pp-set-label" htmlFor="partner-desc">{tr("职责简介", "Responsibilities")}</label>
                          <span className="pp-set-hint">{tr("派发任务未指定对象时据此自动匹配", "Used for auto-matching when no partner is specified for a task")}</span>
                        </div>
                        <textarea
                          id="partner-desc"
                          className="pp-set-textarea"
                          rows={2}
                          value={draft.description}
                          placeholder={tr("简单描述这位伙伴擅长处理哪类事务…", "Briefly describe what kinds of matters this partner handles best…")}
                          onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="pp-set-section">
                    <div className="pp-set-section-head">
                      <h3>{tr("引擎与模型", "Runtime & Model")}</h3>
                    </div>
                    <div className="pp-set-card">
                      <RuntimeEngineModelField
                        providers={externalProviders}
                        providerId={draft.providerId}
                        modelId={draft.cliModel}
                        pinProviderSlot={draft.pinProviderSlot}
                        probingCli={probingCli}
                        onDiscoverCli={onDiscoverCli}
                        onChange={(nextProviderId, nextModelId, nextPinProviderSlot) => {
                          setDraft((prev) => ({
                            ...prev,
                            providerId: nextProviderId,
                            pinProviderSlot: nextPinProviderSlot ?? false,
                            fallbackRuntimeProviderIds: prev.fallbackRuntimeProviderIds.filter((id) => id !== nextProviderId),
                            cliModel: nextModelId,
                          }));
                        }}
                      />
                      {(() => {
                        const selectedProv = externalProviders.find((p) => p.id === draft.providerId);
                        const selectedPreset = selectedProv?.preset?.toLowerCase();
                        const selectedIsOAuthLike = isOAuthLikeSlot(selectedProv);
                        const groups = groupRuntimeProvidersByEngine(externalProviders);
                        const backupCandidates: Array<{ id: string; label: string }> = [];
                        for (const group of groups) {
                          const availableSlots = group.slots.filter((s) => s.available);
                          if (availableSlots.length === 0) continue;
                          const samePresetAsSelected = Boolean(selectedPreset && group.preset && group.preset === selectedPreset);
                          if (samePresetAsSelected && !draft.pinProviderSlot && !isBindOnlyOAuthSlot(selectedProv)) {
                            continue;
                          }
                          if (group.hasAutoPool && !samePresetAsSelected) {
                            const rep = group.primary.available ? group.primary : availableSlots[0]!;
                            if (rep.id !== draft.providerId) {
                              backupCandidates.push({
                                id: rep.id,
                                label: tr("{name}（{count} 槽位）", "{name} ({count} slots)", {
                                  name: providerDisplayLabel(group.primary),
                                  count: group.poolEligibleSlots.length,
                                }),
                              });
                            }
                          } else {
                            for (const slot of availableSlots) {
                              if (slot.id === draft.providerId) continue;
                              // Strict compliance: never allow chaining two OAuth slots of the same vendor as fallback.
                              if (samePresetAsSelected && (isBindOnlyOAuthSlot(slot) || (selectedIsOAuthLike && isOAuthLikeSlot(slot)))) {
                                continue;
                              }
                              backupCandidates.push({
                                id: slot.id,
                                label: group.hasMultiSlots
                                  ? `${providerDisplayLabel(group.primary)} · ${readProviderSlotLabel(slot)}`
                                  : providerDisplayLabel(slot),
                              });
                            }
                          }
                        }
                        if (backupCandidates.length === 0) return null;
                        return (
                          <div className="pp-set-row" style={{ alignItems: "flex-start" }}>
                            <div className="pp-set-label-wrap">
                              <span className="pp-set-label">{tr("跨引擎备选", "Fallback Runtimes")}</span>
                              <SettingsInfoTip content={tr("主引擎（含同引擎所有轮换槽位）触发限流或不可用时，按选定顺序自动切换到备选引擎继续执行，并保留工作区文件进展。", "When the primary runtime (and all of its rotation slots) is rate-limited or unavailable, automatically fail over to fallback runtimes in order while preserving workspace file progress.")} />
                              <span className="pp-set-hint">{tr("按点击顺序自动接力，不选则不切换", "Fails over in selection order; leave unselected to disable failover")}</span>
                            </div>
                            <div className="pp-set-control" style={{ display: "flex", flexWrap: "wrap", gap: 6, justifyContent: "flex-end", maxWidth: 360 }}>
                              {backupCandidates.map((cand) => {
                                const orderIdx = draft.fallbackRuntimeProviderIds.indexOf(cand.id);
                                const selected = orderIdx >= 0;
                                return (
                                  <button
                                    key={cand.id}
                                    type="button"
                                    onClick={() => {
                                      setDraft((prev) => ({
                                        ...prev,
                                        fallbackRuntimeProviderIds: selected
                                          ? prev.fallbackRuntimeProviderIds.filter((id) => id !== cand.id)
                                          : [...prev.fallbackRuntimeProviderIds, cand.id],
                                      }));
                                    }}
                                    style={{
                                      fontSize: 12,
                                      padding: "4px 10px",
                                      borderRadius: 999,
                                      cursor: "pointer",
                                      border: selected
                                        ? "1px solid var(--accent, #2563eb)"
                                        : "1px solid var(--border-subtle, rgba(127,127,127,0.28))",
                                      background: selected
                                        ? "color-mix(in srgb, var(--accent, #2563eb) 14%, transparent)"
                                        : "transparent",
                                      color: "var(--ink)",
                                    }}
                                  >
                                    {selected ? tr("备选 {n} · ", "Fallback {n} · ", { n: orderIdx + 1 }) : "+ "}{cand.label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}
                      {(() => {
                        const boundProvider = externalProviders.find((p) => p.id === draft.providerId);
                        const engineHint = resolveSafetyModeEngineHint(draft.executionSafetyMode, boundProvider);
                        return (
                          <div className="pp-set-row">
                            <div className="pp-set-label-wrap">
                              <label className="pp-set-label" htmlFor="partner-general-safety-mode">{tr("默认审批方式", "Default Approval Mode")}</label>
                              <SettingsInfoTip content={tr("控制该伙伴执行写文件、终端命令与越界操作时的默认审批策略；对话或任务输入框底部也可针对当前会话临时切换。", "Controls the default approval policy for file writes, shell commands, and out-of-scope actions; can also be overridden per session in the chat or task composer.")} />
                              <span className="pp-set-hint">{engineHint}</span>
                            </div>
                            <div className="pp-set-control">
                              <CapsuleSelect
                                id="partner-general-safety-mode"
                                className="pp-set-select"
                                variant="compact"
                                selectedLabel={EXECUTION_SAFETY_MODE_META[draft.executionSafetyMode].optionLabel}
                                value={draft.executionSafetyMode}
                                onChange={(e) => setDraft((prev) => ({
                                  ...prev,
                                  executionSafetyMode: e.target.value as ExecutionSafetyMode,
                                }))}
                              >
                                {EXECUTION_SAFETY_MODE_ORDER.map((mode) => (
                                  <option key={mode} value={mode}>
                                    {EXECUTION_SAFETY_MODE_META[mode].optionLabel}
                                  </option>
                                ))}
                              </CapsuleSelect>
                            </div>
                          </div>
                        );
                      })()}
                      {(() => {
                        const boundProvider = externalProviders.find((p) => p.id === draft.providerId);
                        if (!boundProvider) return null;
                        const badges = runtimeCapabilityBadges(boundProvider);
                        return (
                          <div style={{ padding: "8px 14px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                              {badges.map((badge) => (
                                <span
                                  key={badge.id}
                                  title={badge.tooltip}
                                  style={{
                                    fontSize: 11,
                                    padding: "2px 8px",
                                    borderRadius: 999,
                                    border: "1px solid var(--border-subtle, rgba(127,127,127,0.22))",
                                    color: badge.supported ? "var(--ink)" : "var(--muted)",
                                    opacity: badge.supported ? 0.9 : 0.68,
                                  }}
                                >
                                  {badge.supported ? "✓ " : "· "}{badge.label}
                                </span>
                              ))}
                            </div>
                            {!providerSupportsMcp(boundProvider) && (
                              <span className="pp-set-hint">
                                {tr(
                                  "提示：该引擎暂不支持 MCP 工具注入，团队多伙伴协作、外部 MCP 和扩展工具将受限；如需完整协同建议切换 Codex / Claude Code / OpenCode / DeepSeek Harness。",
                                  "Tip: This runtime does not yet support MCP tool injection, so multi-partner collaboration, external MCP servers, and Micro-Tools will be limited. For full collaboration, consider Codex, Claude Code, OpenCode, or DeepSeek Harness.",
                                )}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </div>

                  <div className="pp-set-section">
                    <div className="pp-set-section-head">
                      <h3>{tr("能力与安全档位", "Capability & Safety Tier")}</h3>
                      <span className="pp-set-hint">{tr("一键设定安全边界、工作区隔离、记忆与协作权限", "Set safety boundaries, workspace isolation, memory, and collaboration permissions in one click")}</span>
                    </div>
                    <div className="pp-tier-grid" role="group" aria-label={tr("能力与安全档位", "Capability & safety tiers")}>
                      {PARTNER_CAPABILITY_TIERS.map((tier) => {
                        const isSelected = activeCapabilityTier === tier.id;
                        return (
                          <button
                            key={tier.id}
                            type="button"
                            className="pp-tier-card"
                            aria-pressed={isSelected}
                            data-selected={isSelected || undefined}
                            onClick={() => {
                              setDraft((prev) => applyPartnerCapabilityTier(prev, tier.id));
                            }}
                          >
                            <div className="pp-tier-card-head">
                              <span className="pp-tier-card-title">{tier.title}</span>
                              <span
                                className="pp-tier-card-badge"
                                data-recommended={tier.id === "daily_partner" || undefined}
                              >
                                {tier.badge}
                              </span>
                            </div>
                            <p className="pp-tier-card-summary">{tier.summary}</p>
                            <div className="pp-tier-card-tags">
                              {tier.highlights.map((tag) => (
                                <span key={tag} className="pp-tier-card-tag">{tag}</span>
                              ))}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                    {activeCapabilityTier === "custom" ? (
                      <div className="pp-tier-custom-bar">
                        <span className="pp-tier-custom-pill">{tr("当前为自定义组合（可在高级能力中细调）", "Custom configuration (fine-tune in Advanced)")}</span>
                        <div className="pp-tier-custom-links">
                          <button
                            type="button"
                            className="pp-text-link"
                            onClick={() => {
                              setAdvancedNavOpen(true);
                              handleSelectSection("workspace");
                            }}
                          >
                            {tr("工作区与记忆 →", "Workspace & Memory →")}
                          </button>
                          <button
                            type="button"
                            className="pp-text-link"
                            onClick={() => {
                              setAdvancedNavOpen(true);
                              handleSelectSection("permissions");
                            }}
                          >
                            {tr("协作与权限 →", "Collaboration & Permissions →")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="pp-tier-foot-links">
                        <span className="pp-set-hint">{tr("需要单独微调目录、预算或沙盒策略？", "Need to fine-tune directory, budget, or sandbox policies individually?")}</span>
                        <div className="pp-tier-custom-links">
                          <button
                            type="button"
                            className="pp-text-link"
                            onClick={() => {
                              setAdvancedNavOpen(true);
                              handleSelectSection("workspace");
                            }}
                          >
                            {tr("工作区与记忆", "Workspace & Memory")}
                          </button>
                          <button
                            type="button"
                            className="pp-text-link"
                            onClick={() => {
                              setAdvancedNavOpen(true);
                              handleSelectSection("permissions");
                            }}
                          >
                            {tr("协作与权限", "Collaboration & Permissions")}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* Section: 伙伴形象（Mofli 定制器） */}
              {activeSection === "appearance" && (
                <MofliAvatarEditor
                  value={resolvedDraftMofli}
                  partnerName={draft.name.trim() || selectedAgent?.name}
                  hasCustomOverride={Boolean(draft.avatarMofli)}
                  onChange={(nextConfig) => {
                    setDraft((prev) => ({
                      ...prev,
                      avatarMofli: nextConfig as AgentMofliConfig,
                    }));
                  }}
                  onResetDefault={() => {
                    setDraft((prev) => ({
                      ...prev,
                      avatarMofli: creating ? undefined : null,
                    }));
                  }}
                />
              )}

              {/* Section 3: 专属角色提示词 */}
              {activeSection === "prompt" && (() => {
                const orgName = organization?.name?.trim() || "";
                const hardcodedOrgDetected = Boolean(orgName && hasHardcodedOrgName(draft.systemPrompt, orgName));
                const usesOrgVar = /\{\{\s*(?:org_name|org)\s*\}\}/i.test(draft.systemPrompt);
                return (
                <>
                  <div className="pp-set-section">
                    {hardcodedOrgDetected && (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 12,
                          padding: "9px 12px",
                          marginBottom: 10,
                          borderRadius: 10,
                          border: "1px solid rgba(217, 119, 6, 0.3)",
                          background: "rgba(245, 158, 11, 0.08)",
                          fontSize: 12.5,
                        }}
                      >
                        <span>
                          {isEn ? (
                            <>This prompt hardcodes the current organization name &ldquo;<strong>{orgName}</strong>&rdquo; and won&apos;t auto-sync if renamed.</>
                          ) : (
                            <>提示词中写死了当前组织名「<strong>{orgName}</strong>」，修改组织名后将无法自动同步。</>
                          )}
                        </span>
                        <Button
                          variant="glass"
                          size="small"
                          onClick={() => {
                            setDraft((prev) => ({
                              ...prev,
                              systemPrompt: normalizeOrgNameMentionsToVariable(prev.systemPrompt, orgName).text,
                            }));
                          }}
                        >
                          {tr("改为", "Replace with")} {"{{org_name}}"}
                        </Button>
                      </div>
                    )}
                    <div className="pp-set-card pp-set-card-editor">
                      <textarea
                        id="partner-prompt"
                        className="pp-set-prompt"
                        rows={12}
                        value={draft.systemPrompt}
                        placeholder={tr("定义这位伙伴的身份、沟通风格与执行原则…", "Define this partner's identity, communication style, and working principles…")}
                        onChange={(e) => setDraft((prev) => ({ ...prev, systemPrompt: e.target.value }))}
                      />
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 8,
                        marginTop: 8,
                        fontSize: 12,
                        color: "var(--keyline-text-secondary)",
                      }}
                    >
                      <span>
                        {isEn ? (
                          <>
                            Supports dynamic variables <code>{"{{org_name}}"}</code>
                            {orgName ? ` (resolves to "${orgName}")` : ""} and <code>{"{{org_mission}}"}</code>
                            {usesOrgVar ? " · Auto-syncs when renamed" : " so you don't need to hardcode the organization name"}
                          </>
                        ) : (
                          <>
                            支持动态变量 <code>{"{{org_name}}"}</code>
                            {orgName ? `（当前解析为「${orgName}」）` : ""}、<code>{"{{org_mission}}"}</code>
                            {usesOrgVar ? " · 修改组织名时自动同步" : "，无需在提示词中写死组织名称"}
                          </>
                        )}
                      </span>
                      <button
                        type="button"
                        className="pp-text-link"
                        onClick={() => {
                          setDraft((prev) => {
                            const cur = prev.systemPrompt;
                            const next = cur.trim()
                              ? `${cur}${cur.endsWith("\n") || cur.endsWith(" ") ? "" : " "}{{org_name}}`
                              : tr("你是「{{org_name}}」的专属伙伴，", "You are a dedicated partner for {{org_name}}. ");
                            return { ...prev, systemPrompt: next };
                          });
                        }}
                      >
                        {tr("+ 插入", "+ Insert")} {"{{org_name}}"}
                      </button>
                    </div>
                  </div>

                  <div className="pp-set-section">
                    <div className="pp-set-section-head">
                      <h3>{tr("沙盒试跑", "Sandbox Test")}</h3>
                      <span className="pp-set-hint">{tr("用当前未保存的设定在只读临时目录中试答，不污染会话与记忆", "Test unsaved settings in an isolated read-only temp directory without affecting chats or memory")}</span>
                    </div>
                    <div className="pp-set-card">
                      <div className="pp-set-row pp-set-row-stack">
                        <textarea
                          className="pp-schema-textarea"
                          rows={2}
                          value={sandboxPrompt}
                          placeholder={tr("输入一句测试问题，例如：用 3 句话说明你的工作原则并帮我审视一段需求…", "Enter a test prompt, e.g., Explain your working principles in 3 sentences and review a requirement…")}
                          onChange={(e) => setSandboxPrompt(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                              e.preventDefault();
                              void handleRunPartnerSandboxTest();
                            }
                          }}
                        />
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                          <span className="pp-set-hint">
                            {tr("当前测试引擎：{name}", "Test runtime: {name}", { name: selectedProvider?.name ?? tr("未选择", "None selected") })}
                            {draft.cliModel.trim() ? ` · ${draft.cliModel.trim()}` : ""}
                          </span>
                          <Button
                            variant="glass"
                            size="small"
                            disabled={sandboxRunning || !sandboxPrompt.trim() || !selectedProvider?.available}
                            onClick={() => { void handleRunPartnerSandboxTest(); }}
                          >
                            {sandboxRunning ? tr("沙盒试跑中…", "Running test…") : tr("沙盒试跑", "Run Sandbox Test")}
                          </Button>
                        </div>
                        {sandboxError && (
                          <div className="pp-cwd-error" role="alert">{sandboxError}</div>
                        )}
                        {sandboxResult && (
                          <div
                            style={{
                              padding: "10px 12px",
                              borderRadius: 10,
                              background: "var(--pp-surface-subtle, rgba(128,128,128,0.08))",
                              border: "1px solid var(--keyline-border, rgba(128,128,128,0.16))",
                              fontSize: 13,
                              lineHeight: 1.6,
                              whiteSpace: "pre-wrap",
                              maxHeight: 240,
                              overflow: "auto",
                            }}
                          >
                            <div className="pp-set-hint" style={{ marginBottom: 6 }}>
                              ✓ {sandboxResult.providerLabel}{sandboxResult.model ? ` · ${sandboxResult.model}` : ""} · {(sandboxResult.durationMs / 1000).toFixed(1)}s{tr("（沙盒隔离）", " (Sandboxed)")}
                            </div>
                            {sandboxResult.output}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </>
                );
              })()}

              {/* Section 4: 技能（Skills） */}
              {activeSection === "skills" && (
                <SkillsManagerPanel
                  mode="partner"
                  selectedIds={draft.skillIds}
                  onToggleSelect={toggleSkill}
                  onClearSelected={() => setDraft((prev) => ({ ...prev, skillIds: [] }))}
                  onBindSkill={(skillId) => setDraft((prev) => (
                    prev.skillIds.includes(skillId) ? prev : { ...prev, skillIds: [...prev.skillIds, skillId] }
                  ))}
                  onCatalogChanged={setCatalogSkills}
                />
              )}

              {/* Section 5: 工具与 MCP */}
              {activeSection === "tools" && (
                <>
                  <div className="pp-set-section">
                    <div className="pp-set-section-head">
                      <h3>{tr("Keyline 工具与扩展", "Keyline Micro-Tools & Extensions")}</h3>
                      <span className="pp-set-hint">
                        {catalogTools.length > 0
                          ? tr("已注册 {count} 项", "{count} registered", { count: catalogTools.length })
                          : tr("暂无已注册扩展", "No extensions registered")}
                      </span>
                    </div>
                    <div className="pp-set-card">
                      <div className="pp-set-row">
                        <div className="pp-set-label-wrap">
                          <label className="pp-set-label" htmlFor="partner-mcp-extensions">{tr("允许调用 Keyline 工具与扩展", "Allow Keyline Micro-Tools & Extensions")}</label>
                          <SettingsInfoTip content={tr("通过 Keyline 本地 MCP 调用已注册的小工具与桌面扩展。", "Invoke registered Micro-Tools and desktop extensions via Keyline's local MCP server.")} />
                        </div>
                        <div className="pp-set-control">
                          <Switch
                            id="partner-mcp-extensions"
                            checked={draft.mcpExtensions}
                            onChange={(e) => setDraft((prev) => ({ ...prev, mcpExtensions: e.target.checked }))}
                          />
                        </div>
                      </div>

                      {draft.mcpExtensions && (
                        catalogTools.length > 0 ? (
                          <div className="pp-set-row pp-set-row-stack">
                            <div className="pp-set-row-stack-head">
                              <span className="pp-set-label">{tr("工具授权范围", "Tool Access Scope")}</span>
                              <div className="pp-set-pills" role="group" aria-label={tr("工具授权范围", "Tool access scope")}>
                                <button
                                  type="button"
                                  className="pp-set-pill"
                                  aria-pressed={allowAllTools}
                                  onClick={() => setDraft((prev) => ({ ...prev, extensionIds: ["*"] }))}
                                >
                                  {tr("全部可用工具", "All Available Tools")}
                                </button>
                                <button
                                  type="button"
                                  className="pp-set-pill"
                                  aria-pressed={!allowAllTools}
                                  onClick={() => setDraft((prev) => ({
                                    ...prev,
                                    extensionIds: prev.extensionIds.filter((id) => id !== "*"),
                                  }))}
                                >
                                  {tr("仅勾选指定工具", "Selected Tools Only")}
                                </button>
                              </div>
                            </div>
                            {!allowAllTools && (
                              <div className="pp-set-pills pp-set-pills-start" role="group" aria-label={tr("指定 Keyline 工具", "Select Keyline tools")}>
                                {catalogTools.map((tool) => {
                                  const active = draft.extensionIds.includes(tool.id) || draft.extensionIds.includes(tool.slug);
                                  return (
                                    <button
                                      key={tool.id}
                                      type="button"
                                      className="pp-set-pill"
                                      aria-pressed={active}
                                      title={tool.description || tool.title}
                                      onClick={() => toggleToolId(tool.id)}
                                    >
                                      {tool.title}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <span className="pp-set-label">{tr("工具授权范围", "Tool Access Scope")}</span>
                              <span className="pp-set-desc">
                                {tr("当前尚未注册可用的 Keyline 小工具或桌面扩展，注册后可在此按需限定范围", "No Keyline Micro-Tools or desktop extensions are registered yet. Once registered, you can restrict access here.")}
                              </span>
                            </div>
                            <span className="pp-set-hint">
                              {allowAllTools ? tr("全部可用", "All available") : tr("按需勾选", "Selected only")}
                            </span>
                          </div>
                        )
                      )}
                    </div>
                  </div>

                  <div className="pp-set-section">
                    <div className="pp-set-section-head pp-set-section-head-bar">
                      <div className="pp-set-section-title-group">
                        <h3>{tr("外部 MCP 服务", "External MCP Servers")}</h3>
                        {draft.mcpServerIds.length > 0 && (
                          <span className="pp-set-count-tag">{tr("已挂载 {count}", "{count} mounted", { count: draft.mcpServerIds.length })}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="pp-set-action-btn pp-set-head-btn"
                        onClick={openAddMcpModal}
                      >
                        {tr("+ 添加 MCP", "+ Add MCP")}
                      </button>
                    </div>
                    <div className="pp-set-card">
                      {catalogMcpServers.length > 0 ? (
                        catalogMcpServers.map((srv) => {
                          const bound = draft.mcpServerIds.includes(srv.id);
                          const endpoint = srv.transport === "stdio"
                            ? [srv.command, ...srv.args].filter(Boolean).join(" ")
                            : (srv.url ?? "");
                          return (
                            <div key={srv.id} className="pp-set-row pp-mcp-row">
                              <div className="pp-mcp-meta">
                                <div className="pp-mcp-title-row">
                                  <label className="pp-set-label pp-mcp-name" htmlFor={`partner-mcp-${srv.id}`}>
                                    {srv.name}
                                  </label>
                                  <span className="pp-mcp-transport">
                                    {srv.transport === "stdio" ? "stdio" : srv.transport === "sse" ? "SSE" : "HTTP"}
                                  </span>
                                </div>
                                {endpoint && (
                                  <span className="pp-mcp-endpoint" title={endpoint}>{endpoint}</span>
                                )}
                              </div>
                              <div className="pp-mcp-row-trail">
                                <div className="pp-mcp-actions">
                                  <button
                                    type="button"
                                    className="pp-set-inline-btn"
                                    onClick={() => openEditMcpModal(srv)}
                                  >
                                    {tr("编辑", "Edit")}
                                  </button>
                                  <button
                                    type="button"
                                    className="pp-set-inline-btn pp-set-inline-btn-danger"
                                    onClick={() => { void handleDeleteMcpServer(srv.id); }}
                                  >
                                    {tr("删除", "Delete")}
                                  </button>
                                </div>
                                <Switch
                                  id={`partner-mcp-${srv.id}`}
                                  checked={bound}
                                  onChange={() => toggleMcpServer(srv.id)}
                                />
                              </div>
                            </div>
                          );
                        })
                      ) : (
                        <div className="pp-set-empty">
                          <span className="pp-set-empty-icon" aria-hidden="true">
                            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
                              <rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1.1" />
                              <rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1.1" />
                              <rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1.1" />
                              <rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1.1" />
                            </svg>
                          </span>
                          <div className="pp-set-empty-copy">
                            <span className="pp-set-label">{tr("暂未注册外部 MCP 服务", "No External MCP Servers Registered")}</span>
                            <span className="pp-set-desc">
                              {tr("支持 stdio、SSE 与 HTTP 传输协议，注册一次供所有伙伴共用，挂载后自动注入各类 CLI 引擎。", "Supports stdio, SSE, and HTTP transports. Register once to share across all partners and auto-inject into supported CLI runtimes.")}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}

              {/* Section 6: 外部平台连接（飞书 / 钉钉 / Reddit） */}
              {activeSection === "connectors" && (
                <PartnerConnectorsSection
                  agentId={creating ? undefined : selectedAgent?.id}
                  agentName={draft.name.trim() || selectedAgent?.name || tr("伙伴", "Partner")}
                  onOpenChannel={onOpenChannel}
                  onCountChange={setConnectorCount}
                  onOpenRemoteApprovalSettings={onOpenRemoteApprovalSettings}
                  onOpenGlobalConnections={onOpenGlobalConnections}
                />
              )}

              {/* Section 7: 协作与权限 */}
              {activeSection === "permissions" && (
                <div className="pp-set-section">
                  <div className="pp-set-card">
                    <div className="pp-set-row">
                      <div className="pp-set-label-wrap">
                        <label className="pp-set-label" htmlFor="partner-safety-mode">{tr("默认审批方式", "Default Approval Mode")}</label>
                        <SettingsInfoTip content={tr("统一控制 Codex / Claude Code / Antigravity / ACP 等引擎的默认沙盒与审批方式；在伙伴对话与任务输入框底部也可针对当前会话随时切换。", "Controls the default sandbox and approval mode across Codex, Claude Code, Antigravity, ACP, and other runtimes. Can also be switched per session in the chat or task composer.")} />
                        <span className="pp-set-hint">
                          {resolveSafetyModeEngineHint(
                            draft.executionSafetyMode,
                            externalProviders.find((p) => p.id === draft.providerId),
                          )}
                        </span>
                      </div>
                      <div className="pp-set-control">
                        <CapsuleSelect
                          id="partner-safety-mode"
                          className="pp-set-select"
                          variant="compact"
                          selectedLabel={EXECUTION_SAFETY_MODE_META[draft.executionSafetyMode].optionLabel}
                          value={draft.executionSafetyMode}
                          onChange={(e) => setDraft((prev) => ({
                            ...prev,
                            executionSafetyMode: e.target.value as ExecutionSafetyMode,
                          }))}
                        >
                          {EXECUTION_SAFETY_MODE_ORDER.map((mode) => (
                            <option key={mode} value={mode}>
                              {EXECUTION_SAFETY_MODE_META[mode].optionLabel}
                            </option>
                          ))}
                        </CapsuleSelect>
                      </div>
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-label-wrap">
                        <label className="pp-set-label" htmlFor="partner-monthly-budget">{tr("月度预算上限（USD）", "Monthly Budget Limit (USD)")}</label>
                        <SettingsInfoTip content={tr("设置后，当该伙伴本月累计成本达到上限时，系统会在运行前自动弹出审批卡征得你同意；留空表示不设上限。", "When set, Keyline prompts for your approval before running once this partner reaches the monthly cost cap. Leave blank for no limit.")} />
                      </div>
                      <div className="pp-set-control" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        {selectedAgent && monthlySpendByAgent[selectedAgent.id] && (
                          <span className="pp-set-hint">
                            {tr(
                              "本月已用 ${cost}（{runs} 次）",
                              "Spent ${cost} this month ({runs} {runUnit})",
                              {
                                cost: monthlySpendByAgent[selectedAgent.id]!.estimatedCostUsd.toFixed(2),
                                runs: monthlySpendByAgent[selectedAgent.id]!.runCount,
                                runUnit: monthlySpendByAgent[selectedAgent.id]!.runCount === 1 ? "run" : "runs",
                              },
                            )}
                          </span>
                        )}
                        <input
                          id="partner-monthly-budget"
                          type="number"
                          min={0}
                          step={0.5}
                          className="pp-set-input pp-set-input-mono"
                          style={{ width: 110 }}
                          value={draft.monthlyBudgetUsd}
                          placeholder={tr("不限", "Unlimited")}
                          onChange={(e) => setDraft((prev) => ({ ...prev, monthlyBudgetUsd: e.target.value }))}
                        />
                      </div>
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-label-wrap">
                        <label className="pp-set-label" htmlFor="partner-mcp-team">{tr("允许参与团队协作", "Allow Team Collaboration")}</label>
                        <SettingsInfoTip content={tr("支持拆解子任务、向其他伙伴移交工作并在协作线程中沟通。", "Allows breaking down subtasks, handing off work to other partners, and communicating in collaboration threads.")} />
                      </div>
                      <div className="pp-set-control">
                        <Switch
                          id="partner-mcp-team"
                          checked={draft.mcpTeam}
                          onChange={(e) => setDraft((prev) => ({ ...prev, mcpTeam: e.target.checked }))}
                        />
                      </div>
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-label-wrap">
                        <label className="pp-set-label" htmlFor="partner-mcp-admin">{tr("允许创建与装配伙伴", "Allow Creating & Configuring Partners")}</label>
                        <SettingsInfoTip content={tr("可读写共享技能库与外部 MCP 目录，并招募或配置其他伙伴（空间首个伙伴默认开启）。", "Can read/write the shared skills catalog and external MCP directory, and create or configure other partners (enabled by default for the first partner in a space).")} />
                      </div>
                      <div className="pp-set-control">
                        <Switch
                          id="partner-mcp-admin"
                          checked={draft.mcpPartnerAdmin}
                          onChange={(e) => setDraft((prev) => ({ ...prev, mcpPartnerAdmin: e.target.checked }))}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Section 6: 工作区与记忆 */}
              {activeSection === "workspace" && (() => {
                const personalWorkspaceDir = workspaceInfo?.personalWorkspaceDir
                  ?? (!selectedAgent?.defaultCwd?.trim() ? workspaceInfo?.workspaceDir : undefined);
                const savedCustomCwd = !creating ? (selectedAgent?.defaultCwd?.trim() ?? "") : "";
                const draftCustomCwd = draft.defaultCwd.trim();
                const isSavedCustomActive = Boolean(savedCustomCwd && draftCustomCwd && draftCustomCwd === savedCustomCwd);
                return (
                <div className="pp-set-section">
                  <div className="pp-set-card">
                    <div className="pp-set-row">
                      <div className="pp-set-label-wrap">
                        <label className="pp-set-label" htmlFor="partner-policy">{tr("工作区隔离", "Workspace Isolation")}</label>
                        <SettingsInfoTip content={tr("控制伙伴读写本地文件时的目录权限边界。", "Controls directory boundaries when this partner reads and writes local files.")} />
                      </div>
                      <div className="pp-set-control">
                        <CapsuleSelect
                          id="partner-policy"
                          className="pp-set-select"
                          variant="compact"
                          selectedLabel={getWorkspacePolicyLabel(draft.workspacePolicy)}
                          value={draft.workspacePolicy === "git_worktree" ? "isolated_dir" : draft.workspacePolicy}
                          onChange={(e) => setDraft((prev) => ({ ...prev, workspacePolicy: e.target.value as WorkspacePolicy }))}
                        >
                          <option value="isolated_dir">{getWorkspacePolicyLabel("isolated_dir")}</option>
                          <option value="shared">{getWorkspacePolicyLabel("shared")}</option>
                        </CapsuleSelect>
                      </div>
                    </div>
                    {executionBackends.length > 1 && (() => {
                      const activeBackend = executionBackends.find((b) => b.id === partnerBackendId) ?? executionBackends[0];
                      return (
                        <div className="pp-set-row">
                          <div className="pp-set-label-wrap">
                            <label className="pp-set-label" htmlFor="partner-exec-backend">{tr("执行后端", "Execution Backend")}</label>
                            <SettingsInfoTip content={tr("选择该伙伴默认运行在本机，还是由已安装插件提供的 Docker 容器、Apple Container 或远程 SSH 开发机中。", "Choose whether this partner runs locally by default or inside a Docker container, Apple Container, or remote SSH dev machine provided by installed plugins.")} />
                          </div>
                          <div className="pp-set-control" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <CapsuleSelect
                              id="partner-exec-backend"
                              className="pp-set-select"
                              variant="compact"
                              selectedLabel={activeBackend?.label || tr("本机进程（默认）", "Local Process (Default)")}
                              value={partnerBackendId}
                              onChange={(e) => setPartnerBackendId(e.target.value)}
                            >
                              {executionBackends.map((b) => (
                                <option key={b.id} value={b.id}>{b.label}</option>
                              ))}
                            </CapsuleSelect>
                            {activeBackend?.isolationStrength === "container" && (
                              <span className="kl-plugin-tag" data-tone="ok">{tr("容器强隔离 · 可安心全自动", "Container-Isolated · Safe for Full Auto")}</span>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                    <div className="pp-set-row">
                      <div className="pp-set-label-wrap">
                        <label className="pp-set-label" htmlFor="partner-memory">{tr("记忆模式", "Memory Mode")}</label>
                        <SettingsInfoTip content={tr("控制伙伴启动时读取哪些统一记忆，以及由 CLI / ACP 引擎自主提炼写入 Keyline 统一记忆库的作用域（跨引擎与跨渠道共享）。", "Controls which unified memories this partner loads on startup and the scope for memories extracted by CLI / ACP runtimes into Keyline's unified memory store (shared across runtimes and channels).")} />
                      </div>
                      <div className="pp-set-control">
                        <CapsuleSelect
                          id="partner-memory"
                          className="pp-set-select"
                          variant="compact"
                          selectedLabel={getMemoryModeLabel(draft.memoryMode)}
                          value={draft.memoryMode}
                          onChange={(e) => setDraft((prev) => ({ ...prev, memoryMode: e.target.value as AgentMemoryMode }))}
                        >
                          <option value="read_global_write_private">{getMemoryModeLabel("read_global_write_private")}</option>
                          <option value="private_only">{getMemoryModeLabel("private_only")}</option>
                          <option value="shared_global">{getMemoryModeLabel("shared_global")}</option>
                        </CapsuleSelect>
                      </div>
                    </div>
                    <div className="pp-set-row pp-set-row-stack pp-set-cwd-row">
                      <div className="pp-set-row-stack-head pp-set-cwd-head">
                        <div className="pp-set-label-wrap">
                          <label className="pp-set-label" htmlFor={cwdMode === "custom" ? "partner-cwd" : undefined}>{tr("默认工作目录", "Default Working Directory")}</label>
                          <SettingsInfoTip content={tr("伙伴执行命令、读写与保存文件时的默认起始位置。", "The default starting directory when this partner runs commands and reads or saves files.")} />
                        </div>
                        <div className="pp-set-pills" role="group" aria-label={tr("默认工作目录模式", "Default working directory mode")}>
                          <button
                            type="button"
                            className="pp-set-pill"
                            aria-pressed={cwdMode === "isolated"}
                            onClick={() => handleSwitchCwdMode("isolated")}
                          >
                            {tr("专属隔离目录", "Dedicated Isolated Folder")}
                          </button>
                          <button
                            type="button"
                            className="pp-set-pill"
                            aria-pressed={cwdMode === "custom"}
                            onClick={() => handleSwitchCwdMode("custom")}
                          >
                            {tr("自定义目录", "Custom Folder")}
                          </button>
                        </div>
                      </div>

                      {cwdMode === "isolated" ? (
                        <div className={`pp-cwd-card${!personalWorkspaceDir ? " pp-cwd-card-muted" : ""}`}>
                          <span className="pp-cwd-icon" aria-hidden="true">
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                              <path
                                d="M2 4.5C2 3.67 2.67 3 3.5 3H6.1c.4 0 .78.16 1.06.44l.9.9c.14.14.33.22.53.22H12.5c.83 0 1.5.67 1.5 1.5v5.44c0 .83-.67 1.5-1.5 1.5h-9c-.83 0-1.5-.67-1.5-1.5V4.5Z"
                                stroke="currentColor"
                                strokeWidth="1.25"
                                strokeLinejoin="round"
                              />
                            </svg>
                          </span>
                          <div className="pp-cwd-meta">
                            {personalWorkspaceDir ? (
                              <>
                                <div className="pp-cwd-title-row">
                                  <span className="pp-cwd-name">{pathBaseName(personalWorkspaceDir)}</span>
                                  <span className="pp-cwd-badge" data-pending={savedCustomCwd ? "true" : undefined}>
                                    {savedCustomCwd ? tr("保存后切换", "Switches on save") : tr("自动隔离", "Auto-isolated")}
                                  </span>
                                </div>
                                <span className="pp-cwd-path" title={personalWorkspaceDir}>
                                  {compactDisplayPath(personalWorkspaceDir)}
                                </span>
                              </>
                            ) : creating ? (
                              <>
                                <div className="pp-cwd-title-row">
                                  <span className="pp-cwd-name">{tr("保存后自动创建专属隔离目录", "Dedicated isolated folder created on save")}</span>
                                </div>
                                <span className="pp-cwd-path">{tr("位于当前空间的 agents 目录下，与其他伙伴文件相互独立", "Located under the current space's agents directory, isolated from other partners' files")}</span>
                              </>
                            ) : (
                              <span className="pp-cwd-path">{tr("正在读取伙伴专属目录…", "Loading partner folder…")}</span>
                            )}
                          </div>
                          {personalWorkspaceDir && !creating && selectedAgent && (
                            <div className="pp-cwd-actions">
                              <button
                                type="button"
                                className="pp-set-action-btn pp-cwd-btn"
                                disabled={revealingCwd}
                                onClick={() => { void handleRevealCwd(savedCustomCwd ? "agent_personal" : "agent"); }}
                              >
                                {revealingCwd ? tr("打开中…", "Opening…") : revealInFileManagerLabel()}
                              </button>
                              <button
                                type="button"
                                className="pp-set-inline-btn"
                                onClick={() => { void handleCopyCwd(personalWorkspaceDir); }}
                              >
                                {copiedCwd ? tr("已复制", "Copied") : tr("复制", "Copy")}
                              </button>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="pp-cwd-custom">
                          <div className="pp-cwd-input-row">
                            <input
                              ref={cwdInputRef}
                              id="partner-cwd"
                              type="text"
                              className="pp-set-input pp-set-input-mono pp-cwd-input"
                              value={draft.defaultCwd}
                              placeholder={tr("选择或输入目录路径，如 ~/Documents/Projects", "Choose or enter a folder path, e.g., ~/Documents/Projects")}
                              onChange={(e) => {
                                const next = e.target.value;
                                if (next.trim()) lastCustomCwdRef.current = next.trim();
                                setCwdError(null);
                                setDraft((prev) => ({ ...prev, defaultCwd: next }));
                              }}
                            />
                            <button
                              type="button"
                              className="pp-set-action-btn pp-cwd-pick-btn"
                              disabled={pickingCwd}
                              onClick={() => { void handlePickDefaultCwd(); }}
                            >
                              {pickingCwd ? tr("选择中…", "Selecting…") : tr("选择文件夹…", "Choose Folder…")}
                            </button>
                          </div>
                          <div className="pp-cwd-footer">
                            <div className="pp-cwd-footer-lead">
                              {cwdError ? (
                                <span className="pp-cwd-error">{cwdError}</span>
                              ) : !draftCustomCwd ? (
                                <span className="pp-set-hint">{tr("支持绝对路径或 ~ 开头；留空保存将退回专属隔离目录", "Supports absolute paths or paths starting with ~; leave empty to revert to the dedicated isolated folder")}</span>
                              ) : isSavedCustomActive ? (
                                <span className="pp-cwd-status" data-active="true">{tr("当前生效中", "Active")}</span>
                              ) : (
                                <span className="pp-cwd-status">{tr("保存设定后将切换至此目录", "Will switch to this folder after saving")}</span>
                              )}
                            </div>
                            {(isSavedCustomActive || draftCustomCwd) && (
                              <div className="pp-set-inline-actions">
                                {isSavedCustomActive && (
                                  <button
                                    type="button"
                                    className="pp-set-inline-btn"
                                    disabled={revealingCwd}
                                    onClick={() => { void handleRevealCwd("agent"); }}
                                  >
                                    {revealingCwd ? tr("打开中…", "Opening…") : revealInFileManagerLabel()}
                                  </button>
                                )}
                                {draftCustomCwd && (
                                  <>
                                    <button
                                      type="button"
                                      className="pp-set-inline-btn"
                                      onClick={() => { void handleCopyCwd(draftCustomCwd); }}
                                    >
                                      {copiedCwd ? tr("已复制", "Copied") : tr("复制路径", "Copy Path")}
                                    </button>
                                    <button
                                      type="button"
                                      className="pp-set-inline-btn"
                                      onClick={() => {
                                        lastCustomCwdRef.current = "";
                                        setCwdError(null);
                                        setDraft((prev) => ({ ...prev, defaultCwd: "" }));
                                        cwdInputRef.current?.focus();
                                      }}
                                    >
                                      {tr("清空", "Clear")}
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {cwdMode === "isolated" && cwdError && (
                        <span className="pp-cwd-error">{cwdError}</span>
                      )}
                    </div>
                  </div>
                </div>
                );
              })()}

              {/* Section 7: 系统右键呼出 */}
              {activeSection === "context" && (
              <div className="pp-set-section">
                <div className="pp-set-card">
                  <div className="pp-set-row">
                    <div className="pp-set-label-wrap">
                      <label className="pp-set-label" htmlFor="partner-rule-enabled">{tr("启用右键呼出", "Enable Right-Click Invoke")}</label>
                      <SettingsInfoTip content={tr("在系统任意位置选中文本、代码或文件时快捷唤起此伙伴。", "Quickly invoke this partner whenever you select text, code, or files anywhere on your system.")} />
                    </div>
                    <div className="pp-set-control">
                      <Switch
                        id="partner-rule-enabled"
                        checked={draft.ruleEnabled}
                        onChange={(e) => setDraft((prev) => ({ ...prev, ruleEnabled: e.target.checked }))}
                      />
                    </div>
                  </div>

                  {draft.ruleEnabled && (
                    <>
                      <div className="pp-set-row">
                        <span className="pp-set-label">{tr("适用内容", "Applicable Content")}</span>
                        <div className="pp-set-pills" role="group" aria-label={tr("适用内容类型", "Applicable content types")}>
                          {ALL_RESOURCES.map((res) => {
                            const active = draft.ruleResources.includes(res);
                            return (
                              <button
                                key={res}
                                type="button"
                                className="pp-set-pill"
                                aria-pressed={active}
                                onClick={() => toggleResource(res)}
                              >
                                {RESOURCE_LABELS[res]}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="pp-set-row pp-set-row-link"
                        aria-expanded={advancedRulesOpen}
                        onClick={() => setAdvancedRulesOpen((open) => !open)}
                      >
                        <div className="pp-set-copy">
                          <span className="pp-set-label">{tr("自定义触发规则与模板", "Custom Trigger Rules & Template")}</span>
                          <span className="pp-set-desc">{tr("按文件后缀、关键词精准匹配，或自定义快捷动作提示词", "Match precisely by file extension or keyword, or customize the quick action prompt")}</span>
                        </div>
                        <span className="pp-set-task-trail">
                          <span className="pp-set-hint">
                            {advancedRulesConfiguredCount > 0
                              ? tr("已设 {count} 项", "{count} configured", { count: advancedRulesConfiguredCount })
                              : tr("默认", "Default")}
                          </span>
                          <span className="pp-set-chev" data-open={advancedRulesOpen || undefined} aria-hidden="true">›</span>
                        </span>
                      </button>

                      {advancedRulesOpen && (
                        <>
                          <div className="pp-set-row">
                            <label className="pp-set-label" htmlFor="partner-rule-exts">{tr("匹配文件后缀", "File Extensions")}</label>
                            <input
                              id="partner-rule-exts"
                              type="text"
                              className="pp-set-input pp-set-input-mono"
                              value={draft.ruleExtensions}
                              placeholder={tr("可选，如 .ts, .rs, .md", "Optional, e.g., .ts, .rs, .md")}
                              onChange={(e) => setDraft((prev) => ({ ...prev, ruleExtensions: e.target.value }))}
                            />
                          </div>
                          <div className="pp-set-row">
                            <label className="pp-set-label" htmlFor="partner-rule-kws">{tr("触发关键词", "Trigger Keywords")}</label>
                            <input
                              id="partner-rule-kws"
                              type="text"
                              className="pp-set-input"
                              value={draft.ruleKeywords}
                              placeholder={tr("可选，逗号分隔，如 error, bug", "Optional, comma-separated, e.g., error, bug")}
                              onChange={(e) => setDraft((prev) => ({ ...prev, ruleKeywords: e.target.value }))}
                            />
                          </div>
                          <div className="pp-set-row">
                            <label className="pp-set-label" htmlFor="partner-rule-label">{tr("快捷动作名称", "Quick Action Label")}</label>
                            <input
                              id="partner-rule-label"
                              type="text"
                              className="pp-set-input"
                              value={draft.ruleActionLabel}
                              placeholder={tr("例如：分析代码 / 排查报错", "e.g., Analyze code / Debug error")}
                              onChange={(e) => setDraft((prev) => ({ ...prev, ruleActionLabel: e.target.value }))}
                            />
                          </div>
                          <div className="pp-set-row pp-set-row-stack">
                            <div className="pp-set-row-stack-head">
                              <label className="pp-set-label" htmlFor="partner-rule-tpl">{tr("提示模板", "Prompt Template")}</label>
                              <span className="pp-set-hint">{tr("使用 {{input}} 代表选中内容", "Use {{input}} for selected content")}</span>
                            </div>
                            <textarea
                              id="partner-rule-tpl"
                              className="pp-set-textarea"
                              rows={2}
                              value={draft.rulePromptTemplate}
                              placeholder={tr("请处理以下内容：\n\n{{input}}", "Please handle the following content:\n\n{{input}}")}
                              onChange={(e) => setDraft((prev) => ({ ...prev, rulePromptTemplate: e.target.value }))}
                            />
                          </div>
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>
              )}
            </form>
          </div>

          {/* Floating / Sticky Save Bar (Only when creating, dirty, or brief saved confirmation) */}
          {(creating || isDirty || savedToast) && (
            <div className="pp-partner-savebar" role="status">
              <div
                className="pp-partner-savebar-inner"
                data-saved={(savedToast && !isDirty && !creating) || undefined}
              >
                {savedToast && !isDirty && !creating ? (
                  <span className="pp-partner-saved-msg">{tr("✓ 设定已保存", "✓ Settings saved")}</span>
                ) : (
                  <>
                    <span className="pp-partner-dirty-msg">
                      <span className="pp-partner-dirty-dot" aria-hidden="true" />
                      <span>
                        {!hasValidProvider
                          ? tr("请先选择一个本地 CLI 执行引擎", "Please select a local CLI runtime first")
                          : creating
                            ? tr("填写名称即可创建新伙伴", "Enter a name to create this partner")
                            : tr("有未保存的更改", "Unsaved changes")}
                      </span>
                    </span>
                    <div className="pp-partner-savebar-actions">
                      {(!creating || agents.length > 0) && (
                        <Button variant="text" disabled={saving} onClick={handleReset}>
                          {creating ? tr("取消", "Cancel") : tr("还原", "Revert")}
                        </Button>
                      )}
                      <Button
                        variant="filled"
                        className="agent-modal-primary pp-partner-save-btn"
                        disabled={saving || !draft.name.trim() || !hasValidProvider}
                        onClick={() => { void handleSubmit(); }}
                      >
                        {saving
                          ? tr("保存中…", "Saving…")
                          : creating
                            ? tr("创建伙伴", "Create Partner")
                            : tr("保存设定", "Save Settings")}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </section>
  );

  const modalsNode = (
    <>
      {/* Modal: Add / Edit Shared External MCP Server */}
      <Modal
        open={mcpModalOpen}
        title={editingMcpId ? tr("编辑外部 MCP 服务", "Edit External MCP Server") : tr("添加外部 MCP 服务", "Add External MCP Server")}
        description={tr("注册到 Keyline 共享 MCP 目录，所有伙伴均可按需勾选挂载。", "Register in Keyline's shared MCP catalog so any partner can mount it on demand.")}
        onCancel={() => !mcpSaving && setMcpModalOpen(false)}
        actions={(
          <>
            <Button variant="text" disabled={mcpSaving} onClick={() => setMcpModalOpen(false)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button variant="glass" disabled={mcpSaving || mcpTesting} onClick={() => { void handleTestMcpServer(); }}>
              {mcpTesting ? tr("测试中…", "Testing…") : tr("测试连接", "Test Connection")}
            </Button>
            <Button
              variant="filled"
              className="agent-modal-primary"
              disabled={mcpSaving || !mcpNameInput.trim()}
              onClick={() => { void handleSaveMcpServer(); }}
            >
              {mcpSaving
                ? tr("保存中…", "Saving…")
                : editingMcpId
                  ? tr("保存修改", "Save Changes")
                  : tr("添加并挂载", "Add & Mount")}
            </Button>
          </>
        )}
      >
        <div className="pp-cap-modal-form">
          <div className="pp-cap-field-grid">
            <label className="pp-cap-field">
              <span>{tr("服务名称", "Server Name")}</span>
              <input
                type="text"
                className="pp-set-input pp-cap-input-full"
                value={mcpNameInput}
                placeholder={tr("例如：Playwright 浏览器 / FFmpeg", "e.g., Playwright Browser / FFmpeg")}
                onChange={(e) => setMcpNameInput(e.target.value)}
              />
            </label>
            <label className="pp-cap-field">
              <span>{tr("服务标识（可选）", "Server ID (Optional)")}</span>
              <input
                type="text"
                className="pp-set-input pp-set-input-mono pp-cap-input-full"
                disabled={Boolean(editingMcpId)}
                value={mcpIdInput}
                placeholder={tr("留空自动生成，如 playwright", "Leave blank to auto-generate, e.g., playwright")}
                onChange={(e) => setMcpIdInput(e.target.value)}
              />
            </label>
          </div>
          <div className="pp-cap-field">
            <span>{tr("传输协议", "Transport")}</span>
            <div className="pp-set-pills pp-set-pills-start" role="group" aria-label={tr("MCP 传输协议", "MCP transport")}>
              {(["stdio", "streamable_http", "sse"] as McpServerTransport[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  className="pp-set-pill"
                  aria-pressed={mcpTransportInput === t}
                  onClick={() => setMcpTransportInput(t)}
                >
                  {t === "stdio"
                    ? tr("本地命令（stdio）", "Local Command (stdio)")
                    : t === "streamable_http"
                      ? tr("远程 HTTP", "Remote HTTP")
                      : tr("远程 SSE", "Remote SSE")}
                </button>
              ))}
            </div>
          </div>

          {mcpTransportInput === "stdio" ? (
            <>
              <label className="pp-cap-field">
                <span>{tr("启动命令", "Command")}</span>
                <input
                  type="text"
                  className="pp-set-input pp-set-input-mono pp-cap-input-full"
                  value={mcpCommandInput}
                  placeholder={tr("例如：npx 或 uvx 或 node", "e.g., npx, uvx, or node")}
                  onChange={(e) => setMcpCommandInput(e.target.value)}
                />
              </label>
              <label className="pp-cap-field">
                <span>{tr("命令参数（空格分隔或每行一个）", "Arguments (space-separated or one per line)")}</span>
                <input
                  type="text"
                  className="pp-set-input pp-set-input-mono pp-cap-input-full"
                  value={mcpArgsInput}
                  placeholder={tr("例如：-y @playwright/mcp@latest", "e.g., -y @playwright/mcp@latest")}
                  onChange={(e) => setMcpArgsInput(e.target.value)}
                />
              </label>
              <label className="pp-cap-field">
                <span>{tr("环境变量（可选，每行 KEY=VALUE）", "Environment Variables (optional, KEY=VALUE per line)")}</span>
                <textarea
                  className="pp-set-textarea pp-cap-textarea-mono"
                  rows={3}
                  value={mcpEnvInput}
                  placeholder={"API_KEY=xxx\nLOG_LEVEL=info"}
                  onChange={(e) => setMcpEnvInput(e.target.value)}
                />
              </label>
            </>
          ) : (
            <>
              <label className="pp-cap-field">
                <span>{tr("服务地址（URL）", "Server URL")}</span>
                <input
                  type="text"
                  className="pp-set-input pp-set-input-mono pp-cap-input-full"
                  value={mcpUrlInput}
                  placeholder="https://example.com/mcp"
                  onChange={(e) => setMcpUrlInput(e.target.value)}
                />
              </label>
              <label className="pp-cap-field">
                <span>{tr("请求头（可选，每行 Key: Value）", "Headers (optional, Key: Value per line)")}</span>
                <textarea
                  className="pp-set-textarea pp-cap-textarea-mono"
                  rows={3}
                  value={mcpHeadersInput}
                  placeholder={"Authorization: Bearer your-token"}
                  onChange={(e) => setMcpHeadersInput(e.target.value)}
                />
              </label>
            </>
          )}
          <p className="pp-set-hint" style={{ margin: "2px 0 0" }}>
            {tr("环境变量与请求头密钥会自动存入系统钥匙串（Keychain），不在本地数据库明文落盘。", "Environment variables and header secrets are stored securely in the system Keychain rather than in plaintext in the local database.")}
          </p>
          {mcpTestResult && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                fontSize: 12,
                background: mcpTestResult.ok ? "rgba(16, 185, 129, 0.1)" : "rgba(239, 68, 68, 0.1)",
              }}
            >
              <div>
                <strong>{mcpTestResult.ok ? tr("✓ 连接成功", "✓ Connected") : tr("✗ 连接失败", "✗ Connection Failed")}</strong>
                {mcpTestResult.latencyMs > 0 ? ` (${mcpTestResult.latencyMs}ms)` : ""}{tr("：", ": ")}{mcpTestResult.message}
              </div>
              {mcpTestResult.tools.length > 0 && (
                <div style={{ marginTop: 4, color: "var(--muted)" }}>
                  {tr("工具预览：", "Tools preview: ")}
                  {mcpTestResult.tools.slice(0, 8).map((t) => t.name).join(tr("、", ", "))}
                  {mcpTestResult.tools.length > 8
                    ? tr(" 等 {count} 个", " ({count} total)", { count: mcpTestResult.tools.length })
                    : ""}
                </div>
              )}
            </div>
          )}
          {mcpModalError && <p className="pp-modal-error" role="alert">{mcpModalError}</p>}
        </div>
      </Modal>
    </>
  );

  if (embedded) {
    return (
      <>
        {settingsNavRail}
        {stageNode}
        {modalsNode}
      </>
    );
  }

  return (
    <div className="pp-view-shell">
      <DeskHeader
        leading={selectedAgent ? (
          <Button variant="glass" onClick={() => onOpenAgentChat(selectedAgent.id)}>
            {tr("← 返回对话", "← Back to Chat")}
          </Button>
        ) : undefined}
        title={creating
          ? tr("新建伙伴", "New Partner")
          : tr("{name} · 配置", "{name} · Settings", { name: selectedAgent?.name ?? tr("伙伴", "Partner") })}
        actions={(
          <Button
            variant="glass"
            disabled={creating}
            onClick={handleStartCreate}
          >
            {tr("+ 新建伙伴", "+ New Partner")}
          </Button>
        )}
      />

      <div className="pp-partner-layout">
        {settingsNavRail}
        {stageNode}
      </div>
      {modalsNode}
    </div>
  );
}
