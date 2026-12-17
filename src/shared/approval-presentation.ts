import {
  extractFirstApprovalExternalUrl,
  normalizeApprovalExternalUrl,
} from "../../packages/agent/approval-links.ts";
import type {
  AgentProfile,
  ApprovalActionKind,
  ApprovalRequest,
  Channel,
  ConnectorPlatform,
  DecisionOption,
  DecisionQuestionKind,
  DecisionReversibility,
  ExternalChannelLink,
  InboxItem,
  InboxItemKind,
  MatterSummary,
  SecretInputFieldSpec,
  SecretInputTargetKind,
} from "../../packages/agent/protocol.ts";

export interface ApprovalResolveExtra {
  rememberPreference?: boolean;
  preferenceText?: string;
}

export const DECISION_QUESTION_KIND_LABELS: Record<DecisionQuestionKind, string> = {
  judgment: "判断题",
  choice: "选择题",
  input: "补充确认",
};

export const DECISION_REVERSIBILITY_LABELS: Record<DecisionReversibility, string> = {
  two_way: "可撤回",
  one_way: "不可逆",
};
import { isExternalChannel, isTopicChannel } from "../panels/chat-channel-model.ts";
import { formatExternalChannelBadge, type ExternalOriginScopeKind } from "./external-message-origin.ts";

export const APPROVAL_ACTION_KIND_LABELS: Record<ApprovalActionKind, string> = {
  destructive_command: "命令执行确认",
  outside_cwd_write: "工作区外写入",
  system_change: "权限与系统变更",
  extension_write: "扩展配置写入",
  schedule_write: "定时任务变更",
  owner_escalation: "事项拍板",
  tool_publish: "工具发布审批",
  plan_approval: "方案确认",
  budget_override: "预算超限确认",
  external_send: "外部发送确认",
  cross_channel_history: "跨频道历史读取",
  browser_takeover: "网页接管",
  secret_input: "机密盲填",
  capability_grant: "能力授权申请",
};

export const APPROVAL_ACTION_SHORT_LABELS: Record<ApprovalActionKind, string> = {
  destructive_command: "命令",
  outside_cwd_write: "写入",
  system_change: "权限",
  extension_write: "扩展",
  schedule_write: "定时",
  owner_escalation: "拍板",
  tool_publish: "工具",
  plan_approval: "方案",
  budget_override: "预算",
  external_send: "外发",
  cross_channel_history: "历史",
  browser_takeover: "接管",
  secret_input: "机密",
  capability_grant: "授权",
};

export interface ApprovalCapabilityGrantMeta {
  capability: string;
  capabilityLabel: string;
  capabilityDescription?: string;
  nextStep?: string;
  requestedToolTitle?: string;
}

export interface ApprovalSecretInputMeta {
  targetKind: SecretInputTargetKind;
  targetSummary: string;
  fields: SecretInputFieldSpec[];
  actionUrl?: string;
  actionLabel?: string;
  guidanceMessageId?: string;
  purpose?: string;
  ttlSeconds?: number;
  toolId?: string;
  toolSlug?: string;
  toolTitle?: string;
  service?: string;
  account?: string;
  serverId?: string;
  serverName?: string;
  endpointId?: string;
  endpointLabel?: string;
}

export interface SecretInputCopy {
  isEphemeral: boolean;
  privacyBanner: string;
  targetRowLabel: string;
  fieldsRowLabel: string;
  submitLabel: string;
  submittingLabel: string;
  cancelLabel: string;
  resolvedLabel: string;
  submitErrorFallback: string;
  savedToastLabel: string;
}

export function formatOsCredentialStoreLabel(platform?: string): string {
  const hint = (
    platform
    ?? (typeof navigator !== "undefined" ? navigator.platform : "")
  ).toLowerCase();
  return hint.includes("mac") ? "系统钥匙串" : "系统凭据库";
}

export function getSecretInputCopy(
  targetKind: SecretInputTargetKind,
  platform?: string,
): SecretInputCopy {
  if (targetKind === "ephemeral_secret") {
    return {
      isEphemeral: true,
      privacyBanner: "仅本次临时使用 · 输入内容绝不进入对话上下文、数据库或模型记忆，用完自动销毁",
      targetRowLabel: "使用方式",
      fieldsRowLabel: "输入字段",
      submitLabel: "安全提交（仅本次使用）",
      submittingLabel: "正在安全提交…",
      cancelLabel: "暂不提供",
      resolvedLabel: "已安全提交（仅本次使用）",
      submitErrorFallback: "写入临时安全文件失败。",
      savedToastLabel: "已安全提交（仅本次使用）",
    };
  }
  const osStore = formatOsCredentialStoreLabel(platform);
  if (targetKind === "keychain_generic") {
    return {
      isEphemeral: false,
      privacyBanner: `本机${osStore}直存 · 输入内容绝不进入对话上下文、数据库或模型记忆`,
      targetRowLabel: "写入目标",
      fieldsRowLabel: "配置字段",
      submitLabel: `安全保存至${osStore}`,
      submittingLabel: "正在加密写入…",
      cancelLabel: "暂不配置",
      resolvedLabel: `已安全保存至${osStore}`,
      submitErrorFallback: `写入${osStore}失败。`,
      savedToastLabel: `已安全保存至${osStore}`,
    };
  }
  const resolvedLabel = targetKind === "tool_secret"
    ? "已安全保存至工具密钥库"
    : targetKind === "mcp_secret"
      ? "已安全保存至 MCP 密钥库"
      : "已安全保存至连接器密钥库";
  return {
    isEphemeral: false,
    privacyBanner: "本机加密直存 · 输入内容绝不进入对话上下文、数据库或模型记忆",
    targetRowLabel: "写入目标",
    fieldsRowLabel: "配置字段",
    submitLabel: "安全保存凭据",
    submittingLabel: "正在加密保存…",
    cancelLabel: "暂不配置",
    resolvedLabel,
    submitErrorFallback: `写入${osStore}失败。`,
    savedToastLabel: "已安全保存凭据",
  };
}

