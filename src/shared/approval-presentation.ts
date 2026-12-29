import {
  extractFirstApprovalExternalUrl,
  normalizeApprovalExternalUrl,
} from "../../packages/agent/approval-links.ts";
import {
  CUSTOM_DECISION_OPTION_ID,
  isCustomDecisionOptionId,
  isRepositoryMaintenanceApproval,
} from "../../packages/agent/protocol.ts";
export { CUSTOM_DECISION_OPTION_ID, isCustomDecisionOptionId };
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

import { isExternalChannel, isTopicChannel } from "../panels/chat-channel-model.ts";
import { formatExternalChannelBadge, type ExternalOriginScopeKind } from "./external-message-origin.ts";
import { tr } from "./i18n.ts";

export interface ApprovalResolveExtra {
  /** The submitting surface renders a retryable error beside the draft. UI only. */
  inlineError?: boolean;
  rememberPreference?: boolean;
  preferenceText?: string;
}

export type ApprovalResolveOutcome =
  | { ok: true }
  | { ok: false; error: string };

export const DECISION_QUESTION_KIND_LABELS: Record<DecisionQuestionKind, string> = {
  get judgment() {
    return tr("判断题", "Yes/No");
  },
  get choice() {
    return tr("选择题", "Multiple Choice");
  },
  get input() {
    return tr("补充确认", "Input Needed");
  },
};

export const DECISION_REVERSIBILITY_LABELS: Record<DecisionReversibility, string> = {
  get two_way() {
    return tr("可撤回", "Reversible");
  },
  get one_way() {
    return tr("不可逆", "Irreversible");
  },
};

export const APPROVAL_ACTION_KIND_LABELS: Record<ApprovalActionKind, string> = {
  get destructive_command() {
    return tr("命令执行确认", "Command Confirmation");
  },
  get outside_cwd_write() {
    return tr("工作区外写入", "Write Outside Workspace");
  },
  get system_change() {
    return tr("权限与系统变更", "Permissions & System Change");
  },
  get extension_write() {
    return tr("扩展配置写入", "Extension Config Write");
  },
  get schedule_write() {
    return tr("定时任务变更", "Scheduled Task Change");
  },
  get owner_escalation() {
    return tr("事项拍板", "Matter Decision");
  },
  get tool_publish() {
    return tr("工具发布审批", "Tool Publish Approval");
  },
  get plan_approval() {
    return tr("方案确认", "Plan Approval");
  },
  get budget_override() {
    return tr("预算超限确认", "Budget Override");
  },
  get external_send() {
    return tr("外部发送确认", "External Send Approval");
  },
  get cross_channel_history() {
    return tr("跨频道历史读取", "Cross-Channel History Access");
  },
  get browser_takeover() {
    return tr("网页接管", "Browser Takeover");
  },
  get secret_input() {
    return tr("机密盲填", "Secret Input");
  },
  get capability_grant() {
    return tr("能力授权申请", "Capability Grant");
  },
};

export const APPROVAL_ACTION_SHORT_LABELS: Record<ApprovalActionKind, string> = {
  get destructive_command() {
    return tr("命令", "Command");
  },
  get outside_cwd_write() {
    return tr("写入", "Write");
  },
  get system_change() {
    return tr("权限", "Permission");
  },
  get extension_write() {
    return tr("扩展", "Extension");
  },
  get schedule_write() {
    return tr("定时", "Schedule");
  },
  get owner_escalation() {
    return tr("拍板", "Decision");
  },
  get tool_publish() {
    return tr("工具", "Tool");
  },
  get plan_approval() {
    return tr("方案", "Plan");
  },
  get budget_override() {
    return tr("预算", "Budget");
  },
  get external_send() {
    return tr("外发", "Send");
  },
  get cross_channel_history() {
    return tr("历史", "History");
  },
  get browser_takeover() {
    return tr("接管", "Takeover");
  },
  get secret_input() {
    return tr("机密", "Secret");
  },
  get capability_grant() {
    return tr("授权", "Grant");
  },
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
  return hint.includes("mac")
    ? tr("系统钥匙串", "System Keychain")
    : tr("系统凭据库", "System Credential Store");
}

