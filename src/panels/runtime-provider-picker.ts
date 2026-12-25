import {
  normalizeAutoRoutingBias,
  providerSupportsAutoRouting,
  readAgentModelMode,
  readAgentReasoningEffort,
} from "../../packages/agent/auto-router.ts";
import {
  normalizeReasoningEffort,
  type AutoRoutingBias,
  type ReasoningEffortLevel,
  type RuntimeModelCatalog,
  type RuntimeModelOption,
  type RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { KEYLINE_RUNTIME_ID, findRuntimeCatalogEntry, runtimeEngineKey } from "../../packages/agent/runtime-catalog.ts";
import { tr } from "../shared/i18n.ts";
import { openInFileManagerLabel } from "../shared/platform-copy.ts";

export const MAX_INLINE_RUNTIME_SLOTS = 6;

export function isKeylineRuntime(provider?: { id: string } | null): boolean {
  return provider?.id === KEYLINE_RUNTIME_ID;
}

/** Keep an already usable local setup. Offer the built-in engine before CLI installation. */
export function onboardingRuntimeId(providers: readonly RuntimeProviderRecord[]): string {
  return providers.find((p) => p.available && !isKeylineRuntime(p))?.id
    ?? providers.find(isKeylineRuntime)?.id
    ?? providers[0]?.id
    ?? "";
}

export type RuntimePickerFilterMode = "all" | "ready";

export function isExternalRuntimeProvider(
  provider: Pick<RuntimeProviderRecord, "kind"> & { kind: string },
): boolean {
  return provider.kind === "cli_process" || provider.kind === "acp_local";
}

export function providerDisplayLabel(provider: Pick<RuntimeProviderRecord, "kind" | "name" | "preset" | "id" | "command"> | Pick<RuntimeProviderRecord, "kind" | "name">): string {
  const trimmed = provider.name.trim();
  if (/^Codex\s+CLI$/i.test(trimmed)) return "Codex";
  if (/^Claude\s+Code\s+CLI$/i.test(trimmed)) return "Claude Code";
  if (/^Antigravity\s+CLI$/i.test(trimmed)) return "Antigravity";
  if (/^dsh\s+CLI$/i.test(trimmed)) return "DeepSeek Harness";
  if (/^OpenCode\s*\(ACP\)$/i.test(trimmed)) return "OpenCode";
  if (/^Hermes\s+Agent$/i.test(trimmed)) return "Hermes";
  if (/^OpenClaw\s+CLI$/i.test(trimmed)) return "OpenClaw";
  if (/^Cursor(?:\s+Agent)?(?:\s+CLI)?$/i.test(trimmed)) return "Cursor CLI";
  if (/^GitHub\s+Copilot\s+CLI$/i.test(trimmed)) return "Copilot CLI";
  if (/^Qwen\s+Code\s+CLI$/i.test(trimmed)) return "Qwen Code";
  if (/^Kimi\s+Code\s+CLI$/i.test(trimmed)) return "Kimi Code CLI";
  if (/^CodeBuddy(?:\s*\/\s*WorkBuddy)?\s+CLI$/i.test(trimmed)) return "WorkBuddy / CodeBuddy";
  if (/^Doubao\s+CLI$/i.test(trimmed)) return tr("豆包工作", "Doubao Work");
  if (/^Trae\s+CLI$/i.test(trimmed)) return "TRAE";
  if (/^Qoder\s+CLI$/i.test(trimmed)) return "Qoder";
  if (/^iFlow\s+CLI$/i.test(trimmed)) return tr("iFlow 心流", "iFlow");
  return trimmed;
}

export type RuntimeAuthStatusMap = Record<string, { status?: string } | undefined>;

export function isRuntimeProviderReady(
  provider: Pick<RuntimeProviderRecord, "kind" | "available">,
): boolean {
  return isExternalRuntimeProvider(provider) && provider.available;
}

export interface RuntimeCapabilityBadge {
  id: "mcp" | "resume" | "protocol";
  label: string;
  supported: boolean;
  tooltip: string;
}

export function providerSupportsMcp(
  provider?: Pick<RuntimeProviderRecord, "id" | "kind" | "preset" | "name" | "command"> | null,
): boolean {
  if (!provider) return false;
  if (provider.kind === "acp_local") return true;
  return findRuntimeCatalogEntry(provider)?.supportsMcp === true;
}

export function runtimeCapabilityBadges(
  provider?: Pick<RuntimeProviderRecord, "id" | "kind" | "preset" | "name" | "command"> | null,
): RuntimeCapabilityBadge[] {
  if (!provider) return [];
  const entry = findRuntimeCatalogEntry(provider);
  if (isKeylineRuntime(provider)) {
    return [
      { id: "protocol", label: tr("内置", "Built-in"), supported: true, tooltip: tr("使用 Keyline 账号，无需安装或配置密钥", "Use your Keyline account without installing tools or entering API keys") },
      { id: "mcp", label: tr("本机工具", "Local tools"), supported: true, tooltip: tr("按伙伴权限调用 Keyline 工具", "Uses Keyline tools with this partner’s permissions") },
      { id: "resume", label: tr("多轮续接", "Multi-turn"), supported: true, tooltip: tr("在本机延续当前对话", "Keeps the current conversation context on this device") },
    ];
  }
  const supportsMcp = providerSupportsMcp(provider);
  const supportsResume = provider.kind === "acp_local" || entry?.supportsResume === true;
  return [
    {
      id: "protocol",
      label: provider.kind === "acp_local" ? "ACP" : "CLI",
      supported: true,
      tooltip: provider.kind === "acp_local"
        ? tr("基于 ACP 结构化协议接入", "Connected via structured ACP protocol")
        : tr("基于本地 CLI 进程接入", "Connected via local CLI process"),
    },
    {
      id: "mcp",
      label: supportsMcp ? "MCP" : tr("无 MCP", "No MCP"),
      supported: supportsMcp,
      tooltip: supportsMcp
        ? tr("支持注入 Keyline MCP 与外部 MCP 工具、伙伴协作和长期记忆写入", "Supports Keyline MCP & external MCP tools, partner collaboration, and long-term memory")
        : tr("仅支持环境变量传入，无法调用伙伴协作、外部 MCP 或扩展工具", "Environment variables only; cannot invoke partner collaboration, external MCP, or extension tools"),
    },
    {
      id: "resume",
      label: supportsResume ? tr("多轮续接", "Multi-turn") : tr("单轮", "Single-turn"),
      supported: supportsResume,
      tooltip: supportsResume
        ? tr("支持复用外部引擎会话上下文", "Reuses external runtime session context across turns")
        : tr("每轮独立调用", "Runs each turn independently"),
    },
  ];
}

export function revealInFileManagerLabel(): string {
  return openInFileManagerLabel();
}

/**
 * Readiness priority for displaying configured runtimes:
 * 0 = available and ready to run (authenticated or no separate login required)
 * 1 = available on disk, but explicitly waiting for login/auth
 * 2 = unavailable / binary not found
 */
export function runtimeProviderReadinessRank(
  provider: Pick<RuntimeProviderRecord, "id" | "available">,
  authById?: RuntimeAuthStatusMap,
): number {
  if (!provider.available) return 2;
  if (authById?.[provider.id]?.status === "unauthenticated") return 1;
  return 0;
}

export function sortRuntimeProvidersByReadiness<
  T extends Pick<RuntimeProviderRecord, "id" | "available">,
>(
  providers: readonly T[],
  authById?: RuntimeAuthStatusMap,
): T[] {
  return providers
    .map((provider, index) => ({
      provider,
      index,
      rank: runtimeProviderReadinessRank(provider, authById),
    }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map((item) => item.provider);
}

export function selectVisibleRuntimeProviders<
  T extends Pick<RuntimeProviderRecord, "id" | "kind" | "available">,
>(
  providers: readonly T[],
  selectedId: string | undefined,
  maxSlots: number = MAX_INLINE_RUNTIME_SLOTS,
): { visible: T[]; overflowCount: number } {
  const external = sortRuntimeProvidersByReadiness(providers.filter(isExternalRuntimeProvider));
  // Pin the built-in option even when logged out, without hiding a selected CLI.
  const builtinIndex = external.findIndex(isKeylineRuntime);
  if (builtinIndex > 0) external.unshift(...external.splice(builtinIndex, 1));
  if (external.length <= maxSlots) {
    return { visible: external, overflowCount: 0 };
  }

  const visibleSlots = Math.max(1, maxSlots - 1);
  const visible = external.slice(0, visibleSlots);
  if (selectedId && !visible.some((item) => item.id === selectedId)) {
    const selected = external.find((item) => item.id === selectedId);
    if (selected) {
      visible[visible.length - 1] = selected;
    }
  }

  return {
    visible,
    overflowCount: external.length - visible.length,
  };
}

export function filterRuntimeProviders<
  T extends Pick<RuntimeProviderRecord, "id" | "kind" | "name" | "available" | "preset" | "command" | "detectedVersion">,
>(
  providers: readonly T[],
  query: string,
  filterMode: RuntimePickerFilterMode,
): T[] {
  const normalizedQuery = query.trim().toLowerCase();
  return providers.filter((provider) => {
    if (!isExternalRuntimeProvider(provider)) return false;
    if (filterMode === "ready" && !isRuntimeProviderReady(provider)) {
      return false;
    }
    if (!normalizedQuery) return true;
    const haystack = [
      providerDisplayLabel(provider),
      provider.name,
      provider.id,
      provider.preset ?? "",
      provider.command ?? "",
      provider.detectedVersion ?? "",
      isKeylineRuntime(provider) ? "内置 云端 built-in cloud" : "",
    ].join(" ").toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

/** UI-only sentinel for the model picker when Auto mode is active. Never persisted into `runtimeOverride.model`. */
export const AUTO_MODEL_UI_VALUE = "__auto__";

/** A blank choice inherits the runtime default. Only local runtimes accept custom IDs. */
export function runtimeModelChoice(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | undefined,
  catalog: RuntimeModelCatalog | null,
  value: string,
) {
  const current = catalog?.providerId === provider?.id ? catalog : null;
  const builtin = isKeylineRuntime(provider);
  const models = current?.models ?? [];
  const id = value.trim();
  const isAuto = id === AUTO_MODEL_UI_VALUE;
  const match = isAuto ? undefined : models.find((model) => model.id === id);
  const configured = current?.configuredDefault;
  const fallback = configured
    ? models.find((model) => model.id === configured)
    : models.find((model) => model.isDefault) ?? (builtin && models.length === 1 ? models[0] : undefined);
  const defaultUnavailable = Boolean(builtin && configured && !fallback && models.length);
  const defaultHint = builtin ? fallback?.displayName || fallback?.id
    : provider?.id === "rt:codebuddy" ? fallback?.displayName || configured
      : configured || fallback?.displayName || fallback?.id;
  if (isAuto) {
    return {
      id: AUTO_MODEL_UI_VALUE,
      label: tr("自动（推荐）", "Auto (Recommended)"),
      defaultHint,
      defaultUnavailable: false,
      invalid: false,
      stale: false,
      isAuto: true,
    };
  }
  const invalid = builtin && (id ? !match : defaultUnavailable);
  const stale = invalid && models.length > 0;
  const label = stale
    ? tr("原模型不可用，请重新选择", "Model unavailable. Choose another.")
    : id
      ? (match?.displayName || id)
      : defaultHint
        ? tr("沿用默认 · {hint}", "Default · {hint}", { hint: defaultHint })
        : tr("沿用默认模型", "Use default model");
  return { id, label, defaultHint, defaultUnavailable, invalid, stale, isAuto: false };
}

export function runtimeModelFromSearch(
  provider: Pick<RuntimeProviderRecord, "id">,
  filtered: readonly RuntimeModelOption[],
  query: string,
) {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  if (filtered.length === 1) return filtered[0].id;
  if (!isKeylineRuntime(provider)) return trimmed;
  return filtered.find((model) => model.id.toLowerCase() === trimmed.toLowerCase())?.id;
}

export interface CliModelPresetSpec {
  placeholder: string;
  suggestions: readonly string[];
  hint: string;
}

export function cliModelPresetsForProvider(
  provider?: Pick<RuntimeProviderRecord, "kind" | "preset" | "id" | "name" | "command"> | null,
): CliModelPresetSpec {
  const catalogEntry = findRuntimeCatalogEntry(provider);
  if (catalogEntry) {
    return {
      placeholder: catalogEntry.modelPlaceholder,
      suggestions: catalogEntry.modelSuggestions,
      hint: catalogEntry.modelHint,
    };
  }
  return {
    placeholder: tr("输入模型名覆盖默认配置（留空沿用本机 CLI 默认）", "Enter a model name to override default (leave blank for local CLI default)"),
    suggestions: [],
    hint: tr("留空则沿用本机 CLI 自身的默认模型设置。", "Leave blank to use the local CLI's own default model setting."),
  };
}

export function readAgentModelOverride(
  agent?: { runtimeOverride?: Record<string, unknown> } | null,
): string {
  const raw = agent?.runtimeOverride?.model;
  return typeof raw === "string" ? raw.trim() : "";
}

export function readAgentPickerModelValue(
  agent?: { runtimeOverride?: Record<string, unknown>; runtimeProviderId?: string } | null,
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null,
): string {
  const pinned = readAgentModelOverride(agent);
  if (pinned) return pinned;
  const mode = readAgentModelMode(
    agent ? { runtimeOverride: agent.runtimeOverride, runtimeProviderId: agent.runtimeProviderId ?? "" } : null,
    provider,
  );
  return mode === "auto" ? AUTO_MODEL_UI_VALUE : "";
}

export function withAgentModelOverride(
  existingOverride: Record<string, unknown> | undefined,
  model: string,
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "command" | "kind"> | null,
): Record<string, unknown> | undefined {
  const clean = model.trim();
  const next: Record<string, unknown> = { ...(existingOverride ?? {}) };
  if (clean === AUTO_MODEL_UI_VALUE) {
    delete next.model;
    if (!provider || providerSupportsAutoRouting(provider)) {
      next.modelMode = "auto";
    } else {
      delete next.modelMode;
    }
  } else if (clean) {
    next.model = clean;
    delete next.modelMode;
  } else {
    delete next.model;
    if (provider && isKeylineRuntime(provider)) {
      next.modelMode = "default";
    } else {
      delete next.modelMode;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function readAgentReasoningEffortOverride(
  agent?: { runtimeOverride?: Record<string, unknown>; reasoningEffort?: ReasoningEffortLevel } | null,
): ReasoningEffortLevel | "" {
  return readAgentReasoningEffort(agent) ?? "";
}

export function withAgentReasoningEffort(
  existingOverride: Record<string, unknown> | undefined,
  effort: ReasoningEffortLevel | "" | undefined,
): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = { ...(existingOverride ?? {}) };
  const normalized = normalizeReasoningEffort(effort);
  if (normalized) {
    next.reasoningEffort = normalized;
  } else {
    delete next.reasoningEffort;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function readAgentAutoBiasOverride(
  agent?: { runtimeOverride?: Record<string, unknown> } | null,
): AutoRoutingBias | "" {
  return normalizeAutoRoutingBias(agent?.runtimeOverride?.autoBias) ?? "";
}

export function withAgentAutoBias(
  existingOverride: Record<string, unknown> | undefined,
  bias: AutoRoutingBias | "" | undefined,
): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = { ...(existingOverride ?? {}) };
  const normalized = normalizeAutoRoutingBias(bias);
  if (normalized) {
    next.autoBias = normalized;
  } else {
    delete next.autoBias;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function readAgentPinProviderSlot(
  agent?: { runtimeOverride?: Record<string, unknown> } | null,
): boolean {
  return agent?.runtimeOverride?.pinProviderSlot === true;
}

export function withAgentPinProviderSlot(
  existingOverride: Record<string, unknown> | undefined,
  pinned: boolean,
): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = { ...(existingOverride ?? {}) };
  if (pinned) {
    next.pinProviderSlot = true;
  } else {
    delete next.pinProviderSlot;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function readProviderSlotLabel(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "name" | "config"> | null,
): string {
  if (!provider) return "";
  const cfg = provider.config && typeof provider.config === "object" && !Array.isArray(provider.config)
    ? (provider.config as Record<string, unknown>)
    : undefined;
  const label = typeof cfg?.slotLabel === "string" ? cfg.slotLabel.trim() : "";
  if (label) return label;
  const entry = findRuntimeCatalogEntry(provider);
  if (entry && provider.id === entry.id) {
    return tr("默认账号", "Default");
  }
  const parts = provider.name.split(" · ");
  if (parts.length > 1) return parts.slice(1).join(" · ").trim();
  return provider.name.trim();
}

export function readProviderSlotRole(
  provider?: Pick<RuntimeProviderRecord, "config"> | null,
): "active" | "fallback_only" | "disabled" {
  const cfg = provider?.config && typeof provider.config === "object" && !Array.isArray(provider.config)
    ? (provider.config as Record<string, unknown>)
    : undefined;
  const raw = typeof cfg?.poolRole === "string" ? cfg.poolRole.trim() : "";
  if (raw === "fallback_only" || raw === "disabled") return raw;
  return "active";
}

export function readProviderSlotOrder(
  provider: Pick<RuntimeProviderRecord, "id" | "preset" | "config">,
): number {
  const cfg = provider.config && typeof provider.config === "object" && !Array.isArray(provider.config)
    ? (provider.config as Record<string, unknown>)
    : undefined;
  if (typeof cfg?.poolOrder === "number" && Number.isFinite(cfg.poolOrder)) {
    return cfg.poolOrder;
  }
  const entry = findRuntimeCatalogEntry(provider);
  if (entry && provider.id === entry.id) return 0;
  return 100;
}

const COMMON_API_KEY_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "CURSOR_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "GH_TOKEN",
  "FACTORY_API_KEY",
  "AMP_API_KEY",
  "DASHSCOPE_API_KEY",
  "KIMI_API_KEY",
  "MOONSHOT_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;

export function readProviderAuthMode(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "name" | "command" | "config"> | null,
  isPrimary?: boolean,
): "default" | "oauth_isolated" | "api_key" | "custom_env" {
  const cfg = provider?.config && typeof provider.config === "object" && !Array.isArray(provider.config)
    ? (provider.config as Record<string, unknown>)
    : undefined;
  const raw = typeof cfg?.authMode === "string" ? cfg.authMode.trim() : "";
  if (raw === "oauth_isolated" || raw === "api_key" || raw === "custom_env" || raw === "default") {
    return raw;
  }
  const primary = isPrimary ?? Boolean(provider && findRuntimeCatalogEntry(provider)?.id === provider.id);
  return primary ? "default" : "custom_env";
}

export function isBindOnlyOAuthSlot(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "name" | "command" | "config"> | null,
): boolean {
  if (!provider) return false;
  return readProviderAuthMode(provider) === "oauth_isolated";
}

export function isOAuthLikeSlot(
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "name" | "command" | "config"> | null,
): boolean {
  if (!provider) return false;
  const mode = readProviderAuthMode(provider);
  if (mode === "oauth_isolated") return true;
  if (mode === "api_key" || mode === "custom_env") return false;
  const cfg = provider.config && typeof provider.config === "object" && !Array.isArray(provider.config)
    ? (provider.config as Record<string, unknown>)
    : undefined;
  const env = cfg?.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
    ? (cfg.env as Record<string, unknown>)
    : undefined;
  const entry = findRuntimeCatalogEntry(provider);
  const presetKeys = (entry?.multiSlotSpec?.apiKeyPresets ?? []).map((p) => p.apiKeyEnvVar);
  if (env) {
    for (const key of [...presetKeys, ...COMMON_API_KEY_ENV_KEYS]) {
      const val = env[key];
      if (typeof val === "string" && val.trim()) return false;
    }
  }
  return true;
}

export interface RuntimeEngineProviderGroup<T extends RuntimeProviderRecord = RuntimeProviderRecord> {
  key: string;
  preset?: string;
  primary: T;
  slots: T[];
  enabledSlots: T[];
  /** Enabled slots eligible for automated rotation / rate-limit fallback (excludes bind-only OAuth slots). */
  poolEligibleSlots: T[];
  hasMultiSlots: boolean;
  /** True only when at least 2 compliant slots can participate in automated rotation / fallback. */
  hasAutoPool: boolean;
  /** True when at least one slot in the group is a bind-only isolated OAuth profile. */
  hasBindOnlyOAuthSlots: boolean;
}

export function groupRuntimeProvidersByEngine<T extends RuntimeProviderRecord>(
  providers: readonly T[],
): RuntimeEngineProviderGroup<T>[] {
  const map = new Map<string, { preset?: string; items: T[] }>();
  const order: string[] = [];

  for (const p of providers) {
    const entry = findRuntimeCatalogEntry(p);
    const preset = (p.preset ?? entry?.preset)?.toLowerCase();
    const key = runtimeEngineKey(p);
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { preset: preset && preset !== "custom" && preset !== "acp" ? preset : undefined, items: [] };
      map.set(key, bucket);
      order.push(key);
    }
    bucket.items.push(p);
  }

  return order.map((key) => {
    const bucket = map.get(key)!;
    const slots = [...bucket.items].sort((a, b) => {
      const ordDiff = readProviderSlotOrder(a) - readProviderSlotOrder(b);
      if (ordDiff !== 0) return ordDiff;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });
    const catalogPrimary = slots.find((s) => {
      const entry = findRuntimeCatalogEntry(s);
      return Boolean(entry && s.id === entry.id);
    });
    const primary = catalogPrimary ?? slots[0]!;
    const enabledSlots = slots.filter((s) => readProviderSlotRole(s) !== "disabled");
    const poolEligibleSlots = enabledSlots.filter((s) => !isBindOnlyOAuthSlot(s));
    return {
      key,
      ...(bucket.preset ? { preset: bucket.preset } : {}),
      primary,
      slots,
      enabledSlots,
      poolEligibleSlots,
      hasMultiSlots: slots.length > 1,
      hasAutoPool: poolEligibleSlots.length > 1,
      hasBindOnlyOAuthSlots: slots.some((s) => isBindOnlyOAuthSlot(s)),
    };
  });
}