export interface ApprovalRiskSignalView {
  label: string;
  tone: "neutral" | "info" | "warn" | "danger";
}

export interface ApprovalAiExplanationView {
  status: "pending" | "ready" | "unavailable";
  whatItDoes?: string;
  impact?: string;
  checkFocus?: string;
}

export interface ApprovalDetailSummary {
  engineLabel?: string;
  command?: string;
  cwd?: string;
  paths: string[];
  networkHost?: string;
  elicitationUrl?: string;
  toolName?: string;
  toolInput?: string;
  reason?: string;
  interceptionReason?: string;
  instantSummary?: string;
  riskSignals: ApprovalRiskSignalView[];
  aiExplanation?: ApprovalAiExplanationView;
  grantRuleLabel?: string;
  requestedPlatform?: string;
  query?: string;
  extensionId?: string;
  browserTabId?: string;
  browserUrl?: string;
  browserTitle?: string;
  takeoverReasonLabel?: string;
  isConnectorExternalSend: boolean;
  initialDraftText: string;
  questionKind?: DecisionQuestionKind;
  questionKindLabel?: string;
  recommendation?: string;
  reversibility?: DecisionReversibility;
  reversibilityLabel?: string;
  recommendedOptionId?: string;
  preferenceKey?: string;
  canRememberPreference: boolean;
  shouldRenderChoiceList: boolean;
  secretInput?: ApprovalSecretInputMeta;
  capabilityGrant?: ApprovalCapabilityGrantMeta;
}