export function getSecretInputCopy(
  targetKind: SecretInputTargetKind,
  platform?: string,
): SecretInputCopy {
  if (targetKind === "ephemeral_secret") {
    return {
      isEphemeral: true,
      privacyBanner: tr(
        "仅本次临时使用 · 输入内容绝不进入对话上下文、数据库或模型记忆，用完自动销毁",
        "One-time use only · Never enters chat context, database, or model memory; auto-deleted after use",
      ),
      targetRowLabel: tr("使用方式", "Usage"),
      fieldsRowLabel: tr("输入字段", "Input Fields"),
      submitLabel: tr("安全提交（仅本次使用）", "Submit Securely (One-Time)"),
      submittingLabel: tr("正在安全提交…", "Submitting securely…"),
      cancelLabel: tr("暂不提供", "Not Now"),
      resolvedLabel: tr("已安全提交（仅本次使用）", "Submitted securely (one-time)"),
      submitErrorFallback: tr("写入临时安全文件失败。", "Failed to write temporary secure file."),
      savedToastLabel: tr("已安全提交（仅本次使用）", "Submitted securely (one-time)"),
    };
  }
  const osStore = formatOsCredentialStoreLabel(platform);
  if (targetKind === "keychain_generic") {
    return {
      isEphemeral: false,
      privacyBanner: tr(
        "本机{osStore}直存 · 输入内容绝不进入对话上下文、数据库或模型记忆",
        "Stored directly in local {osStore} · Never enters chat context, database, or model memory",
        { osStore },
      ),
      targetRowLabel: tr("写入目标", "Destination"),
      fieldsRowLabel: tr("配置字段", "Fields"),
      submitLabel: tr("安全保存至{osStore}", "Save Securely to {osStore}", { osStore }),
      submittingLabel: tr("正在加密写入…", "Encrypting and saving…"),
      cancelLabel: tr("暂不配置", "Not Now"),
      resolvedLabel: tr("已安全保存至{osStore}", "Saved securely to {osStore}", { osStore }),
      submitErrorFallback: tr("写入{osStore}失败。", "Failed to write to {osStore}.", { osStore }),
      savedToastLabel: tr("已安全保存至{osStore}", "Saved securely to {osStore}", { osStore }),
    };
  }
  const resolvedLabel = targetKind === "tool_secret"
    ? tr("已安全保存至工具密钥库", "Saved securely to Tool Secret Vault")
    : targetKind === "mcp_secret"
      ? tr("已安全保存至 MCP 密钥库", "Saved securely to MCP Secret Vault")
      : tr("已安全保存至连接器密钥库", "Saved securely to Connector Secret Vault");
  return {
    isEphemeral: false,
    privacyBanner: tr(
      "本机加密直存 · 输入内容绝不进入对话上下文、数据库或模型记忆",
      "Stored locally with encryption · Never enters chat context, database, or model memory",
    ),
    targetRowLabel: tr("写入目标", "Destination"),
    fieldsRowLabel: tr("配置字段", "Fields"),
    submitLabel: tr("安全保存凭据", "Save Credentials Securely"),
    submittingLabel: tr("正在加密保存…", "Encrypting and saving…"),
    cancelLabel: tr("暂不配置", "Not Now"),
    resolvedLabel,
    submitErrorFallback: tr("写入{osStore}失败。", "Failed to write to {osStore}.", { osStore }),
    savedToastLabel: tr("已安全保存凭据", "Credentials saved securely"),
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

export interface ApprovalBrowserFileUploadItem {
  path: string;
  name: string;
  size?: number;
  sha256?: string;
}

export interface ApprovalBrowserFileUploadMeta {
  destinationOrigin?: string;
  destinationUrl?: string;
  formActionOrigin?: string;
  pageTitle?: string;
  elementLabel?: string;
  ref?: string;
  reapprovalReason?: string;
  totalBytes?: number;
  files: ApprovalBrowserFileUploadItem[];
}

export function formatBrowserUploadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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
  reviewEscalationReason?: string;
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
  outboundFileNames?: string[];
  questionKind?: DecisionQuestionKind;
  questionKindLabel?: string;
  recommendation?: string;
  reversibility?: DecisionReversibility;
  reversibilityLabel?: string;
  recommendedOptionId?: string;
  preferenceKey?: string;
  canRememberPreference: boolean;
  shouldRenderChoiceList: boolean;
  supportsCustomDecision: boolean;
  secretInput?: ApprovalSecretInputMeta;
  capabilityGrant?: ApprovalCapabilityGrantMeta;
  browserFileUpload?: ApprovalBrowserFileUploadMeta;
}

export function isBrowserFormSubmitApproval(approval: Pick<ApprovalRequest, "actionKind" | "detail">): boolean {
  return approval.actionKind === "external_send" && approval.detail?.requestType === "browser_form_submit";
}

export function isBrowserFileUploadApproval(approval: Pick<ApprovalRequest, "actionKind" | "detail">): boolean {
  return approval.actionKind === "external_send" && approval.detail?.requestType === "browser_file_upload";
}

function getReviewEscalationReason(approval: Pick<ApprovalRequest, "detail">): string | undefined {
  const detail = approval.detail;
  if (detail?.source !== "runtime_permission") return undefined;
  const review = detail.aiAutoReview;
  if (review && typeof review === "object" && !Array.isArray(review)) {
    const { decision, outcome, riskLevel, reason } = review as Record<string, unknown>;
    if (decision === "ask" && (riskLevel === "medium" || riskLevel === "high" || outcome === "nuclear_veto")) {
      return (typeof reason === "string" ? reason.trim() : "")
        || (typeof detail.interceptionReason === "string" ? detail.interceptionReason.trim() : "")
        || tr("自动审查已转交，请核对这次操作的范围和影响。", "Automatic review escalated this request. Check the scope and impact.");
    }
  }
  if (detail.upstreamAutoReviewed === true) {
    return (typeof detail.reason === "string" ? detail.reason.trim() : "")
      || tr("执行器的自动审查需要你确认这次操作。", "The runtime's automatic review asked you to confirm this action.");
  }
  return undefined;
}

export function requiresFullApprovalDetails(approval: Pick<ApprovalRequest, "actionKind" | "detail">): boolean {
  return isRepositoryMaintenanceApproval(approval)
    || isBrowserFormSubmitApproval(approval)
    || isBrowserFileUploadApproval(approval)
    || Boolean(getReviewEscalationReason(approval));
}

export function shouldHideApprovalSummaryInExplainBlock(
  approval: Pick<ApprovalRequest, "actionKind" | "detail">,
  meta: ApprovalDetailSummary,
  summaryText: string | undefined,
): boolean {
  if (meta.reviewEscalationReason && summaryText?.trim() === meta.reviewEscalationReason) return true;
  return Boolean(
    !isBrowserFormSubmitApproval(approval)
    && !isBrowserFileUploadApproval(approval)
    && !meta.isConnectorExternalSend
    && summaryText
    && (meta.interceptionReason || meta.riskSignals.length > 0 || meta.aiExplanation?.status === "ready")
    && (meta.aiExplanation?.status === "ready" || (meta.instantSummary && summaryText.trim() === meta.instantSummary.trim())),
  );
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
  const reviewEscalationReason = getReviewEscalationReason(approval);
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
        ? (ttlSeconds >= 60 && ttlSeconds % 60 === 0
          ? tr("{minutes} 分钟", "{minutes} min", { minutes: ttlSeconds / 60 })
          : tr("{seconds} 秒", "{seconds} sec", { seconds: ttlSeconds }))
        : tr("10 分钟", "10 min");
      const osStore = formatOsCredentialStoreLabel();
      const targetSummary = str("targetSummary")
        ?? (targetKind === "ephemeral_secret"
          ? (purpose
            ? tr(
                "临时安全文件 · {purpose}（仅本次使用，{ttl}后自动销毁）",
                "Temporary secure file · {purpose} (one-time use, auto-deleted in {ttl})",
                { purpose, ttl: ttlLabel },
              )
            : tr(
                "临时安全文件 · 仅本次任务可用（{ttl}后自动销毁）",
                "Temporary secure file · This task only (auto-deleted in {ttl})",
                { ttl: ttlLabel },
              ))
          : targetKind === "keychain_generic"
            ? `${osStore} · ${String(rawTarget?.service ?? "")} / ${String(rawTarget?.account ?? "")}`
            : targetKind === "tool_secret"
              ? tr("Keyline 工具密钥库 · {target}", "Keyline Tool Secret Vault · {target}", {
                  target: String(rawTarget?.toolTitle ?? rawTarget?.toolSlug ?? ""),
                })
              : targetKind === "mcp_secret"
                ? tr("Keyline MCP 密钥库 · {target}", "Keyline MCP Secret Vault · {target}", {
                    target: String(rawTarget?.serverName ?? rawTarget?.serverId ?? ""),
                  })
                : tr("Keyline 连接器密钥库 · {target}", "Keyline Connector Secret Vault · {target}", {
                    target: String(rawTarget?.endpointLabel ?? rawTarget?.endpointId ?? ""),
                  }));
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
  let browserFileUpload: ApprovalBrowserFileUploadMeta | undefined;
  if (isBrowserFileUploadApproval(approval)) {
    const rawFilePaths = Array.isArray(d.filePaths) ? d.filePaths : [];
    const rawFileNames = Array.isArray(d.fileNames) ? d.fileNames : [];
    const rawFileSizes = Array.isArray(d.fileSizes) ? d.fileSizes : [];
    const rawFileDigests = Array.isArray(d.fileDigests) ? d.fileDigests : [];
    const files: ApprovalBrowserFileUploadItem[] = [];
    for (let i = 0; i < rawFilePaths.length; i++) {
      const rawPath = rawFilePaths[i];
      if (typeof rawPath !== "string" || !rawPath.trim()) continue;
      const trimmedPath = rawPath.trim();
      const rawName = rawFileNames[i];
      const fallbackName = trimmedPath.split(/[\\/]/).filter(Boolean).pop() ?? trimmedPath;
      const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : fallbackName;
      const rawSize = rawFileSizes[i];
      const size = typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : undefined;
      const rawDigest = rawFileDigests[i];
      const sha256 = typeof rawDigest === "string" && rawDigest.trim() ? rawDigest.trim() : undefined;
      files.push({
        path: trimmedPath,
        name,
        ...(size !== undefined ? { size } : {}),
        ...(sha256 ? { sha256 } : {}),
      });
    }
    const destinationOrigin = str("destinationOrigin");
    const destinationUrl = str("destinationUrl");
    const formActionOrigin = str("formActionOrigin");
    const pageTitle = str("pageTitle");
    const elementLabel = str("elementLabel");
    const ref = str("ref");
    const reapprovalReason = str("reapprovalReason");
    const rawTotalBytes = d.totalBytes;
    const computedTotalBytes = files.every((f) => typeof f.size === "number")
      ? files.reduce((sum, f) => sum + (f.size ?? 0), 0)
      : undefined;
    const totalBytes = typeof rawTotalBytes === "number" && Number.isFinite(rawTotalBytes) && rawTotalBytes >= 0
      ? rawTotalBytes
      : computedTotalBytes;
    if (files.length > 0 || destinationOrigin || destinationUrl) {
      browserFileUpload = {
        ...(destinationOrigin ? { destinationOrigin } : {}),
        ...(destinationUrl ? { destinationUrl } : {}),
        ...(formActionOrigin ? { formActionOrigin } : {}),
        ...(pageTitle ? { pageTitle } : {}),
        ...(elementLabel ? { elementLabel } : {}),
        ...(ref ? { ref } : {}),
        ...(reapprovalReason ? { reapprovalReason } : {}),
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        files,
      };
    }
  }
  const isProjectAssignDisambiguation = d.projectAssignDisambiguation === true;
  const isRecoveryEscalation = d.recoveryEscalation === true
    || (
      approval.actionKind === "owner_escalation"
      && Boolean(d.failedTaskId)
      && !preferenceKey
      && Array.isArray(approval.options)
      && approval.options.some((opt) => opt.id === "retry")
    );
  const canRememberPreference = !isProjectAssignDisambiguation
    && !isRecoveryEscalation
    && approval.actionKind !== "secret_input"
    && approval.actionKind !== "capability_grant"
    && (
      approval.actionKind === "owner_escalation"
      || Boolean(preferenceKey)
      || hasOptionPreferenceRule
    );
  const supportsCustomDecision = approval.actionKind === "owner_escalation"
    && !isProjectAssignDisambiguation
    && !isRecoveryEscalation;
  const shouldRenderChoiceList = approval.actionKind === "owner_escalation";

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
    ...(reviewEscalationReason ? { reviewEscalationReason } : {}),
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
    ...(isConnectorExternalSend && Array.isArray(d.attachments) ? {
      outboundFileNames: d.attachments.flatMap(file =>
        typeof file?.name === "string" && file.name.trim() ? [file.name.trim()] : []),
    } : {}),
    ...(questionKind ? { questionKind } : {}),
    ...(questionKindLabel ? { questionKindLabel } : {}),
    ...(recommendation ? { recommendation } : {}),
    ...(reversibility ? { reversibility } : {}),
    ...(reversibilityLabel ? { reversibilityLabel } : {}),
    ...(recommendedOptionId ? { recommendedOptionId } : {}),
    ...(preferenceKey ? { preferenceKey } : {}),
    canRememberPreference,
    shouldRenderChoiceList,
    supportsCustomDecision,
    ...(secretInput ? { secretInput } : {}),
    ...(capabilityGrant ? { capabilityGrant } : {}),
    ...(browserFileUpload ? { browserFileUpload } : {}),
  };
}