export function extractApprovalDetailSummary(approval: ApprovalRequest): ApprovalDetailSummary {
  const d = (approval.detail && typeof approval.detail === "object" ? approval.detail : {}) as Record<string, unknown>;
  const str = (key: string): string | undefined => {
    const val = d[key];
    return typeof val === "string" && val.trim() ? val.trim() : undefined;
  };
  const paths: string[] = [];
  if (Array.isArray(d.paths)) {
    for (const p of d.paths) {
      if (typeof p === "string" && p.trim() && !paths.includes(p.trim())) {
        paths.push(p.trim());
      }
    }
  }
  const grantRoot = str("grantRoot");
  if (grantRoot && !paths.includes(grantRoot)) paths.push(grantRoot);
  const engineLabel = str("engine") ?? str("runtimeName");
  const command = str("command");
  const cwd = str("cwd");
  const networkHost = str("networkHost");
  const elicitationUrl = str("elicitationUrl");
  const toolName = str("toolName");
  const toolInput = str("toolInput");
  const reason = str("reason");
  const interceptionReason = str("interceptionReason");
  const instantSummary = str("instantSummary");
  const grantRuleLabel = str("grantRuleLabel");
  const riskSignals: ApprovalRiskSignalView[] = [];
  if (Array.isArray(d.riskSignals)) {
    for (const item of d.riskSignals) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const label = typeof obj.label === "string" ? obj.label.trim() : "";
      if (!label) continue;
      const rawTone = obj.tone;
      const tone: ApprovalRiskSignalView["tone"] =
        rawTone === "danger" || rawTone === "warn" || rawTone === "info" || rawTone === "neutral"
          ? rawTone
          : "neutral";
      riskSignals.push({ label, tone });
    }
  }
  let aiExplanation: ApprovalAiExplanationView | undefined;
  if (d.aiCommandExplanation && typeof d.aiCommandExplanation === "object" && !Array.isArray(d.aiCommandExplanation)) {
    const exp = d.aiCommandExplanation as Record<string, unknown>;
    const rawStatus = exp.status;
    if (rawStatus === "pending" || rawStatus === "ready" || rawStatus === "unavailable") {
      const whatItDoes = typeof exp.whatItDoes === "string" && exp.whatItDoes.trim() ? exp.whatItDoes.trim() : undefined;
      const impact = typeof exp.impact === "string" && exp.impact.trim() ? exp.impact.trim() : undefined;
      const checkFocus = typeof exp.checkFocus === "string" && exp.checkFocus.trim() ? exp.checkFocus.trim() : undefined;
      aiExplanation = {
        status: rawStatus,
        ...(whatItDoes ? { whatItDoes } : {}),
        ...(impact ? { impact } : {}),
        ...(checkFocus ? { checkFocus } : {}),
      };
    }
  }
  const requestedPlatform = str("requestedPlatform");
  const query = str("query");
  const extensionId = str("extensionId");
  const browserTabId = approval.actionKind === "browser_takeover" ? str("tabId") : undefined;
  const browserUrl = approval.actionKind === "browser_takeover" ? str("url") : undefined;
  const browserTitle = approval.actionKind === "browser_takeover" ? str("title") : undefined;
  const takeoverReasonLabel = approval.actionKind === "browser_takeover" ? (str("reasonLabel") ?? str("reason")) : undefined;
  const isConnectorExternalSend = approval.actionKind === "external_send"
    && Boolean(str("endpointId"))
    && Boolean(str("externalChatId"));
  const initialDraftText = isConnectorExternalSend ? (str("text") ?? "") : "";

  const rawQuestionKind = str("questionKind");
  const explicitQuestionKind: DecisionQuestionKind | undefined =
    rawQuestionKind === "judgment" || rawQuestionKind === "choice" || rawQuestionKind === "input"
      ? rawQuestionKind
      : undefined;
  const opts = approval.options ?? [];
  const nonDestructiveOpts = opts.filter((o) => !isRejectApprovalOption(o));
  const questionKind: DecisionQuestionKind | undefined = explicitQuestionKind
    ?? (approval.actionKind === "owner_escalation"
      ? (nonDestructiveOpts.length >= 2 ? "choice" : "judgment")
      : undefined);
  const questionKindLabel = questionKind ? DECISION_QUESTION_KIND_LABELS[questionKind] : undefined;
  const recommendation = str("recommendation");
  const rawReversibility = str("reversibility");
  const reversibility: DecisionReversibility | undefined =
    rawReversibility === "two_way" || rawReversibility === "one_way"
      ? rawReversibility
      : undefined;
  const reversibilityLabel = reversibility ? DECISION_REVERSIBILITY_LABELS[reversibility] : undefined;
  const explicitRecommended = opts.find((o) => o.recommended === true && !isRejectApprovalOption(o));
  const inferredRecommended = !explicitRecommended && approval.actionKind === "owner_escalation" && opts.length >= 2
    ? (() => {
        const primaries = opts.filter((o) => o.tone === "primary" && !isRejectApprovalOption(o));
        return primaries.length === 1 ? primaries[0] : undefined;
      })()
    : undefined;
  const recommendedOptionId = (explicitRecommended ?? inferredRecommended)?.id;
  const preferenceKey = str("preferenceKey");
  const hasOptionPreferenceRule = opts.some((o) => Boolean(o.preferenceRule?.trim()));
  let secretInput: ApprovalSecretInputMeta | undefined;
  if (approval.actionKind === "secret_input") {
    const rawTarget = d.target && typeof d.target === "object" && !Array.isArray(d.target)
      ? (d.target as Record<string, unknown>)
      : undefined;
    const rawFields = Array.isArray(d.fields) ? d.fields : [];
    const parsedFields: SecretInputFieldSpec[] = [];
    for (const item of rawFields) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const f = item as Record<string, unknown>;
      const id = typeof f.id === "string" ? f.id.trim() : "";
      const label = typeof f.label === "string" ? f.label.trim() : "";
      if (!id || !label) continue;
      parsedFields.push({
        id,
        label,
        ...(typeof f.placeholder === "string" && f.placeholder.trim() ? { placeholder: f.placeholder.trim() } : {}),
        ...(typeof f.hint === "string" && f.hint.trim() ? { hint: f.hint.trim() } : {}),
        required: f.required === false ? false : true,
        ...(typeof f.targetKey === "string" && f.targetKey.trim() ? { targetKey: f.targetKey.trim() } : {}),
        ...(f.mcpFieldKind === "header" || f.mcpFieldKind === "env" ? { mcpFieldKind: f.mcpFieldKind } : {}),
      });
    }
    const targetKind = rawTarget?.kind;
    if (
      (targetKind === "ephemeral_secret"
        || targetKind === "tool_secret"
        || targetKind === "keychain_generic"
        || targetKind === "mcp_secret"
        || targetKind === "connector_secret")
      && parsedFields.length > 0
    ) {
      const ttlSeconds = typeof rawTarget?.ttlSeconds === "number" && Number.isFinite(rawTarget.ttlSeconds)
        ? Math.max(60, Math.min(1800, Math.round(rawTarget.ttlSeconds)))
        : undefined;
      const purpose = typeof rawTarget?.purpose === "string" && rawTarget.purpose.trim()
        ? rawTarget.purpose.trim()
        : undefined;
      const ttlLabel = ttlSeconds
        ? (ttlSeconds >= 60 && ttlSeconds % 60 === 0 ? `${ttlSeconds / 60} 分钟` : `${ttlSeconds} 秒`)
        : "10 分钟";
      const osStore = formatOsCredentialStoreLabel();
      const targetSummary = str("targetSummary")
        ?? (targetKind === "ephemeral_secret"
          ? (purpose
            ? `临时安全文件 · ${purpose}（仅本次使用，${ttlLabel}后自动销毁）`
            : `临时安全文件 · 仅本次任务可用（${ttlLabel}后自动销毁）`)
          : targetKind === "keychain_generic"
            ? `${osStore} · ${String(rawTarget?.service ?? "")} / ${String(rawTarget?.account ?? "")}`
            : targetKind === "tool_secret"
              ? `Keyline 工具密钥库 · ${String(rawTarget?.toolTitle ?? rawTarget?.toolSlug ?? "")}`
              : targetKind === "mcp_secret"
                ? `Keyline MCP 密钥库 · ${String(rawTarget?.serverName ?? rawTarget?.serverId ?? "")}`
                : `Keyline 连接器密钥库 · ${String(rawTarget?.endpointLabel ?? rawTarget?.endpointId ?? "")}`);
      const actionUrl = normalizeApprovalExternalUrl(str("actionUrl"))
        ?? extractFirstApprovalExternalUrl(approval.summary);
      const actionLabel = str("actionLabel");
      const guidanceMessageId = str("guidanceMessageId");
      secretInput = {
        targetKind,
        targetSummary,
        fields: parsedFields,
        ...(actionUrl ? { actionUrl } : {}),
        ...(actionLabel ? { actionLabel } : {}),
        ...(guidanceMessageId ? { guidanceMessageId } : {}),
        ...(purpose ? { purpose } : {}),
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
        ...(typeof rawTarget?.toolId === "string" ? { toolId: rawTarget.toolId } : {}),
        ...(typeof rawTarget?.toolSlug === "string" ? { toolSlug: rawTarget.toolSlug } : {}),
        ...(typeof rawTarget?.toolTitle === "string" ? { toolTitle: rawTarget.toolTitle } : {}),
        ...(typeof rawTarget?.service === "string" ? { service: rawTarget.service } : {}),
        ...(typeof rawTarget?.account === "string" ? { account: rawTarget.account } : {}),
        ...(typeof rawTarget?.serverId === "string" ? { serverId: rawTarget.serverId } : {}),
        ...(typeof rawTarget?.serverName === "string" ? { serverName: rawTarget.serverName } : {}),
        ...(typeof rawTarget?.endpointId === "string" ? { endpointId: rawTarget.endpointId } : {}),
        ...(typeof rawTarget?.endpointLabel === "string" ? { endpointLabel: rawTarget.endpointLabel } : {}),
      };
    }
  }
  let capabilityGrant: ApprovalCapabilityGrantMeta | undefined;
  if (approval.actionKind === "capability_grant") {
    const capability = str("capability");
    const capabilityLabel = str("capabilityLabel") ?? capability;
    if (capability && capabilityLabel) {
      const capabilityDescription = str("capabilityDescription");
      const nextStep = str("nextStep");
      const requestedToolTitle = str("requestedToolTitle");
      capabilityGrant = {
        capability,
        capabilityLabel,
        ...(capabilityDescription ? { capabilityDescription } : {}),
        ...(nextStep ? { nextStep } : {}),
        ...(requestedToolTitle ? { requestedToolTitle } : {}),
      };
    }
  }
  const canRememberPreference = approval.actionKind !== "secret_input"
    && approval.actionKind !== "capability_grant"
    && (
      approval.actionKind === "owner_escalation"
      || Boolean(preferenceKey)
      || hasOptionPreferenceRule
    );
  const hasOptionDescriptions = opts.some((o) => Boolean(o.description?.trim()));
  const shouldRenderChoiceList = approval.actionKind === "owner_escalation"
    && opts.length >= 2
    && (hasOptionDescriptions || questionKind === "choice" || Boolean(explicitRecommended));

  return {
    ...(engineLabel ? { engineLabel } : {}),
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    paths,
    ...(networkHost ? { networkHost } : {}),
    ...(elicitationUrl ? { elicitationUrl } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolInput ? { toolInput } : {}),
    ...(reason ? { reason } : {}),
    ...(interceptionReason ? { interceptionReason } : {}),
    ...(instantSummary ? { instantSummary } : {}),
    riskSignals,
    ...(aiExplanation ? { aiExplanation } : {}),
    ...(grantRuleLabel ? { grantRuleLabel } : {}),
    ...(requestedPlatform ? { requestedPlatform } : {}),
    ...(query ? { query } : {}),
    ...(extensionId ? { extensionId } : {}),
    ...(browserTabId ? { browserTabId } : {}),
    ...(browserUrl ? { browserUrl } : {}),
    ...(browserTitle ? { browserTitle } : {}),
    ...(takeoverReasonLabel ? { takeoverReasonLabel } : {}),
    isConnectorExternalSend,
    initialDraftText,
    ...(questionKind ? { questionKind } : {}),
    ...(questionKindLabel ? { questionKindLabel } : {}),
    ...(recommendation ? { recommendation } : {}),
    ...(reversibility ? { reversibility } : {}),
    ...(reversibilityLabel ? { reversibilityLabel } : {}),
    ...(recommendedOptionId ? { recommendedOptionId } : {}),
    ...(preferenceKey ? { preferenceKey } : {}),
    canRememberPreference,
    shouldRenderChoiceList,
    ...(secretInput ? { secretInput } : {}),
    ...(capabilityGrant ? { capabilityGrant } : {}),
  };
}

export function isRejectApprovalOption(opt: Pick<DecisionOption, "id" | "tone">): boolean {
  return opt.id === "cancel" || opt.id === "reject" || opt.id === "decline" || opt.tone === "destructive";
}

export function resolveApprovalOptions(
  approval: ApprovalRequest,
  fallbackAcceptLabel = "允许本次",
  fallbackRejectLabel = "拒绝",
): DecisionOption[] {
  const meta = extractApprovalDetailSummary(approval);
  const baseOptions: DecisionOption[] = approval.options?.length
    ? approval.options
    : [
        { id: "accept", label: fallbackAcceptLabel, tone: "primary" },
        { id: "decline", label: fallbackRejectLabel, tone: "destructive" },
      ];
  const withAutoSend: DecisionOption[] = meta.isConnectorExternalSend && !baseOptions.some((o) => o.id === "approve_and_auto_send")
    ? [
        ...baseOptions.filter((o) => !isRejectApprovalOption(o)),
        {
          id: "approve_and_auto_send",
          label: "批准并以后自动发送",
          description: "发送本次回复，并将该连接改为自动发送（后续不再审批）",
          tone: "default",
        },
        ...baseOptions.filter((o) => isRejectApprovalOption(o)),
      ]
    : baseOptions;

  // Destructive left, secondary middle, primary confirm right (macOS dialog convention).
  return [
    ...withAutoSend.filter((o) => isRejectApprovalOption(o)),
    ...withAutoSend.filter((o) => !isRejectApprovalOption(o) && o.tone !== "primary"),
    ...withAutoSend.filter((o) => !isRejectApprovalOption(o) && o.tone === "primary"),
  ];
}