// The desktop RPC treats a connector approval note as the outgoing message.
// Closing the editor changes the presentation only. Never fall back to a deleted message.
export function approvalDraftState(
  meta: Pick<ApprovalDetailSummary, "isConnectorExternalSend" | "initialDraftText">,
  draftText: string,
  note: string,
) {
  if (!meta.isConnectorExternalSend) return { empty: false, note: note.trim() || undefined };
  const text = draftText.trim();
  return {
    empty: Boolean(meta.initialDraftText && !text),
    note: text && text !== meta.initialDraftText ? text : undefined,
  };
}

export function isRejectApprovalOption(opt: Pick<DecisionOption, "id" | "tone">): boolean {
  return opt.id === "cancel" || opt.id === "reject" || opt.id === "decline" || opt.tone === "destructive";
}

export function pickRemoteApproveOptionId(
  options?: ReadonlyArray<{ id: string; tone?: string; recommended?: boolean }>,
): string | undefined {
  if (!Array.isArray(options) || options.length === 0) return undefined;
  const nonReject = options.filter((o) => typeof o?.id === "string" && o.id.trim() && !isRejectApprovalOption({
    id: o.id,
    tone: o.tone as DecisionOption["tone"],
  }));
  if (nonReject.length === 0) return undefined;
  return (
    nonReject.find((o) => o.recommended)?.id
    ?? nonReject.find((o) => o.tone === "primary")?.id
    ?? nonReject[0]?.id
  );
}

export function pickRemoteRejectOptionId(
  options?: ReadonlyArray<{ id: string; tone?: string }>,
): string {
  if (Array.isArray(options) && options.length > 0) {
    const match = options.find((o) => typeof o?.id === "string" && o.id.trim() && isRejectApprovalOption({
      id: o.id,
      tone: o.tone as DecisionOption["tone"],
    }));
    if (match) return match.id;
  }
  return "cancel";
}

export function normalizeApprovalRequest(raw: ApprovalRequest & { approvalId?: string }): ApprovalRequest {
  const resolvedId = (typeof raw.id === "string" && raw.id.trim())
    ? raw.id.trim()
    : (typeof raw.approvalId === "string" && raw.approvalId.trim() ? raw.approvalId.trim() : "");
  const detail = raw.detail && typeof raw.detail === "object" && !Array.isArray(raw.detail)
    ? raw.detail
    : {};
  if (raw.id === resolvedId && raw.detail === detail) return raw;
  return {
    ...raw,
    id: resolvedId,
    detail,
  };
}

export function normalizeApprovalRequests(
  rawList?: ReadonlyArray<ApprovalRequest & { approvalId?: string }> | null,
): ApprovalRequest[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  return rawList
    .filter((item): item is ApprovalRequest & { approvalId?: string } => Boolean(item && typeof item === "object"))
    .map(normalizeApprovalRequest);
}