/**
 * Vertical choice list order for structured decision cards ("判断题 / 选择题"):
 * Recommended option first (natural top-to-bottom scan), then other constructive options,
 * then destructive/reject options at the bottom.
 */
export function orderDecisionChoicesForList(
  options: readonly DecisionOption[],
  recommendedOptionId?: string,
): DecisionOption[] {
  const recommended = recommendedOptionId
    ? options.filter((o) => o.id === recommendedOptionId && !isRejectApprovalOption(o))
    : [];
  const restConstructive = options.filter((o) => o.id !== recommendedOptionId && !isRejectApprovalOption(o));
  const destructive = options.filter((o) => isRejectApprovalOption(o));
  return [...recommended, ...restConstructive, ...destructive];
}

function unwrapShellCommand(command: string): string {
  const trimmed = command.trim();
  const shellMatch = trimmed.match(/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-zA-Z]*c\s+([\s\S]+)$/);
  if (!shellMatch) return trimmed;
  let inner = shellMatch[1]!.trim();
  if (
    (inner.startsWith("\"") && inner.endsWith("\""))
    || (inner.startsWith("'") && inner.endsWith("'"))
  ) {
    inner = inner.slice(1, -1).trim();
  }
  return inner || trimmed;
}

function truncateCompact(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function basenameOfPath(rawPath: string): string {
  const normalized = rawPath.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || rawPath;
}

const LEGACY_MATTER_ESCALATION_PREFIX_RE =
  /^「[^」]+」\s*((?:跟进)?执行受阻，待你拍板|负责人排查失败，待你拍板|排查后仍有步骤被前置异常阻塞，待你拍板|在「([^」]+)」受阻，待你拍板)$/;

/**
 * Normalizes an approval title for display inside contexts where the enclosing task/source
 * title is already shown (e.g. a Matter thread's composer dock, Inbox with source chip, or
 * desktop pet cards), stripping both matching `「<contextTitle>」` prefixes and legacy
 * system escalation prefixes persisted before orchestrator titles stopped embedding `matter.title`.
 */
export function formatApprovalDisplayTitle(
  approval: Pick<ApprovalRequest, "title" | "actionKind">,
  opts?: { contextTitle?: string | null },
): string {
  const raw = (approval.title ?? "").trim();
  if (!raw) return "";

  const contextTitle = opts?.contextTitle?.trim();
  if (contextTitle) {
    const quotedPrefix = `「${contextTitle}」`;
    if (raw.startsWith(quotedPrefix)) {
      const rest = raw.slice(quotedPrefix.length).replace(/^[\s:：·—-]+/, "").trim();
      if (rest) {
        const subtaskMatch = rest.match(/^在「([^」]+)」受阻，待你拍板$/);
        if (subtaskMatch) return `子步骤「${subtaskMatch[1]}」执行受阻，待你拍板`;
        return rest;
      }
    }
  }

  if (approval.actionKind === "owner_escalation") {
    const legacyMatch = raw.match(LEGACY_MATTER_ESCALATION_PREFIX_RE);
    if (legacyMatch) {
      if (legacyMatch[2]) return `子步骤「${legacyMatch[2]}」执行受阻，待你拍板`;
      return legacyMatch[1]!;
    }
  }

  return raw;
}

export function formatApprovalTabLabel(
  approval: ApprovalRequest,
  opts?: { contextTitle?: string | null },
): {
  kindLabel: string;
  shortKind: string;
  snippet: string;
  tabLabel: string;
  tooltip: string;
} {
  const kindLabel = APPROVAL_ACTION_KIND_LABELS[approval.actionKind] ?? "操作审批";
  const shortKind = APPROVAL_ACTION_SHORT_LABELS[approval.actionKind] ?? "审批";
  const displayTitle = formatApprovalDisplayTitle(approval, opts);
  const meta = extractApprovalDetailSummary(approval);

  let rawSnippet = "";
  if (approval.actionKind === "destructive_command" && meta.command) {
    rawSnippet = unwrapShellCommand(meta.command);
  } else if (approval.actionKind === "outside_cwd_write" && meta.paths.length > 0) {
    rawSnippet = basenameOfPath(meta.paths[0]!);
    if (meta.paths.length > 1) rawSnippet = `${rawSnippet} 等${meta.paths.length}项`;
  } else if (approval.actionKind === "browser_takeover") {
    if (meta.browserUrl) {
      try {
        rawSnippet = new URL(meta.browserUrl).hostname || meta.browserUrl;
      } catch {
        rawSnippet = meta.browserUrl;
      }
    } else if (meta.browserTitle) {
      rawSnippet = meta.browserTitle;
    } else if (meta.takeoverReasonLabel) {
      rawSnippet = meta.takeoverReasonLabel;
    } else {
      rawSnippet = displayTitle;
    }
  } else if (approval.actionKind === "secret_input" && meta.secretInput) {
    rawSnippet = meta.secretInput.purpose
      ?? meta.secretInput.toolTitle
      ?? meta.secretInput.service
      ?? meta.secretInput.serverName
      ?? meta.secretInput.endpointLabel
      ?? displayTitle;
  } else if (approval.actionKind === "capability_grant" && meta.capabilityGrant) {
    rawSnippet = meta.capabilityGrant.requestedToolTitle
      ?? meta.capabilityGrant.capabilityLabel
      ?? displayTitle;
  } else if (meta.networkHost) {
    rawSnippet = meta.networkHost;
  } else if (meta.toolName && !meta.command) {
    rawSnippet = meta.toolName;
  } else {
    rawSnippet = displayTitle
      .replace(/^允许\s+\S+\s+(?:执行命令|写入文件|访问网络|执行操作)[：:]\s*/i, "")
      .replace(/^(?:命令执行确认|工作区外写入|外部发送确认|权限与系统变更)[：:]\s*/i, "")
      .trim();
    if (approval.actionKind === "owner_escalation") {
      rawSnippet = rawSnippet.replace(/[，,]\s*待你拍板$/, "").trim();
    }
  }

  const snippet = truncateCompact(rawSnippet || displayTitle || kindLabel, 22);
  const tabLabel = snippet ? `${shortKind} · ${snippet}` : kindLabel;
  const tooltip = [kindLabel, displayTitle].filter(Boolean).join(" — ");
  return { kindLabel, shortKind, snippet, tabLabel, tooltip };
}

/**
 * Pending approvals belonging strictly to a direct/external/topic chat conversation.
 * Excludes task-bound approvals (`rootTaskId`), whose native home is that task's thread.
 */
export function selectChannelPendingApprovals(
  approvals: readonly ApprovalRequest[],
  channelId?: string | null,
): ApprovalRequest[] {
  if (!channelId) return [];
  return approvals
    .filter((ap) => ap.status === "pending" && ap.channelId === channelId && !ap.rootTaskId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Pending approvals belonging strictly to a specific Matter/Task thread.
 */
export function selectMatterPendingApprovals(
  approvals: readonly ApprovalRequest[],
  matterId?: string | null,
): ApprovalRequest[] {
  if (!matterId) return [];
  return approvals
    .filter((ap) => ap.status === "pending" && (ap.rootTaskId === matterId || ap.taskId === matterId))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Count chat-level pending approvals grouped by channelId so partner/channel rows
 * in the sidebar can surface an unobtrusive waiting indicator.
 */
export function countPendingChatApprovalsByChannel(
  approvals: readonly ApprovalRequest[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const ap of approvals) {
    if (ap.status !== "pending" || ap.rootTaskId || !ap.channelId) continue;
    counts.set(ap.channelId, (counts.get(ap.channelId) ?? 0) + 1);
  }
  return counts;
}

export type InboxSourceKind = "task" | "external_chat" | "topic_chat" | "partner_chat";

export type InboxSourceTarget =
  | {
      type: "task";
      rootTaskId: string;
      approvalId?: string;
      documentId?: string;
    }
  | {
      type: "channel";
      channelId?: string;
      agentId?: string;
      approvalId?: string;
      documentId?: string;
    };

export interface InboxSourceMeta {
  kind: InboxSourceKind;
  typeLabel: string;
  name: string;
  fullLabel: string;
  actionLabel: string;
  platformKey?: ConnectorPlatform | "external";
  scopeKind?: ExternalOriginScopeKind;
  target: InboxSourceTarget | null;
}

export function resolveInboxItemSource(
  item: Pick<InboxItem, "kind" | "channelId" | "rootTaskId" | "agentId" | "approval" | "document" | "matter">,
  ctx: {
    channelsById: ReadonlyMap<string, Channel>;
    externalChannelLinksById: ReadonlyMap<string, ExternalChannelLink>;
    mattersById: ReadonlyMap<string, MatterSummary>;
    agentsById: ReadonlyMap<string, AgentProfile>;
  },
): InboxSourceMeta {
  const approvalId = item.approval?.id;
  const documentId = item.document?.id;
  const rootTaskId = item.rootTaskId ?? item.approval?.rootTaskId ?? item.document?.rootTaskId ?? item.matter?.task.id;

  if (rootTaskId) {
    const matter = ctx.mattersById.get(rootTaskId) ?? item.matter;
    const name = matter?.task.title?.trim() || "关联任务";
    return {
      kind: "task",
      typeLabel: "任务",
      name,
      fullLabel: `任务 · ${name}`,
      actionLabel: "前往任务",
      target: {
        type: "task",
        rootTaskId,
        ...(approvalId ? { approvalId } : {}),
        ...(documentId ? { documentId } : {}),
      },
    };
  }

  const channelId = item.channelId ?? item.approval?.channelId ?? item.document?.channelId;
  const channel = channelId ? ctx.channelsById.get(channelId) : undefined;
  const actorAgentId = item.agentId ?? item.approval?.agentId ?? item.document?.authorAgentId ?? channel?.primaryAgentId;
  const agent = actorAgentId ? ctx.agentsById.get(actorAgentId) : undefined;

  if (channel && isExternalChannel(channel)) {
    const ext = formatExternalChannelBadge(channel, ctx.externalChannelLinksById.get(channel.id));
    const name = ext.cleanTitle || agent?.name || "外部会话";
    const fullLabel = name === ext.channelScopeLabel ? ext.channelScopeLabel : `${ext.channelScopeLabel} · ${name}`;
    return {
      kind: "external_chat",
      typeLabel: ext.channelScopeLabel,
      name,
      fullLabel,
      actionLabel: "前往对话",
      platformKey: ext.platformKey,
      scopeKind: ext.scopeKind,
      target: {
        type: "channel",
        channelId: channel.id,
        ...(actorAgentId ? { agentId: actorAgentId } : {}),
        ...(approvalId ? { approvalId } : {}),
        ...(documentId ? { documentId } : {}),
      },
    };
  }

  if (channel && isTopicChannel(channel)) {
    const name = channel.title?.trim() || (agent ? `与 ${agent.name}` : "独立对话");
    return {
      kind: "topic_chat",
      typeLabel: "独立对话",
      name,
      fullLabel: `独立对话 · ${name}`,
      actionLabel: "前往对话",
      target: {
        type: "channel",
        channelId: channel.id,
        ...(actorAgentId ? { agentId: actorAgentId } : {}),
        ...(approvalId ? { approvalId } : {}),
        ...(documentId ? { documentId } : {}),
      },
    };
  }

  if (channel || agent) {
    const name = agent?.name || channel?.title?.trim() || "伙伴对话";
    return {
      kind: "partner_chat",
      typeLabel: "伙伴对话",
      name,
      fullLabel: `伙伴对话 · ${name}`,
      actionLabel: "前往对话",
      target: {
        type: "channel",
        ...(channel ? { channelId: channel.id } : (channelId ? { channelId } : {})),
        ...(actorAgentId ? { agentId: actorAgentId } : {}),
        ...(approvalId ? { approvalId } : {}),
        ...(documentId ? { documentId } : {}),
      },
    };
  }

  return {
    kind: "partner_chat",
    typeLabel: "对话",
    name: "伙伴对话",
    fullLabel: "伙伴对话",
    actionLabel: "前往对话",
    target: channelId
      ? {
          type: "channel",
          channelId,
          ...(approvalId ? { approvalId } : {}),
          ...(documentId ? { documentId } : {}),
        }
      : null,
  };
}

export interface InboxPendingGroup {
  /** Stable session/source key so resolving one item keeps the group selected */
  id: string;
  source: InboxSourceMeta;
  items: InboxItem[];
  primaryKind: InboxItemKind;
  decisionCount: number;
  planReviewCount: number;
  deliveryCount: number;
  agentId?: string;
  latestUpdatedAt: number;
}

const INBOX_KIND_PRIORITY: Record<InboxItemKind, number> = {
  decision: 0,
  staged_action: 1,
  plan_review: 2,
  matter_completed: 3,
};

function resolveGroupKey(item: InboxItem, source: InboxSourceMeta): string {
  if (source.target?.type === "task") {
    return `task:${source.target.rootTaskId}`;
  }
  if (source.target?.type === "channel") {
    if (source.target.channelId) return `channel:${source.target.channelId}`;
    if (source.target.agentId) return `agent:${source.target.agentId}`;
  }
  return `item:${item.id}`;
}

export function formatInboxItemCompactLabel(
  item: Pick<InboxItem, "kind" | "title" | "approval">,
  opts?: { contextTitle?: string | null },
): string {
  if (item.kind === "decision" && item.approval) {
    return formatApprovalTabLabel(item.approval, opts).tabLabel;
  }
  const cleanTitle = item.title.replace(/^(?:已交付|审阅计划)：\s*/, "").trim();
  const prefix = item.kind === "staged_action"
    ? "待执行动作"
    : item.kind === "plan_review"
      ? "方案"
      : item.kind === "matter_completed"
        ? "交付"
        : "审批";
  return `${prefix} · ${truncateCompact(cleanTitle || prefix, 26)}`;
}

/**
 * Group pending Inbox items that come from the same conversation (channel) or task (matter)
 * into a single sidebar thread row, while keeping all items ordered cleanly for the detail stage.
 */
export function groupPendingInboxItems(
  items: readonly InboxItem[],
  ctx: {
    channelsById: ReadonlyMap<string, Channel>;
    externalChannelLinksById: ReadonlyMap<string, ExternalChannelLink>;
    mattersById: ReadonlyMap<string, MatterSummary>;
    agentsById: ReadonlyMap<string, AgentProfile>;
  },
): InboxPendingGroup[] {
  const buckets = new Map<string, {
    id: string;
    source: InboxSourceMeta;
    items: InboxItem[];
    latestUpdatedAt: number;
  }>();

  for (const item of items) {
    const source = resolveInboxItemSource(item, ctx);
    const key = resolveGroupKey(item, source);
    const existing = buckets.get(key);
    if (existing) {
      existing.items.push(item);
      if (item.updatedAt > existing.latestUpdatedAt) {
        existing.latestUpdatedAt = item.updatedAt;
      }
    } else {
      buckets.set(key, {
        id: key,
        source,
        items: [item],
        latestUpdatedAt: item.updatedAt,
      });
    }
  }

  const groups: InboxPendingGroup[] = [];
  for (const bucket of buckets.values()) {
    const sortedItems = [...bucket.items].sort((a, b) => {
      const rankDiff = INBOX_KIND_PRIORITY[a.kind] - INBOX_KIND_PRIORITY[b.kind];
      if (rankDiff !== 0) return rankDiff;
      if (a.kind === "decision") {
        // Oldest-first matches the chronological tab order (1, 2, 3...) in ComposerApprovalDock.
        return a.createdAt - b.createdAt;
      }
      return b.updatedAt - a.updatedAt;
    });

    let decisionCount = 0;
    let stagedActionCount = 0;
    let planReviewCount = 0;
    let deliveryCount = 0;
    let agentId: string | undefined;
    for (const item of sortedItems) {
      if (item.kind === "decision") decisionCount += 1;
      else if (item.kind === "staged_action") stagedActionCount += 1;
      else if (item.kind === "plan_review") planReviewCount += 1;
      else deliveryCount += 1;
      if (!agentId && item.agentId) agentId = item.agentId;
    }

    const leadItem = sortedItems[0]!;
    const primaryKind: InboxItemKind = decisionCount > 0
      ? "decision"
      : stagedActionCount > 0
        ? "staged_action"
        : planReviewCount > 0
          ? "plan_review"
          : "matter_completed";
    const resolvedLeadSource = resolveInboxItemSource(leadItem, ctx);

    groups.push({
      id: bucket.id,
      source: resolvedLeadSource,
      items: sortedItems,
      primaryKind,
      decisionCount,
      planReviewCount,
      deliveryCount,
      ...(agentId ? { agentId } : {}),
      latestUpdatedAt: bucket.latestUpdatedAt,
    });
  }

  groups.sort((a, b) => {
    const rankDiff = INBOX_KIND_PRIORITY[a.primaryKind] - INBOX_KIND_PRIORITY[b.primaryKind];
    if (rankDiff !== 0) return rankDiff;
    return b.latestUpdatedAt - a.latestUpdatedAt;
  });
  return groups;
}