export function resolveApprovalOptions(
  approval: ApprovalRequest,
  fallbackAcceptLabel = tr("允许本次", "Allow Once"),
  fallbackRejectLabel = tr("拒绝", "Deny"),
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
          label: tr("批准并以后自动发送", "Approve & Auto-Send Future"),
          description: tr(
            "发送本次回复，并将该连接改为自动发送（后续不再审批）",
            "Send this reply and switch this connection to auto-send (no future approvals needed)",
          ),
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

export function formatResolvedApprovalOptionLabel(
  approval: Pick<ApprovalRequest, "actionKind" | "chosenOptionId" | "options" | "detail">,
  platform?: string,
): string | undefined {
  const chosenId = approval.chosenOptionId?.trim();
  if (!chosenId) return undefined;
  if (isCustomDecisionOptionId(chosenId)) {
    return tr("自定义拍板指示", "Custom decision instruction");
  }
  const chosen = approval.options?.find((opt) => opt.id === chosenId);
  if (chosen?.label?.trim()) return chosen.label.trim();
  const secretCopy = approval.actionKind === "secret_input"
    ? getSecretInputCopy(
        extractApprovalDetailSummary(approval as ApprovalRequest).secretInput?.targetKind ?? "keychain_generic",
        platform,
      )
    : undefined;
  if (chosenId === "secret_saved") {
    return secretCopy?.resolvedLabel ?? tr("已安全保存凭据", "Credentials saved securely");
  }
  if (chosenId === "cancel" && approval.actionKind === "secret_input") {
    return secretCopy?.cancelLabel ?? tr("暂不配置", "Skip for now");
  }
  if (chosenId === "accept_project") {
    return tr("本项目同类放行", "Allowed in project");
  }
  if (chosenId === "accept_session") {
    return tr("本会话同类放行", "Allowed for session");
  }
  if (chosenId === "accept_always") {
    return tr("始终允许", "Always allowed");
  }
  if (chosenId === "accept") {
    return tr("已允许本次", "Allowed once");
  }
  if (chosenId === "approve_and_auto_send") {
    return tr("批准并以后自动发送", "Approve & auto-send in future");
  }
  if (chosenId === "approve_send") {
    return tr("批准发送", "Approve & send");
  }
  if (chosenId === "reject") {
    return approval.actionKind === "external_send"
      ? tr("取消发送", "Cancel send")
      : tr("暂不采用", "Declined");
  }
  if (chosenId === "cancel") {
    return tr("已取消", "Cancelled");
  }
  if (chosenId === "decline") {
    return tr("已拒绝", "Denied");
  }
  return undefined;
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

function localizeLegacyEscalationTitle(title: string): string {
  if (title === "执行受阻，待你拍板") return tr("执行受阻，待你拍板", "Execution blocked — needs decision");
  if (title === "跟进执行受阻，待你拍板") return tr("跟进执行受阻，待你拍板", "Follow-up execution blocked — needs decision");
  if (title === "负责人排查失败，待你拍板") return tr("负责人排查失败，待你拍板", "Owner investigation failed — needs decision");
  if (title === "排查后仍有步骤被前置异常阻塞，待你拍板") {
    return tr("排查后仍有步骤被前置异常阻塞，待你拍板", "Steps remain blocked by earlier errors — needs decision");
  }
  return title;
}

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
        if (subtaskMatch) {
          return tr(
            "子步骤「{step}」执行受阻，待你拍板",
            'Substep "{step}" blocked — needs decision',
            { step: subtaskMatch[1] },
          );
        }
        return localizeLegacyEscalationTitle(rest);
      }
    }
  }

  if (approval.actionKind === "owner_escalation") {
    const legacyMatch = raw.match(LEGACY_MATTER_ESCALATION_PREFIX_RE);
    if (legacyMatch) {
      if (legacyMatch[2]) {
        return tr(
          "子步骤「{step}」执行受阻，待你拍板",
          'Substep "{step}" blocked — needs decision',
          { step: legacyMatch[2] },
        );
      }
      return localizeLegacyEscalationTitle(legacyMatch[1]!);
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
  const kindLabel = APPROVAL_ACTION_KIND_LABELS[approval.actionKind] ?? tr("操作审批", "Approval");
  const shortKind = APPROVAL_ACTION_SHORT_LABELS[approval.actionKind] ?? tr("审批", "Approval");
  const displayTitle = formatApprovalDisplayTitle(approval, opts);
  const meta = extractApprovalDetailSummary(approval);

  let rawSnippet = "";
  if (approval.actionKind === "destructive_command" && meta.command) {
    rawSnippet = unwrapShellCommand(meta.command);
  } else if (approval.actionKind === "outside_cwd_write" && meta.paths.length > 0) {
    rawSnippet = basenameOfPath(meta.paths[0]!);
    if (meta.paths.length > 1) {
      rawSnippet = tr("{first} 等{count}项", "{first} +{rest} more", {
        first: rawSnippet,
        count: meta.paths.length,
        rest: meta.paths.length - 1,
      });
    }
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
      .replace(/^Allow\s+\S+\s+to\s+(?:run command|write file|access network|perform action)[：:]\s*/i, "")
      .trim();
    if (approval.actionKind === "owner_escalation") {
      rawSnippet = rawSnippet.replace(/(?:[，,]\s*待你拍板|\s*[—-]\s*needs decision)$/i, "").trim();
    }
  }

  const snippet = truncateCompact(rawSnippet || displayTitle || kindLabel, 22);
  const tabLabel = snippet ? `${shortKind} · ${snippet}` : kindLabel;
  const tooltip = [kindLabel, displayTitle].filter(Boolean).join(" — ");
  return { kindLabel, shortKind, snippet, tabLabel, tooltip };
}

export function isSideChatChannelId(channelId?: string | null): boolean {
  return Boolean(channelId && channelId.startsWith("sidechat:"));
}

export function resolveApprovalSideChatParentTaskId(
  approval?: Pick<ApprovalRequest, "channelId" | "rootTaskId" | "detail"> | null,
  channelsById?: ReadonlyMap<string, Pick<Channel, "id" | "parentTaskId">>,
): string | undefined {
  if (!approval || approval.rootTaskId) return undefined;
  const fromDetail = typeof approval.detail?.sideChatParentTaskId === "string" && approval.detail.sideChatParentTaskId.trim()
    ? approval.detail.sideChatParentTaskId.trim()
    : undefined;
  if (fromDetail) return fromDetail;
  if (approval.channelId && channelsById) {
    const ch = channelsById.get(approval.channelId);
    if (ch?.parentTaskId?.trim()) return ch.parentTaskId.trim();
  }
  return undefined;
}

export function isSideChatApproval(
  approval?: Pick<ApprovalRequest, "channelId" | "rootTaskId" | "detail"> | null,
  channelsById?: ReadonlyMap<string, Pick<Channel, "id" | "parentTaskId">>,
): boolean {
  if (!approval || approval.rootTaskId) return false;
  return isSideChatChannelId(approval.channelId) || Boolean(resolveApprovalSideChatParentTaskId(approval, channelsById));
}

/**
 * Pending approvals belonging strictly to a direct/external/topic/sidechat conversation.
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
 * Task-attached Side Chat channels (`sidechat:*`) are excluded because they belong
 * to their parent Task, never to global Partner chats.
 */
export function countPendingChatApprovalsByChannel(
  approvals: readonly ApprovalRequest[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const ap of approvals) {
    if (ap.status !== "pending" || ap.rootTaskId || !ap.channelId) continue;
    if (isSideChatApproval(ap)) continue;
    counts.set(ap.channelId, (counts.get(ap.channelId) ?? 0) + 1);
  }
  return counts;
}

export type InboxSourceKind = "task" | "side_chat" | "external_chat" | "topic_chat" | "partner_chat";

export type InboxSourceTarget =
  | {
      type: "task";
      rootTaskId: string;
      sideChatChannelId?: string;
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
    const name = matter?.task.title?.trim() || tr("关联任务", "Linked Task");
    return {
      kind: "task",
      typeLabel: tr("任务", "Task"),
      name,
      fullLabel: tr("任务 · {name}", "Task · {name}", { name }),
      actionLabel: tr("前往任务", "Open Task"),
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

  const sideChatParentTaskId = channel?.parentTaskId?.trim()
    || resolveApprovalSideChatParentTaskId(item.approval, ctx.channelsById);
  const isSideChat = Boolean(sideChatParentTaskId || isSideChatChannelId(channelId) || (channel && isSideChatChannelId(channel.id)));
  if (isSideChat) {
    const parentMatter = sideChatParentTaskId ? ctx.mattersById.get(sideChatParentTaskId) : undefined;
    const matterName = parentMatter?.task.title?.trim();
    const sideChatTitle = channel?.title?.trim()
      || (typeof item.approval?.detail?.sideChatChannelTitle === "string"
        ? item.approval.detail.sideChatChannelTitle.trim()
        : "");
    const displayContext = matterName || sideChatTitle || agent?.name || tr("侧边对话", "Side Chat");
    const fullLabel = matterName
      ? tr("侧边对话 · {name}", "Side Chat · {name}", { name: matterName })
      : sideChatTitle
        ? tr("侧边对话 · {name}", "Side Chat · {name}", { name: sideChatTitle })
        : agent?.name
          ? tr("侧边对话 · {name}", "Side Chat · {name}", { name: agent.name })
          : tr("侧边对话", "Side Chat");
    return {
      kind: "side_chat",
      typeLabel: tr("侧边对话", "Side Chat"),
      name: displayContext,
      fullLabel,
      actionLabel: tr("前往侧边对话", "Open Side Chat"),
      target: sideChatParentTaskId
        ? {
            type: "task",
            rootTaskId: sideChatParentTaskId,
            ...(channelId ? { sideChatChannelId: channelId } : {}),
            ...(approvalId ? { approvalId } : {}),
            ...(documentId ? { documentId } : {}),
          }
        : null,
    };
  }

  if (channel && isExternalChannel(channel)) {
    const ext = formatExternalChannelBadge(channel, ctx.externalChannelLinksById.get(channel.id));
    const name = ext.cleanTitle || agent?.name || tr("外部会话", "External Chat");
    const fullLabel = name === ext.channelScopeLabel ? ext.channelScopeLabel : `${ext.channelScopeLabel} · ${name}`;
    return {
      kind: "external_chat",
      typeLabel: ext.channelScopeLabel,
      name,
      fullLabel,
      actionLabel: tr("前往对话", "Open Chat"),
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
    const name = channel.title?.trim() || (agent ? tr("与 {name}", "With {name}", { name: agent.name }) : tr("独立对话", "Topic Chat"));
    return {
      kind: "topic_chat",
      typeLabel: tr("独立对话", "Topic Chat"),
      name,
      fullLabel: tr("独立对话 · {name}", "Topic Chat · {name}", { name }),
      actionLabel: tr("前往对话", "Open Chat"),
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
    const name = agent?.name || channel?.title?.trim() || tr("伙伴对话", "Partner Chat");
    return {
      kind: "partner_chat",
      typeLabel: tr("伙伴对话", "Partner Chat"),
      name,
      fullLabel: tr("伙伴对话 · {name}", "Partner Chat · {name}", { name }),
      actionLabel: tr("前往对话", "Open Chat"),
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
    typeLabel: tr("对话", "Chat"),
    name: tr("伙伴对话", "Partner Chat"),
    fullLabel: tr("伙伴对话", "Partner Chat"),
    actionLabel: tr("前往对话", "Open Chat"),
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
    if (source.target.sideChatChannelId) {
      return `sidechat:${source.target.sideChatChannelId}`;
    }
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
  const cleanTitle = item.title.replace(/^(?:已交付|审阅计划)[：:]\s*|^(?:Delivered|Review Plan):\s*/i, "").trim();
  const prefix = item.kind === "staged_action"
    ? tr("待执行动作", "Staged Action")
    : item.kind === "plan_review"
      ? tr("方案", "Plan")
      : item.kind === "matter_completed"
        ? tr("交付", "Delivery")
        : tr("审批", "Approval");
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

